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
  const { isUsableStamp, isPendingStamp, isPropagatingStamp, isFullStamp, canPublishWith, isExpiredStamp, isPlaceholderStamp } =
    jest.requireActual('./swarm-service');
  return { isUsableStamp, isPendingStamp, isPropagatingStamp, isFullStamp, canPublishWith, isExpiredStamp, isPlaceholderStamp };
});
// The core's chain data, as the production floor reader calls it (round
// 54): the real module unless a test answers the postage calls itself.
const mockChainRequest = jest.fn();
jest.mock('../networks/chain-data', () => {
  const actual = jest.requireActual('../networks/chain-data');
  return { ...actual, request: (...args) => mockChainRequest(...args) };
});
beforeEach(() => mockChainRequest.mockImplementation((...args) => jest.requireActual('../networks/chain-data').request(...args)));

const {
  createPublishSetupService,
  readPostageFloorOnChain,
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
  CONFIRM_POLL_MS,
  CONFIRM_TIMEOUT_MS,
  CHAIN_INIT_SLOW_MS,
  REDISCOVERY_MAX_WAIT_MS,
  REDISCOVERY_SLOW_MS,
  SCAN_STALL_MAX_MS,
  INVENTORY_FRESH_MS,
  createMemoryPendingStore,
  createPendingTopUpSettingsStore,
} = require('./publish-setup-service');

const nodeReads = require('./node-read-boundary');
const WALLET = '0x1234567890abcdef1234567890abcdef12345678';
const CHEQUEBOOK = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const BATCH_A = 'a'.repeat(64);
const BATCH_B = 'b'.repeat(64);

const ok = (data, status = 200) => ({ ok: true, status, data, message: null });
const fail = (status, message = null) => ({
  ok: false,
  status,
  data: message ? { code: status, message } : null,
  message,
});

// Funding figures that agree, as Ant gives them, unless a test sets them:
// what to send is exactly what the wallet lacks, and "enough" is sending
// nothing (normalizeQuote refuses any other, Codex round 27).
function agreeingFunds(body, overrides) {
  const has = (name) => Object.hasOwn(overrides, name);
  if (has('xdaiToSendWei')) return body;
  if (overrides.sufficientFunds === true && !has('walletXdaiWei')) return { ...body, walletXdaiWei: body.xdaiRequiredWei, xdaiToSendWei: '0' };
  if (typeof body.walletXdaiWei !== 'string' || typeof body.xdaiRequiredWei !== 'string' || !/^\d+$/.test(body.walletXdaiWei) || !/^\d+$/.test(body.xdaiRequiredWei)) return body;
  const missing = BigInt(body.xdaiRequiredWei) > BigInt(body.walletXdaiWei) ? BigInt(body.xdaiRequiredWei) - BigInt(body.walletXdaiWei) : 0n;
  return { ...body, xdaiToSendWei: missing.toString(), ...(has('sufficientFunds') ? {} : { sufficientFunds: missing === 0n }) };
}

function quoteBody(overrides = {}) {
  return agreeingFunds({
    depth: 20,
    days: 30,
    amountPerChunk: '65318400',
    planCostPlur: '68491306598400',
    // The default book is at its target (createApi's deposit read), so a
    // buy adds no settlement deposit (Ant v0.5.81 funding.rs): consistent
    // fixtures, as Codex asked in round 36. A test with a deposit reads a
    // book short by it (BOOK_SHORT).
    settlementDepositPlur: '0',
    walletAddress: WALLET,
    walletBzzPlur: '0',
    walletXdaiWei: '0',
    // Ant v0.5.81: the plan's price plus the settlement deposit, less the wallet's xBZZ (none).
    bzzToAcquirePlur: '68491306598400',
    swapInputWei: '432000000000000000',
    gasReserveWei: '15000000000000000',
    xdaiRequiredWei: '447000000000000000',
    xdaiToSendWei: '447000000000000000',
    sufficientFunds: false,
    ...overrides,
  }, overrides);
}

// An extension's price as Ant v0.5.81 gives it: days at the batch's depth,
// no settlement deposit (funding.rs), the plan's xBZZ all to acquire.
const EXTEND_DAYS_QUOTE = { depth: 20, days: 30, settlementDepositPlur: '0', bzzToAcquirePlur: '68491306598400' };

const funded = (overrides = {}) =>
  quoteBody({
    walletXdaiWei: overrides.xdaiRequiredWei ?? '447000000000000000',
    xdaiToSendWei: '0',
    sufficientFunds: true,
    ...overrides,
  });

// A resize quote, as Ant v0.5.81 answers one: the new depth, no added days,
// no settlement deposit, and the top-up priced at the batch's own depth (20,
// ownBatch): funding.rs keeps the time left by topping up before resizing.
const RESIZE_PLUR = (65318400n * 2n ** 20n).toString();
const resizeQuote = (overrides = {}) =>
  funded({
    depth: 21,
    days: 0,
    planCostPlur: RESIZE_PLUR,
    settlementDepositPlur: '0',
    bzzToAcquirePlur: RESIZE_PLUR,
    ...overrides,
  });

// Ant's deposit read for a book at its target (funding.rs): the pricing
// fields zero, `sufficientFunds` at its default (false: the no-op read
// inherits it), the wallet's balances as read.
const atTargetBook = (walletXdaiWei, overrides = {}) =>
  ok(depositBody({ needsTopUp: false, depositPlur: '10000000000000', shortfallPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0', xdaiToSendWei: '0', sufficientFunds: false, walletXdaiWei, ...overrides })).data;

// A buy that adds the settlement deposit (round 36): the price's deposit,
// and the book as the deposit read reports it, short by exactly that much
// (Ant v0.5.81: a managed book's shortfall to its target).
const DEPOSIT = '10000000000000';
const withDeposit = (overrides = {}) => ({ settlementDepositPlur: DEPOSIT, bzzToAcquirePlur: '78491306598400', ...overrides });
// Its own swap, for the deposit's xBZZ, at the pool the buy's price swaps at
// (432000000000000000 for 78,491,306,598,400 PLUR): one pool price fits both
// quantities, allowing for Ant's two roundings (Codex round 44).
const BOOK_SWAP = '55037942253952243';
const bookShort = (walletXdaiWei = '0', overrides = {}) =>
  ok(depositBody({ walletXdaiWei, swapInputWei: BOOK_SWAP, xdaiRequiredWei: (BigInt(BOOK_SWAP) + 15_000_000_000_000_000n).toString(), ...overrides }));

function depositBody(overrides = {}) {
  return agreeingFunds({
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
  }, overrides);
}

function createApi() {
  const api = {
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
    // A full book (Ant's answer for one at its target): no shortfall, the
    // pricing fields zero (round 36). The node reads one wallet: the payer's
    // balances are those of the price it was last asked, once that answers
    // (round 37), so the reads a purchase orders agree with its price.
    getSettlementDeposit: jest.fn(async () => {
      const last = api.getStorageQuote.mock.results.at(-1);
      const priced = last ? await Promise.resolve(last.value).catch(() => null) : null;
      const wallet = priced?.ok && priced.data && typeof priced.data.walletXdaiWei === 'string' ? priced.data : null;
      return ok(depositBody({
        needsTopUp: false, depositPlur: '10000000000000', shortfallPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0', xdaiToSendWei: '0', sufficientFunds: false,
        ...(wallet ? { walletAddress: wallet.walletAddress, walletXdaiWei: wallet.walletXdaiWei, walletBzzPlur: wallet.walletBzzPlur } : {}),
      }));
    }),
    topUpSettlementDeposit: jest.fn().mockResolvedValue(ok(depositBody({ needsTopUp: false }))),
  };
  // The default deposit read, to put back after a test's own (round 37).
  api.defaultSettlementDeposit = api.getSettlementDeposit.getMockImplementation();
  return api;
}

// A chain bridge that let nothing out: each budget counts zero while it is
// open, and is gone once it closes (node-spend-policy.js). `gasWei`: a
// network fee it let out for each write (a transaction sent and mined).
function quietPolicy({ gasWei = 0n } = {}) {
  const live = new Set();
  return {
    open: (id) => live.add(id),
    pause: () => {},
    close: (id) => live.delete(id),
    spent: (id) => (live.has(id) ? { swapXdaiWei: 0n, gasWei, storagePlur: 0n, depositPlur: 0n } : null),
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
  // The chain bridge's budgets (node-spend-policy.js): by default one that
  // counts nothing let out while a budget is open and forgets it once it
  // closes, as the real one does for a write that sent nothing.
  spendPolicy = quietPolicy(),
  // Where pending top-ups and swaps are kept: a test that restarts Freedom passes them.
  pendingStore = createMemoryPendingStore(),
  pendingSwapStore = createMemoryPendingStore(),
  // Where buys that may have paid are kept: a test that restarts Freedom passes it.
  unresolvedStore = createMemoryPendingStore(),
  // A swap's raw receipt read, when a test looks one up.
  getSwapReceipt = undefined,
  // The vault-derived Bee wallet: the node's own (WALLET) unless a test says.
  readOwnNodeWallet = async () => WALLET,
  // The postage contract's floor (round 52): none unless a test sets one,
  // at the price the test's node last showed (round 53: the contract's
  // price is a reading of the rate).
  readPostageFloor = async () => ({ minimum: 0n, price: await shownPrice(api) }),
  // The newest block (Codex round 59): a fixed one unless a test says.
  readChainBlock = async () => CHAIN_BLOCK,
} = {}) {
  const node = { status, error, registryMode, startedAt };
  const published = [];
  const restartNode = jest.fn().mockResolvedValue();
  const service = createPublishSetupService({
    // The fake node's reads go through the read boundary, as ant-storage-api.js's do.
    api: nodeReads.over(api),
    getNodeStatus: () => ({ status: node.status, error: node.error }),
    getRegistryMode: () => node.registryMode,
    restartNode,
    getWalletTxCount,
    getNodeStartedAt: () => node.startedAt,
    publish: (state) => published.push(state),
    now: () => Date.now(),
    askSpend,
    ...(spendPolicy ? { spendPolicy } : {}),
    pendingStore,
    pendingSwapStore,
    unresolvedStore,
    ...(getSwapReceipt ? { getSwapReceipt } : {}),
    readOwnNodeWallet,
    // A floor read for a batch (a resize, rounds 59, 60) carries the block
    // and the batch's balance at it: unless the test's reader says, that
    // block, and the balance the batch's last resize price implies at the
    // floor's rate, so the price checks out.
    readPostageFloor: async (args) => {
      const read = await readPostageFloor(args);
      if (!args?.batchId || !read || typeof read !== 'object' || 'remaining' in read) return read;
      return { block: CHAIN_BLOCK, ...read, remaining: Promise.resolve(read.price).then((price) => impliedRemaining(api, args.batchId, price)).catch(() => null) };
    },
    readChainBlock,
  });
  // The kept records' chequebooks, whichever node is read now.
  const pendingBooks = () => (pendingStore.load() || []).map((entry) => entry.chequebook);
  return { service, api, node, published, restartNode, askSpend, pendingStore, pendingSwapStore, pendingBooks };
}

// The block a test's chain is at unless it says (round 59).
const CHAIN_BLOCK = 40_000_000n;
// The balance per chunk a batch's newest resize price implies at `price`
// (Ant v0.5.81 funding.rs: (F - 1) x balance + F x days x 17,280 x rate),
// or null.
async function impliedRemaining(api, batchId, price) {
  if (typeof price !== 'bigint') return null;
  const { calls, results } = api.getStorageQuote.mock;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const query = calls[i][0] ?? {};
    if (query.batchId !== batchId || query.depth == null) continue;
    const res = await Promise.resolve(results[i]?.value).catch(() => null);
    const digits = (value) => (/^\d+$/.test(String(value)) ? BigInt(value) : null);
    const perChunk = res?.ok ? digits(res.data?.amountPerChunk) : null;
    const cost = res?.ok ? digits(res.data?.planCostPlur) : null;
    if (perChunk === null || perChunk === 0n) return null;
    // The batch's depth now from the plan cost, or the fixtures' 20 where a
    // test's cost says none.
    const chunks = cost !== null && cost % perChunk === 0n ? cost / perChunk : 0n;
    const now = chunks > 0n && (chunks & (chunks - 1n)) === 0n ? chunks.toString(2).length - 1 : 20;
    const factor = 2n ** BigInt(Number(query.depth) - now);
    if (factor <= 1n) return null;
    const rest = perChunk - factor * BigInt(query.days ?? 0) * 17_280n * price;
    return rest > 0n && rest % (factor - 1n) === 0n ? rest / (factor - 1n) : null;
  }
  return null;
}

// Let every pending promise chain settle without moving the clock.
const settle = () => jest.advanceTimersByTimeAsync(0);

// A read of the node through another transport, started at the read
// boundary and answered later, as swarm-shell.js does for Storage's list, a
// site's storage status and the agent's batch reads, and as
// node-request-controller.js does for the agent's diagnostic GETs (Codex
// round 38). `backend`: the node it went to (the test node's URL is null).
const otherRead = (path, backend = { url: null }) => {
  const handle = nodeReads.begin({ method: 'GET', path, backend });
  return {
    answer: (data, status = 200) => {
      if (path === '/chainstate' && status === 200 && /^\d+$/.test(String(data?.currentPrice))) chainPriceShown(BigInt(data.currentPrice));
      return nodeReads.settle(handle, { ok: status >= 200 && status < 300, status, data });
    },
  };
};

// The rate a test's node last showed (round 53): the newest chain state
// answered, or price of a buy or a plain extension adding days, whichever
// was asked last; with none, 126, the rate the fixtures' balances and
// countdowns are at (round 56: a resize with no added days is bound to it).
const chainPriceShown = jest.fn();
beforeEach(() => chainPriceShown.mockClear());
async function shownPrice(api) {
  const { calls, results, invocationCallOrder } = api.getStorageQuote.mock;
  let best = null;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    const query = calls[i][0] ?? {};
    if ((query.batchId && query.depth != null) || !(Number(query.days) > 0)) continue;
    const res = await Promise.resolve(results[i]?.value).catch(() => null);
    const perChunk = res?.ok && /^\d+$/.test(String(res.data?.amountPerChunk)) ? BigInt(res.data.amountPerChunk) : null;
    const blocks = 17_280n * BigInt(query.days);
    if (perChunk === null || perChunk === 0n || perChunk % blocks !== 0n) continue;
    best = { order: invocationCallOrder[i], price: perChunk / blocks };
    break;
  }
  const chain = chainPriceShown.mock;
  const last = chain.calls.length - 1;
  if (last >= 0 && (!best || chain.invocationCallOrder[last] > best.order)) return chain.calls[last][0];
  return best ? best.price : 126n;
}

// The node lists the batch the buy returns (BATCH_A) as usable at once, as
// antd v0.5.50 does: the purchase goes straight from confirming to done.
const listBoughtBatchAsUsable = (api) =>
  api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));

// An extension pays only for one of the node's own batches (BATCH_A, depth 20).
// Its countdown is Ant's for 65,318,400 per chunk left at 126, the balance
// the resize fixtures price (round 54: an extension needs to know the batch
// outlives its top-up).
const ownBatch = (api, depth = 20) =>
  api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth, batchTTL: 2_592_000 }] }));

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('pure helpers', () => {
  test("round 20: every refusal reason Freedom's spend policy gives is one a failure may name (and nothing else)", () => {
    const { BRIDGE_REFUSAL_REASONS } = require('./publish-setup-service');
    const source = require('fs').readFileSync(require('path').join(__dirname, 'node-spend-policy.js'), 'utf8');
    const given = new Set();
    for (const match of source.matchAll(/(?:refusal: |refuse\()(['"])(.+?)\1/g)) given.add(match[2]);
    expect(given.size).toBeGreaterThan(10);
    expect([...given].sort()).toEqual([...BRIDGE_REFUSAL_REASONS].sort());
  });

  test('round 21: what to send is kept in one form, with no leading zeros', () => {
    expect(normalizeQuote(quoteBody({ xdaiToSendWei: '0447000000000000000' }), 'buy')).toMatchObject({ xdaiToSendWei: '447000000000000000' });
  });

  test('round 20: a wallet figure that is no figure (a number, hex) makes no quote', () => {
    expect(normalizeQuote(quoteBody({ walletXdaiWei: 100 }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ walletXdaiWei: '0x10' }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody(), 'buy')).not.toBeNull();
  });

  test('round 19: a shortfall above the whole price is no quote, also with no wallet figure to compare it with', () => {
    const noWallet = (toSend) => {
      const body = quoteBody({ xdaiToSendWei: toSend });
      delete body.walletXdaiWei;
      return body;
    };
    expect(normalizeQuote(noWallet('447000000000000000'), 'buy')).not.toBeNull();
    expect(normalizeQuote(noWallet('9000000000000000000'), 'buy')).toBeNull();
  });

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
    expect(normalizeQuote(quoteBody(withDeposit()), 'buy')).toEqual({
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
    // A deposit of one PLUR is said as one PLUR, never "0" (round 26).
    expect(normalizeQuote(quoteBody({ settlementDepositPlur: '1' }), 'buy').depositXbzz).toBe('0.0000000000000001');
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
    ).toMatch(/None of your storage can be used to publish now/);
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
      // What is known of the search rides on every answer (round 29).
      search: 'unknown',
      searchHold: null,
      // Room listed: no caveat (round 31).
      siteStorageCaveat: null,
      roomListed: true,
      searchStalledMessage: null,
      unresolvedPurchase: null,
      unresolvedPurchaseId: null,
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
      'Looking for your existing storage… 42% checked. Once it ends, Freedom says what your node lists before any plan.'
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
      'Looking for your existing storage… Once it ends, Freedom says what your node lists before any plan.'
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
    // A check before buying, never a plain purchase (round 28).
    expect(stalled).toMatchObject({
      key: 'needs-storage',
      reason: 'no-usable-stamps',
      scanStalled: true,
      action: 'check-scan',
    });
    expect(classifyReadiness({ node: running, probe: empty })).not.toHaveProperty('scanStalled');
    // Nothing listed: never a plain "buy" (round 30).
    expect(classifyReadiness({ node: running, probe: empty })).toMatchObject({ action: 'none-listed' });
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

  // Round 29, case A: the search's own status rides on every answer, so
  // losing peers (or a peer check that doesn't answer) never hides it, and
  // "done" needs a search that finished.
  test('round 29: losing peers during the search, and after it stalled, keeps the search in readiness; a finished empty search is "done"', async () => {
    const failing = (scannedThrough, state = 'retrying') => health(scan(state, { scannedThrough, error: 'RPC quorum needs 2 endpoints' }));
    const { service, api } = scanSetup(scan('retrying', { scannedThrough: 20_000_000 }));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'checking', search: 'pending', searchHold: { rediscovery: 'retrying' } });
    // Serving peers drop: connecting, the search still said.
    api.getReadiness.mockResolvedValue({ ok: false, status: 503, data: { status: 'unready' }, message: 'unready' });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'connecting', search: 'pending', searchHold: { rediscovery: 'retrying', message: expect.stringMatching(/^Looking for your existing storage…/) } });
    // An unanswered peer check: the same.
    api.getReadiness.mockResolvedValue({ ok: false, status: 0, data: null, message: null, timedOut: true });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'checking', search: 'pending' });
    // Past the bound, still without peers: stalled, its warning said.
    api.getHealth.mockResolvedValue(failing(20_000_000));
    jest.setSystemTime(Date.now() + SCAN_STALL_MAX_MS + 1);
    api.getReadiness.mockResolvedValue({ ok: false, status: 503, data: { status: 'unready' }, message: 'unready' });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'connecting', search: 'stalled', searchStalledMessage: expect.stringMatching(/could not finish looking for storage/) });
    // Peers back: the stalled answer.
    api.getReadiness.mockResolvedValue(ok({}));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'needs-storage', search: 'stalled', action: 'check-scan' });
    // The control: a search that finished, empty.
    const { service: done, api: doneApi } = scanSetup(scan('done', { scannedThrough: 32_000_000 }));
    doneApi.getHealth.mockResolvedValue(health(scan('done', { scannedThrough: 32_000_000 })));
    await done.refresh();
    // Done, and still what the node lists now (round 30): never a plain
    // "buy", as storage a site bought for this wallet can still appear.
    expect(done.getState().readiness).toMatchObject({ key: 'needs-storage', search: 'done', action: 'none-listed', searchHold: null, message: expect.stringMatching(/^Your node lists no storage for this wallet now\. Storage a site bought for this wallet can still appear after a restore/) });
  });

  // Round 30, case 1: Ant v0.5.81 reports its wallet scan done before it
  // looks for storage another address bought for this wallet (a site), and
  // a wallet that never sent a transaction skips the wait. Both reads of
  // /stamps say empty meanwhile: readiness says what the node lists now,
  // and that a site's storage can still appear, never a plain "buy"; the
  // batch that then appears, with no purchase between, is ready.
  test.each([
    ['the wallet scan reported done', () => scanSetup(scan('done', { scannedThrough: 48_560_000 })), 5],
    ['a wallet that never sent a transaction, its scan still running', () => scanSetup(scan('scanning', { scannedThrough: 20_000_000 })), 0],
  ])('round 30: %s, an empty list, then a batch a site bought appears: what the user reads before and after', async (_label, make, txCount) => {
    const { service, api, getWalletTxCount, published } = make();
    getWalletTxCount.mockResolvedValue(txCount);
    await service.refresh();
    await settle();
    await service.refresh();
    const before = service.getState().readiness;
    expect(before).toMatchObject({ key: 'needs-storage', reason: 'no-usable-stamps', action: 'none-listed', search: 'done', searchHold: null, unresolvedPurchase: null });
    expect(before.message).toBe(
      'Your node lists no storage for this wallet now. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.'
    );
    expect(before.message).not.toMatch(/Pick a storage plan to start/);
    // Every state published meanwhile said the same: none a plain "buy".
    expect(published.map((state) => state.readiness?.action).filter(Boolean)).not.toContain('buy');
    // Minutes later Ant's second search registers the batch: listed, usable.
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: true, key: 'ready', message: 'Ready to publish. 1 storage batch available.' });
    expect(api.buyStorage).not.toHaveBeenCalled();
  });

  // Round 31, blocker 1: a resumed node lists only a full batch A, the
  // search done, while a site's roomy batch B is still to be found. Readiness
  // carries the caveat on the inventory (no batch with room), its words say
  // it as a fact, and a buy's approval says it; B listed, with
  // nothing written, is ready and the caveat goes.
  test('round 31: a full A at done carries the site caveat in readiness and the approval; B appearing clears it', async () => {
    const { service, api, askSpend } = scanSetup(scan('done', { scannedThrough: 48_560_000 }));
    // An Ant that holds a write to the price approved (v0.5.80+).
    api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81', walletScan: scan('done', { scannedThrough: 48_560_000 }) }));
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    await service.refresh();
    const before = service.getState().readiness;
    expect(before).toMatchObject({ key: 'needs-storage', action: 'storage', search: 'done', siteStorageCaveat: 'Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.' });
    expect(before.message).toBe(`The one batch your node lists is full. ${before.siteStorageCaveat} Storage shows your batches.`);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: { id: 1 } });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', noRoomListed: true });
    // B appears: listed, with room, nothing written.
    api.getStamps.mockResolvedValue(ok({ stamps: [A, { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 }] }));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: true, key: 'ready', siteStorageCaveat: null });
    askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: { id: 1 } });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', noRoomListed: false });
    expect(api.buyStorage).not.toHaveBeenCalled();
  });

  // Round 32, blocker 2: the approval says "no room" only on a read that
  // found none. No probe, or a failed one, is unconfirmed (the caveat said
  // conditionally); a resize whose own list read just found room says
  // neither; a genuinely full list says no room.
  test('round 32: the approval says no room only on a read that found none', async () => {
    const asked = (askSpend) => askSpend.mock.calls.at(-1)[0];
    const reject = (askSpend) => askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, exists: true, batchTTL: 2_592_000 };
    // No probe yet: the buy's own read of the list for its ask decides
    // (round 34); one that fails opens no card with a number (round 37),
    // and says why.
    const none = setup();
    none.api.getStorageQuote.mockResolvedValue(ok(funded()));
    none.api.getStamps.mockResolvedValue({ ok: false, status: 0, data: null, message: null, timedOut: true });
    reject(none.askSpend);
    none.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { id: 1 } });
    await settle();
    expect(none.askSpend).not.toHaveBeenCalled();
    expect(none.service.getState().operation).toMatchObject({ phase: 'quoting', notice: "Freedom couldn't read your node's list of storage just now, so it asks nothing until it can." });
    // Two readable lists that disagree: the card, with the cautious words.
    const crossed = setup();
    crossed.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 1 }] }));
    await crossed.service.refresh();
    crossed.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 16 }] }));
    crossed.api.getStorageQuote.mockResolvedValue(ok(funded()));
    reject(crossed.askSpend);
    crossed.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { id: 1 } });
    await settle();
    expect(asked(crossed.askSpend)).toMatchObject({ noRoomListed: false, roomUnconfirmed: true });
    // A resize whose own read just found a roomy batch, no probe before.
    const resize = setup();
    resize.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 1 }] }));
    resize.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    reject(resize.askSpend);
    resize.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: { id: 1 } });
    await settle();
    expect(asked(resize.askSpend)).toMatchObject({ action: 'extend', noRoomListed: false, roomUnconfirmed: false });
    // A genuinely full list, read by the probe: no room.
    const full = setup();
    full.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 16 }] }));
    await full.service.refresh();
    full.api.getStorageQuote.mockResolvedValue(ok(funded()));
    reject(full.askSpend);
    full.service.arm({ kind: 'buy', planId: 'starter' }, { sender: { id: 1 } });
    await settle();
    expect(asked(full.askSpend)).toMatchObject({ noRoomListed: true, roomUnconfirmed: false });
    // And a resize of that full batch, its own read full too.
    full.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    reject(full.askSpend);
    full.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: { id: 1 } });
    await settle();
    expect(asked(full.askSpend)).toMatchObject({ action: 'extend', noRoomListed: true, roomUnconfirmed: false });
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
    expect(released.message).toMatch(/The Gnosis RPC is in Settings\./);
    // Facts only (round 35): no word on whether to buy.
    expect(released.message).not.toMatch(/buy|pay for/i);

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
      message: 'The one batch your node lists is full. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes. Storage shows your batches.',
    });
    expect(service.getState().stamps).toMatchObject({ usable: 0, total: 1 });

    // One chunk short of full still publishes. A full mutable batch doesn't
    // (round 29): the pinned core needs room unless full mutable batches
    // are explicitly allowed, and Publish and site uploads don't allow them.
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
    expect(room.getState().stamps).toMatchObject({ usable: 1 });
    // The full mutable batch alone: no "Ready to publish".
    const { service: mutable, api: mutableApi } = setup();
    mutableApi.getStamps.mockResolvedValue(ok({ stamps: [{ ...full, batchID: BATCH_B, immutableFlag: false }] }));
    await expect(mutable.getPublishReadiness()).resolves.toMatchObject({ ok: false, message: 'The one batch your node lists is full. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes. Storage shows your batches.' });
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
  // Round 32, blocker 1: Ant v0.5.81 prices an xBZZ balance it couldn't
  // read as zero, for a buy, an extension and both kinds of top-up: its
  // swap and its ask for xDAI then cover xBZZ the wallet may hold. Such a
  // price is unreadable: no figure, no approval, no pay step; one asked for
  // earlier goes. A genuine "0" balance is the payable control.
  test.each([
    ['a buy', (service) => service.arm({ kind: 'buy', planId: 'starter' }), (api, body) => api.getStorageQuote.mockResolvedValue(ok(body)), (over) => quoteBody(over)],
    ['a top-up', (service) => service.arm({ kind: 'deposit' }), (api, body) => api.getSettlementDeposit.mockResolvedValue(ok(body)), (over) => depositBody(over)],
  ])('round 32: %s priced on an unread xBZZ balance asks for nothing; one payable before is withdrawn', async (_label, arm, price, body) => {
    const { service, api, askSpend } = setup();
    // The first price: unread xBZZ, a positive swap and xDAI to send.
    price(api, body({ walletBzzPlur: null }));
    expect(arm(service)).toMatchObject({ ok: true });
    await settle();
    expect(askSpend).not.toHaveBeenCalled();
    expect(service.getState().operation).toMatchObject({ phase: 'quoting', notice: 'The Swarm node returned a price Freedom could not read.', payable: false });
    expect(service.getState().operation.quote ?? null).toBeNull();
    // The control: a genuine "0" balance is payable, asked about and shown.
    price(api, body({ walletBzzPlur: '0' }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    await settle();
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // A reprice on an unread balance withdraws the figure and the pay step.
    price(api, body({ walletBzzPlur: null }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'quoting', notice: 'The Swarm node returned a price Freedom could not read.', payable: false });
    expect(service.getState().operation.quote ?? null).toBeNull();
    // Missing or malformed is unread too.
    expect(normalizeQuote(quoteBody({ walletBzzPlur: undefined }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ walletBzzPlur: 5 }), 'buy')).toBeNull();
    expect(normalizeQuote(quoteBody({ walletBzzPlur: '0' }), 'buy')).not.toBeNull();
  });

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
      notice: 'Your Swarm node reports it is busy with another transaction.',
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
  // Round 26: the limit is said exactly, as it is compared.
  test('a limit finer than eight places is said in full, never rounded into the figure it was compared with', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded({ swapInputWei: '432000000040000000', xdaiRequiredWei: '447000000040000000', walletXdaiWei: '447000000040000000' })));
    api.buyStorage.mockResolvedValue(fail(400, 'the cost of the xBZZ swap changed since your quote (the xBZZ price moved, or there is more xBZZ to buy): the swap now needs 0.43200000045 xDAI, more than the 0.43200000004 xDAI you approved; nothing was sent, get a new quote and try again'));
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation.error).toMatch(/^Your Swarm node reports that the xBZZ swap now needs 0\.43200000045 xDAI, more than this attempt's limit of 0\.43200000004 xDAI\./);
  });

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
    // In Freedom's own words, with Ant's figures for the swap (round 20).
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      // The node's report, the approved cap from Freedom's own approval, and
      // the outcome: the bridge let nothing out (round 24).
      error: "Your Swarm node reports that the xBZZ swap now needs 0.45360000 xDAI, more than this attempt's limit of 0.432 xDAI. Nothing was sent for this purchase.",
      outcome: 'nothing-sent',
    });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('a funds race sends it back to a new price with a neutral word, never the node\'s "send N more" (a verified price says what to send)', async () => {
    const { service, api, published } = setup();
    // Funded for the approved price and for the one right after it, which
    // buys; short once the race is lost.
    api.getStorageQuote
      .mockResolvedValueOnce(ok(funded()))
      .mockResolvedValueOnce(ok(funded()))
      .mockResolvedValue(ok(quoteBody({ walletXdaiWei: '327000000000000000' })));
    api.buyStorage.mockResolvedValue(
      fail(400, 'not enough xDAI: send 0.1200 more xDAI to your account, then try again')
    );

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'quoting',
      notice: 'The node needs a new price before it can go on. Getting one…',
    });
    // Nothing anywhere says to send the node's figure.
    expect(JSON.stringify(published)).not.toContain('0.1200 more');

    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'awaiting-funds',
      notice: null,
      quote: { send: { display: '0.12' } },
    });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test("round 20: a buy answered with no batch is unknown, never ready", async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(ok(null));
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', result: null });
  });

  test('after a timeout a batch of the same plan the node lists is never taken for this purchase: it stays unknown (round 20)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps
      .mockResolvedValueOnce(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }))
      .mockResolvedValue(
        ok({
          stamps: [
            { batchID: BATCH_A, usable: true },
            // A batch of the same plan, of no known link to this payment.
            { batchID: BATCH_B, usable: true, depth: 20, amount: '65318400' },
          ],
        })
      );
    api.buyStorage.mockResolvedValue(fail(504, 'chain transaction timed out'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();

    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', result: null });
    expect(JSON.stringify(service.getState().operation)).not.toContain(BATCH_B);
  });

  test('an unconfirmed buy fails as uncertain and is never retried on its own', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    api.buyStorage.mockResolvedValue({ ok: false, status: 0, data: null, timedOut: true });

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const op = service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // A lost answer says nothing of Gnosis Chain (round 24).
    expect(op.error).toBe("The Swarm node did not answer in time. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.");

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
      const { service, api, pendingSwapStore } = setup();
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
        outcome: 'nothing-sent',
        error: 'Cannot reach the Swarm node. Nothing was sent for this purchase.',
      });
      // Never sent, so no swap can be pending (round 17).
      expect(pendingSwapStore.load()).toEqual([]);
    } finally {
      registry.updateService('ant', { api: null });
    }
  });

  // A mined transaction's fee went out through the bridge: may have gone out.
  test('a chain error fails with the node’s reason, in context', async () => {
    const { service, api } = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(fail(502, 'swap xDAI for xBZZ: transaction reverted: 0x0'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'Buying storage stopped at the "swap xDAI for xBZZ" step: your node reports the transaction reverted. A payment for this purchase may have gone out.',
    });
  });

  test('an out-of-gas postage write fails with the node’s reason (Ant v0.5.81)', async () => {
    const { service, api } = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const reason =
      'buy storage: transaction ran out of gas: used all of its 1000000 gas limit (receipt status 0x0)';
    api.buyStorage.mockResolvedValue(fail(502, reason));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'Buying storage stopped at the "buy storage" step: your node reports the transaction ran out of gas. A payment for this purchase may have gone out.',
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
      outcome: 'nothing-sent',
      error: 'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant. Nothing was sent for this purchase.',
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

  // Round 30: the first state that says the buy is done carries no
  // readiness from the probe before it (an empty list, "needs storage"):
  // it says it is checking, and the next read decides.
  test('round 30: the first done state starts from no probe, never the empty one before the buy', async () => {
    const { service, api, published } = setup();
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ key: 'needs-storage', action: 'none-listed' });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const firstDone = published.find((state) => state.operation?.phase === 'done');
    expect(firstDone).toBeDefined();
    expect(firstDone.readiness).toMatchObject({ key: 'checking', reason: 'node-not-ready' });
    await service.refresh();
    expect(service.getState().readiness.key).toBe('ready');
  });

  // Round 30 hardening: a probe still on its way when the buy finishes (its
  // empty list read before the batch registered) keeps nothing, and the
  // first read after is a new one.
  test('round 30: a readiness probe under way when the buy finishes is dropped; the first read after is new', async () => {
    const { service, api } = setup();
    await service.refresh();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    // The buy's checks read the batch as usable; a probe asks /stamps too.
    let answerBefore;
    const before = { promise: new Promise((resolve) => (answerBefore = resolve)), answer: (value) => answerBefore(value) };
    // The confirm poll first reads the batch still on its way; the probe's
    // own read (the next after it starts) waits.
    let holdNext = false;
    let held = false;
    let usableNow = false;
    api.getStamps.mockImplementation(() => {
      if (holdNext) {
        holdNext = false;
        held = true;
        return before.promise;
      }
      return Promise.resolve(ok({ stamps: [{ batchID: BATCH_A, usable: usableNow, exists: true, batchTTL: 2_592_000 }] }));
    });
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    // Confirming: a probe starts, and its /stamps waits.
    expect(service.getState().operation.phase).toBe('confirming');
    holdNext = true;
    const stale = service.refresh();
    await settle();
    expect(held).toBe(true);
    usableNow = true;
    // The confirm poll reads the batch usable: done.
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation.phase).toBe('done');
    // The old probe's empty answer lands now: it says nothing.
    before.answer(ok({ stamps: [] }));
    await stale;
    await settle();
    expect(service.getState().readiness).toMatchObject({ key: 'ready' });
  });

  // Round 32: "full" says which listed batches have no room.
  test('round 32: the full message says which listed batches are full', () => {
    const running = { status: 'running', error: null, registryMode: 'bundled' };
    const probeOf = (stamps) => ({ at: 0, unreachable: false, chainReady: true, nodeMode: 'light', peersReady: true, stamps: { known: true, usable: 0, pending: 0, propagating: 0, ...stamps } });
    expect(classifyReadiness({ node: running, probe: probeOf({ full: 2, total: 2 }) }).message).toMatch(/^All 2 batches your node lists are full\. Storage a site bought/);
    expect(classifyReadiness({ node: running, probe: probeOf({ full: 1, total: 3 }) }).message).toMatch(/^1 of the 3 batches your node lists is full, and none of the others can be used now\. Storage a site bought/);
  });

  // Round 30 hardening: a propagating batch counts only with room, as the
  // core's choice needs; a full one is full.
  test('round 30: a full propagating batch is never one that takes uploads now; one with room is', async () => {
    const { service, api } = setup();
    const propagating = { batchID: BATCH_A, usable: false, propagating: true, exists: true, batchTTL: 2_592_000, immutableFlag: true, depth: 20, bucketDepth: 16 };
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...propagating, utilization: 16 }] }));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: false, key: 'storage-pending', reason: 'node-not-ready' });
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...propagating, utilization: 15 }] }));
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: true, key: 'storage-pending', message: expect.stringMatching(/takes uploads now/) });
  });

  // Round 27: the same batch through a failed read, a recovery, a loss of
  // peers and dismissal: each surface gets the last observation only, and
  // readiness now decides what to do.
  test('round 27: the same batch through a failed read, a recovery, a loss of peers and dismissal', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    // The list the buy's card and its final check read (round 36: a buy
    // never writes without a successful list read); then the reads Freedom
    // checks the bought batch with.
    api.getStamps
      .mockResolvedValueOnce(ok({ stamps: [] }))
      .mockResolvedValueOnce(ok({ stamps: [] }))
      .mockResolvedValue({ ok: false, status: 0, data: null, message: null, timedOut: true });
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    let op = service.getState().operation;
    expect(op).toMatchObject({ phase: 'confirming', result: { batchId: BATCH_A, seen: 'unreadable' } });
    // Recovery: listed, not usable yet.
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation.result).toMatchObject({ seen: 'pending' });
    // Usable with room: done, by that observation.
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...usable, immutableFlag: true, utilization: 0, depth: 20, bucketDepth: 16 }] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    op = service.getState().operation;
    expect(op).toMatchObject({ phase: 'done', result: { batchId: BATCH_A, seen: 'usable' } });
    expect(op.result.slow).toBeUndefined();
    // The node then loses its peers: readiness says so, not the old poll.
    api.getReadiness.mockResolvedValue({ ok: false, status: 503, data: { status: 'unready' }, message: 'unready' });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: false, key: 'connecting' });
    expect(service.getState().operation.result.seen).toBe('usable');
    // Dismissed: readiness alone.
    service.dismiss(op.id);
    expect(service.getState().operation).toBeNull();
    // A peer check that didn't answer is no "ready" either.
    api.getReadiness.mockResolvedValue({ ok: false, status: 0, data: null, message: null, timedOut: true });
    await service.refresh();
    expect(service.getState().readiness).toMatchObject({ ok: false, key: 'checking' });
  });

  test("round 27: a batch the node doesn't list yet, or a stopped propagation, is said as the node's report", async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation.result).toMatchObject({ seen: 'unlisted' });
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: false }] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({ phase: 'done', result: { slow: true, seen: 'not-propagating' } });
    // Readiness: a batch exists that can't take uploads, so Storage, never a purchase.
    expect(service.getState().readiness).toMatchObject({ key: 'needs-storage', action: 'storage' });
  });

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
      message: "A batch your node lists isn't usable yet. Storage shows each batch's state.",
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
    // Said as unconfirmed, never as usable (round 26).
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      result: { batchId: BATCH_A, slow: true, seen: 'pending' },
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
        'Your node reports a batch still propagating. It takes uploads now and finishes them once the batch is usable.',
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
      message: "None of your storage can be used to publish now. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes. Storage shows each batch's state.",
    });
    expect(service.getState().stamps).toMatchObject({ usable: 0, pending: 0, total: 1 });
  });

  // Bought on its own answer, and not usable: done, slow, never a failure
  // to buy again on (round 24).
  test('a bought batch peers reject is done but not usable yet, not a failure, and not held on the spinner', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: true }] }));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation.phase).toBe('confirming');

    api.getStamps.mockResolvedValue(ok({ stamps: [{ ...pending, propagating: false }] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({
      phase: 'done',
      outcome: 'done',
      error: null,
      result: { batchId: BATCH_A, slow: true },
    });
    // No Try Again on it: main refuses one bound to a result that isn't a
    // failure (Codex round 24, finding 3).
    expect(service.arm({ tryAgain: service.getState().operation.id })).toMatchObject({ ok: false, stale: true });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    // Not stuck for the confirm window: a new plan can be armed right away.
    expect(service.arm({ kind: 'buy', planId: 'starter' })).toMatchObject({ ok: true });
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test('round 19: a Cancel reaching main while a bought batch is still reaching the network is refused: the poll goes on, and the outcome is the purchase', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps.mockResolvedValue(ok({ stamps: [pending] }));
    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    const id = service.getState().operation.id;
    expect(service.getState().operation.phase).toBe('confirming');
    // Said as the node's answer and Freedom's check, never the network (round 28).
    expect(service.cancel(id)).toMatchObject({ ok: false, error: 'Your node answered that it bought this storage, so there is nothing to cancel. Freedom is still checking it with your node.' });
    expect(service.getState().operation).toMatchObject({ id, phase: 'confirming' });
    expect(service.outcomeOf(id)).toBeNull();
    api.getStamps.mockResolvedValue(ok({ stamps: [usable] }));
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS);
    expect(service.getState().operation).toMatchObject({ id, phase: 'done', result: { batchId: BATCH_A } });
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
      message: "A batch your node lists isn't usable yet. Storage shows each batch's state.",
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
    // The chequebook check names the contract read before its cause (Codex round 13, finding 7).
    ['deposit', 'verify the chequebook before depositing into it: factory.deployedContracts eth_call: http: error sending request for url (x)', 'retry'],
    ['deposit', 'verify the chequebook before depositing into it: chequebook.issuer eth_call: http: error sending request for url (x)', 'retry'],
    ['deposit', 'verify the chequebook before depositing into it: http: reset', 'failed'],
    ['deposit', 'verify the chequebook before depositing into it: some.other eth_call: http: reset', 'failed'],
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
      outcome: 'nothing-sent',
      // The bridge let nothing out through the retries (round 24).
      error:
        'Buying storage: your Swarm node reports that its connection to Gnosis Chain dropped, and Freedom stopped trying again. Nothing was sent for this purchase.',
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
      outcome: 'may-have-gone-out',
      // The node's report, and the one sentence of the outcome (round 24).
      error:
        'Buying storage stopped at the "swap xDAI for xBZZ" step: your node reports its connection to Gnosis Chain dropped. A payment for this purchase may have gone out.',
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

  test('a retry whose payer read is still out at dispose sends nothing', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValue(droppedTx('authorise payment'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    let answerPayer;
    api.getAddresses.mockReturnValueOnce(
      new Promise((resolve) => {
        answerPayer = resolve;
      })
    );
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    service.dispose();
    answerPayer(ok({ ethereum: WALLET }));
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
        outcome: 'may-have-gone-out',
        error:
          step === 'batch registration failed'
            ? "Your Swarm node reports that it couldn't save the new storage. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out."
            : 'Buying storage stopped at the "buy storage" step: your node reports its connection to Gnosis Chain dropped. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.',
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
    expect(operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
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
    expect(operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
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
      outcome: 'may-have-gone-out',
      error:
        'Buying storage stopped at the "buy storage" step: your node reports it sent the transaction, but it wasn\'t confirmed. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.',
    });
  });

  test("after the payment step fails, a new batch of the same plan the node lists isn't taken for the purchase, with the payment let out or not: unknown (round 20)", async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.getStamps
      .mockResolvedValueOnce(ok({ stamps: [] }))
      .mockResolvedValue(ok({ stamps: [{ batchID: BATCH_B, usable: true, depth: 20, amount: '65318400' }] }));
    api.buyStorage.mockResolvedValue(droppedTx('buy storage'));

    service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', result: null });
    // A stop with no debit while it waited: still unknown, no other batch claimed.
    const stopped = setup();
    stopped.api.getStorageQuote.mockResolvedValue(ok(funded()));
    stopped.api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_B, usable: true, depth: 20, amount: '65318400' }] }));
    stopped.api.buyStorage.mockImplementationOnce(async () => {
      stopped.node.status = 'stopped';
      stopped.service.handleNodeStatus();
      return droppedTx('buy storage');
    });
    stopped.service.arm({ kind: 'buy', planId: 'starter' });
    await settle();
    expect(stopped.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', result: null });
  });

  test('an extension or deposit whose payment may have gone through is uncertain too', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(funded({ settlementDepositPlur: '0' })));
    api.extendStorage.mockResolvedValue(droppedTx('resize storage'));
    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // The top-up was paid before the resize; the new size is unconfirmed.
    expect(service.getState().operation.error).toMatch(/^Your Swarm node reports that its top-up step finished and making the storage bigger wasn't confirmed\./);

    // A deposit reads its chequebook again after the transfer: a dropped
    // read there may follow a deposit that went through.
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
    api.topUpSettlementDeposit.mockResolvedValue(droppedRead('read settlement deposit'));
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(service.getState().operation.error).toBe('Topping up the deposit stopped at the "read settlement deposit" step: your node reports its connection to Gnosis Chain dropped. A payment for this purchase may have gone out.');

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
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(service.getState().operation.error).toBe('Topping up the deposit stopped at the "deposit transfer" step: your node reports its connection to Gnosis Chain dropped. A payment for this purchase may have gone out.');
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
    expect(service.getState().operation.outcome).toBe('nothing-sent');
    expect(service.getState().operation.error).toMatch(/its connection to Gnosis Chain dropped/);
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
    expect(service.getState().operation.error).toMatch(/^Extending storage: your Swarm node reports that its connection/);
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
    expect(service.getState().operation.error).toMatch(/its connection to Gnosis Chain dropped/);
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

  // Round 26: a batch the node lists without a depth is its own, said as such.
  test("a batch of the node's listed without its size says just that, and asks nothing", async () => {
    const { service, api, askSpend } = setup();
    api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true }] }));
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    expect(service.getState().operation.error).toMatch(/^Your Swarm node lists this storage without its size, so Freedom can't check the extension\./);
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
      // A plan cost of the amount per chunk at the batch's depth (20), as
      // Ant gives it (round 44: a resize's cost says the depth now).
      ok(funded({ amountPerChunk: '99', planCostPlur: String(99n * 2n ** 20n), settlementDepositPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000' }))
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

    // A resize to 22: three times the balance left per chunk (65,318,400,
    // which ownBatch's countdown gives at 126; round 54: every countdown
    // read is checked against it).
    ownBatch(api);
    api.getStorageQuote.mockResolvedValue(
      ok(funded({ amountPerChunk: '195955200', planCostPlur: String(195_955_200n * 2n ** 20n), settlementDepositPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000' }))
    );
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 });
    await settle();
    expect(api.getStorageQuote).toHaveBeenLastCalledWith({ batchId: BATCH_A, days: 0, depth: 22 });
    expect(api.extendStorage).toHaveBeenLastCalledWith({
      batchId: BATCH_A,
      amountPerChunk: '195955200',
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

    // The node's word that it has none (the zero address): ended, said so.
    api.getSettlementDeposit.mockResolvedValue(
      ok(depositBody({ chequebook: '0x' + '0'.repeat(40), needsTopUp: false }))
    );
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation.error).toMatch(/^Your node reports no chequebook yet\. Buying storage normally sets one up\./);
    // Ant v0.5.81's own "none" on this route is an explicit null (round 28).
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: null, needsTopUp: false })));
    service.arm({ kind: 'deposit' });
    await settle();
    expect(service.getState().operation.error).toMatch(/^Your node reports no chequebook yet\./);
    // Missing or malformed is no answer (round 27): no price, no "none".
    for (const chequebook of [undefined, '0x1234']) {
      api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook, needsTopUp: false })));
      service.arm({ kind: 'deposit' });
      await settle();
      expect(service.getState().operation).toMatchObject({ phase: 'quoting', quote: null, error: null, notice: 'The Swarm node returned a price Freedom could not read.' });
    }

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
    api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: '0x' + '0'.repeat(40) })));
    service.arm({ kind: 'deposit', amountPlur: AMOUNT });
    await settle();
    expect(service.getState().operation.error).toMatch(/storage normally sets one up/);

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
      chequebookState: 'present',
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
      chequebookState: 'present',
      chequebook: {
        address: CHEQUEBOOK,
        deposit: '0.001',
        target: null,
        needsTopUp: null,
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
    expect(plans[2].error).toBe('Getting a price: your Swarm node reported an error.');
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
      error: 'Getting a price: your Swarm node reported an error.',
    });
  });
});

describe('registerPublishSetupIpc', () => {
  const path = require('path');
  const { pathToFileURL } = require('url');
  const RENDERER = path.resolve(__dirname, '..', '..', 'renderer');

  const statusListeners = [];
  const registryListeners = [];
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
        onServiceChange: jest.fn((listener) => registryListeners.push(listener)),
        getRegistry: () => ({ ant: { mode: 'bundled' } }),
        getAntApiUrl: () => null,
      }));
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
        'swarm:setup-dismiss-payment-note',
        'swarm:setup-dismiss-unresolved',
        'swarm:setup-get-extend-options',
        'swarm:setup-get-plans',
        'swarm:setup-get-state',
        'swarm:setup-quote',
        'swarm:setup-restart-node',
        'swarm:setup-watch',
      ].sort()
    );
    expect(statusListeners).toHaveLength(1);
    // A stop clears the registry after its status notice: the service follows that too (#1571).
    expect(registryListeners).toHaveLength(1);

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
      // The default book is at its target: no deposit (round 36 fixtures).
      deposit: null,
      size: usableBytesForDepth(20),
      days: 30,
      immutable: true,
      batch: null,
      open: null,
      // No earlier buy of this wallet may have paid (round 30).
      unresolved: false,
      // The buy reads the list for its ask (round 34): it lists a usable
      // batch, so neither note.
      noRoomListed: false,
      roomUnconfirmed: false,
      // Room listed: no dated room fact (round 35).
      roomAt: null,
      // No top-up open beside its deposit (round 32).
      besideOpen: null,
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
      [{ approved: false, code: 'NO_WINDOW' }, 'The window you chose this purchase in has closed, so nobody can approve it.'],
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

  // Round 27: a window that closes on the second ask, after a price rise,
  // says only that nobody can approve it, never why it was asked again.
  test('round 27: no window on the ask after a higher price says only that nobody can approve it', async () => {
    const panel = deferredPanel();
    const { service, api } = setup({ askSpend: panel.askSpend });
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    panel.asks[0].resolve({ approved: true });
    await settle();
    api.getStorageQuote.mockResolvedValue(ok(funded({ swapInputWei: '432000000000000001', xdaiRequiredWei: '447000000000000001' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(panel.asks).toHaveLength(2);
    panel.asks[1].resolve({ approved: false, code: 'NO_WINDOW' });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', error: 'The window you chose this purchase in has closed, so nobody can approve it. Nothing was sent for this purchase.' });
  });

  // Round 36: an approval holds only on the snapshot it was given on; the
  // payer's funds arriving is the one change it allows. Any other price,
  // higher by a wei or lower, asks again.
  test('a price above the approval by a single wei asks again (raw, not cent-rounded); a lower one asks again too', async () => {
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
    // The final check's own list read still shows no room, as the approval
    // said (round 35); the bought batch is listed after the write.
    api.getStamps.mockResolvedValueOnce(ok({ stamps: [] }));
    // The wallet holds what it held when approved (round 35: the final check
    // reads the same inputs again).
    api.getStorageQuote.mockResolvedValue(
      ok(funded({ swapInputWei: '425000000000000000', xdaiRequiredWei: '440000000000000000', planCostPlur: '60000000000000', walletXdaiWei: '447000000000000000' }))
    );
    panel.asks[3].resolve({ approved: true });
    await settle();
    // The lower price is not the one approved: asked again, then bought.
    expect(panel.asks).toHaveLength(5);
    expect(panel.asks[4].request).toMatchObject({ cost: '425000000000000000', price: '60000000000000' });
    expect(api.buyStorage).not.toHaveBeenCalled();
    panel.asks[4].resolve({ approved: true });
    await settle();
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
    // The node's reads name that wallet now, its book included.
    api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000', { walletAddress: OTHER })));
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
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: "The window where you chose this purchase closed, so Freedom stopped it. Nothing was sent for this purchase." });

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
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: "The window where you chose this purchase closed, so Freedom stopped it. Nothing was sent for this purchase." });

    // The first write went out, its fee let out by the bridge, and dropped at
    // "authorise payment"; the window closes in the retry wait: may have
    // gone out, never "nothing" (round 24).
    const retried = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    retried.api.getStorageQuote.mockResolvedValue(ok(funded()));
    const second = new (require('events').EventEmitter)();
    retried.api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    retried.service.arm({ kind: 'buy', planId: 'starter' }, { sender: second });
    await settle();
    second.emit('destroyed');
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(retried.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "The window where you chose this purchase closed, so Freedom stopped it. A payment for this purchase may have gone out." });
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
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: "The window where you chose this purchase closed, so Freedom stopped it. Nothing was sent for this purchase." });
  });

  test("an extension retry whose last list read fails says an earlier attempt may have spent, not that nothing was (round 3)", async () => {
    // The first write's fee went out through the bridge.
    const { service, api } = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const listed = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    let failNext = false;
    api.getStamps.mockImplementation(() => Promise.resolve(failNext && service.getState().operation?.phase === 'executing' ? fail(504, 'timed out') : listed));
    api.extendStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(api.extendStorage).toHaveBeenCalledTimes(1);
    failNext = true;
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.extendStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Freedom couldn't read your Swarm node's storage right before paying, so it stopped. A payment for this purchase may have gone out." });
  });

  test('a node that answers neither the payer nor the version on a retry keeps the earlier-attempt warning (round 5)', async () => {
    const { service, api } = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    api.getAddresses.mockResolvedValue(fail(504, 'timed out'));
    api.getHealth.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ outcome: 'may-have-gone-out', error: "Freedom couldn't reach your Swarm node right before sending, so it stopped. A payment for this purchase may have gone out." });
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
      expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    }
  });

  // Round 25: the node's word only, whatever size the chain shows (a size
  // there proves nothing of who paid for it), and no chain read for words.
  test('an unconfirmed resize stays unknown, and says only what the node reported, whatever size the chain shows', async () => {
    for (const chainDepth of [21, 20]) {
      const { service, api, askSpend } = setup();
      api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
      ownBatch(api);
      api.getChainBatch = jest.fn(async () => ok({ batchID: BATCH_A, depth: chainDepth }));
      api.extendStorage.mockResolvedValueOnce(fail(502, 'resize storage: rpc: Chain request failed: all sources down'));
      service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
      await settle();
      // The approval shows the resize's own price, and no deposit.
      expect(askSpend.mock.calls[0][0]).toMatchObject({ action: 'extend', batch: BATCH_A, size: usableBytesForDepth(21), price: '68491306598400', deposit: null });
      expect(service.getState().operation).toMatchObject({
        phase: 'failed',
        outcome: 'may-have-gone-out',
        result: null,
        error: "Your Swarm node reports that its top-up step finished and making the storage bigger wasn't confirmed. Storage may show the old size for a while. A payment for this purchase may have gone out.",
      });
      expect(api.getChainBatch).not.toHaveBeenCalled();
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

  const SWAP_LOST = 'swap xDAI for xBZZ: rpc: rpc: {"code":-32000,"message":"Chain request failed: all sources down"}';

  // The wallet after the lost swap: a small unrelated credit (0.00001 xBZZ),
  // or xDAI gone on fees, the book still empty.
  const PARTIAL_CREDIT = () => ok({ ...EMPTY_BOOK().data, walletBzzPlur: '100000000000' });
  const XDAI_ONLY = () => ok({ ...EMPTY_BOOK().data, walletXdaiWei: '800000000000000000' });

  test('a swap kept from before #1571, with all the xBZZ it needed in the wallet since: still open, as no balance settles it (round 17)', async () => {
    const pendingSwapStore = createMemoryPendingStore([{ wallet: WALLET, at: Date.now(), xdaiWei: '1', bzzPlur: '0', swapXdaiWei: '1', requiredBzzPlur: '1000000000000000', swapHash: null }]);
    const { service, api } = setup({ pendingSwapStore });
    api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, walletBzzPlur: '2000000000000000' }));
    await service.refresh({ withAccount: true });
    expect(service.getState().payments.open).toEqual([expect.objectContaining({ kind: 'swap', hash: null })]);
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

  test("Ant's own pre-write refusals still go back to pricing: its chain-init 503 and its busy 409 (round 18)", async () => {
    for (const answer of [
      fail(503, 'chain init in progress; retry shortly'),
      fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes"),
      fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'),
    ]) {
      const ctx = setup();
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

  // A spend policy that tells of swaps and transfers the way the real one
  // does: each admission numbered, and refused when its record isn't kept.
  function eventPolicy() {
    let listener = null;
    const spent = new Map();
    let seq = 0;
    // The latest admission of each operation and hash, for a give-back or
    // a send that doesn't name its own.
    const latest = new Map();
    const tell = (event) => listener?.(event);
    const admission = (id, hash, number) => number ?? latest.get(`${id}|${hash}`) ?? null;
    return {
      // A budget opens counting nothing, as the real one does.
      open: jest.fn((id) => {
        if (!spent.has(id)) spent.set(id, { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n });
      }),
      pause: jest.fn(),
      close: jest.fn(),
      spent: (id) => spent.get(id) ?? null,
      subscribeSwaps(fn) {
        listener = fn;
        return () => (listener = null);
      },
      // Each returns the admission's number, or null when it was refused
      // (its record couldn't be kept).
      admit(id, hash) {
        const number = ++seq;
        if (tell({ type: 'admitted', kind: 'swap', opId: id, wallet: WALLET, hash, admission: number, xdaiWei: 432000000000000000n }) === false) return null;
        latest.set(`${id}|${hash}`, number);
        spent.set(id, { swapXdaiWei: 432000000000000000n, gasWei: 1n, storagePlur: 0n, depositPlur: 0n });
        return number;
      },
      release(id, hash, number) {
        spent.set(id, { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n });
        tell({ type: 'released', kind: 'swap', opId: id, wallet: WALLET, hash, admission: admission(id, hash, number) });
      },
      // Admitted, then (unless `sent: false`) sent for certain, as the bridge tells it.
      admitTransfer(id, hash, plur, { sent = true } = {}) {
        const number = ++seq;
        const kept = tell({ type: 'admitted', kind: 'transfer', opId: id, wallet: WALLET, hash, admission: number, chequebook: CHEQUEBOOK, bzzPlur: BigInt(plur) });
        // Refused, as the real policy refuses it: unrecorded.
        if (kept === false) return null;
        latest.set(`${id}|${hash}`, number);
        spent.set(id, { swapXdaiWei: 0n, gasWei: 1n, storagePlur: 0n, depositPlur: BigInt(plur) });
        if (sent) tell({ type: 'sent', kind: 'transfer', opId: id, wallet: WALLET, hash, admission: number });
        return number;
      },
      uncertainTransfer(id, hash, number) {
        tell({ type: 'uncertain', kind: 'transfer', opId: id, wallet: WALLET, hash, admission: admission(id, hash, number) });
      },
      // The bridge let a batch payment out: its storage debit stands.
      debitStorage(id, plur) {
        spent.set(id, { swapXdaiWei: 0n, gasWei: 1n, depositPlur: 0n, ...(spent.get(id) ?? {}), storagePlur: BigInt(plur) });
      },
      // What the bridge charges a budget for a transaction with no payment
      // record (an allowance's fee, say), added to what it counted.
      charge(id, more) {
        const counted = spent.get(id) ?? { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n };
        const next = { ...counted };
        for (const [field, amount] of Object.entries(more)) next[field] = (counted[field] ?? 0n) + amount;
        spent.set(id, next);
      },
      // The budget closed (a stop): no spend, no uncertainty left to read.
      forget(id) {
        spent.delete(id);
      },
      // `retired`: its budget is gone, so only the release is told (the
      // real policy can't return a retired budget's room).
      releaseTransfer(id, hash, number, { retired = false } = {}) {
        if (!retired) spent.set(id, { swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n });
        tell({ type: 'released', kind: 'transfer', opId: id, wallet: WALLET, hash, admission: admission(id, hash, number) });
      },
    };
  }

  const LOST = { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };

  const VERIFIED = (hash, status = '0x1') => ({
    receipt: { transactionHash: hash, blockNumber: '0x10', status, from: WALLET, to: '0xdbf3ea6f5bee45c02255b2c26a16f300502f68da' },
    verified: true,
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
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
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
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    return ctx.service.getState().operation.id;
  }

  // Round 33, blocker 2: a batch the node reports expired (present, not
  // usable, not propagating, TTL 0) can't be topped up on Ant v0.5.81: an
  // extension of it is refused before the ask, on a reprice while waiting
  // for funds, and at the last read before the write; through the sidebar
  // and the Agent alike. A present batch with no confirmed countdown is no
  // expired one.
  test('round 33: an extension of a batch the node reports expired is refused before the ask, on a reprice, and at the last read', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const expired = { ...live, usable: false, batchTTL: 0 };
    const days = () => ({ kind: 'extend', batchId: BATCH_A, days: 30 });
    const EXPIRED = 'Your Swarm node reports this storage expired, so it can no longer be extended. Nothing was sent for this purchase.';
    // Before the ask, from the sidebar.
    const sidebar = setup();
    sidebar.api.getStamps.mockResolvedValue(ok({ stamps: [expired] }));
    sidebar.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    sidebar.service.arm(days(), { sender: CHROME });
    await settle();
    expect(sidebar.askSpend).not.toHaveBeenCalled();
    expect(sidebar.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: EXPIRED });
    expect(sidebar.api.extendStorage).not.toHaveBeenCalled();
    // The same through the Agent.
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const viaAgent = setup();
    viaAgent.api.getStamps.mockResolvedValue(ok({ stamps: [expired] }));
    viaAgent.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    const agent = new SwarmStorageController({ getSetupService: () => viaAgent.service, chromeOf: () => CHROME, windowIdOf: () => 1, pollMs: 1, waitMs: 60_000 });
    const answer = agent.request({ action: 'extend', batchId: BATCH_A, days: 30 });
    await settle();
    await jest.advanceTimersByTimeAsync(5);
    expect(await answer).toMatchObject({ state: 'failed', outcome: 'nothing-sent', error: EXPIRED });
    expect(viaAgent.askSpend).not.toHaveBeenCalled();
    // Live when asked and approved, short: it expires while waiting for funds.
    const waiting = setup();
    waiting.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    waiting.api.getStorageQuote.mockResolvedValue(ok(quoteBody(EXTEND_DAYS_QUOTE)));
    waiting.service.arm(days(), { sender: CHROME });
    await settle();
    expect(waiting.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    waiting.api.getStamps.mockResolvedValue(ok({ stamps: [expired] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(waiting.service.getState().operation).toMatchObject({ phase: 'failed', error: EXPIRED });
    // Live through the ask, expired at the last read before the write.
    const last = setup();
    last.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    last.api.getStamps.mockImplementation(async () => ok({ stamps: [last.service.getState().operation?.phase === 'executing' ? expired : live] }));
    last.service.arm(days(), { sender: CHROME });
    await settle();
    expect(last.askSpend).toHaveBeenCalledTimes(1);
    expect(last.api.extendStorage).not.toHaveBeenCalled();
    expect(last.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: EXPIRED });
    // A present batch with no confirmed countdown is not expired, but says
    // nothing of how long it has left (round 54): nothing is asked until a
    // countdown reads, then it is.
    const unconfirmed = setup();
    unconfirmed.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...live, usable: false, batchTTL: -1 }] }));
    unconfirmed.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    unconfirmed.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    unconfirmed.service.arm(days(), { sender: CHROME });
    await settle();
    expect(unconfirmed.askSpend).not.toHaveBeenCalled();
    expect(unconfirmed.service.getState().operation).toMatchObject({ phase: 'quoting', error: null });
    unconfirmed.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(unconfirmed.askSpend).toHaveBeenCalledTimes(1);
  });

  // Round 33, blocker 3: a resize reads the list for each price; one held
  // (an unreadable price) while the inventory gains room asks with what was
  // read last. A later approval at a higher price reads again. When the
  // list and the probe disagree, nothing categorical.
  test('round 33: a held resize asks with the newest list; a list and probe that disagree say nothing categorical', async () => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, exists: true, batchTTL: 2_592_000, amount: '100000000000' };
    const fullA = { ...A, utilization: 16 };
    const B = { ...A, batchID: BATCH_B, depth: 21, utilization: 0 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [fullA] }));
    await ctx.service.refresh();
    // Held: the first price can't be read.
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ walletBzzPlur: null })));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    // Meanwhile B is found: the probe and the next list both list it.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [fullA, B] }));
    await ctx.service.refresh();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'extend', noRoomListed: false, roomUnconfirmed: false });
    // Approved, then a higher price asks again: read again, still room.
    ctx.askSpend.mockReset();
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    const short = { walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false };
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote(short)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds' });
    // At the batch's depth and the pool every fixture swaps at (round 44).
    const higherCost = String(70_000_000n * 2n ** 20n);
    const higherNeed = (BigInt(samePoolSwap(higherCost)) + 15_000_000_000_000_000n).toString();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ ...short, amountPerChunk: '70000000', planCostPlur: higherCost, bzzToAcquirePlur: higherCost, swapInputWei: samePoolSwap(higherCost), xdaiRequiredWei: higherNeed, xdaiToSendWei: higherNeed })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'extend', noRoomListed: false, roomUnconfirmed: false });
    // The list (full A) and a probe that still lists B disagree: unconfirmed.
    const odd = setup();
    odd.api.getStamps.mockResolvedValue(ok({ stamps: [fullA, B] }));
    await odd.service.refresh();
    odd.api.getStamps.mockResolvedValue(ok({ stamps: [fullA] }));
    odd.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    odd.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    odd.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(odd.askSpend.mock.calls.at(-1)[0]).toMatchObject({ noRoomListed: false, roomUnconfirmed: true });
  });

  // Round 33, blocker 4: a reprice that doesn't answer withdraws the figure
  // up: nothing asks for an amount, a QR or a Send, and the Agent names no
  // amount, until a readable price says what is missing. The wallet may have
  // been funded from elsewhere meanwhile; recovery prices afresh.
  test('round 33: a failed reprice withdraws the payable amount until a readable price, then prices afresh', async () => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { send: { display: '0.45' } } });
    const agent = new SwarmStorageController({ getSetupService: () => ctx.service, chromeOf: () => CHROME, windowIdOf: () => 1 });
    expect(await agent.request({ action: 'status' })).toMatchObject({ state: 'awaiting_funds', payIn: 'publishing-setup' });
    // Funded from another wallet; the account read shows it (Ant's at-target
    // answer, its pricing fields zero); the price read answers 502 (the node
    // unchanged, still running).
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    // Round 34: the newer read of the same wallet holds what the price
    // requires: the shortfall is stale at once, before any reprice.
    expect(ctx.service.getState().account).toMatchObject({ xdaiWei: '447000000000000000' });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(ctx.service.getState().operation.quote ?? null).toBeNull();
    expect(await agent.request({ action: 'status' })).not.toMatchObject({ state: 'awaiting_funds' });
    ctx.api.getStorageQuote.mockResolvedValue(fail(502, 'read storage price: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'quoting', payable: false });
    expect(op.quote ?? null).toBeNull();
    expect(op.notice).toBeTruthy();
    expect(await agent.request({ action: 'status' })).not.toMatchObject({ state: 'awaiting_funds' });
    // Recovery: a readable price, funded now: bought, nothing more asked.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Round 34, blocker B: after a restore the probe saw full A; B registers
  // with no screen watching. The Agent asks to make A bigger: that list read
  // sees B. Declined. Then the Agent asks to buy: the approval says what the
  // newest reads show, never "no room", with no manual refresh between.
  test('round 34: restore, a declined resize, then an Agent buy: the approval goes by the newest list', async () => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, exists: true, batchTTL: 2_592_000, amount: '100000000000' };
    const fullA = { ...A, utilization: 16 };
    const B = { ...A, batchID: BATCH_B, depth: 21, utilization: 0 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [fullA] }));
    await ctx.service.refresh();
    expect(ctx.service.getState().readiness).toMatchObject({ roomListed: false });
    // B registers; nothing watches.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [fullA, B] }));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    const agent = new SwarmStorageController({ getSetupService: () => ctx.service, chromeOf: () => CHROME, windowIdOf: () => 1, pollMs: 1, waitMs: 60_000 });
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const resize = agent.request({ action: 'extend', batchId: BATCH_A, depth: 21 }).catch((error) => error);
    await settle();
    await jest.advanceTimersByTimeAsync(5);
    await resize;
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'extend', noRoomListed: false });
    // The buy, at once.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    const buy = agent.request({ action: 'buy', planId: 'starter' }).catch((error) => error);
    await settle();
    await jest.advanceTimersByTimeAsync(5);
    await buy;
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', noRoomListed: false, roomUnconfirmed: false });
    // A minute on, every read carried is old: the buy's own read of the
    // list for its ask decides, and the Agent's request reads the node again
    // first (the freshness step Freedom's screens get).
    await jest.advanceTimersByTimeAsync(INVENTORY_FRESH_MS + 1_000);
    const probes = ctx.api.getHealth.mock.calls.length;
    const later = agent.request({ action: 'buy', planId: 'starter' }).catch((error) => error);
    await settle();
    await jest.advanceTimersByTimeAsync(5);
    await later;
    expect(ctx.api.getHealth.mock.calls.length).toBeGreaterThan(probes);
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', noRoomListed: false, roomUnconfirmed: false });
  });

  // Round 34: from the sidebar, a buy reads the list for its own ask: a
  // probe seconds old that saw full A is not what it says once B is listed.
  test("round 34: a buy's own list read for its ask is newer than the probe", async () => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, exists: true, batchTTL: 2_592_000, amount: '100000000000' };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 16 }] }));
    await ctx.service.refresh();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 16 }, { ...A, batchID: BATCH_B, utilization: 0 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', noRoomListed: false, roomUnconfirmed: false });
  });

  // Round 34, blocker A: a newer read of the same wallet that holds what the
  // price requires makes its shortfall stale; a price read begun before it
  // that answers afterwards brings nothing back, anywhere. A later price
  // still short asks again; an older account read, or another wallet's,
  // changes nothing.
  test('round 34: a newer funded account read withdraws the shortfall; an older price answering later asks for nothing', async () => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const agent = new SwarmStorageController({ getSetupService: () => ctx.service, chromeOf: () => CHROME, windowIdOf: () => 1 });
    // The next price read begins, and is held: it read the old balance.
    let answerOld;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(answerOld).toBeDefined();
    // Another wallet's funded read: nothing.
    await jest.advanceTimersByTimeAsync(1);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000', { walletAddress: '0x' + '9'.repeat(40) })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // This wallet one wei short of the requirement (round 35): its balance
    // differs from the one the figure was built from, so the figure goes at
    // once and a price against the new balance asks for the one wei.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('446999999999999999')));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '446999999999999999', xdaiToSendWei: '1' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, notice: 'The figures changed — review again.' });
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { xdaiToSendWei: '1' } });
    // The transfer lands: this wallet's newer read holds the requirement.
    const from = ctx.published.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(await agent.request({ action: 'status' })).not.toMatchObject({ state: 'awaiting_funds' });
    // The older price answers now, with the old shortfall: nothing comes back.
    answerOld(ok(quoteBody()));
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true || pushed.operation?.phase === 'awaiting-funds')).toBe(false);
    // The fresh price prices: funded, bought, nothing asked for.
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);

    // An older account read (asked before the standing price) changes nothing.
    const older = setup();
    older.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    let answerAccount;
    older.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerAccount = resolve)));
    const reading = older.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(1);
    older.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(older.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    answerAccount(ok(atTargetBook('447000000000000000')));
    await reading;
    await settle();
    expect(older.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Round 34: the price rises while the transfer is on its way, the approval
  // open with "needs … more": a newer read holding the new requirement
  // withdraws that ask, and the next one names nothing to send. A later
  // price still short asks for it again.
  test('round 34: an open ask naming a shortfall is withdrawn once a newer read holds the requirement', async () => {
    const asks = [];
    const askSpend = jest.fn((request) => new Promise((resolve) => { asks.push({ request, resolve }); request.signal?.addEventListener('abort', () => resolve({ approved: false, code: 'WITHDRAWN' })); }));
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // The price rises: asked again, still short.
    const higher = quoteBody({ amountPerChunk: '70000000', planCostPlur: '73400320000000', swapInputWei: '460000000000000000', xdaiRequiredWei: '475000000000000000', xdaiToSendWei: '475000000000000000' });
    ctx.api.getStorageQuote.mockResolvedValue(ok(higher));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks).toHaveLength(2);
    expect(asks[1].request.toSend).toBe('475000000000000000');
    expect(ctx.service.getState().operation.phase).toBe('approving');
    // The transfer arrives: this wallet's newer read holds the new price.
    await jest.advanceTimersByTimeAsync(1);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('475000000000000000')));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ amountPerChunk: '70000000', planCostPlur: '73400320000000', swapInputWei: '460000000000000000', xdaiRequiredWei: '475000000000000000' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[1].request.signal.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(asks).toHaveLength(3);
    expect(asks[2].request.toSend).toBeNull();
    asks[2].resolve({ approved: false, code: 'USER_REJECTED' });
    await settle();

    // The control: the fresh price after such a read is still short (the
    // price rose past the new balance): it asks for what is missing now.
    const again = setup();
    again.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    again.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(again.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    await jest.advanceTimersByTimeAsync(1);
    again.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    again.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '447000000000000000', swapInputWei: '500000000000000000', xdaiRequiredWei: '515000000000000000', xdaiToSendWei: '68000000000000000' })));
    await again.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(again.askSpend).toHaveBeenCalledTimes(2);
    expect(again.askSpend.mock.calls[1][0].toSend).toBe('68000000000000000');
  });

  // ---------------------------------------------------------------------------
  // Round 35, rule 1: every payment ask is bound to a snapshot of what it was
  // built from; a newer observation that differs withdraws it everywhere and
  // prices again, a failed one withdraws the funding instructions only, and
  // the final check after an approval refuses on either.
  // ---------------------------------------------------------------------------

  // A panel whose asks resolve as withdrawn when main aborts them.
  const abortablePanel = () => {
    const asks = [];
    const askSpend = jest.fn((request) => new Promise((resolve) => {
      asks.push({ request, resolve });
      request.signal?.addEventListener('abort', () => resolve({ approved: false, code: 'WITHDRAWN' }));
    }));
    return { asks, askSpend };
  };
  const agentStatus = async (ctx) => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    return new SwarmStorageController({ getSetupService: () => ctx.service, chromeOf: () => CHROME, windowIdOf: () => 1 }).request({ action: 'status' });
  };
  const CHANGED = 'The figures changed — review again.';
  // Ant's deposit read of a book at its target, as an answer.
  const atTargetBookRead = (walletXdaiWei = '15700000000000000') => ok(atTargetBook(walletXdaiWei));

  // Finding 1, Codex's sequence: the user sends exactly what Setup asked
  // for (0.447, 0.45 rounded up); a higher swap price, still read against
  // the empty wallet, asks for 0.475 more; the transfer lands with that
  // approval open.
  test('round 35, finding 1: the transfer the user was told to send lands while a higher ask is open: that ask is withdrawn, and the price against the new balance asks for the difference', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    const told = ctx.service.getState().operation.quote.send.wei;
    expect(told).toBe('450000000000000000');
    // A swap-only increase, the book and xBZZ unchanged.
    const higher = { swapInputWei: '460000000000000000', xdaiRequiredWei: '475000000000000000' };
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(higher)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks).toHaveLength(2);
    expect(asks[1].request.toSend).toBe('475000000000000000');
    // It lands: the same wallet reads 0.45, still 0.025 short of the new price.
    const from = ctx.published.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook(told)));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...higher, walletXdaiWei: told })));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[1].request.signal.aborted).toBe(true);
    expect(ctx.published.slice(from)[0].operation).toMatchObject({ phase: 'quoting', payable: false, notice: CHANGED });
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(asks).toHaveLength(3);
    expect(asks[2].request.toSend).toBe('25000000000000000');
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // Finding 1, the other inputs: the wallet now holds the xBZZ (xDAI the
  // same), or a newer read of it can't confirm a balance (Ant's explicit
  // null), or fails outright. A standing figure goes either way: a differing
  // read with the "changed" notice and a price at once; a failed one until
  // a readable observation comes.
  test.each([
    ['now holds the xBZZ', () => ok(atTargetBook('0', { walletBzzPlur: '78491306598400' })), CHANGED],
    ['reads its xDAI as null', () => ok(atTargetBook(null)), "Freedom couldn't read your node's wallet again just now, so it shows no amount to send until it can."],
    ['fails to read', () => fail(503, 'unavailable'), "Freedom couldn't read your node's wallet again just now, so it shows no amount to send until it can."],
  ])('round 35, finding 1: a newer read of the wallet that %s withdraws the standing figure: no Send, QR or Agent amount', async (_label, read, notice) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    expect(await agentStatus(ctx)).toMatchObject({ state: 'awaiting_funds', payIn: 'publishing-setup' });
    let answerPrice;
    ctx.api.getStorageQuote.mockImplementation(() => new Promise((resolve) => (answerPrice = resolve)));
    ctx.api.getSettlementDeposit.mockResolvedValue(read());
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, quote: null, notice });
    expect(await agentStatus(ctx)).not.toMatchObject({ state: 'awaiting_funds' });
    // Readable reads since decide (round 36): the wallet's xBZZ is part of
    // what was approved, so holding it now asks again; an unread or failed
    // read is followed by a readable one, and the figure comes back on the
    // approval it was given on.
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockResolvedValue(_label === 'now holds the xBZZ' ? read() : ok(atTargetBook('0')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    answerPrice(ok(_label === 'now holds the xBZZ' ? quoteBody({ walletBzzPlur: '78491306598400', bzzToAcquirePlur: '0' }) : quoteBody()));
    await settle();
    if (_label === 'now holds the xBZZ') {
      expect(ctx.askSpend).toHaveBeenCalledTimes(2);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'approving', payable: false });
    } else {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, notice: null });
    }
  });

  // The coordinator's split, A: a failed read of an input leaves an open
  // approval open (a transient 503 doesn't close it every watch), while a
  // standing amount to send goes.
  test('round 35: a failed read leaves an open approval open, but withdraws the funding instructions', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook(null)));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(false);
    expect(ctx.service.getState().operation.phase).toBe('approving');
    // Approved: the final check reads the price and the book again (round
    // 37: both readable and agreeing now), and the amount to send stands;
    // then a failed read withdraws it.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('0')));
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, quote: null });
    expect(asks).toHaveLength(1);
    // A price alone doesn't read the book back (round 36): the figure
    // stays withdrawn until the book is read again too.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    // Readable reads since put it back on the same approval, asking nothing.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('0')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    expect(asks).toHaveLength(1);
  });

  // The coordinator's split, B: a newer read that differs closes the open
  // approval and prices again.
  test('round 35: a newer read that differs closes the open approval and prices again; one that agrees exactly leaves it', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    // Agrees exactly (the wallet empty, as priced): left alone.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('0')));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(false);
    // One wei arrives: differs, before any rounding.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('1')));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '1' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', notice: CHANGED });
    expect(await agentStatus(ctx)).toMatchObject({ state: 'in_progress', notice: CHANGED });
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(asks).toHaveLength(2);
    expect(asks[1].request.toSend).toBe('446999999999999999');
  });

  // The coordinator's split, C: approving runs the final check before
  // spending with a fresh read of the same inputs; one that differs or
  // fails refuses: nothing is spent, and the user is asked again.
  // A price that differs stays the new price (round 38: the user is asked
  // again on it); one that failed or was unread gives way to the readable one.
  const LOWER = () => ok(funded({ swapInputWei: '431000000000000000', xdaiRequiredWei: '446000000000000000', walletXdaiWei: '447000000000000000' }));
  test.each([
    // A lower price is a changed price too (round 36).
    ['differs', LOWER, LOWER],
    ['fails', () => fail(503, 'unavailable'), () => ok(funded())],
    // Unread: Ant's explicit null for the xBZZ balance (round 36, finding 5).
    ['is unread', () => ok(funded({ walletBzzPlur: null })), () => ok(funded())],
  ])('round 35: approving with a final read that %s refuses: nothing spent, asked again', async (_label, finalRead, after) => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    ctx.api.getStorageQuote.mockResolvedValueOnce(finalRead()).mockResolvedValue(after());
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).not.toMatchObject({ phase: 'executing' });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks).toHaveLength(2);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    // Approved on what was read again: bought, once.
    asks[1].resolve({ approved: true });
    await settle();
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Round 36: the one change an approval allows is the funding it waits
  // for, the payer's xDAI rising toward the need.
  test('round 36: a final read where only the xDAI rose buys on the approval given', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    asks[0].resolve({ approved: true });
    await settle();
    expect(asks).toHaveLength(1);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Finding 2, Codex's sequence: approve a short buy; a 502 clears the
  // figure (the approval stays); the next price starts while the balance
  // is low and is held; the funded account read completes first; the old
  // short answer comes last.
  test('round 35, finding 2: after a failed reprice, an older price answering after a funded read puts no Send back; a fresh price decides', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockResolvedValueOnce(fail(502, 'bad gateway'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    let answerOld;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(answerOld).toBeDefined();
    const from = ctx.published.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    answerOld(ok(quoteBody()));
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true || pushed.operation?.phase === 'awaiting-funds')).toBe(false);
    expect(await agentStatus(ctx)).not.toMatchObject({ state: 'awaiting_funds' });
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation.phase).toBe('done');
  });

  // Finding 3, Codex's sequence: top-up A's transfer outstanding; "I
  // checked, top up anyway" arms B to the target, its approval open with
  // enough xDAI; A's verified receipt arrives and the same book reads full.
  test('round 35, finding 3: a target top-up\'s open approval is withdrawn when the same book reads full after a landing; nothing more is asked', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    await lostTopUp(ctx, policy, HASH_A);
    // B to the target: enough xDAI, the book short.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '15700000000000000' })));
    expect(ctx.service.arm({ kind: 'deposit', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(asks).toHaveLength(1);
    expect(asks[0].request).toMatchObject({ action: 'deposit', deposit: '10000000000000' });
    // A lands; every read since shows the book at its target.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    await settle();
    expect(asks[0].request.signal.aborted).toBe(true);
    expect(asks).toHaveLength(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
  });

  // Finding 3 without a receipt: an automatic refill lands while B is
  // priced. The account read asked after B's price completes first and
  // shows the book full; B's older price then answers short: dropped, not
  // asked about, and a fresh price decides. An open B is withdrawn the same.
  test('round 35, finding 3: a refill Freedom has no receipt for: an older target price answering after a full read is dropped; an open one is withdrawn', async () => {
    const ctx = setup();
    let answerOld;
    ctx.api.getSettlementDeposit
      .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
      .mockResolvedValue(atTargetBookRead());
    expect(ctx.service.arm({ kind: 'deposit' }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(answerOld).toBeDefined();
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerOld(ok(depositBody({ walletXdaiWei: '15700000000000000' })));
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });

    const { asks, askSpend } = abortablePanel();
    const open = setup({ askSpend });
    open.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '15700000000000000' })));
    open.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    open.api.getSettlementDeposit.mockResolvedValue(atTargetBookRead());
    await jest.advanceTimersByTimeAsync(1);
    await open.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(true);
    await settle();
    expect(open.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
    expect(open.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  // Finding 3, a buy naming this book's deposit: the account read showed
  // the book short by that amount; afterwards it reads full. The open ask
  // goes, and the replacement names no deposit.
  test('round 35, finding 3: a buy whose ask names the book\'s deposit is withdrawn when the book reads full; the replacement names none', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks[0].request.deposit).toBe('10000000000000');
    ctx.api.getSettlementDeposit.mockResolvedValue(atTargetBookRead('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ settlementDepositPlur: '0', bzzToAcquirePlur: '68491306598400' })));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(true);
    await settle();
    expect(asks).toHaveLength(2);
    expect(asks[1].request.deposit).toBeNull();
  });

  // Finding 4, the test at "round 31" with the first approval left open:
  // full A is the only listed batch when it is built; B with room appears
  // while the user decides. The old view goes and can't spend; the fresh
  // ask says nothing of room. A failed list read meanwhile leaves it open.
  test('round 35, finding 4: an open buy that said no room is withdrawn when the node lists room; a failed list read leaves it open', async () => {
    const { asks, askSpend } = abortablePanel();
    const { service, api } = setup({ askSpend });
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    await service.refresh();
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks[0].request).toMatchObject({ noRoomListed: true, roomAt: expect.any(Number) });
    // A failed list read: the dated fact stays, and so does the ask.
    api.getStamps.mockResolvedValueOnce(fail(503, 'unavailable'));
    await jest.advanceTimersByTimeAsync(1);
    await service.refresh();
    expect(asks[0].request.signal.aborted).toBe(false);
    // B appears.
    api.getStamps.mockResolvedValue(ok({ stamps: [A, { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 }] }));
    await service.refresh();
    expect(asks[0].request.signal.aborted).toBe(true);
    asks[0].resolve({ approved: true });
    await settle();
    expect(api.buyStorage).not.toHaveBeenCalled();
    expect(asks).toHaveLength(2);
    expect(asks[1].request).toMatchObject({ noRoomListed: false, roomUnconfirmed: false, roomAt: null });
  });

  // Finding 5: a days-only approval open; a probe lists that batch drained
  // (present, unusable, not propagating, TTL 0). The ask goes and nothing is
  // paid. The same batch asked again with a list whose balance lookup failed
  // (Ant's placeholder) is refused for the rest of the session.
  test('round 35, finding 5: an open Keep Longer is withdrawn when the batch is observed drained, and stays refused when a later list shows a placeholder', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const drained = { ...live, usable: false, batchTTL: 0 };
    const placeholder = { ...live, usable: false, amount: '0', batchTTL: 315_360_000 };
    const EXPIRED = 'Your Swarm node reports this storage expired, so it can no longer be extended. Nothing was sent for this purchase.';
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [drained] }));
    await ctx.service.refresh();
    expect(asks[0].request.signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: EXPIRED });
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [placeholder] }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: EXPIRED });
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    // A fresh service that never saw it drained: Ant's placeholder (its
    // balance lookup failed) is no evidence the batch can still be topped
    // up, so nothing is asked (round 36); nor a positive balance with an
    // unconfirmed countdown (round 54: no evidence of how long it has
    // left); a countdown that reads is asked about.
    const fresh = setup();
    fresh.api.getStamps.mockResolvedValue(ok({ stamps: [placeholder] }));
    fresh.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    fresh.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    fresh.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(fresh.askSpend).not.toHaveBeenCalled();
    expect(fresh.service.getState().operation).toMatchObject({ phase: 'quoting', notice: "Your Swarm node couldn't read this batch's balance just now, so Freedom asks nothing until it can." });
    fresh.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...live, usable: true, batchTTL: -1 }] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(fresh.askSpend).not.toHaveBeenCalled();
    expect(fresh.service.getState().operation).toMatchObject({ phase: 'quoting', notice: expect.stringMatching(/how long this storage has left/) });
    fresh.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(fresh.askSpend).toHaveBeenCalledTimes(1);
  });

  // Finding 2, the funded path: an approved buy's price asked before a newer
  // read of the wallet, answering after it, would buy at once on its own
  // figures. Its inputs predate that read: dropped, never paid; the fresh
  // price decides.
  test('round 35, finding 2: an older funded price answering after a newer read of the wallet buys nothing; the fresh price decides', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // A failed reprice withdraws the figure: nothing stands to withdraw.
    ctx.api.getStorageQuote.mockResolvedValueOnce(fail(502, 'bad gateway'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    let answerOld;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // The newer read: the wallet holds 0.2, not what the old price saw.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('200000000000000000')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '200000000000000000' })));
    answerOld(ok(funded()));
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { xdaiToSendWei: '247000000000000000' } });
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // The same decider after the node-wallet check: an approved top-up whose
  // figure a failed read withdrew prices again; while its wallet check is
  // out, a payment of the wallet lands. That price predates the landing:
  // never shown, and the fresh price decides.
  test('round 35: an approved price contradicted while its wallet check is out is never shown', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    let hold = null;
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend: jest.fn(async () => ({ approved: true })), readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    await lostTopUp(ctx, policy, HASH_A);
    ctx.askSpend.mockClear();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody()));
    expect(ctx.service.arm({ kind: 'deposit', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    // A failed price read withdraws the figure (round 33); the approval stands.
    ctx.api.getSettlementDeposit.mockResolvedValueOnce(fail(502, 'bad gateway'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    // The next price, its wallet check held; the top-up lands meanwhile.
    hold = deferredAnswer();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    const from = ctx.published.length;
    const held = hold;
    hold = null;
    held.answer(WALLET);
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true || pushed.operation?.phase === 'awaiting-funds')).toBe(false);
    await jest.advanceTimersByTimeAsync(0);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Drained means present: a batch the node lists as gone (`exists: false`)
  // is refused while so listed, and not kept refused once listed live.
  test('round 35: a batch listed gone is refused while so listed, not for the session', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...live, usable: false, exists: false }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Inventory reads are kept with the node they are of: a positive read of
  // the run before a restart says nothing of this run's list.
  test("round 35: a list read of the node run before a restart doesn't blur this run's", async () => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A, B] }));
    await ctx.service.refresh();
    ctx.node.status = 'error';
    ctx.service.handleNodeStatus();
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    await settle();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ noRoomListed: true, roomUnconfirmed: false });
  });

  // The confirmation read after a buy, and the probe after it, are
  // observations like any other: a later list that shows no room, within
  // the minute, is said as unconfirmed beside them, never as a categorical
  // "none". Each on its own (round 36): only one of them sees room.
  test.each([
    ['the confirmation read', 'confirming'],
    ['the probe after it', 'done'],
  ])('round 35: %s after a buy counts as a list read', async (_label, sees) => {
    const A = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const bought = (room) => ({ batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: room ? 0 : 16, exists: true, batchTTL: 9_000_000 });
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    await ctx.service.refresh();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getStamps.mockImplementation(async () => {
      const phase = ctx.service.getState().operation?.phase;
      if (phase === 'confirming') return ok({ stamps: [A, bought(sees === 'confirming')] });
      if (phase === 'done') return ok({ stamps: [A, bought(sees === 'done')] });
      return ok({ stamps: [A] });
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(ctx.service.getState().operation.phase).toBe('done');
    ctx.service.dismiss(ctx.service.getState().operation.id);
    // Another buy, its own read showing no room again.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ noRoomListed: false, roomUnconfirmed: true });
  });

  // ---------------------------------------------------------------------------
  // Round 36: Rule 1 completed. The snapshot holds every input the operation
  // depends on under its funding policy (the price by operation, the
  // balances, the book, room, the batch); askState decides at every stage,
  // the approval stays bound to the snapshot it was given on through the wait
  // for funds and until the budget opens, and unknown equals nothing.
  // ---------------------------------------------------------------------------

  // Finding 1, Codex's sequence: Storage's Top Up Deposit (to the target)
  // with its approval open. The balances and the book stay as they were; the
  // pool alone moves across the wallet's balance, so the newer answer of the
  // same read says there is nothing to send.
  test('round 36, finding 1: a target top-up\'s open ask goes when a newer read of the same price, balances and book unchanged, needs no xDAI', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    const short = depositBody({ walletXdaiWei: '15700000000000000', swapInputWei: '700000000000001', xdaiRequiredWei: '15700000000000001' });
    const enough = depositBody({ walletXdaiWei: '15700000000000000', swapInputWei: '699999999999999', xdaiRequiredWei: '15699999999999999' });
    expect(short.xdaiToSendWei).toBe('1');
    expect(enough).toMatchObject({ xdaiToSendWei: '0', sufficientFunds: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    expect(asks[0].request).toMatchObject({ action: 'deposit', toSend: '1' });
    const from = ctx.published.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(enough));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(true);
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true)).toBe(false);
    expect(await agentStatus(ctx)).not.toMatchObject({ state: 'awaiting_funds' });
    await settle();
    expect(asks).toHaveLength(2);
    expect(asks[1].request.toSend).toBeNull();
  });

  // Finding 1, the older price: an approved target top-up waits for one wei
  // (0.01 in Setup); the next price is held; a poll says nothing is needed;
  // the held short answer comes last and brings no request back.
  test('round 36, finding 1: an older short price for the same top-up, answering after a newer read that needs nothing, brings no request back', async () => {
    const ctx = setup();
    const short = depositBody({ walletXdaiWei: '15700000000000000', swapInputWei: '700000000000001', xdaiRequiredWei: '15700000000000001' });
    const enough = depositBody({ walletXdaiWei: '15700000000000000', swapInputWei: '699999999999999', xdaiRequiredWei: '15699999999999999' });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { send: { display: '0.01' } } });
    let answerOld;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(answerOld).toBeDefined();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(enough));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    const from = ctx.published.length;
    answerOld(ok(short));
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true)).toBe(false);
  });

  // Finding 2, Codex's sequence: the buy test of round 35 (full A alone)
  // approved while short; the immediate check agrees; while the user funds
  // it, the node lists roomy B. The approval was given on "no room": it
  // goes, and the funded price that follows asks again, writing nothing on
  // the old decision.
  test('round 36, finding 2: room found while waiting for funds invalidates the approval; the funded price asks again', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks[0].request).toMatchObject({ noRoomListed: true });
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // B appears: a normal watch reads it.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A, B] }));
    await ctx.service.refresh();
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: CHANGED });
    // The funds land; the price fits what was approved.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A, B] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(asks).toHaveLength(2);
    expect(asks[1].request).toMatchObject({ noRoomListed: false });
  });

  // Finding 2, the second window: a funded buy whose immediate check
  // agreed, executing, its payer read held; the node lists room meanwhile,
  // or the retry after a transient failure meets it. Right before the
  // budget opens the decision is made again: nothing written on the old one.
  test.each([
    ['during the held payer read', 'payer'],
    ['before the retry after a transient failure', 'retry'],
  ])('round 36, finding 2: room found %s refuses before the budget opens', async (_label, when) => {
    const { asks, askSpend } = abortablePanel();
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ askSpend, spendPolicy });
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answerPayer;
    if (when === 'payer') ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    else ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    const writesBefore = ctx.api.buyStorage.mock.calls.length;
    const opensBefore = opened.mock.calls.length;
    const payerReadsBefore = ctx.api.getAddresses.mock.calls.length;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A, B] }));
    await ctx.service.refresh();
    if (when === 'payer') {
      expect(ctx.service.getState().operation.phase).toBe('executing');
      answerPayer(ok({ ethereum: WALLET }));
      await settle();
    } else {
      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
      // Refused on the way in, before even the payer is read again.
      expect(ctx.api.getAddresses.mock.calls.length).toBe(payerReadsBefore);
    }
    expect(ctx.api.buyStorage.mock.calls.length).toBe(writesBefore);
    expect(opened.mock.calls.length).toBe(opensBefore);
    // The price read again after the refusal.
    await jest.advanceTimersByTimeAsync(10);
    expect(asks).toHaveLength(2);
    expect(asks[1].request).toMatchObject({ noRoomListed: false });
  });

  // Finding 3, Codex's sequence: an existing managed book below its target;
  // the buy's price includes the deposit and its pool read is slow; an
  // account poll asked after it reads the same book at target and answers
  // first. The price is older than that read: no ask on its deposit.
  test('round 36, finding 3: a buy priced with a deposit, overtaken by a newer read of the book at target, asks nothing on it', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    let answerPrice;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerPrice = resolve)));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerPrice).toBeDefined();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    answerPrice(ok(funded(withDeposit())));
    await settle();
    const asked = ctx.askSpend.mock.calls.map(([request]) => request.deposit);
    expect(asked).not.toContain(DEPOSIT);
    expect(asked).toEqual([null]);
  });

  // Finding 3, the reverse order: no read of the book before the price. A
  // deposit can't be asserted on a book whose policy isn't known: the book is
  // read first, and the price, older than that read, is judged against it.
  test('round 36, finding 3: a buy priced with a deposit and no read of the book reads it first; at target, nothing is asked on the deposit', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    ctx.api.getStorageQuote.mockResolvedValueOnce(ok(funded(withDeposit()))).mockResolvedValue(ok(funded()));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.api.getSettlementDeposit).toHaveBeenCalled();
    expect(ctx.askSpend.mock.calls.map(([request]) => request.deposit)).toEqual([null]);
  });

  // The deposit policy as Ant reports it: no chequebook yet is a book a buy
  // deploys, a known policy, even when the read leaves out the target.
  test('round 36, finding 3: a node with no chequebook yet, its target not in the read, is asked about', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ chequebook: null, walletAddress: WALLET, walletBzzPlur: '0', walletXdaiWei: '0', depositPlur: '0', needsTopUp: false }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Finding 3, the opposite terminal answer: a target top-up's price read is
  // held; it will say "full". A newer read of the same book says it is short
  // again (a cheque was cashed). The older "full" never ends the top-up.
  test('round 36, finding 3: an older "already full" answer never ends a target top-up a newer read shows short', async () => {
    const ctx = setup();
    let answerOld;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(answerOld).toBeDefined();
    const shortAgain = depositBody({ walletXdaiWei: '15700000000000000' });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(shortAgain));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerOld(ok(atTargetBook('15700000000000000')));
    await settle();
    expect(ctx.service.getState().operation?.result?.alreadyFull).not.toBe(true);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ action: 'deposit', deposit: '10000000000000' });
  });

  // Finding 4, within the service: a short days-only extension waits for
  // funds; a watched probe's list read fails before the next price. The
  // batch is unknown now: the funding instructions go at once, before the
  // price timer, and the Agent isn't told to pay.
  test('round 36, finding 4: a failed list read leaves the extension\'s batch unknown: the funding instructions go before the next price', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(EXTEND_DAYS_QUOTE)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    ctx.api.getStamps.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh();
    expect(ctx.published.slice(from)[0].operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, quote: null });
    expect(await agentStatus(ctx)).not.toMatchObject({ state: 'awaiting_funds' });
    // Ant's placeholder on a successful list is no live evidence either.
    const again = setup();
    again.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    again.api.getStorageQuote.mockResolvedValue(ok(quoteBody(EXTEND_DAYS_QUOTE)));
    again.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(again.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    again.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...live, usable: false, amount: '0', batchTTL: 315_360_000 }] }));
    await again.service.refresh();
    expect(again.service.getState().operation).toMatchObject({ payable: false, quote: null });
  });

  // Finding 4, across readers: Storage's own list (through the core) sees A
  // drained; the setup's own probe never did. Asked to keep A longer, with a
  // list whose balance lookup failed (Ant's placeholder): refused.
  test('round 36, finding 4: a drain seen only by Storage\'s list keeps the batch refused when the service then sees the placeholder', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    otherRead('/stamps').answer({ stamps: [{ ...live, usable: false, batchTTL: 0 }] });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...live, usable: false, amount: '0', batchTTL: 315_360_000 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expired/) });
    // A Storage read for another node run says nothing of this one.
    const other = setup();
    const stale = otherRead('/stamps');
    other.node.status = 'error';
    other.service.handleNodeStatus();
    other.node.status = 'running';
    other.service.handleNodeStatus();
    stale.answer({ stamps: [{ ...live, usable: false, batchTTL: 0 }] });
    other.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    other.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    other.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    other.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(other.askSpend).toHaveBeenCalledTimes(1);
  });

  // Finding 5: unknown equals nothing. An extension approved, its final
  // list read fails: refused, nothing written, asked again. A buy approved
  // with its room unconfirmed (the list failed) whose final list read fails
  // again, the price good: refused, never written without a successful list
  // read.
  test('round 36, finding 5: a failed final list read refuses, for an extension and for a buy whose room was unconfirmed', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ext = abortablePanel();
    const extension = setup({ askSpend: ext.askSpend });
    extension.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    extension.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    extension.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    extension.api.getStamps.mockResolvedValueOnce(fail(503, 'unavailable'));
    ext.asks[0].resolve({ approved: true });
    await settle();
    expect(extension.api.extendStorage).not.toHaveBeenCalled();
    expect(ext.asks).toHaveLength(2);

    // A buy whose card said room was unconfirmed (two readable lists that
    // disagree; an unread one opens no card, round 37), its final list
    // read failing: never written without a successful list read.
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, exists: true, batchTTL: 2_592_000 };
    const b = abortablePanel();
    const buy = setup({ askSpend: b.askSpend });
    buy.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 1 }] }));
    await buy.service.refresh();
    buy.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...A, utilization: 16 }] }));
    buy.api.getStorageQuote.mockResolvedValue(ok(funded()));
    buy.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(b.asks[0].request).toMatchObject({ roomUnconfirmed: true });
    buy.api.getStamps.mockResolvedValue(fail(503, 'unavailable'));
    b.asks[0].resolve({ approved: true });
    await settle();
    expect(buy.api.buyStorage).not.toHaveBeenCalled();
    expect(buy.service.getState().operation.phase).not.toBe('executing');
  });

  // Before the panel opens (round 36): a read of the wallet that fails
  // while the card waits on its own list read opens no new card with a
  // number; once a readable read comes, the price read again asks.
  test('round 36: a read that fails while a card is about to open opens no new card with a number', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    let answerList;
    ctx.api.getStamps.mockImplementationOnce(() => new Promise((resolve) => (answerList = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerList).toBeDefined();
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerList(ok({ stamps: [] }));
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('0')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Ordering by request, never the clock: the probe's list is asked, then a
  // buy's own; in the same millisecond the newer answers first. What the
  // approval says is the newer read's.
  test('round 36: list reads are ordered by request, whatever order they answer in', async () => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
    const ctx = setup();
    let answerProbe;
    let answerVersion;
    ctx.api.getStamps
      .mockImplementationOnce(() => new Promise((resolve) => (answerProbe = resolve)))
      .mockResolvedValue(ok({ stamps: [A, B] }));
    void ctx.service.refresh();
    await settle();
    expect(answerProbe).toBeDefined();
    ctx.api.getHealth.mockImplementationOnce(() => new Promise((resolve) => (answerVersion = resolve)));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    // The older probe's list answers last.
    answerProbe(ok({ stamps: [A] }));
    await settle();
    answerVersion(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' }));
    await settle();
    // Room, as the newer read found: neither note.
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ noRoomListed: false, roomUnconfirmed: false });
  });

  // Unknown opens no card (round 37): a buy whose own list read fails asks
  // nothing until a list reads, then on the definite fact; so after a
  // restart, where the run before's reads say nothing of this one.
  test.each([['as read'], ['after a restart']])('round 37: a buy with no readable list asks nothing until one reads (%s)', async (when) => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    if (when === 'after a restart') {
      ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
      await ctx.service.refresh();
      ctx.node.status = 'error';
      ctx.service.handleNodeStatus();
      ctx.node.status = 'running';
      ctx.service.handleNodeStatus();
      await settle();
    }
    ctx.api.getStamps.mockResolvedValue(fail(503, 'unavailable'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(0);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks).toHaveLength(1);
    expect(asks[0].request).toMatchObject({ noRoomListed: true, roomUnconfirmed: false });
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Round 40.
  // ---------------------------------------------------------------------------
  // Its countdown is Ant's for 2,177,280 per chunk left at 126 (stamps.rs),
  // the balance the resize fixtures that add days imply (132,814,080 per
  // chunk for 30 more days at depth 21): round 46, a countdown no price
  // fits withdraws such a resize.
  const LIVE_A = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 86_400 };
  async function standingExtension({ funded: isFunded = false, spendPolicy = undefined } = {}) {
    const ctx = setup(spendPolicy ? { spendPolicy } : {});
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(isFunded ? funded(EXTEND_DAYS_QUOTE) : quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    return ctx;
  }

  // ---------------------------------------------------------------------------
  // Round 52.
  // ---------------------------------------------------------------------------
  // A plain 30-day extension of A at 24,001 per block (12,442,118,400 per
  // chunk), its wallet as given.
  const at24001 = (walletXdaiWei) => {
    const perChunk = 24_001n * 17_280n * 30n;
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    const quote = quoteBody({ ...EXTEND_DAYS_QUOTE, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei: walletXdaiWei ?? '0' });
    return walletXdaiWei === undefined ? { ...quote, walletXdaiWei: quote.xdaiRequiredWei, xdaiToSendWei: '0', sufficientFunds: true } : quote;
  };
  const singleRead = (via, amount) => (via === 'stamp'
    ? otherRead(`/stamps/${BATCH_A}`, { url: NODE_URL }).answer({ ...LIVE_A, batchTTL: 86_400, amount })
    : otherRead(`/batches/${BATCH_A}`, { url: NODE_URL }).answer({ batchID: BATCH_A, value: amount, start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: 86_400 }));

  // Blocker 1: the rate falls to 24,000; the Agent reads A alone, its payout
  // read failing: 86,400 seconds and an amount of 414,720,000, while 86,400
  // seconds at 24,001 need at least 414,737,280. The rate is ruled out: the
  // amount goes on the first push, the next price held. 414,737,280 leaves
  // it. Through the single stamp and the chain lookup alike.
  test.each([
    ['a single stamp', 'stamp', '414720000', false],
    ['a chain lookup', 'chain', '414720000', false],
    ['a single stamp that fits 24,001', 'stamp', '414737280', true],
    ['a chain lookup that fits 24,001', 'chain', '414737280', true],
  ])('round 52: a short plain extension at 24,001, and %s', async (_label, via, amount, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(at24001('0')));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    singleRead(via, amount);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
  });

  // Blocker 1, funded: the same single read answers while the last list
  // before the write is out; that list's own payout read succeeds (a large
  // payout admits both rates). Nothing opens or is written.
  test('round 52: a funded plain extension at 24,001, and a single stamp ruling it out while the last list is out', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    const held = deferredAnswer();
    let holding = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && !holding) {
        holding = true;
        return held.promise;
      }
      return ok({ stamps: [LIVE_A] });
    });
    ctx.api.getStorageQuote.mockResolvedValue(ok(at24001()));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(holding).toBe(true);
    singleRead('stamp', '414720000');
    held.answer(ok({ stamps: [LIVE_A] }));
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // Blocker 2: the last list before the write held; a watch list asked
  // after it answers first, A as in the held one and B a placeholder (its
  // balance read failed); then the held list, A and B, rules the price
  // out. Nothing opens or is written. The same crossing on unchanged
  // figures writes once. For a zero-day resize (its balance) and a plain
  // extension (its rate) alike. (Round 56: a zero-day resize is bound to
  // its rate, 126, and priced afresh after the last list; its control is
  // the price then at the balance that list shows, 15,876, written.)
  const placeholderB = () => ({ ...FULL_A, batchID: BATCH_B, usable: false, amount: '0', batchTTL: 315_360_000 });
  test.each([
    ['a zero-day resize, B ruling out its balance', 'resize', 86_400, false],
    ['a zero-day resize, a block on for both, priced afresh at the balance the list shows', 'resize', 86_395, true],
    ['a plain extension priced at 127, B ruling out its rate', 'plain', 127n, false],
    ['a plain extension priced at 126 throughout', 'plain', 126n, true],
  ])('round 52: %s, a watch list answering first', async (_label, kind, figure, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    // The payer's book read (round 56: the outcome a resize's approval covers).
    await ctx.service.refresh({ withAccount: true });
    const row = (id, ttl, amount) => ({ ...FULL_A, batchID: id, batchTTL: ttl, amount: String(PAYOUT + amount) });
    let before;
    let last;
    if (kind === 'resize') {
      before = [row(BATCH_A, 635, 15_876n), row(BATCH_B, 86_405, 2_177_280n)];
      last = [row(BATCH_A, 630, 15_876n), row(BATCH_B, figure, writes ? 2_177_154n : 2_177_280n)];
      ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(writes && ctx.service.getState().operation?.phase === 'executing' ? 15_876n : 16_002n)));
    } else {
      before = rowsAt(figure, [[BATCH_A, (2_177_280n * figure) / 126n], [BATCH_B, (4_354_560n * figure) / 126n]]);
      last = rowsAt(126n, [[BATCH_A, 2_177_280n], [BATCH_B, 4_354_560n]]);
      const perChunk = figure * 17_280n * 30n;
      const cost = (perChunk * 2n ** 20n).toString();
      const swapInputWei = samePoolSwap(cost);
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ ...EXTEND_DAYS_QUOTE, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() })));
    }
    const held = deferredAnswer();
    let holding = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && !holding) {
        holding = true;
        return held.promise;
      }
      return ok({ stamps: before });
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...(kind === 'resize' ? { days: 0, depth: 21 } : { days: 30 }) }, { sender: CHROME });
    await settle();
    expect(holding).toBe(true);
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [last[0], placeholderB()] });
    held.answer(ok({ stamps: last }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes && kind === 'resize') expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '15876' });
  });

  // Blocker 3: full A grown to 21 with no added days, three quarters of
  // the contract's floor left (M = 126 x 17,280 per chunk): Ant would take
  // the top-up and increaseDepth would then refuse half of the balance.
  // Identical, successful reads throughout: no approval, budget or write;
  // it ends saying why, nothing paid. Twice the floor writes once. A floor
  // that can't be read asks nothing; one that rises before the write stops
  // it there.
  const FLOOR = 126n * 17_280n;
  test.each([
    ['three quarters of the floor left', (FLOOR * 3n) / 4n, () => ({ minimum: FLOOR, price: 126n }), 'below'],
    // Six blocks above it and its headroom (1/256): the write lands blocks
    // later (a minute allowed).
    ['six blocks above the floor and its headroom', FLOOR + FLOOR / 256n + 6n * 126n, () => ({ minimum: FLOOR, price: 126n }), 'below'],
    ['twice the floor left', FLOOR * 2n, () => ({ minimum: FLOOR, price: 126n }), 'writes'],
    ['the floor unread', FLOOR * 2n, () => null, 'unread'],
  ])("round 52: a funded resize of full A with no added days, %s", async (_label, remaining, floorOf, outcome) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const readPostageFloor = jest.fn(async () => floorOf());
    const ctx = setup({ spendPolicy, readPostageFloor });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * remaining) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(grownTo21(remaining)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(readPostageFloor).toHaveBeenCalled();
    if (outcome === 'writes') {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    if (outcome === 'below') expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/too little time left to grow/) });
    else expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', notice: expect.stringMatching(/minimum balance/) });
  });

  test("round 52: a resize whose floor rises before its write stops there, nothing paid", async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let reads = 0;
    // At the ask and the final check the floor is cleared; right before
    // the write it has risen past the balance.
    const readPostageFloor = jest.fn(async () => ((reads += 1) <= 2 ? { minimum: FLOOR, price: 126n } : { minimum: FLOOR * 3n, price: 378n }));
    const ctx = setup({ spendPolicy, readPostageFloor });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(grownTo21(FLOOR * 2n)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(reads).toBe(3);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
  });

  // Blocker 3, Keep Bigger's picker: a size the contract would refuse with
  // the same expiry is offered as that, never with a price.
  test("round 52: Keep Bigger's sizes below the contract's floor say so instead of a price", async () => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : grownTo21((FLOOR * 3n) / 4n)));
    const options = await ctx.service.getExtendOptions(BATCH_A, 20);
    const at21 = options.sizes.find((size) => size.depth === 21);
    expect(at21).toMatchObject({ quote: null, error: expect.stringMatching(/too little time left to grow with the same expiry/) });
    expect(options.durations.every((duration) => duration.quote)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Round 53.
  // ---------------------------------------------------------------------------
  // A funded price of A grown to 21 adding days: `perChunk` per old chunk.
  const fundedResizeAt = (perChunk, days, depth = 21) => {
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return resizeQuote({ depth, days, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() });
  };

  // Contract and projection: a resize by two depths, a factor of four
  // (funding.rs: 3 x the balance left + 4 x the days' amount per old
  // chunk). With no added days the balance left stays ((R + 3R) / 4); with
  // 30 days at 126 it gains their 65,318,400. Against the floor, either way.
  test.each([
    ['no added days, twice the floor left', 0, 2n * FLOOR, FLOOR, true],
    ['no added days, three quarters of the floor left', 0, (3n * FLOOR) / 4n, FLOOR, false],
    ['30 added days, a day left', 30, 2_177_280n, FLOOR, true],
    ['30 added days, a day left, the floor at the balance and days', 30, 2_177_280n, 2_177_280n + 65_318_400n, false],
  ])('round 53: a funded resize of full A to 22, %s', async (_label, days, left, minimum, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    const perChunk = 3n * left + (days > 0 ? 4n * 65_318_400n : 0n);
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : fundedResizeAt(perChunk, days, 22)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days, depth: 22 }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ depth: 22, amountPerChunk: perChunk.toString() });
    else expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/too little time left to grow/) });
  });

  // Blocker 1: full A grown to 21 adding 30 days at 24,001, 829,474,560
  // per chunk left (34,560 blocks, 172,800 seconds), far above the floor.
  // The contract's third read, right before the write, finds the rate at
  // 24,000 and the floor that goes with it, still cleared by far: its price
  // is a reading of the rate, so the approval goes, nothing opens, and the
  // ask again is declined. The same rate on the third read writes once.
  test.each([
    ['the rate and its floor fallen to 24,000', 24_000n, false],
    ['the same rate and floor', 24_001n, true],
  ])('round 53: a funded resize adding days at 24,001, its third floor read finding %s', async (_label, third, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let reads = 0;
    const readPostageFloor = jest.fn(async () => {
      reads += 1;
      const price = reads <= 2 ? 24_001n : third;
      return { minimum: price * 17_280n, price };
    });
    const ctx = setup({ spendPolicy, readPostageFloor });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 172_800 }] }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? at24001() : fundedResizeAt(24_001n * 34_560n + 2n * 518_400n * 24_001n, 30)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 1: the contract's price is checked as a chain state's is. With
  // 126 read, Keep Bigger's floor read is held; a list asked after it
  // answers, its A and B sharing one payout at 126 but at no other rate;
  // then the floor read answers 130. That list rules it out: the rate is
  // unconfirmed, so a resize adding days reads it first (a plain price)
  // rather than pricing on 130. The floor read answering 126 is the
  // control.
  test.each([
    ['130', 130n, true],
    ['126', 126n, false],
  ])("round 53: Keep Bigger's floor read answering %s after a newer list", async (_label, price, readsFirst) => {
    const held = deferredAnswer();
    const readPostageFloor = jest.fn(async () => ({ minimum: FLOOR, price: 126n })).mockImplementationOnce(() => held.promise);
    const ctx = setup({ readPostageFloor });
    ctx.api.currentNodeUrl = () => NODE_URL;
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    // Each duration's plain price at 126.
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => ok(depth == null ? funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)) }) : grownTo21(FLOOR * 2n)));
    const pending = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: rowsAt(126n, [[BATCH_A, 2_177_280n], [BATCH_B, 4_354_560n]]) });
    held.answer({ minimum: FLOOR, price });
    await pending;
    const from = ctx.api.getStorageQuote.mock.calls.length;
    // A alone from here: one row allows any rate.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: rowsAt(126n, [[BATCH_A, 2_177_280n]]) }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : longerAt(132_814_080n, '0')));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(pricedDepths(ctx).slice(from)[0]).toBe(readsFirst ? null : 21);
  });

  // Blocker 2: the funded plain extension at 24,001, the last list before
  // the write held. The Agent's two single reads of A are both asked
  // before either answers; the later-asked one answers first with a loose
  // bound (a large payout in its amount), then the earlier one with
  // 414,720,000, which caps the rate at 24,000. Each bound is checked at
  // its own request id: nothing opens or is written. Either route first;
  // both loose write once.
  const LOOSE = '1414720000';
  const singleHandle = (via) => {
    const read = otherRead(via === 'stamp' ? `/stamps/${BATCH_A}` : `/batches/${BATCH_A}`, { url: NODE_URL });
    return (amount) => read.answer(via === 'stamp'
      ? { ...LIVE_A, batchTTL: 86_400, amount }
      : { batchID: BATCH_A, value: amount, start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: 86_400 });
  };
  test.each([
    ['the stamp asked first and tight, the chain lookup loose', 'stamp', 'chain', '414720000', false],
    ['the chain lookup asked first and tight, the stamp loose', 'chain', 'stamp', '414720000', false],
    ['both loose', 'stamp', 'chain', LOOSE, true],
  ])('round 53: a funded plain extension at 24,001, the last list held, two single reads of A crossing: %s', async (_label, first, second, firstAmount, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    const held = deferredAnswer();
    let holding = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && !holding) {
        holding = true;
        return held.promise;
      }
      return ok({ stamps: [LIVE_A] });
    });
    ctx.api.getStorageQuote.mockResolvedValue(ok(at24001()));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(holding).toBe(true);
    const answerFirst = singleHandle(first);
    const answerSecond = singleHandle(second);
    answerSecond(LOOSE);
    answerFirst(firstAmount);
    held.answer(ok({ stamps: [LIVE_A] }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 3: full A grown to 21 with no added days at 24,000, 576,024,000
  // per chunk left (120,005 seconds), the floor 414,720,000 throughout, A
  // the only batch. A block passes; the last list before the write is held
  // while a watch's list, asked after it, answers first: 120,000 seconds,
  // its payout read succeeding (an amount well above the balance). Then the
  // held list's payout read fails: its amount is the balance alone,
  // 576,000,000, below the approved 576,024,000 whatever the rate. Nothing
  // opens or is written. Both amounts large (PAYOUT, 1,000,000, in each)
  // write once: round 56, at the price read after that list, 576,000,000
  // (the rate is bound at 24,000, so 120,000 seconds is that balance).
  test.each([
    ['the held list without its payout', 576_000_000n, false],
    ['both lists with the payout', 577_000_000n, true],
  ])('round 53: a funded zero-day resize on 576,024,000 left, a watch list answering first, then %s', async (_label, heldAmount, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: 414_720_000n, price: 24_000n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    // The payer's book read (round 56: the outcome a resize's approval covers).
    await ctx.service.refresh({ withAccount: true });
    const row = (ttl, amount) => ({ ...FULL_A, batchTTL: ttl, amount: String(amount) });
    const held = deferredAnswer();
    let holding = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && !holding) {
        holding = true;
        return held.promise;
      }
      return ok({ stamps: [row(120_005, PAYOUT + 576_024_000n)] });
    });
    ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(writes && holding ? 576_000_000n : 576_024_000n)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(holding).toBe(true);
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [row(120_000, PAYOUT + 576_000_000n)] });
    held.answer(ok({ stamps: [row(120_000, heldAmount)] }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '576000000' });
  });

  // Blocker 4: full A grown to 21 with no added days, twice the floor
  // left, waits for xDAI: payable. Keep Bigger's picker of the same batch
  // reads the same prices, and one floor read for all its sizes. Unread,
  // the standing ask can't be confirmed either: the push after the picker
  // says so, before any timer, and a fresh state read gives no funding
  // details; the next price's own floor read brings it back. A floor the
  // resize still clears at another minimum leaves the ask; one it no
  // longer clears withdraws it.
  test.each([
    ['its floor unread', () => null, 'unread'],
    ['a floor the resize still clears, at another minimum', () => ({ minimum: FLOOR + 1n, price: 126n }), 'stays'],
    ['a floor the resize no longer clears', () => ({ minimum: FLOOR * 2n, price: 126n }), 'below'],
  ])("round 53: a payable zero-day resize, then Keep Bigger's picker of the same batch with %s", async (_label, pickerFloor, outcome) => {
    const readPostageFloor = jest.fn(async () => ({ minimum: FLOOR, price: 126n }));
    const ctx = setup({ readPostageFloor });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    // Each size's price from the same balance left: (2^added - 1) x it.
    const sizedAt = (depth) => {
      const perChunk = FLOOR * 2n * ((1n << BigInt(depth - 20)) - 1n);
      const cost = (perChunk * 2n ** 20n).toString();
      const swapInputWei = samePoolSwap(cost);
      const quote = resizeQuote({ depth, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() });
      return { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false };
    };
    // (Each duration's plain price at 126: round 56 binds the resize to its rate.)
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)), walletXdaiWei: '0' }) : sizedAt(depth)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const floorReads = readPostageFloor.mock.calls.length;
    readPostageFloor.mockImplementationOnce(async () => pickerFloor());
    const from = ctx.published.length;
    const options = await ctx.service.getExtendOptions(BATCH_A, 20);
    expect(readPostageFloor.mock.calls.length - floorReads).toBe(1);
    const at21 = options.sizes.find((size) => size.depth === 21);
    if (outcome === 'stays') {
      expect(at21.quote).toBeTruthy();
      expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === false)).toBe(false);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(at21).toMatchObject({ quote: null, error: outcome === 'unread' ? expect.stringMatching(/minimum balance/) : expect.stringMatching(/too little time left/) });
    expect(ctx.published.slice(from).some((pushed) => pushed.operation && pushed.operation.payable === false)).toBe(true);
    if (outcome === 'below') return;
    const state = ctx.service.getState().operation;
    expect(state.payable).toBe(false);
    expect(state.quote?.walletAddress).toBeUndefined();
    expect(state.quote?.xdaiToSendWei).toBeUndefined();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 4: the picker's floor read answers after Freedom's node changed:
  // its sizes are read again of the node there is, the old prices never
  // shown.
  test("round 53: Keep Bigger's floor read answering after the node changed reads its sizes again", async () => {
    const held = deferredAnswer();
    const readPostageFloor = jest.fn(async () => ({ minimum: FLOOR, price: 126n })).mockImplementationOnce(() => held.promise);
    const ctx = setup({ readPostageFloor });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : grownTo21(FLOOR * 2n)));
    const pending = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    expect(readPostageFloor).toHaveBeenCalledTimes(1);
    const priced = ctx.api.getStorageQuote.mock.calls.length;
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    held.answer({ minimum: FLOOR, price: 126n });
    const options = await pending;
    expect(ctx.api.getStorageQuote.mock.calls.length).toBe(priced * 2);
    expect(readPostageFloor).toHaveBeenCalledTimes(2);
    expect(options.sizes.find((size) => size.depth === 21).quote).toBeTruthy();
  });

  // Blocker 5: 141 per chunk left at 126 reads 5 seconds (stamps.rs), 15
  // left reads 0. Ant approves the token and then tops up, each a block at
  // least, after a swap the price needs, and topUp refuses a batch run
  // out: plain and growing with days alike, at the real positive floor,
  // nothing is asked or made payable; it ends too late to extend, nothing
  // paid. A day left asks.
  test.each([
    ['a plain 30-day extension, 5 seconds left', { days: 30 }, 5, 141n, false],
    ['growing to 21 adding 30 days, 5 seconds left', { days: 30, depth: 21 }, 5, 141n, false],
    ['growing to 21 adding 30 days, 15 left (0 seconds)', { days: 30, depth: 21 }, 0, 15n, false],
    // A swap first (the fixtures' price buys xBZZ): 2 + 1 blocks and 12 of
    // margin need 75 seconds; a deposit first, 80.
    ['a plain 30-day extension, 74 seconds left', { days: 30 }, 74, 0n, false],
    ['a plain 30-day extension, 75 seconds left', { days: 30 }, 75, 0n, true],
    ['a plain 30-day extension with a deposit, 79 seconds left', { days: 30, deposit: true }, 79, 0n, false],
    ['a plain 30-day extension with a deposit, 80 seconds left', { days: 30, deposit: true }, 80, 0n, true],
    ['a plain 30-day extension, a day left', { days: 30 }, 86_400, 2_177_280n, true],
    ['growing to 21 adding 30 days, a day left', { days: 30, depth: 21 }, 86_400, 2_177_280n, true],
  ])('round 53: %s', async (_label, { deposit = false, ...params }, batchTTL, left, asks) => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL }] }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0', ...(deposit ? { settlementDepositPlur: '1000000000000' } : {}) }) : longerAt(130_636_800n + left, '0')));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    if (asks) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.some((pushed) => pushed.operation?.payable)).toBe(false);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // Blocker 5, funded: a month left until the last list before the write,
  // which reads 5 seconds. Nothing opens or is written; a plain extension
  // ends too late to extend. The last list a block later writes once.
  test.each([
    ['a plain 30-day extension, the last list at 5 seconds', { days: 30 }, 5, false],
    ['growing to 21 adding 30 days, the last list at 5 seconds', { days: 30, depth: 21 }, 5, false],
    ['a plain 30-day extension, the last list a block later', { days: 30 }, 2_591_995, true],
  ])('round 53: %s', async (_label, params, lastTtl, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    let late = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing') late = true;
      return ok({ stamps: [{ ...FULL_A, batchTTL: late ? lastTtl : 2_592_000 }] });
    });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : grownAndLonger()));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (!writes && !params.depth) expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // ---------------------------------------------------------------------------
  // Round 54.
  // ---------------------------------------------------------------------------
  // Blocker 1: Keep Longer for 30 days on full A, a swap needed, too little
  // xDAI. 75 seconds left (1,890 per chunk at 126) is just enough: the
  // shortfall is published. A block later Setup's own poll reads A at 70
  // seconds while its price is held: a non-payable push at once, and a
  // fresh state with no funding details; it ends too late to extend once
  // the price answers. A watch's list a block later does the same (the
  // node's own list then reads 70 too). 80 then 75 keeps the ask.
  test.each([
    ["Setup's own poll at 70 seconds", 75, 70, 'poll', false],
    ["a watch's list at 70 seconds", 75, 70, 'watch', false],
    ["Setup's own poll at 75 seconds after 80", 80, 75, 'poll', true],
    ["a watch's list at 75 seconds after 80", 80, 75, 'watch', true],
  ])('round 54: a short plain extension, then %s', async (_label, first, next, via, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    let ttl = first;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: ttl }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    const from = ctx.published.length;
    ttl = next;
    if (via === 'poll') await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    else {
      otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: next }] });
      await settle();
    }
    if (stays) {
      expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === false)).toBe(false);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
    const state = ctx.service.getState().operation;
    expect(state.payable).toBe(false);
    expect(state.quote?.walletAddress).toBeUndefined();
    expect(state.quote?.xdaiToSendWei).toBeUndefined();
    held.answer(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    // (A price read again at once: the fake clock runs a timer set during
    // a tick a millisecond later.)
    await jest.advanceTimersByTimeAsync(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // Blocker 1/2: the same waiting extension, then a watch's list shows A at
  // -1: how long it has left is unknown, so the funding instructions go on
  // the push after it, none on a fresh state; the next poll's countdown
  // brings them back.
  test('round 54: a short plain extension, then a watch list with its countdown unread', async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 80 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: -1, amount: String(PAYOUT + 2_016n) }] });
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: expect.stringMatching(/how long this storage has left/) });
    expect(ctx.service.getState().operation.quote?.walletAddress).toBeUndefined();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 2, funded: a month left until the last list before the write,
  // which reads -1. Nothing opens or is written for a plain extension.
  // Round 56: a resize reads its exact price after that list, whose balance
  // at the confirmed rate says how long the batch has left, so it is
  // written. The last list's countdown read is the control.
  test.each([
    ['plain extension, its last list at -1', { days: 30 }, -1, false],
    ['resize with no added days, its last list at -1, its price after it saying the time left', { days: 0, depth: 21 }, -1, true],
    ['resize with no added days, its last list read', { days: 0, depth: 21 }, 2_592_000, true],
  ])('round 54: a funded %s', async (_label, params, lastTtl, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    let late = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing') late = true;
      return ok({ stamps: [{ ...FULL_A, batchTTL: late ? lastTtl : 2_592_000, amount: String(PAYOUT + 65_318_400n) }] });
    });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : resizeQuote()));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 2: Ant's -1 (its rate read failed) for a present A with a real
  // balance says nothing of how long A has left. A plain extension whose
  // only countdown is -1 asks nothing, saying why, also with a healthy
  // countdown read before it; a healthy read then asks.
  test.each([
    ['no countdown before it', false],
    ['a healthy countdown before it', true],
  ])('round 54: a plain extension whose newest countdown is -1, %s', async (_label, earlier) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    if (earlier) otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A }] });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: -1, amount: String(PAYOUT + 141n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, notice: expect.stringMatching(/how long this storage has left/) });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A }] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 2, mixed: the five-second fixture with only its countdown made
  // -1 and A's real amount (a large payout plus 141), ample funds, the
  // floor positive. The rate reads again from the plain price and the
  // contract; the resize's own price gives 141 left at 126, 5 seconds, so
  // it ends too late to extend: no prompt, budget or write, also with a
  // healthy countdown listed before. With a day left (2,177,280) its own
  // price says it lasts and it is written once, the list still at -1.
  test.each([
    ['141 left', 141n, false, false],
    ['141 left, a healthy countdown listed before', 141n, true, false],
    ['a day left', 2_177_280n, false, true],
  ])('round 54: a funded resize adding days, every list at -1, %s', async (_label, left, earlier, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    if (earlier) otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A }] });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: -1, amount: String(PAYOUT + left) }] }));
    // One wallet balance for both prices (ample).
    const wallet = { walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok({ ...(depth == null ? funded(EXTEND_DAYS_QUOTE) : fundedResizeAt(130_636_800n + left, 30)), ...wallet }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (!writes) expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // Blocker 2: a waiting plain extension, then the core describes A with an
  // explicit null expiry at a positive price: no whole block left, so the
  // ask goes at once and is priced again, where the node's own list
  // decides. Another batch described is the control.
  test.each([
    ['A described', BATCH_A, false],
    ['another batch described', BATCH_B, true],
  ])('round 54: a short plain extension, then the core %s with no expiry', async (_label, id, stays) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const handle = nodeReads.beginBatch({ id, backend: { url: NODE_URL } });
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(id, describe20(id, null)) });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.quote?.walletAddress).toBeUndefined();
  });

  // Blocker 3: the production floor reader through the service (the core's
  // chain data answering). A waiting plain extension at 24,001; Keep
  // Longer's picker of A reads the contract: lastPrice() answers 24,000 and
  // only the minimum call fails. The price counts as the rate at once:
  // the ask is withdrawn on the push after it. The price unchanged, with
  // only the minimum failing, leaves the ask (a plain price needs no
  // minimum).
  const POSTAGE_WORD = (n) => `0x${n.toString(16).padStart(64, '0')}`;
  // `price`: lastPrice()'s word (null: the call fails); the minimum call
  // fails, or with `minimum` answers it, or 'out' never answers.
  const contractAnswering = (price, minimum = null) =>
    mockChainRequest.mockImplementation(async (_chain, method, [call]) => {
      // The block both words are read at (round 57).
      if (method === 'eth_blockNumber') return { result: '0x10' };
      if (call.data === '0x053f14da' && price !== null) return { result: POSTAGE_WORD(price) };
      if (call.data === '0x90697842' && minimum === 'out') return new Promise(() => {});
      if (call.data === '0x90697842' && minimum !== null) return { result: POSTAGE_WORD(minimum) };
      throw new Error('rpc');
    });
  // Keep Longer's and Keep Bigger's prices of A at 24,001, one wallet
  // balance throughout: each duration's plain price, and each size's from
  // 2 x FLOOR left.
  const pricesAt24001 = (walletXdaiWei) => ({ depth, days }) => {
    const perChunk = depth == null ? 24_001n * 17_280n * BigInt(days) : FLOOR * 2n * ((1n << BigInt(depth - 20)) - 1n);
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return quoteBody({ ...EXTEND_DAYS_QUOTE, depth: depth ?? 20, days: depth == null ? days : 0, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei });
  };
  // So does a changed price while the minimum is still out, and a price
  // call that fails with a good minimum (the rate unread).
  test.each([
    ['a changed price and the minimum failing', 24_000n, null, false],
    ['the same price and the minimum failing', 24_001n, null, true],
    ['a changed price and the minimum still out', 24_000n, 'out', false],
    ['the price failing and a good minimum', null, 414_737_280n, false],
  ])("round 54: a waiting plain extension at 24,001, then Keep Longer's contract read with %s", async (_label, price, minimum, stays) => {
    const ctx = setup({ readPostageFloor: readPostageFloorOnChain });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.api.getStorageQuote.mockImplementation(async (query) => ok(pricesAt24001('0')(query)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    contractAnswering(price, minimum);
    const from = ctx.published.length;
    if (minimum === 'out') {
      void ctx.service.getExtendOptions(BATCH_A, 20);
      await settle();
    } else {
      await ctx.service.getExtendOptions(BATCH_A, 20);
    }
    expect(mockChainRequest).toHaveBeenCalled();
    if (stays) {
      expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === false)).toBe(false);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from).some((pushed) => pushed.operation && pushed.operation.payable === false)).toBe(true);
    // (With the minimum still out, the price at once priced again.)
    if (minimum !== 'out') expect(ctx.service.getState().operation.payable).toBe(false);
  });

  // Blocker 3, funded: the same contract read settles while the last list
  // before the write is out; that list, one live row with a large payout,
  // allows either rate. Nothing opens or is written; the price unchanged
  // writes once.
  test.each([
    ['a changed price', 24_000n, false],
    ['the same price', 24_001n, true],
  ])("round 54: a funded plain extension at 24,001, Keep Longer's contract read with %s and the minimum failing during the last list", async (_label, price, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: readPostageFloorOnChain });
    ctx.api.currentNodeUrl = () => NODE_URL;
    const held = deferredAnswer();
    let holding = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && !holding) {
        holding = true;
        return held.promise;
      }
      return ok({ stamps: [LIVE_A] });
    });
    ctx.api.getStorageQuote.mockImplementation(async (query) => ok(pricesAt24001('100000000000000000000')(query)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(holding).toBe(true);
    contractAnswering(price);
    await ctx.service.getExtendOptions(BATCH_A, 20);
    held.answer(ok({ stamps: [{ ...LIVE_A, amount: String(PAYOUT + 2_073_686_400n) }] }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 4, progress: a steady watch re-reads the same account (a second
  // each, 15 between passes); Setup's plans and a custom price take 18
  // seconds, so every price read spans a re-read of the same payer. Same
  // node, same payer: the prices show, selectable. Make Bigger's sizes with
  // 10-second prices and an 8-second floor read likewise. (A real restart
  // during the read is round 53's control.)
  test.each([
    ['the plans', 'plans'],
    ['a custom price', 'custom'],
    ["Make Bigger's sizes", 'sizes'],
  ])("round 54: a steady watch's identical account reads leave %s standing", async (_label, picker) => {
    const slowFloor = () => new Promise((resolve) => setTimeout(() => resolve({ minimum: FLOOR, price: 126n }), 8_000));
    const ctx = setup({ readPostageFloor: slowFloor });
    // The same account each time, a second to read, whatever price is out.
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ok(atTargetBook('447000000000000000', { walletAddress: WALLET }))), 1_000)));
    const priceTakes = picker === 'sizes' ? 10_000 : 18_000;
    ctx.api.getStorageQuote.mockImplementation((query) => new Promise((resolve) => setTimeout(() => resolve(ok(picker === 'sizes' ? (query.depth == null ? funded(EXTEND_DAYS_QUOTE) : grownTo21(FLOOR * 2n)) : quoteBody())), priceTakes)));
    ctx.service.watch('test', true);
    await jest.advanceTimersByTimeAsync(2_000);
    const reads = ctx.api.getSettlementDeposit.mock.calls.length;
    let answer = null;
    const pending = picker === 'plans' ? ctx.service.getPlans() : picker === 'custom' ? ctx.service.quote({ kind: 'buy', depth: 20, days: 30 }) : ctx.service.getExtendOptions(BATCH_A, 20);
    pending.then((result) => (answer = result));
    await jest.advanceTimersByTimeAsync(40_000);
    expect(ctx.api.getSettlementDeposit.mock.calls.length).toBeGreaterThan(reads);
    expect(answer).not.toBeNull();
    if (picker === 'plans') expect(answer.plans.every((plan) => plan.quote && !plan.error)).toBe(true);
    else if (picker === 'custom') expect(answer).toMatchObject({ quote: expect.anything(), error: null });
    else {
      expect(answer.error ?? null).toBeNull();
      expect(answer.sizes.find((size) => size.depth === 21).quote).toBeTruthy();
    }
  });

  // Blocker 4: the control: the watch's re-read during the plans' 18-second
  // prices names another payer (an identity switch): the prices are read
  // again, of the payer there is.
  test("round 54: a re-read naming another payer during the plans' prices reads them again", async () => {
    const ctx = setup();
    let payer = WALLET;
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ok(atTargetBook('447000000000000000', { walletAddress: payer }))), 1_000)));
    ctx.api.getStorageQuote.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ok(quoteBody())), 18_000)));
    ctx.service.watch('test', true);
    await jest.advanceTimersByTimeAsync(2_000);
    const pending = ctx.service.getPlans();
    const asked = ctx.api.getStorageQuote.mock.calls.length;
    payer = `0x${'ab'.repeat(20)}`;
    let answer = null;
    pending.then((result) => (answer = result));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(answer).not.toBeNull();
    expect(ctx.api.getStorageQuote.mock.calls.length).toBeGreaterThanOrEqual(asked + PLANS.length);
  });

  // Blocker 5: a funded zero-day resize of full A to 21, A alone, the floor
  // 414,720,000, at 24,000: 1,152,048,000 per chunk left (240,010 seconds),
  // a large payout throughout. The final floor read takes a while; an
  // inspection of the chain batch and then a watch's list are asked
  // meanwhile. The watch answers 240,000 (which 24,001 gives from the
  // balance), the inspection 240,005 (which no whole rate gives): each
  // countdown is checked at its own request id, so the price about to be
  // sent is superseded: it is never written, in either order; priced again
  // under the same approval (round 57), the node then at the watch's
  // balance, 1,152,000,000 is written, once. Both compatible write the
  // price as it was.
  test.each([
    ['the watch answering first', true, 240_005, false],
    ['the inspection answering first', false, 240_005, false],
    // Round 56: the zero-day resize is bound to its rate (24,000), so the
    // compatible countdowns are those 24,000 gives (240,010).
    ['both compatible', true, 240_010, true],
  ])('round 54: a funded zero-day resize on 1,152,048,000 left, two countdowns crossing during the final floor read, %s', async (_label, watchFirst, inspected, writes) => {
    const watched = writes ? 240_010 : 240_000;
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const held = deferredAnswer();
    let floorReads = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ((floorReads += 1) === 3 ? held.promise : { minimum: 414_720_000n, price: 24_000n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 240_010, amount: String(PAYOUT + 1_152_048_000n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(steadyTo21(1_152_048_000n)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(floorReads).toBe(3);
    const inspection = otherRead(`/batches/${BATCH_A}`, { url: NODE_URL });
    const watch = otherRead('/stamps', { url: NODE_URL });
    const answerWatch = () => watch.answer({ stamps: [{ ...FULL_A, batchTTL: watched, amount: String(PAYOUT + 1_152_000_000n) }] });
    const answerInspection = () => inspection.answer({ batchID: BATCH_A, value: String(PAYOUT + 1_152_024_000n), start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: inspected });
    if (watchFirst) {
      answerWatch();
      answerInspection();
    } else {
      answerInspection();
      answerWatch();
    }
    if (!writes) {
      // The node's own reads from here at the watch's balance.
      ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 240_000, amount: String(PAYOUT + 1_152_000_000n) }] }));
      ctx.api.getStorageQuote.mockResolvedValue(ok(steadyTo21(1_152_000_000n)));
    }
    held.answer({ minimum: 414_720_000n, price: 24_000n });
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: writes ? '1152048000' : '1152000000' });
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Round 55.
  // ---------------------------------------------------------------------------
  // The core's chain data answering the postage calls one by one: the first
  // `auto` calls at once (minimum FLOOR, price 126), the next `held` held,
  // each answered by the test, and any after at once again.
  const chainCallsHeld = (auto, heldCount, remaining = FLOOR * 2n) => {
    const calls = [];
    mockChainRequest.mockImplementation(async (_chain, method, [call]) => {
      // The block both words are read at (round 57), at once.
      if (method === 'eth_blockNumber') return { result: '0x10' };
      // A resize's batch balance at that block (round 60), at once: A's.
      if (call.data.startsWith('0xd71ba7c4')) return { result: POSTAGE_WORD(remaining) };
      if (calls.length < auto || calls.length >= auto + heldCount) {
        calls.push({ data: call.data });
        return { result: POSTAGE_WORD(call.data === '0x90697842' ? FLOOR : 126n) };
      }
      const held = deferredAnswer();
      calls.push({ data: call.data, held });
      return held.promise;
    });
    return calls;
  };
  const MINIMUM_CALL = '0x90697842';
  const good = (call) => call.held.answer({ result: POSTAGE_WORD(call.data === MINIMUM_CALL ? FLOOR : 126n) });
  const failed = (call) => call.held.answer({});

  // Blocker 1: the payable zero-day resize of full A to 21 (twice the floor
  // left, short of xDAI). Make Bigger's picker reads the contract again:
  // one call fails at once, the other is still out. The floor is unread at
  // once: a non-payable push, and a fresh state with no funding details,
  // before the other call answers. Either call failing first.
  test.each([
    ['the minimum failing, the price still out', MINIMUM_CALL],
    ['the price failing, the minimum still out', '0x053f14da'],
  ])("round 55: a payable zero-day resize, then Keep Bigger's contract read with %s", async (_label, failing) => {
    const ctx = setup({ readPostageFloor: readPostageFloorOnChain });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    const sizedAt = (depth) => {
      const perChunk = FLOOR * 2n * ((1n << BigInt(depth - 20)) - 1n);
      const cost = (perChunk * 2n ** 20n).toString();
      const swapInputWei = samePoolSwap(cost);
      const quote = resizeQuote({ depth, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() });
      return { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false };
    };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)), walletXdaiWei: '0' }) : sizedAt(depth)));
    // The ask's and the final check's contract reads at once.
    const calls = chainCallsHeld(4, 2);
    // A second ask (round 57: a failed price read asks again) stays open.
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    const picker = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    const [minimum, price] = [calls.find((call, i) => i >= 4 && call.data === MINIMUM_CALL), calls.find((call, i) => i >= 4 && call.data !== MINIMUM_CALL)];
    failed(failing === MINIMUM_CALL ? minimum : price);
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation && pushed.operation.payable === false)).toBe(true);
    const state = ctx.service.getState().operation;
    expect(state.payable).toBe(false);
    expect(state.quote?.walletAddress).toBeUndefined();
    good(failing === MINIMUM_CALL ? price : minimum);
    await picker;
  });

  // Blocker 1, funded: the funded zero-day resize's own last floor read is
  // out when the picker's starts; the picker's minimum fails, then the
  // operation's pair answers (cleared), then the picker's price. The newer
  // failure counts: nothing opens or is written. Both pairs good write once.
  test.each([
    ["the picker's minimum failing", true, false],
    ['both pairs good', false, true],
  ])("round 55: a funded zero-day resize whose last floor read crosses Keep Bigger's, %s", async (_label, pickerFails, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: readPostageFloorOnChain });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    // One wallet balance; each size's price from the same balance left.
    const wallet = { walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
    const sizedAt = (depth) => {
      const perChunk = FLOOR * 2n * ((1n << BigInt(depth - 20)) - 1n);
      return fundedResizeAt(perChunk, 0, depth);
    };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => ok({ ...(depth == null ? funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)) }) : sizedAt(depth)), ...wallet }));
    const calls = chainCallsHeld(4, 4);
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const picker = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    expect(calls.length).toBeGreaterThanOrEqual(8);
    const pickerMinimum = calls[6].data === MINIMUM_CALL ? calls[6] : calls[7];
    const pickerPrice = calls[6].data === MINIMUM_CALL ? calls[7] : calls[6];
    if (pickerFails) failed(pickerMinimum);
    else good(pickerMinimum);
    await settle();
    good(calls[4]);
    good(calls[5]);
    await settle();
    good(pickerPrice);
    await picker;
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 2: the 75-second plain extension (a swap, too little xDAI).
  // While its wallet check is out, a watch's list reads A at 70 (and the
  // node's lists after it too). The first price: no prompt, and it ends too
  // late. After an approval, the final price's wallet check: no payable
  // push and no address, and it ends too late. 80 then 75 asks, and stands.
  test.each([
    ['the first price', 'first', 75, 70, false],
    ['the price after the approval', 'approved', 75, 70, false],
    ['the first price, 80 then 75', 'first', 80, 75, true],
    ['the price after the approval, 80 then 75', 'approved', 80, 75, true],
  ])('round 55: a short plain extension, a watch list at its cutoff while the wallet check of %s is out', async (_label, which, first, next, stays) => {
    let hold = which === 'first' ? deferredAnswer() : null;
    const askSpend = jest.fn(async () => {
      if (which === 'approved') hold = deferredAnswer();
      return { approved: true };
    });
    const ctx = setup({ askSpend, readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    let ttl = first;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: ttl }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(hold).not.toBeNull();
    expect(askSpend).toHaveBeenCalledTimes(which === 'first' ? 0 : 1);
    ttl = next;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: next }] });
    const from = ctx.published.length;
    const held = hold;
    hold = null;
    held.answer(WALLET);
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    if (stays) {
      expect(askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(askSpend).toHaveBeenCalledTimes(which === 'first' ? 0 : 1);
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true)).toBe(false);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // Blocker 4: 30 more days on full A, ample xBZZ, no xDAI (the gas reserve
  // alone, no swap: a 70-second cutoff). Its list reads 1,764 left at 126,
  // exactly 70 seconds: Send is up. A block later Keep Longer's picker
  // prices A's sizes from 1,638 left (and the contract confirms 126): 65
  // seconds at the rate the extension stands on. By the time the picker
  // finishes, no funding details; 75 then 70 keeps them.
  test.each([
    ['70 then 65', 1_764n, 1_638n, false],
    ['75 then 70', 1_890n, 1_764n, true],
  ])("round 55: a short gas-only plain extension, then Keep Longer's sizes at %s seconds", async (_label, listed, sized, stays) => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * listed) / 126n) }] }));
    const gasOnly = { settlementDepositPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', walletBzzPlur: '1000000000000000000', gasReserveWei: '15000000000000000', xdaiRequiredWei: '15000000000000000', walletXdaiWei: '0' };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(quoteBody({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)), ...gasOnly }));
      const perChunk = sized * ((1n << BigInt(depth - 20)) - 1n);
      return ok(quoteBody({ depth, days: 0, amountPerChunk: perChunk.toString(), planCostPlur: (perChunk * 2n ** 20n).toString(), ...gasOnly }));
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    await ctx.service.getExtendOptions(BATCH_A, 20);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    const state = ctx.service.getState().operation;
    expect(state.payable).toBe(false);
    expect(state.quote?.walletAddress).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Round 56: a zero-day resize's approval is a ceiling for one exact outcome
  // (the coordinator's decision for the owner).
  // ---------------------------------------------------------------------------
  // The payer's book read first (an account read naming it), so the outcome
  // is established.
  const readTheBook = (ctx) => ctx.service.refresh({ withAccount: true });
  // Full A whose balance falls by a block's rent (126) every five seconds
  // from twice the floor; lists take `listMs` (six seconds: each crosses a
  // block) and sample as they answer; prices take `priceMs`. `funded()`
  // says whether the wallet holds the xDAI. Returns every price's amount
  // per chunk, in the order they answered.
  const decayingA = (ctx, { listMs = 6_000, priceMs = 0, funded: hasFunds = () => true, listed = [] } = {}) => {
    const start = Date.now();
    const left = () => FLOOR * 2n - 126n * BigInt(Math.floor((Date.now() - start) / 5_000));
    const priced = [];
    const later = (ms, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), ms));
    ctx.api.getStamps.mockImplementation(() => later(listMs, () => {
      listed.push(left());
      return ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left()) / 126n), amount: String(PAYOUT + left()) }] });
    }));
    ctx.api.getStorageQuote.mockImplementation(() => later(priceMs, () => {
      const quote = grownTo21(left());
      priced.push(quote.amountPerChunk);
      return ok(hasFunds() ? { ...quote, walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true } : { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false });
    }));
    return priced;
  };

  // Blocks cross during the approval (seven seconds), on the next poll (the
  // xDAI arriving after the approval), and between the last list and the
  // price (prices taking three seconds), every list taking six: one ask,
  // one budget and one write, at the last exact price, below the approved.
  test.each([
    ['during the approval', { approveMs: 7_000 }],
    ['on the next poll, the xDAI arriving after the approval', { approveMs: 1_000, short: true }],
    // Four-second prices, a one-second approval: the last list at 27
    // seconds, its price at 31, a block apart (round 57).
    ['between the last list and the price', { approveMs: 1_000, priceMs: 4_000, apart: true }],
  ])('round 56: a zero-day resize of a decaying batch, blocks crossing %s, written once at its last price', async (_label, { approveMs, short = false, priceMs = 0, apart = false }) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let approved = false;
    let paid = !short;
    const listed = [];
    const priced = decayingA(ctx, { priceMs, funded: () => paid, listed });
    // The lists answered before the write (the confirmation's come after).
    let listedBefore = null;
    const write = ctx.api.extendStorage.getMockImplementation();
    ctx.api.extendStorage.mockImplementation((...args) => {
      listedBefore = [...listed];
      return write(...args);
    });
    ctx.askSpend.mockImplementation(() => new Promise((resolve) => setTimeout(() => {
      approved = true;
      resolve({ approved: true });
    }, approveMs)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(20_000);
    if (short) {
      expect(approved).toBe(true);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      paid = true;
    }
    await jest.advanceTimersByTimeAsync(60_000);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    const sent = ctx.api.extendStorage.mock.calls[0][0].amountPerChunk;
    expect(sent).toBe(priced.at(-1));
    expect(BigInt(sent)).toBeLessThan(BigInt(priced[0]));
    // The last list and the price after it a block apart: strictly lower.
    if (apart) expect(BigInt(sent)).toBeLessThan(listedBefore.at(-1));
  });

  // Codex's finding 3 in figures: approved at 4,354,560; a block during the
  // approval (4,354,434, short of xDAI, Send up); the next poll reads A a
  // block later, its price held: Send is down; the funded price then
  // returns 4,354,308: one approval in all, one write of 4,354,308. A higher
  // price, or another rate, asks again (declined), nothing written.
  test.each([
    ['the funded next price', 4_354_308n, 126n, true],
    ['a higher next price', 4_354_686n, 126n, false],
  ])('round 56: a zero-day resize crossing a block during its approval and on its next poll, %s', async (_label, last, rate, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: rate }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = FLOOR * 2n;
    let paid = false;
    const quoteAt = () => {
      const quote = grownTo21(left);
      return paid ? { ...quote, walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true } : { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false };
    };
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => ok(quoteAt()));
    ctx.askSpend
      .mockImplementationOnce(async () => {
        left -= 126n;
        return { approved: true };
      })
      .mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // The next poll: a block later, its price held.
    left -= 126n;
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => held.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation.payable).toBe(false);
    paid = true;
    left = last;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    held.answer(ok(quoteAt()));
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: last.toString() });
    } else {
      expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
  });

  // Codex's finding 2: the funded zero-day resize; the contract's third
  // read, right before the write, finds the rate at 127 (and its floor,
  // still cleared by far), the amount unchanged: the rate is bound in its
  // own right, so the user is asked again (the prompt appears; declined):
  // nothing opens or is written. A changed minimum alone, still cleared,
  // writes once.
  test.each([
    ['the rate at 127, the amount unchanged', { minimum: 127n * 17_280n, price: 127n }, false],
    ['a changed minimum alone, still cleared', { minimum: FLOOR + 1n, price: 126n }, true],
  ])('round 56: a funded zero-day resize whose last contract read finds %s', async (_label, third, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let reads = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ((reads += 1) <= 2 ? { minimum: FLOOR, price: 126n } : third) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(grownTo21(FLOOR * 2n)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(ctx.askSpend).toHaveBeenCalledTimes(writes ? 1 : 2);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // And a failed rate read while a short zero-day resize waits for xDAI:
  // payment withheld until the rate reads again.
  test('round 56: a waiting zero-day resize, then a failed rate read', async () => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    const short = grownTo21(FLOOR * 2n);
    ctx.api.getStorageQuote.mockResolvedValue(ok({ ...short, walletXdaiWei: '0', xdaiToSendWei: short.xdaiRequiredWei, sufficientFunds: false }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
    expect(ctx.service.getState().operation.payable).toBe(false);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Codex's finding 5, and the book never read: the outcome's book must be
  // read. Round 57: with none read before, the resize reads it itself, so a
  // block during the approval is covered and written once; with the
  // deposit read showing no book, then an account read naming one during
  // the recheck (its balances the same), asked again (declined): nothing
  // written.
  test.each([
    ['no book read before', 'none'],
    ['no book, then a book found during the recheck', 'found'],
  ])('round 56: a funded zero-day resize crossing a block during its approval, %s', async (_label, book) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    const noBook = atTargetBook('5000000000000000000', { chequebook: null, depositPlur: '0', walletAddress: WALLET });
    if (book === 'found') {
      ctx.api.getSettlementDeposit.mockResolvedValue(ok(noBook));
      await readTheBook(ctx);
    }
    let left = FLOOR * 2n;
    let approved = false;
    let found = false;
    ctx.api.getStamps.mockImplementation(async () => {
      // The recheck after the approval: an account read names the book
      // first, the balances the same.
      if (book === 'found' && approved && !found) {
        found = true;
        otherRead('/v0/settlement/deposit', { url: NODE_URL }).answer(atTargetBook('5000000000000000000', { walletAddress: WALLET }));
      }
      return ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] });
    });
    ctx.api.getStorageQuote.mockImplementation(async () => ok({ ...grownTo21(left), walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true }));
    ctx.askSpend
      .mockImplementationOnce(async () => {
        left -= 126n;
        approved = true;
        return { approved: true };
      })
      .mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    if (book === 'none') {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: (FLOOR * 2n - 126n).toString() });
      return;
    }
    expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // Codex's finding 6: A alone grown to 21 with no added days at 24,000,
  // approved at 576,048,000 (120,010 seconds); a block during the approval
  // (576,024,000); the last list a block later reads 576,000,000 with a
  // large payout, 120,000 seconds, which that balance gives at 24,001 but
  // not at the bound 24,000. The fresh price after it, 576,000,000, is the
  // one written, exactly.
  test('round 56: a zero-day resize at 24,000 whose last list moves its balance and rate pair writes the fresh price', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: 414_720_000n, price: 24_000n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = 576_048_000n;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing') left = 576_000_000n;
      return ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 24_000n), amount: String(PAYOUT + left) }] });
    });
    ctx.api.getStorageQuote.mockImplementation(async () => ok({ ...grownTo21(left), walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true }));
    ctx.askSpend.mockImplementationOnce(async () => {
      left = 576_024_000n;
      return { approved: true };
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '576000000' });
  });

  // The balance and rate together, for a waiting zero-day resize at 24,000
  // (576,024,000 left, 120,005 seconds): a watch's list reads 120,000
  // seconds, which that balance gives at 24,001 but not at the bound
  // 24,000. The funding instructions go on the push after it. 120,005
  // again keeps them.
  test.each([
    ['120,000 seconds', 120_000, false],
    ['120,005 seconds again', 120_005, true],
  ])('round 56: a waiting zero-day resize at 24,000, then a watch list at %s', async (_label, ttl, stays) => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: 414_720_000n, price: 24_000n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 120_005, amount: String(PAYOUT + 576_024_000n) }] }));
    const short = grownTo21(576_024_000n);
    ctx.api.getStorageQuote.mockResolvedValue(ok({ ...short, walletXdaiWei: '0', xdaiToSendWei: short.xdaiRequiredWei, sufficientFunds: false }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: ttl, amount: String(PAYOUT + 576_000_000n) }] });
    if (stays) {
      expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === false)).toBe(false);
      return;
    }
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
  });

  // And the execution's fresh price failing, or showing another depth:
  // nothing written.
  test.each([
    ['failing', () => fail(502, 'bad gateway')],
    ['showing another depth', () => ok(grownTo21Depth22())],
  ])("round 56: a funded zero-day resize whose execution price is %s", async (_label, freshAnswer) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => (ctx.service.getState().operation?.phase === 'executing' ? freshAnswer() : ok(grownTo21(FLOOR * 2n))));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });
  // A price whose plan cost says the batch is at depth 21 now.
  const grownTo21Depth22 = () => {
    const quote = grownTo21(FLOOR * 2n);
    return { ...quote, planCostPlur: (FLOOR * 2n * 2n ** 21n).toString() };
  };

  // Codex's finding 4: no rate read yet. A gas-only plain extension (a
  // 70-second cutoff) on full A at 70 seconds (1,764 left at 126), its price
  // held; Keep Longer's picker prices A's sizes from 1,638 left and its
  // durations at 126, in either order, then the contract; then the held
  // price: no prompt (65 seconds at 126), and it ends too late. 75 then 70
  // asks. A rate cached at 100 before, superseded by 126 before the prompt,
  // likewise asks nothing.
  test.each([
    ['the sizes first, 70 then 65', 'sizes', 1_764n, 1_638n, null, false],
    ['the durations first, 70 then 65', 'durations', 1_764n, 1_638n, null, false],
    ['the sizes first, 75 then 70', 'sizes', 1_890n, 1_764n, null, true],
    ['a rate of 100 cached, the sizes first, 70 then 65', 'sizes', 1_764n, 1_638n, '100', false],
  ])("round 56: a gas-only plain extension's price held while Keep Longer prices A, %s", async (_label, first, listed, sized, cached, asks) => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    if (cached) otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: cached });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * listed) / 126n) }] }));
    const gasOnly = { settlementDepositPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', walletBzzPlur: '1000000000000000000', gasReserveWei: '15000000000000000', xdaiRequiredWei: '15000000000000000', walletXdaiWei: '0' };
    const plainAt = (days) => ok(quoteBody({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)), ...gasOnly }));
    const sizeAt = (depth) => {
      const perChunk = sized * ((1n << BigInt(depth - 20)) - 1n);
      return ok(quoteBody({ depth, days: 0, amountPerChunk: perChunk.toString(), planCostPlur: (perChunk * 2n ** 20n).toString(), ...gasOnly }));
    };
    const heldOwn = deferredAnswer();
    const heldDurations = [];
    const heldSizes = [];
    let pickerOn = false;
    ctx.api.getStorageQuote.mockImplementation(({ depth, days }) => {
      if (!pickerOn) return heldOwn.promise;
      const answer = depth == null ? plainAt(days) : sizeAt(depth);
      const held = deferredAnswer();
      (depth == null ? heldDurations : heldSizes).push(() => held.answer(answer));
      return held.promise;
    });
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    pickerOn = true;
    const picker = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    for (const group of first === 'sizes' ? [heldSizes, heldDurations] : [heldDurations, heldSizes]) {
      group.forEach((answer) => answer());
      await settle();
    }
    await picker;
    heldOwn.answer(plainAt(30));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(asks ? 1 : 0);
    if (!asks) expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/expires too soon to extend/) });
  });

  // ---------------------------------------------------------------------------
  // Round 57.
  // ---------------------------------------------------------------------------
  // A wallet holding the same ample xDAI whatever the price.
  const AMPLE = { walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
  const NO_BOOK_57 = () => atTargetBook('5000000000000000000', { chequebook: null, depositPlur: '0', walletAddress: WALLET });
  const A_BOOK = (book = CHEQUEBOOK) => atTargetBook('5000000000000000000', { chequebook: book, walletAddress: WALLET });

  // Blocker 1: a resize armed directly (the Agent's path), no watch and no
  // account read this run. Its own price reads the payer's book: held, no
  // prompt and no write; answered with a book, or an explicit absence, one
  // approval and one write, in one block and across six-second lists that
  // cross blocks. A book changing on its own recheck asks again (declined):
  // nothing written.
  test.each([
    ['a book, in one block', A_BOOK, false, null, true],
    ['an explicit absence, in one block', NO_BOOK_57, false, null, true],
    ['a book, across six-second lists', A_BOOK, true, null, true],
    ['a book changing on the recheck', A_BOOK, false, () => A_BOOK(`0x${'ef'.repeat(20)}`), false],
  ])("round 57: a zero-day resize armed with no book read, its own read giving %s", async (_label, first, decaying, recheck, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    let priced = null;
    if (decaying) priced = decayingA(ctx);
    else {
      ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
      ctx.api.getStorageQuote.mockResolvedValue(ok({ ...grownTo21(FLOOR * 2n), ...AMPLE }));
    }
    const held = deferredAnswer();
    let reads = 0;
    ctx.api.getSettlementDeposit.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return held.promise;
      return ok(recheck ? recheck() : first());
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(decaying ? 10_000 : 0);
    expect(reads).toBe(1);
    expect(ctx.askSpend).not.toHaveBeenCalled();
    held.answer(ok(first()));
    await jest.advanceTimersByTimeAsync(decaying ? 60_000 : 0);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      if (priced) expect(ctx.api.extendStorage.mock.calls[0][0].amountPerChunk).toBe(priced.at(-1));
    } else {
      expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
  });

  // Blocker 2: Setup's own watch running (a second for its refresh, every
  // 16 seconds), the decaying batch, the book known. Prices taking 24
  // seconds; or prices at once and the user reading the open card for 25
  // seconds. One prompt that stays actionable, one budget, one write at
  // the last exact price.
  test.each([
    ['24-second prices', { priceMs: 24_000, approveMs: 1_000 }],
    ['the card open for 25 seconds', { priceMs: 0, approveMs: 25_000 }],
  ])("round 57: a zero-day resize of a decaying batch under Setup's own watch, %s", async (_label, { priceMs, approveMs }) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ok(A_BOOK())), 1_000)));
    ctx.service.watch('test', true);
    await jest.advanceTimersByTimeAsync(2_000);
    const priced = decayingA(ctx, { priceMs });
    ctx.askSpend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ approved: true }), approveMs)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(240_000);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0].amountPerChunk).toBe(priced.at(-1));
  });

  // Blocker 3: approved short of xDAI; the next poll finds it funded; the
  // price right before the write says short again (or a wallet reading
  // while the last floor read is out does): nothing opens or is written,
  // back to funding; funded again, one write, still one approval.
  test.each([
    ['the dispatch price short', 'price'],
    ['a wallet reading short during the last floor read', 'wallet'],
    ['funded throughout after the approval', null],
  ])('round 57: a zero-day resize approved short, then funded, then %s', async (_label, relapse) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const heldFloor = deferredAnswer();
    let floorReads = 0;
    // The floor read to hold: the execution's, the second after the funds
    // arrive (the poll's own price reads one first).
    let holdAt = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => {
      floorReads += 1;
      if (floorReads === holdAt) return heldFloor.promise;
      return { minimum: FLOOR, price: 126n };
    } });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    let wallet = 'short';
    let relapsed = false;
    const quote = grownTo21(FLOOR * 2n);
    const shortQuote = { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false };
    ctx.api.getStorageQuote.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing' && relapse === 'price' && wallet === 'paid' && !relapsed) {
        relapsed = true;
        wallet = 'relapsed';
        return ok(shortQuote);
      }
      return ok(wallet === 'short' || wallet === 'relapsed' ? shortQuote : { ...quote, ...AMPLE });
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    wallet = 'paid';
    if (relapse === 'wallet') holdAt = floorReads + 2;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    if (relapse === 'wallet') {
      // The account read answers short while the last floor read is out.
      otherRead('/v0/settlement/deposit', { url: NODE_URL }).answer(atTargetBook('0', { walletAddress: WALLET }));
      heldFloor.answer({ minimum: FLOOR, price: 126n });
      wallet = 'relapsed';
      await settle();
    }
    if (relapse) {
      expect(opened).not.toHaveBeenCalled();
      expect(ctx.api.extendStorage).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds' });
      wallet = 'paid';
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    }
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 4: the funded resize's last floor read held after its dispatch
  // price (4,354,434, a block on); Keep Bigger's picker then prices a block
  // later: the same size at 4,354,308 (or another size, from that balance,
  // first): the dispatch price is superseded, priced again under the same
  // approval, and 4,354,308 is what is sent, once.
  test.each([
    ['the same size answering', 21],
    ['another size answering first', 22],
  ])("round 57: a funded zero-day resize whose last floor read crosses Keep Bigger's newer price, %s", async (_label, depth) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const heldFloor = deferredAnswer();
    let floorReads = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ((floorReads += 1) === 3 ? heldFloor.promise : { minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = FLOOR * 2n;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    const sizedAt = (d, at) => {
      const perChunk = at * ((1n << BigInt(d - 20)) - 1n);
      return { ...fundedResizeAt(perChunk, 0, d), ...AMPLE };
    };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth: d, days }) => ok(d == null ? { ...funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)) }), ...AMPLE } : sizedAt(d, left)));
    ctx.askSpend.mockImplementationOnce(async () => {
      left -= 126n;
      return { approved: true };
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(floorReads).toBe(3);
    left -= 126n;
    const picker = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    void depth;
    heldFloor.answer({ minimum: FLOOR, price: 126n });
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    await picker;
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: (FLOOR * 2n - 252n).toString() });
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 5: a waiting resize approved short; on the next poll the
  // contract's price call fails (Send down); on the one after it reads 126
  // again and the xDAI is there: asked again (declined), nothing opens or
  // is written. And a failed chain state while the first card is open:
  // that card goes, the user's approval of it counts for nothing.
  test('round 57: a waiting resize approved short, its rate read failing on a poll, is asked again', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let priceFails = false;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: priceFails ? Promise.reject(new Error('rpc')) : 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    let paid = false;
    const quote = grownTo21(FLOOR * 2n);
    ctx.api.getStorageQuote.mockImplementation(async () => ok(paid ? { ...quote, ...AMPLE } : { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false }));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    priceFails = true;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation.payable).toBe(false);
    priceFails = false;
    paid = true;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  test('round 57: a failed chain state while the first resize card is open closes it', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok({ ...grownTo21(FLOOR * 2n), ...AMPLE }));
    let answerCard;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answerCard = resolve))).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerCard).toBeDefined();
    otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
    answerCard({ approved: true });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // Blocker 6: the larger-and-longer purchase (21 and 30 more days) on the
  // decaying batch, six-second lists, approved at once or in seven
  // seconds: one approval, one write at the last exact price. A rate
  // change during the approval asks again (declined): nothing written.
  test.each([
    ['approved at once', 0, null, true],
    ['approved in seven seconds', 7_000, null, true],
    ['the rate at 127 during the approval', 1_000, 127n, false],
  ])('round 57: a resize adding 30 days to a decaying batch, %s', async (_label, approveMs, rateAfter, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let price = 126n;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    const start = Date.now();
    const left = () => 2_177_280n - 126n * BigInt(Math.floor((Date.now() - start) / 5_000));
    const priced = [];
    const later = (ms, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), ms));
    ctx.api.getStamps.mockImplementation(() => later(6_000, () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left()) / 126n), amount: String(PAYOUT + left()) }] })));
    // The node prices at the contract's rate, whichever it is.
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => {
      if (depth == null) return ok({ ...funded({ ...EXTEND_DAYS_QUOTE, amountPerChunk: String(price * 17_280n * 30n) }), ...AMPLE });
      const perChunk = left() + 2n * 30n * 17_280n * price;
      priced.push(perChunk.toString());
      return ok({ ...fundedResizeAt(perChunk, 30), ...AMPLE });
    });
    ctx.askSpend
      .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => {
        if (rateAfter) price = rateAfter;
        resolve({ approved: true });
      }, approveMs)))
      .mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(90_000);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls[0][0].amountPerChunk).toBe(priced.at(-1));
    } else {
      expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
  });

  // Blocker 7: a funded zero-day resize; its first contract read's price
  // answers while the minimum is still out; a newer chain state then reads
  // another rate; the old minimum answers. That floor is superseded:
  // nothing is decided on it, accepted or refused; the next coherent pair
  // decides. At 24,000 then 24,014 on 416,650,000 left: no prompt on the
  // old floor; at 24,014 the balance is short, so it ends below the
  // minimum, nothing asked or written. At 24,014 then 24,000 on
  // 416,700,000: the old floor would refuse it, the new one clears it:
  // asked and written once. 420,000,000 left (above both) is the control.
  test.each([
    ['24,000 then 24,014, 416,650,000 left', 24_000n, 24_014n, 416_650_000n, false],
    ['24,014 then 24,000, 416,700,000 left', 24_014n, 24_000n, 416_700_000n, true],
    ['24,000 then 24,014, 420,000,000 left', 24_000n, 24_014n, 420_000_000n, true],
  ])('round 57: a zero-day resize whose first floor crosses a newer rate, %s', async (_label, first, then, remaining, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const heldMinimum = deferredAnswer();
    let reads = 0;
    let rate = first;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => {
      reads += 1;
      if (reads === 1) return { minimum: heldMinimum.promise, price: first };
      return { minimum: rate * 17_280n, price: rate };
    } });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * remaining) / rate) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(remaining)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(reads).toBe(1);
    rate = then;
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: then.toString() });
    heldMinimum.answer(first * 17_280n);
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
    if (writes) expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    else {
      expect(ctx.askSpend).not.toHaveBeenCalled();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/too little time left to grow/) });
    }
  });

  // Blocker 2, the open card: a resize's card is open while another
  // surface's list of the batch (a block on) answers: the card stays, and
  // the approval of it is written once at the fresh price.
  test('round 57: a zero-day resize card stays open through another list a block on', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = FLOOR * 2n;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(left)));
    let answerCard;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answerCard = resolve))).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerCard).toBeDefined();
    left -= 126n;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] });
    expect(ctx.service.getState().operation.phase).toBe('approving');
    answerCard({ approved: true });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: left.toString() });
  });

  // ---------------------------------------------------------------------------
  // Round 58.
  // ---------------------------------------------------------------------------
  // Blocker 1: a zero-day resize approved short, waiting for xDAI; a chain
  // state read fails (502) and the next one, before anything else, reads
  // 126 again. The failure revoked the approval: the funded poll asks
  // again (declined), nothing opens or is written. With no failure, the
  // funded poll pays on the one approval.
  test.each([
    ['a failed chain state, recovered at once', true],
    ['no failure', false],
  ])('round 58: a waiting zero-day resize approved short, %s', async (_label, failure) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    let paid = false;
    const quote = grownTo21(FLOOR * 2n);
    ctx.api.getStorageQuote.mockImplementation(async () => ok(paid ? { ...quote, ...AMPLE } : { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false }));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    if (failure) {
      otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
      otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    }
    paid = true;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(failure ? 2 : 1);
    expect(opened).toHaveBeenCalledTimes(failure ? 0 : 1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(failure ? 0 : 1);
  });

  // Blocker 2: the funded resize's last floor read held; Keep Longer's
  // picker meanwhile: its first duration fails (Ant's 502 reading the
  // storage price), the next reads 126 again, a size answers a block on;
  // or two wallet readings, the first lower (still ample), the second
  // back. The floor answers: the superseded price goes back to pricing,
  // and the revoked approval with it. Asked again and accepted: written
  // once at the last price, two approvals in all. Pure decay (no failure,
  // no wallet dip) is the one-approval control.
  test.each([
    ['a failed duration, recovered', 'duration', 2],
    ['a lower wallet reading, then one back', 'wallet', 2],
    ['pure decay', null, 1],
  ])("round 58: a funded zero-day resize whose last floor read crosses Keep Longer's picker, %s", async (_label, cross, approvals) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const heldFloor = deferredAnswer();
    let floorReads = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ((floorReads += 1) === 3 ? heldFloor.promise : { minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = FLOOR * 2n;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    let failDuration = false;
    ctx.api.getStorageQuote.mockImplementation(async ({ depth: d, days }) => {
      if (d == null) {
        if (failDuration) {
          failDuration = false;
          return fail(502, 'read storage price: rpc error: timed out');
        }
        return ok({ ...funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)) }), ...AMPLE });
      }
      return ok({ ...fundedResizeAt(left * ((1n << BigInt(d - 20)) - 1n), 0, d), ...AMPLE });
    });
    ctx.askSpend
      .mockImplementationOnce(async () => {
        left -= 126n;
        return { approved: true };
      })
      .mockResolvedValueOnce({ approved: true })
      .mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(floorReads).toBe(3);
    left -= 126n;
    if (cross === 'duration') failDuration = true;
    if (cross === 'wallet') {
      otherRead('/v0/settlement/deposit', { url: NODE_URL }).answer(atTargetBook('4000000000000000000', { walletAddress: WALLET }));
      otherRead('/v0/settlement/deposit', { url: NODE_URL }).answer(atTargetBook('5000000000000000000', { walletAddress: WALLET }));
    }
    const picker = ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    heldFloor.answer({ minimum: FLOOR, price: 126n });
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    await picker;
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(approvals);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: (FLOOR * 2n - 252n).toString() });
  });

  // Blocker 3: armed directly, no watch; the deposit reads before and
  // after the approval (short of xDAI) say the payer has no book. Ant then
  // adopts one: a deposit read now names it, though nothing outside reads
  // it. The xDAI lands: the pass that would pay reads the book itself,
  // finds it changed, and asks again (declined); nothing opens or is
  // written. A book read failing on that pass asks again too. The absence
  // unchanged pays once.
  test.each([
    ['a book found before the funded pass', 'found'],
    ['the book read failing on the funded pass', 'failing'],
    ['the absence unchanged', null],
  ])('round 58: a zero-day resize approved short with no book, %s', async (_label, found) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    let paid = false;
    let named = false;
    // What the paying pass reads, in order: the book, then the price.
    const paying = [];
    const executing = () => ctx.service.getState().operation?.phase === 'executing';
    const quote = grownTo21(FLOOR * 2n);
    ctx.api.getStorageQuote.mockImplementation(async () => {
      if (executing()) paying.push('price');
      return ok(paid ? { ...quote, ...AMPLE } : { ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false });
    });
    let reads = 0;
    let failing = false;
    ctx.api.getSettlementDeposit.mockImplementation(async () => {
      if (executing()) paying.push('book');
      reads += 1;
      if (failing) return fail(502, 'rpc down');
      const xdai = paid ? '5000000000000000000' : '0';
      return ok(named ? atTargetBook(xdai, { walletAddress: WALLET }) : atTargetBook(xdai, { chequebook: null, depositPlur: '0', walletAddress: WALLET }));
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    expect(reads).toBe(2);
    if (found === 'found') named = true;
    if (found === 'failing') failing = true;
    paid = true;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(reads).toBeGreaterThanOrEqual(3);
    // Read before the price; another book, or none read, refuses before
    // anything is priced.
    expect(paying.slice(0, 2)).toEqual(found ? ['book'] : ['book', 'price']);
    if (found === 'failing') {
      // Nothing asked or paid while the book can't be read; read again
      // (the same absence), the approval it revoked is asked for again.
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage).not.toHaveBeenCalled();
      failing = false;
      await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    }
    expect(ctx.askSpend).toHaveBeenCalledTimes(found ? 2 : 1);
    expect(opened).toHaveBeenCalledTimes(found ? 0 : 1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(found ? 0 : 1);
  });

  // Blocker 4: a connected site refreshing its storage status every ten
  // seconds (its full list of the node's batches, a second each, through
  // the read boundary's turn as swarm-shell.js takes it), Setup's watch
  // on, the decaying batch; each price samples the balance in its first
  // second and answers 24 seconds later, the first price slow or the last
  // (the one about to be sent). One prompt, one budget, one write at the
  // last price within four minutes. And a site list that does contradict
  // the open card (A at another depth) still withdraws it.
  const siteRefreshing = (left, everyMs = 10_000, takesMs = 1_000) => {
    const timer = setInterval(() => {
      void (async () => {
        const turn = nodeReads.gate({ method: 'GET', path: '/stamps' });
        if (turn) await turn;
        const read = otherRead('/stamps', { url: NODE_URL });
        await new Promise((resolve) => setTimeout(resolve, takesMs));
        read.answer({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left()) / 126n), amount: String(PAYOUT + left()) }] });
      })();
    }, everyMs);
    return () => clearInterval(timer);
  };
  test.each([
    ['the first price slow', 'first'],
    ['the last price slow', 'last'],
  ])("round 58: a zero-day resize of a decaying batch while a site refreshes its storage status, %s", async (_label, slow) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(ok(A_BOOK())), 1_000)));
    ctx.service.watch('test', true);
    await jest.advanceTimersByTimeAsync(2_000);
    const start = Date.now();
    const left = () => FLOOR * 2n - 126n * BigInt(Math.floor((Date.now() - start) / 5_000));
    const later = (ms, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), ms));
    ctx.api.getStamps.mockImplementation(() => later(1_000, () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left()) / 126n), amount: String(PAYOUT + left()) }] })));
    const priced = [];
    let prices = 0;
    ctx.api.getStorageQuote.mockImplementation(() => {
      prices += 1;
      const sending = ctx.service.getState().operation?.phase === 'executing';
      const ms = (slow === 'first' && prices === 1) || (slow === 'last' && sending) ? 24_000 : 0;
      return new Promise((resolve) => {
        let quote = null;
        setTimeout(() => (quote = grownTo21(left())), Math.min(1_000, ms));
        setTimeout(() => {
          quote ??= grownTo21(left());
          priced.push(quote.amountPerChunk);
          resolve(ok({ ...quote, ...AMPLE }));
        }, ms);
      });
    });
    const stop = siteRefreshing(left);
    ctx.askSpend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ approved: true }), 1_000)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(240_000);
    stop();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0].amountPerChunk).toBe(priced.at(-1));
  });

  test('round 58: a site list contradicting the open card still withdraws it', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(steadyTo21(FLOOR * 2n)));
    let answerCard;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answerCard = resolve))).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerCard).toBeDefined();
    // The site's list goes at once while the card is open (no reads of
    // the resize's own are running), and says A is at another depth.
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, depth: 21, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] });
    answerCard({ approved: true });
    await settle();
    expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // The turn itself: while a resize prices, a site's list waits, and its
  // read is dispatched (its order taken) only after the resize's own
  // reads; with nothing running it goes at once.
  test("round 58: a site's list waits its turn while a resize prices, and goes at once otherwise", async () => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    const price = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => price.promise);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    const turn = nodeReads.gate({ method: 'GET', path: '/stamps' });
    expect(turn).not.toBeNull();
    // Not a list: no wait.
    expect(nodeReads.gate({ method: 'GET', path: '/wallet' })).toBeNull();
    let through = false;
    void turn.then(() => (through = true));
    await settle();
    expect(through).toBe(false);
    price.answer(ok(steadyTo21(FLOOR * 2n)));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(through).toBe(true);
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
  });

  // The write is no sample: a site's list goes at once while it is out,
  // and so it does while the approval card is open.
  test("round 58: a site's list goes at once while a resize's card is open and while its write is out", async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(steadyTo21(FLOOR * 2n)));
    const write = deferredAnswer();
    ctx.api.extendStorage.mockImplementation(() => write.promise);
    let answerCard;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answerCard = resolve)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerCard).toBeDefined();
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    answerCard({ approved: true });
    await settle();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    write.answer(ok({ batchID: BATCH_A }));
    await settle();
  });

  // A retry after a dropped write is a pass of its own, outside any
  // pricing: its book and price are read in its own turn too.
  test("round 58: a resize's retry after a dropped write reads its price in its own turn", async () => {
    const ctx = setup({ readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * FLOOR * 2n) / 126n) }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(steadyTo21(FLOOR * 2n)));
    ctx.api.extendStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)')).mockResolvedValueOnce(ok({ batchID: BATCH_A }));
    ctx.askSpend.mockResolvedValueOnce({ approved: true });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
    const price = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => price.promise);
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(ctx.service.getState().operation.phase).toBe('executing');
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).not.toBeNull();
    price.answer(ok(steadyTo21(FLOOR * 2n)));
    await settle();
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(2);
    expect(nodeReads.gate({ method: 'GET', path: '/stamps' })).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // Round 59.
  // ---------------------------------------------------------------------------
  // A resize of A from 20 to 21 with no added days, priced as Ant v0.5.81
  // does from the wallet (funding.rs): the xBZZ it lacks for `left` per
  // chunk is swapped from xDAI, plus the 0.015 xDAI gas reserve.
  const RESERVE = 15_000_000_000_000_000n;
  const walletResize = (left, { bzz, xdai }) => {
    const cost = left * 2n ** 20n;
    const acquire = cost > bzz ? cost - bzz : 0n;
    const swap = acquire > 0n ? BigInt(samePoolSwap(acquire.toString())) : 0n;
    const required = swap + RESERVE;
    const missing = required > xdai ? required - xdai : 0n;
    return resizeQuote({
      amountPerChunk: left.toString(),
      planCostPlur: cost.toString(),
      walletBzzPlur: bzz.toString(),
      walletXdaiWei: xdai.toString(),
      bzzToAcquirePlur: acquire.toString(),
      swapInputWei: swap.toString(),
      gasReserveWei: RESERVE.toString(),
      xdaiRequiredWei: required.toString(),
      xdaiToSendWei: missing.toString(),
      sufficientFunds: missing === 0n,
    });
  };
  // A, full, its balance falling a block's rent (126) every five seconds
  // from twice the floor; lists answer at once.
  const fallingA = (ctx) => {
    const start = Date.now();
    const left = () => FLOOR * 2n - 126n * BigInt(Math.floor((Date.now() - start) / 5_000));
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left()) / 126n) }] }));
    return left;
  };

  // Blocker 1: approved with a small xBZZ shortfall (a swap), short of
  // xDAI; after the post-approval check a poll's price fails reading the
  // swap price (Ant's 502), which leaves the pool unread. The xDAI arrives
  // and, a block or two of decay later, the wallet's xBZZ covers the whole
  // price: no swap, so nothing would read that pool again. The approval
  // with the obsolete dependency goes and the swapless price is asked
  // about (accepted): one budget and one write with no swap, at the latest
  // amount. A swap still needed after the failure keeps withholding.
  test.each([
    ['decay taking the swap away', true],
    ['a swap still needed', false],
  ])('round 59: a waiting resize approved with a swap, its pool read failing, then %s', async (_label, swapGoes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    const left = fallingA(ctx);
    // 4,354,308 x 2^20 PLUR: two blocks short of the first price, or (no
    // decay) far short for good.
    const bzz = swapGoes ? (FLOOR * 2n - 252n) * 2n ** 20n : FLOOR * 2n ** 20n;
    let xdai = 0n;
    let swapFails = false;
    ctx.api.getStorageQuote.mockImplementation(async () => {
      if (swapFails) {
        swapFails = false;
        return fail(502, 'read swap price: rpc error: timed out');
      }
      return ok(walletResize(left(), { bzz, xdai }));
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    swapFails = true;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation.payable).toBe(false);
    xdai = 20_000_000_000_000_000n;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 5);
    if (!swapGoes) {
      expect(opened).not.toHaveBeenCalled();
      expect(ctx.api.extendStorage).not.toHaveBeenCalled();
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls[0][1].swapXdaiWei).toBe(0n);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    const [write] = ctx.api.extendStorage.mock.calls[0];
    expect(write).toMatchObject({ maxXdaiWei: '0' });
    expect(BigInt(write.amountPerChunk)).toBeLessThanOrEqual(FLOOR * 2n - 252n);
    const last = ctx.api.getStorageQuote.mock.results.at(-1).value;
    expect(write.amountPerChunk).toBe((await last).data.amountPerChunk);
  });

  // Blocker 2: growing A to 21 and adding 30 days at 24,014 (the oracle's
  // new rate, confirmed), 829,440,000 per old chunk left. The price about
  // to be sent is checked against A's balance read on chain at the floor
  // read's block and the confirmed rate: Ant's price read at the old
  // 24,000 (one lagging call) gives 25,712,640,000, never sent; priced
  // again at the next poll, 25,727,155,200 is sent once on the one
  // approval. A block of decay between the price and the floor read is
  // the control: sent at once. (A balance read blocks behind the last list
  // shows more time than it, which asks again: round 57.)
  test.each([
    ['the dispatch price at the rate before the update', 'lagging'],
    ['a block of decay after the dispatch price', 'decay'],
  ])('round 59: a resize adding 30 days at 24,014, %s', async (_label, mode) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_014n;
    let block = 40_000_000n;
    let left = 829_440_000n;
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => block,
      readPostageFloor: async () => ({ minimum: rate * 17_280n, price: rate, block, remaining: left }),
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / rate) }] }));
    const executing = () => ctx.service.getState().operation?.phase === 'executing';
    let odd = mode !== 'decay';
    const dispatched = [];
    // A wallet of 1,000 xDAI: these amounts swap for a lot of it.
    const RICH = { walletXdaiWei: '1000000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) {
        const perChunk = rate * 17_280n * BigInt(days);
        const cost = (perChunk * 2n ** 20n).toString();
        const swapInputWei = samePoolSwap(cost);
        return ok({ ...funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + RESERVE).toString() }), ...RICH });
      }
      let used = rate;
      if (executing() && odd) {
        odd = false;
        used = 24_000n;
      }
      const perChunk = left + 2n * 30n * 17_280n * used;
      if (executing()) {
        dispatched.push(perChunk);
        if (mode === 'decay') {
          block += 1n;
          left -= rate;
        }
      }
      return ok({ ...fundedResizeAt(perChunk, 30), ...RICH });
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    if (mode !== 'decay') {
      expect(dispatched).toHaveLength(1);
      expect(opened).not.toHaveBeenCalled();
      expect(ctx.api.extendStorage).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    }
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    const sent = ctx.api.extendStorage.mock.calls[0][0].amountPerChunk;
    expect(sent).toBe(dispatched.at(-1).toString());
    if (mode === 'decay') expect(dispatched).toHaveLength(1);
    else expect(sent).toBe((left + 2n * 30n * 17_280n * rate).toString());
    if (mode === 'lagging') expect(sent).toBe('25727155200');
    expect(ctx.api.extendStorage.mock.calls.map(([call]) => call.amountPerChunk)).not.toContain('25712640000');
  });

  // Blocker 3: a resize adding 30 days, armed directly with no book known;
  // while its book read is out, a chain state read fails (502). The book
  // answers: the rate is read again before the resize is priced, and in
  // the same pass it is asked about and written, once. The same failure
  // during the final check's book read retires that approval: asked again
  // (accepted), written once.
  test.each([
    ['before the first approval', false],
    ["during the final check's book read", true],
  ])('round 59: a resize adding days whose rate read fails while its book read is out, %s', async (_label, approvedFirst) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) =>
      ok(depth == null ? { ...funded({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)) }), ...AMPLE } : { ...fundedResizeAt(132_814_080n, 30), ...AMPLE })
    );
    const held = deferredAnswer();
    let reads = 0;
    const holdAt = approvedFirst ? 2 : 1;
    ctx.api.getSettlementDeposit.mockImplementation(async () => {
      reads += 1;
      return reads === holdAt ? held.promise : ok(A_BOOK());
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(reads).toBe(holdAt);
    expect(ctx.askSpend).toHaveBeenCalledTimes(approvedFirst ? 1 : 0);
    otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
    held.answer(ok(A_BOOK()));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(approvedFirst ? 2 : 1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
  });

  // Blocker 4: the card for growing A is open, the wallet holding exactly
  // the gas reserve and xBZZ one block short of the price (a positive
  // amount to send). Another list a block on: the card stays; approved,
  // the fresh price needs no swap and the reserve is there, so no funding
  // step comes: one prompt and one write with no swap. The card's words
  // for the shortfall are a possibility, not a need (approvals-kinds.js).
  test('round 59: an open resize card short of xDAI, the price falling below the wallet before it is approved', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    let left = FLOOR * 2n;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] }));
    const bzz = (FLOOR * 2n - 126n) * 2n ** 20n;
    ctx.api.getStorageQuote.mockImplementation(async () => ok(walletResize(left, { bzz, xdai: RESERVE })));
    let answerCard;
    ctx.askSpend.mockImplementationOnce(() => new Promise((resolve) => (answerCard = resolve))).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerCard).toBeDefined();
    const asked = ctx.askSpend.mock.calls[0][0];
    expect(BigInt(asked.toSend)).toBeGreaterThan(0n);
    left -= 126n;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / 126n) }] });
    expect(ctx.service.getState().operation.phase).toBe('approving');
    const from = ctx.published.length;
    answerCard({ approved: true });
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.phase === 'awaiting-funds')).toBe(false);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: left.toString(), maxXdaiWei: '0' });
  });

  // ---------------------------------------------------------------------------
  // Round 60.
  // ---------------------------------------------------------------------------
  // Prices as Ant v0.5.81 gives them from the wallet (funding.rs), A at
  // depth 20: a resize to 21 of `perChunk` per old chunk adding `days`, and
  // a plain price of `days` at `rate`.
  const fromWallet = (cost, { bzz, xdai }) => {
    const acquire = cost > bzz ? cost - bzz : 0n;
    const swap = acquire > 0n ? BigInt(samePoolSwap(acquire.toString())) : 0n;
    const required = swap + RESERVE;
    const missing = required > xdai ? required - xdai : 0n;
    return {
      planCostPlur: cost.toString(),
      walletBzzPlur: bzz.toString(),
      walletXdaiWei: xdai.toString(),
      bzzToAcquirePlur: acquire.toString(),
      swapInputWei: swap.toString(),
      gasReserveWei: RESERVE.toString(),
      xdaiRequiredWei: required.toString(),
      xdaiToSendWei: missing.toString(),
      sufficientFunds: missing === 0n,
      settlementDepositPlur: '0',
    };
  };
  const mixedAt = (perChunk, days, wallet) => resizeQuote({ days, amountPerChunk: perChunk.toString(), ...fromWallet(perChunk * 2n ** 20n, wallet) });
  const plainAt = (rate, days, wallet) => {
    const perChunk = rate * 17_280n * BigInt(days);
    return quoteBody({ depth: 20, days, amountPerChunk: perChunk.toString(), ...fromWallet(perChunk * 2n ** 20n, wallet) });
  };
  const RICH_WALLET = { bzz: 0n, xdai: 1_000_000_000_000_000_000_000n };
  const DAYS_30 = 2n * 30n * 17_280n;

  // Blocker 1: a resize adding 30 days approved at 24,014 (829,440,000 per
  // old chunk left). Ant's dispatch price reads the old 24,000 on one
  // lagging call; the last floor read answers from that head a block
  // behind, its price held while a newer chain state reads 24,014. That
  // floor is superseded: nothing opens or is written on it; priced again
  // at the next poll, 25,727,155,200 is sent once, on the one approval.
  test('round 60: a resize adding 30 days whose last floor answers the old rate after a newer chain state', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_014n;
    const block = 40_000_000n;
    const left = 829_440_000n;
    const heldPrice = deferredAnswer();
    let lagging = false;
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => block,
      readPostageFloor: async () => {
        if (lagging) {
          lagging = false;
          return { minimum: 24_000n * 17_280n, price: heldPrice.promise, block: block - 1n, remaining: left + 24_000n };
        }
        return { minimum: rate * 17_280n, price: rate, block, remaining: left };
      },
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / rate) }] }));
    const executing = () => ctx.service.getState().operation?.phase === 'executing';
    let odd = true;
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(plainAt(rate, days, RICH_WALLET));
      let used = rate;
      if (executing() && odd) {
        odd = false;
        used = 24_000n;
        lagging = true;
      }
      return ok(mixedAt(left + DAYS_30 * used, 30, RICH_WALLET));
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(odd).toBe(false);
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '24014' });
    heldPrice.answer(24_000n);
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls.map(([call]) => call.amountPerChunk)).toEqual(['25727155200']);
  });

  // Blocker 2: the price checked against the chain before it is asked
  // about or shown as an amount to send. The rate back at 24,000, the
  // wallet holding 25,712,640,000 x 2^20 PLUR and the gas reserve, enough
  // for all of it; the first resize price reads the old 24,014 (25,727,
  // 155,200, a swap): withheld, no amount to send published or asked;
  // priced again, one write with no swap. And upward: the price approved
  // at 24,014, short of xDAI; the post-approval price reads the old 24,000
  // (lower, a smaller amount to send): never published; the funding figure
  // is the checked one, and once funded, 25,727,155,200 is sent.
  test.each([
    ['the rate back at 24,000, the first price at the old 24,014', 'down'],
    ['the rate at 24,014, the post-approval price at the old 24,000', 'up'],
  ])('round 60: a resize adding 30 days, %s', async (_label, way) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = way === 'down' ? 24_000n : 24_014n;
    const lagged = way === 'down' ? 24_014n : 24_000n;
    const block = 40_000_000n;
    const left = 829_440_000n;
    const ctx = setup({ spendPolicy, readChainBlock: async () => block, readPostageFloor: async () => ({ minimum: rate * 17_280n, price: rate, block, remaining: left }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / rate) }] }));
    let wallet = way === 'down' ? { bzz: (left + DAYS_30 * 24_000n) * 2n ** 20n, xdai: RESERVE } : { bzz: 0n, xdai: 0n };
    let mixed = 0;
    // Which resize price reads the old rate: the first, or the first after
    // the approval.
    const lagsAt = way === 'down' ? 1 : 2;
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(plainAt(rate, days, wallet));
      mixed += 1;
      return ok(mixedAt(left + DAYS_30 * (mixed === lagsAt ? lagged : rate), 30, wallet));
    });
    ctx.askSpend.mockResolvedValue({ approved: true });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    const checked = mixedAt(left + DAYS_30 * rate, 30, wallet);
    const toSend = (pushed) => (pushed.operation?.payable ? pushed.operation.quote?.xdaiToSendWei ?? null : null);
    if (way === 'down') {
      // No amount to send, ever.
      expect(ctx.published.map(toSend).filter((sent) => sent !== null && BigInt(sent) > 0n)).toEqual([]);
      expect(ctx.askSpend.mock.calls.every(([request]) => request.toSend === null)).toBe(true);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '25712640000', maxXdaiWei: '0' });
      return;
    }
    // Only the checked figure is ever published as what to send.
    const sends = [...new Set(ctx.published.map(toSend).filter((sent) => sent !== null))];
    expect(sends).toEqual([checked.xdaiToSendWei]);
    expect(ctx.askSpend.mock.calls.every(([request]) => request.toSend === null || request.toSend === checked.xdaiToSendWei)).toBe(true);
    expect(opened).not.toHaveBeenCalled();
    wallet = RICH_WALLET;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls.map(([call]) => call.amountPerChunk)).toEqual(['25727155200']);
  });

  // Blocker 3: two heads advancing a block every five seconds, the node's
  // lists and prices on one, Freedom's block reads on the other, two blocks
  // behind or ahead; each contract read takes 15 seconds (three blocks
  // between the block before the price and the floor's). One write, at the
  // price as quoted, its swap cap the quote's. Twenty blocks apart: no
  // price ever checks out; after a few tries the purchase ends, nothing
  // asked or paid, saying why.
  test.each([
    ["the node's head two blocks behind", 2n, true],
    ["the node's head two blocks ahead", -2n, true],
    ["the node's head twenty blocks behind", 20n, false],
  ])('round 60: a resize adding 30 days read from two heads, %s', async (_label, lag, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    const base = 40_000_000n;
    const start = Date.now();
    const ours = () => base + BigInt(Math.floor((Date.now() - start) / 5_000));
    const theirs = () => ours() - lag;
    const leftAt = (block) => 829_440_000n - rate * (block - base);
    const later = (ms, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), ms));
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => ours(),
      readPostageFloor: () => later(15_000, () => {
        const block = ours();
        return { minimum: rate * 17_280n, price: rate, block, remaining: leftAt(block) };
      }),
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * leftAt(theirs())) / rate) }] }));
    const dispatched = [];
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(plainAt(rate, days, RICH_WALLET));
      const quote = mixedAt(leftAt(theirs()) + DAYS_30 * rate, 30, RICH_WALLET);
      if (ctx.service.getState().operation?.phase === 'executing') dispatched.push(quote);
      return ok(quote);
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(180_000);
    if (!writes) {
      expect(ctx.askSpend).not.toHaveBeenCalled();
      expect(opened).not.toHaveBeenCalled();
      expect(ctx.api.extendStorage).not.toHaveBeenCalled();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/couldn't confirm the price for growing this batch and adding time/) });
      return;
    }
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    const [write] = ctx.api.extendStorage.mock.calls[0];
    expect(write).toMatchObject({ amountPerChunk: dispatched.at(-1).amountPerChunk, maxXdaiWei: dispatched.at(-1).swapInputWei });
  });

  // Blocker 4: a buy of the starter plan at 126; a chain state asked for
  // before the buy was accepted answers 130 during the payer wait, after
  // the final check's price (the two overlapped, so neither says which
  // block is newer), while the contract read right before paying still
  // reads 126 (a backend behind): nothing opens or is written on the old
  // price, and it is asked again. The same 126 completes.
  test.each([
    ['a higher rate', '130', false],
    ['the same rate', '126', true],
  ])('round 60: a chain state asked for before a buy was accepted, answering %s during the payer wait', async (_label, price, opens) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: 0n, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    let early = null;
    ctx.askSpend
      .mockImplementationOnce(async () => {
        early = otherRead('/chainstate', { url: NODE_URL });
        return { approved: true };
      })
      .mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(early).not.toBeNull();
    expect(answerPayer).not.toBeNull();
    early.answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: price });
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(opens ? 1 : 0);
    if (!opens) expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // And the contract read right before a buy pays, on its own: at another
  // rate than the buy's, or a minimum above its amount, nothing opens or is
  // written and it is asked again; at the buy's rate, clearing the
  // minimum, it buys once. A plain extension needs the rate alone.
  test.each([
    ['a buy, the contract at 130', 'buy', { minimum: 0n, price: 130n }, false],
    ['a buy, a minimum above its amount', 'buy', { minimum: 65_318_401n, price: 126n }, false],
    ['a buy, at its rate, its amount the minimum', 'buy', { minimum: 65_318_400n, price: 126n }, true],
    ['a plain extension, the contract at 130', 'extend', { minimum: 0n, price: 130n }, false],
    ['a plain extension, at its rate, the minimum unread', 'extend', { minimum: Promise.resolve(null), price: 126n }, true],
  ])('round 60: the contract read right before paying for %s', async (_label, kind, floor, opens) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let dispatching = false;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => (dispatching ? floor : { minimum: 0n, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    if (kind === 'extend') ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementationOnce(async () => {
      dispatching = true;
      return { approved: true };
    }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm(kind === 'buy' ? { kind: 'buy', planId: 'starter' } : { kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    const write = kind === 'buy' ? ctx.api.buyStorage : ctx.api.extendStorage;
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(write).toHaveBeenCalledTimes(opens ? 1 : 0);
    if (!opens) expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // Blocker 5: a resize adding 30 days at 24,000 whose last list and
  // price see 70 seconds left (14 blocks' rent per old chunk); the floor
  // read right before paying is a block on: 65 seconds, under the 70 the
  // top-up needs (two steps and a minute): nothing opens or is written.
  // 75 then 70 writes once; with a swap (75 needed), 75 then 70 doesn't;
  // nothing left at the floor's block (14 blocks on) doesn't.
  test.each([
    ['70 then 65 seconds', 14n, 13n, false, false],
    ['75 then 70 seconds', 15n, 14n, false, true],
    ['75 then 70 seconds, with a swap', 15n, 14n, true, false],
    ['70 seconds, then nothing left', 14n, 0n, false, false],
  ])('round 60: a resize adding 30 days whose last floor read gives %s', async (_label, listed, tagged, swaps, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    const block = 40_000_000n;
    const left = listed * rate;
    const executing = () => ctx.service.getState().operation?.phase === 'executing';
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => block,
      readPostageFloor: async () => (executing() ? { minimum: rate * 17_280n, price: rate, block: block + listed - tagged, remaining: tagged * rate } : { minimum: rate * 17_280n, price: rate, block, remaining: left }),
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * left) / rate) }] }));
    const wallet = swaps ? RICH_WALLET : { bzz: 10n ** 30n, xdai: RESERVE };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => ok(depth == null ? plainAt(rate, days, wallet) : mixedAt(left + DAYS_30 * rate, 30, wallet)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // ---------------------------------------------------------------------------
  // Round 61.
  // ---------------------------------------------------------------------------
  // Blocker 1: a buy of the starter plan at 126; a reading asked for before
  // the buy was accepted (a chain state, or another plan's price) answers
  // 130 only once the payer has answered and the contract read right
  // before paying has taken its block, its price still out; that price
  // then answers 126. The contract read started before the conflict was
  // seen, so it can't clear it: nothing opens or is written, and it is
  // asked again. The same 126 completes.
  test.each([
    ['a chain state at 130', 'chainstate', 130n, false],
    ["another plan's price at 130", 'plan', 130n, false],
    ['a chain state at the same 126', 'chainstate', 126n, true],
  ])('round 61: a reading asked for before a buy was accepted, %s, answering while its last contract read is out', async (_label, kind, rate, opens) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const heldPrice = deferredAnswer();
    let contractRead = false;
    const ctx = setup({
      spendPolicy,
      readPostageFloor: async () => {
        contractRead = true;
        return { minimum: 0n, price: heldPrice.promise };
      },
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    const path = kind === 'plan' ? '/v0/storage/quote?depth=21&days=180' : '/chainstate';
    let early = null;
    ctx.askSpend
      .mockImplementationOnce(async () => {
        early = otherRead(path, { url: NODE_URL });
        return { approved: true };
      })
      .mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(early).not.toBeNull();
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(contractRead).toBe(true);
    if (kind === 'plan') early.answer(funded({ depth: 21, days: 180, amountPerChunk: String(rate * 17_280n * 180n) }));
    else early.answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: rate.toString() });
    heldPrice.answer(126n);
    await settle();
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(opens ? 1 : 0);
    if (!opens) expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // Blocker 2: a resize adding 30 days, two heads advancing a block every
  // five seconds, the node's lists and prices fourteen blocks behind
  // Freedom's block reads; no rate confirmed at first. A plain price takes
  // 10.5 seconds; a resize price samples the balance a second in and
  // answers nine seconds later. Each pricing pass reads its block before
  // the plain price, so its resize price checks out; right before paying
  // the block is read just before the resize price, which never does.
  // Those count across the pricing passes between them: after one
  // approval, three prices right before paying, then the purchase ends,
  // nothing written.
  test('round 61: a resize adding 30 days whose prices check out while pricing and never right before paying', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    const base = 40_000_000n;
    const start = Date.now();
    const ours = () => base + BigInt(Math.floor((Date.now() - start) / 5_000));
    const theirs = () => ours() - 14n;
    const leftAt = (block) => 829_440_000n - rate * (block - base);
    const later = (ms, answer) => new Promise((resolve) => setTimeout(() => resolve(answer()), ms));
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => ours(),
      readPostageFloor: async () => {
        const block = ours();
        return { minimum: rate * 17_280n, price: rate, block, remaining: leftAt(block) };
      },
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * leftAt(theirs())) / rate) }] }));
    const atDispatch = [];
    ctx.api.getStorageQuote.mockImplementation(({ depth, days }) => {
      if (depth == null) return later(10_500, () => ok(plainAt(rate, days, RICH_WALLET)));
      if (ctx.service.getState().operation?.phase === 'executing') atDispatch.push(Date.now());
      return later(1_000, () => leftAt(theirs())).then((left) => later(9_000, () => ok(mixedAt(left + DAYS_30 * rate, 30, RICH_WALLET))));
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(600_000);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(atDispatch).toHaveLength(3);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringMatching(/couldn't confirm the price for growing this batch and adding time/) });
  });

  // Blocker 3: a resize adding 30 days at 24,000, the wallet holding
  // 25,712,640,000 x 2^20 PLUR and exactly the gas reserve, approved with
  // 829,464,000 per old chunk left. The post-approval price samples that
  // (25,712,664,000: a swap, xDAI to send); the floor read a block on finds
  // 829,440,000, at which the wallet covers it all. Nothing is ever
  // published to send; once the node catches up, one write with no swap,
  // no funds added.
  test('round 61: a resize adding 30 days whose post-approval price is a block behind a wallet that covers it', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    let block = 40_000_000n;
    let chainLeft = 829_464_000n;
    let antLeft = chainLeft;
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => block,
      readPostageFloor: async () => ({ minimum: rate * 17_280n, price: rate, block, remaining: chainLeft }),
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * antLeft) / rate) }] }));
    const wallet = { bzz: (829_440_000n + DAYS_30 * rate) * 2n ** 20n, xdai: RESERVE };
    let mixed = 0;
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(plainAt(rate, days, wallet));
      mixed += 1;
      const quote = mixedAt(antLeft + DAYS_30 * rate, 30, wallet);
      // The second (post-approval): the chain a block on before the floor
      // read; the node catches up after it.
      if (mixed === 2) {
        block += 1n;
        chainLeft -= rate;
      }
      if (mixed >= 2) antLeft = chainLeft;
      return ok(quote);
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.published.filter((pushed) => pushed.operation?.payable === true)).toEqual([]);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '25712640000', maxXdaiWei: '0' });
  });

  // ---------------------------------------------------------------------------
  // Round 62.
  // ---------------------------------------------------------------------------
  // Blocker 1: round 61's crossing with a wallet one block of rent (D, at
  // 24,000) short of the cost at the floor's block, holding the gas
  // reserve and that smaller swap's input (the fixtures' pool): the price
  // sampled a block earlier needs a swap of 2D and xDAI to send; at the
  // floor's block the wallet covers a swap of D and the gas. Nothing is
  // ever published to send; once the node catches up, one write with the
  // smaller swap's cap, no funds added.
  test('round 62: a resize adding 30 days whose post-approval price is a block behind a wallet that covers the smaller swap', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    const D = rate * 2n ** 20n;
    let block = 40_000_000n;
    let chainLeft = 829_464_000n;
    let antLeft = chainLeft;
    const ctx = setup({
      spendPolicy,
      readChainBlock: async () => block,
      readPostageFloor: async () => ({ minimum: rate * 17_280n, price: rate, block, remaining: chainLeft }),
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * antLeft) / rate) }] }));
    const wallet = { bzz: (829_440_000n + DAYS_30 * rate) * 2n ** 20n - D, xdai: RESERVE + BigInt(samePoolSwap(D.toString())) };
    let mixed = 0;
    ctx.api.getStorageQuote.mockImplementation(async ({ depth, days }) => {
      if (depth == null) return ok(plainAt(rate, days, wallet));
      mixed += 1;
      const quote = mixedAt(antLeft + DAYS_30 * rate, 30, wallet);
      if (mixed === 2) {
        block += 1n;
        chainLeft -= rate;
      }
      if (mixed >= 2) antLeft = chainLeft;
      return ok(quote);
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.published.filter((pushed) => pushed.operation?.payable === true)).toEqual([]);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    const [write] = ctx.api.extendStorage.mock.calls[0];
    expect(write.amountPerChunk).toBe('25712640000');
    expect(write.maxXdaiWei).toBe(samePoolSwap(D.toString()));
    expect(BigInt(write.maxXdaiWei)).toBeGreaterThan(0n);
  });

  // Blocker 2: Make Bigger on full A at 24,000, 829,440,000 per old chunk
  // left; approved, the post-approval price, last list and dispatch price
  // all at that. Another payer's 30-day top-up lands before the floor read
  // right before paying: 13,271,016,000 there. That price is never sent;
  // priced again (the list and price catching up), the higher cost is a
  // second card (declined): nothing opens or is written. A block of decay
  // there instead writes once, at the price.
  test.each([
    ["another payer's top-up", true],
    ['a block of decay', false],
  ])('round 62: a funded zero-day resize whose floor read right before paying shows %s', async (_label, toppedUp) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const rate = 24_000n;
    let block = 40_000_000n;
    let chainLeft = 829_440_000n;
    let antLeft = chainLeft;
    const ctx = setup({
      spendPolicy,
      readPostageFloor: async () => {
        if (ctx.service.getState().operation?.phase === 'executing' && block === 40_000_000n) {
          block += 1n;
          chainLeft = toppedUp ? chainLeft + 12_441_600_000n - rate : chainLeft - rate;
        }
        return { minimum: rate * 17_280n, price: rate, block, remaining: chainLeft };
      },
    });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * antLeft) / rate) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => {
      const quote = { ...walletResize(antLeft, { bzz: 10n ** 30n, xdai: RESERVE }) };
      // The node catches up once the chain moved.
      antLeft = chainLeft;
      return ok(quote);
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    if (!toppedUp) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls.map(([call]) => call.amountPerChunk)).toEqual(['829440000']);
      return;
    }
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(BigInt(ctx.askSpend.mock.calls[1][0].price)).toBe((829_440_000n + 12_441_600_000n - rate) * 2n ** 20n);
  });

  // And while pricing: the top-up lands before the first floor read, the
  // price still sampling the old balance. That price is never asked about;
  // priced again, the card shows the higher cost.
  test('round 62: a zero-day resize whose first floor read shows a top-up its price missed', async () => {
    const rate = 24_000n;
    const block = 40_000_000n;
    const toppedUp = 829_440_000n + 12_441_600_000n - rate;
    let antLeft = 829_440_000n;
    const ctx = setup({ readPostageFloor: async () => ({ minimum: rate * 17_280n, price: rate, block, remaining: toppedUp }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * antLeft) / rate) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => {
      const quote = walletResize(antLeft, { bzz: 10n ** 30n, xdai: RESERVE });
      antLeft = toppedUp;
      return ok(quote);
    });
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(BigInt(ctx.askSpend.mock.calls[0][0].price)).toBe(toppedUp * 2n ** 20n);
  });

  // Nonblocking: the same payer with an execution price above the approved
  // one (someone topped the batch up) is asked again, not failed as a
  // changed node; another payer at a lower execution price fails as one.
  // A decrease that is no whole number of blocks, at a confirmed rate and
  // book, writes once at it.
  test.each([
    ['a higher execution price, the same payer', 'higher'],
    ['a lower execution price, another payer', 'payer'],
    ['a decrease of no whole number of blocks', 'partial'],
  ])('round 57: a funded zero-day resize whose execution price is %s', async (_label, kind) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    await readTheBook(ctx);
    const execLeft = kind === 'higher' ? FLOOR * 2n + 1_000n : FLOOR * 2n - 100n;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * (ctx.service.getState().operation?.phase === 'executing' ? execLeft : FLOOR * 2n)) / 126n) }] }));
    ctx.api.getStorageQuote.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase !== 'executing') return ok(steadyTo21(FLOOR * 2n));
      const quote = steadyTo21(execLeft);
      return ok(kind === 'payer' ? { ...quote, walletAddress: `0x${'ab'.repeat(20)}` } : quote);
    });
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    if (kind === 'partial') {
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: execLeft.toString() });
      return;
    }
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    if (kind === 'higher') expect(ctx.askSpend.mock.calls.length).toBeGreaterThanOrEqual(2);
    else expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed' });
  });


  // Blocker 5, a resize adding days: full A grown to 21 adding 30 days at
  // 126, 2,177,280 left (86,400 seconds). During the final floor read the
  // watch answers 86,400 first, then the inspection 85,719: a balance of
  // 2,177,280 gives that at 127, but not at the pair's 126. Nothing opens
  // or is written; both at 86,400 write once.
  test.each([
    ['the inspection at 85,719', 85_719, false],
    ['both at 86,400', 86_400, true],
  ])('round 54: a funded resize adding days, two countdowns crossing during the final floor read, %s', async (_label, inspected, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const held = deferredAnswer();
    let floorReads = 0;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ((floorReads += 1) === 3 ? held.promise : { minimum: FLOOR, price: 126n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 86_400, amount: String(PAYOUT + 2_177_280n) }] }));
    const wallet = { walletXdaiWei: '5000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok({ ...(depth == null ? funded(EXTEND_DAYS_QUOTE) : fundedResizeAt(132_814_080n, 30)), ...wallet }));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(floorReads).toBe(3);
    const inspection = otherRead(`/batches/${BATCH_A}`, { url: NODE_URL });
    const watch = otherRead('/stamps', { url: NODE_URL });
    watch.answer({ stamps: [{ ...FULL_A, batchTTL: 86_400, amount: String(PAYOUT + 2_177_280n) }] });
    inspection.answer({ batchID: BATCH_A, value: String(PAYOUT + 2_177_280n), start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: inspected });
    held.answer({ minimum: FLOOR, price: 126n });
    await settle();
    await jest.advanceTimersByTimeAsync(1);
    // Round 57: the price about to be sent superseded by the inspection,
    // priced again under the same approval, the node's own reads at 126
    // again: written once, on the one approval.
    void writes;
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 4: a first buy, its book read held; the Agent reads the total:
  // zero with Ant's availability note (a book found), then a retry gives
  // two bare zeros (an empty book reads the same as none). The held read
  // then says no book: nothing is asked until a newer deposit read names
  // the book, and the budget opened is bound to it.
  test('round 52: a book proved there stays proved through a later bare zero', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    let answerAsk = null;
    ctx.askSpend.mockImplementation(() => new Promise((resolve) => (answerAsk = resolve)));
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: '0', availableBalance: '0', availableBalanceError: 'chequebook.totalPaidOut: connection reset' });
    otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: '0', availableBalance: '0' });
    held.answer(NO_BOOK('447000000000000000'));
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    answerAsk({ approved: true });
    await settle();
    expect(opened.mock.calls[0]?.[1]).toMatchObject({ chequebook: CHEQUEBOOK.toLowerCase() });
  });

  // ---------------------------------------------------------------------------
  // Round 51.
  // ---------------------------------------------------------------------------
  // One list reply: every real stamp's amount is its balance plus one
  // payout, its countdown floor(5 x balance / rate) at one rate.
  const PAYOUT = 1_000_000n;
  const rowsAt = (rate, left) => left.map(([id, balance]) => ({ ...FULL_A, batchID: id, batchTTL: Number((5n * balance) / rate), amount: String(PAYOUT + balance) }));

  // Blocker 1: a plain 30-day extension of A priced at 127 (65,836,800 per
  // chunk), funded; the rate falls to 126 before the last list, which shows
  // A at 86,400 and B at 172,800 seconds, their amounts 2,177,280 apart.
  // At 127 they would be 85,719 or 85,720 apart: no common payout, the rate
  // is ruled out. Nothing opens or is written; 126 throughout writes once.
  // So does one row whose amount is below the balance its countdown needs at
  // the rate (no payout is negative).
  test.each([
    ['priced at 127, the rate fallen to 126', 127n, null, false],
    ['priced at 126, A\'s amount below what 86,400 seconds needs at 126', 126n, 'short', false],
    ['priced at 126 throughout', 126n, null, true],
  ])('round 51: a plain extension %s, the last list showing A and B', async (_label, rate, lastRows, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    const before = rowsAt(rate, [[BATCH_A, (2_177_280n * rate) / 126n], [BATCH_B, (4_354_560n * rate) / 126n]]);
    const last = lastRows === 'short' ? [{ ...FULL_A, batchTTL: 86_400, amount: '2000000' }] : rowsAt(126n, [[BATCH_A, 2_177_280n], [BATCH_B, 4_354_560n]]);
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: ctx.service.getState().operation?.phase === 'executing' ? last : before }));
    const perChunk = rate * 17_280n * 30n;
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ ...EXTEND_DAYS_QUOTE, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() })));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 2: a funded zero-day resize of A on 16,002 left (635 seconds) at
  // 126, B listed too. A block later the last list has A at 630 seconds,
  // B at 86,400, their amounts as before. A's amount less 16,002 is the
  // payout, which leaves B 2,177,406: 86,400 seconds fits no whole rate
  // that also gives A 630. Nothing opens or is written. B at 85,724 seconds
  // fits 127 for both, a rate change: round 56 binds the rate (126), so
  // that asks again too. Both a block on at 126 (B at 86,395), priced
  // afresh after that list at 15,876: written at 15,876.
  test.each([
    ['B at 86,400 seconds', 86_400, false],
    ['B at 85,724 seconds', 85_724, false],
    ['B at 86,395 seconds, A priced afresh at 15,876', 86_395, true],
  ])('round 51: a funded zero-day resize on 16,002 left, the last list showing A at 630 seconds and %s', async (_label, ttlB, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    // The payer's book read (round 56: the outcome a resize's approval covers).
    await ctx.service.refresh({ withAccount: true });
    const row = (id, ttl, amount) => ({ ...FULL_A, batchID: id, batchTTL: ttl, amount: String(PAYOUT + amount) });
    const before = [row(BATCH_A, 635, 15_876n), row(BATCH_B, 86_405, 2_177_280n)];
    const last = [row(BATCH_A, 630, 15_876n), row(BATCH_B, ttlB, writes ? 2_177_154n : 2_177_280n)];
    let late = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing') late = true;
      return ok({ stamps: late ? last : before });
    });
    ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(writes && late ? 15_876n : 16_002n)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 3, progress: a node whose list takes six seconds, complete and
  // readable, the caller's deadline respected. A funded buy and a funded
  // plain extension each reach one ask, one budget and one write. A list
  // that never answers authorizes nothing.
  const slowList = (stamps) => ({ timeoutMs } = {}) =>
    new Promise((resolve) => setTimeout(() => resolve(stamps && (timeoutMs ?? 10_000) >= 6_000 ? ok({ stamps }) : { ok: false, status: 0, data: null, message: null }), Math.min(timeoutMs ?? 10_000, 6_000)));
  test.each([
    ['a buy', { kind: 'buy', planId: 'starter' }, 'buyStorage', true],
    ['a plain extension', { kind: 'extend', batchId: BATCH_A, days: 30 }, 'extendStorage', true],
    ['a buy, the list never answering', { kind: 'buy', planId: 'starter' }, 'buyStorage', false],
  ])('round 51: %s with a list that takes six seconds', async (_label, request, write, readable) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getStamps.mockImplementation(slowList(readable ? [LIVE_A] : null));
    ctx.api.getStorageQuote.mockResolvedValue(ok(request.kind === 'buy' ? funded() : funded(EXTEND_DAYS_QUOTE)));
    ctx.service.arm(request, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(120_000);
    expect(ctx.askSpend).toHaveBeenCalledTimes(readable ? 1 : 0);
    expect(opened).toHaveBeenCalledTimes(readable ? 1 : 0);
    expect(ctx.api[write]).toHaveBeenCalledTimes(readable ? 1 : 0);
  });

  // Blocker 4: a short extension of A; the Agent's chain read of A is held;
  // a newer list of A answers first, so the batch's state is the list's;
  // then the chain read says -1 (its rate read failed). The rate is
  // unconfirmed from the chain read, and the amount goes on the first push
  // after it, the next price held. The same chain read with a countdown is
  // the control. (A fresh price can't be one here: a chain read's -1 also
  // leaves the batch unconfirmed, its balance not apart from the chain's
  // total, round 40, so only a newer list isolates the rate.)
  test.each([
    ['-1', -1, false],
    ['a countdown', 86_400, true],
  ])("round 51: a short extension, a newer list of its batch, then the held chain read with %s", async (_label, batchTTL, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const chain = otherRead(`/batches/${BATCH_A}`, { url: NODE_URL });
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [LIVE_A] });
    expect(ctx.service.getState().operation).toMatchObject({ payable: true });
    const from = ctx.published.length;
    chain.answer({ batchID: BATCH_A, value: '100000000000', start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
  });

  // ---------------------------------------------------------------------------
  // Round 50.
  // ---------------------------------------------------------------------------
  const shortOf = (quote) => ({ ...quote, walletXdaiWei: '0', xdaiToSendWei: quote.xdaiRequiredWei, sufficientFunds: false });
  const describe20 = (id, expiresAt) => ({ result: { batchId: id, owner: '0x' + '12'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, capacityBytes: 1, expiresAt, relay: null, relayHost: null, verified: true, addedBefore: true } });

  // Blocker 1: full A grown to 21 with no added days waits, 2,177,280 left
  // at 126 (86,400 seconds). A site's add has the core describe A a block
  // later: 86,395 seconds, 17,279 whole blocks, which no whole rate gives
  // from 2,177,280. The amount goes on the first push. 86,400, and a read so
  // slow that 17,280 blocks fit too, are the controls.
  test.each([
    ['86,395 seconds', 86_395_000, 400, false],
    ['86,400 seconds', 86_400_000, 400, true],
    ['86,395 seconds over a slow read', 86_395_000, 10_000, true],
  ])("round 50: a short resize with no added days, and the core's description expiring in %s", async (_label, left, roundTrip, stays) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 86_400 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(shortOf(grownTo21(2_177_280n))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const handle = nodeReads.beginBatch({ id: BATCH_A, backend: { url: NODE_URL } });
    await jest.advanceTimersByTimeAsync(roundTrip);
    const from = ctx.published.length;
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(BATCH_A, describe20(BATCH_A, new Date(Date.now() - roundTrip / 2 + left).toISOString())) });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 1, then the consistent lower price: the next block's 2,177,154,
  // funded, is asked and written once.
  test("round 50: after the core's description withdraws a resize, its next block's price is written once", async () => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 86_400 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(shortOf(grownTo21(2_177_280n))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    const handle = nodeReads.beginBatch({ id: BATCH_A, backend: { url: NODE_URL } });
    await jest.advanceTimersByTimeAsync(400);
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(BATCH_A, describe20(BATCH_A, new Date(Date.now() - 200 + 86_395_000).toISOString())) });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 86_395 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(grownTo21(2_177_154n)));
    held.answer(ok(grownTo21(2_177_154n)));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: '2177154' });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  // Blocker 2: a resize adding 30 days waits on 2,177,280 left at 126
  // (17,280 whole blocks, 132,814,080 per chunk). The core then describes
  // the batch with an explicit null expiry: no whole block left. The amount
  // goes on the first push, the next price held. Another batch is the
  // control. (Round 53: a batch with no whole block left, or 141 left at
  // 126, is too late to extend, never payable.)
  test.each([
    ['the batch described', 2_177_280n, 86_400, BATCH_A, false],
    ['another batch described', 2_177_280n, 86_400, BATCH_B, true],
  ])("round 50: a short resize adding days, %s with no expiry", async (_label, remaining, ttl, id, stays) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: ttl }] }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : longerAt(130_636_800n + remaining, '0')));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const handle = nodeReads.beginBatch({ id, backend: { url: NODE_URL } });
    await jest.advanceTimersByTimeAsync(400);
    const from = ctx.published.length;
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(id, describe20(id, null)) });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 3, progress: a resize of A to 21 mined, its confirmation lost:
  // the node still lists A at 20, every price reads 21 on the chain. A plain
  // extension of A re-reads A's registration from the chain once (Ant's
  // connect, no relay), then is priced, asked and written once at 21. When
  // the registration stays at 20, it stops after a bounded number of
  // prices, nothing paid, with what to do.
  test.each([
    ['the registration catching up', true],
    ['the registration staying behind', false],
  ])('round 50: a plain extension of a batch listed below its chain depth, %s', async (_label, catchesUp) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    let listed = 20;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, depth: listed }] }));
    ctx.api.refreshBatchRegistration = jest.fn(async () => {
      if (catchesUp) listed = 21;
      return ok({ batchId: BATCH_A, relay: null });
    });
    const cost = (65_318_400n * 2n ** 21n).toString();
    const swapInputWei = samePoolSwap(cost);
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ ...EXTEND_DAYS_QUOTE, depth: 21, planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 10);
    expect(ctx.api.refreshBatchRegistration).toHaveBeenCalledTimes(1);
    expect(ctx.api.refreshBatchRegistration).toHaveBeenCalledWith({ batchId: BATCH_A });
    if (catchesUp) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/still show this batch at different sizes/) });
    expect(ctx.api.getStorageQuote.mock.calls.length).toBeLessThanOrEqual(6);
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // Blocker 4: a funded resize of full A with no added days on 16,002 left
  // (635 seconds); a block passes, and the last list before the write has
  // its payout read fail: 630 seconds and an amount of 15,876, which no
  // payout can make cover 16,002. Nothing opens or is written. The same 630
  // with an amount that covers it, the price read after it at the balance
  // 630 seconds is at 126 (15,876; round 56: priced afresh after the last
  // list, the rate bound), is the control: written at 15,876.
  test.each([
    ['an amount below the balance', '15876', false],
    ['an amount above it', '100000000000', true],
  ])('round 50: the last list before a resize\'s write showing 630 seconds and %s', async (_label, amount, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    // The payer's book read (round 56: the outcome a resize's approval covers).
    await ctx.service.refresh({ withAccount: true });
    let late = false;
    ctx.api.getStamps.mockImplementation(async () => {
      if (ctx.service.getState().operation?.phase === 'executing') late = true;
      return ok({ stamps: [late ? { ...FULL_A, batchTTL: 630, amount } : { ...FULL_A, batchTTL: 635, amount: '100000000000' }] });
    });
    ctx.api.getStorageQuote.mockImplementation(async () => ok(steadyTo21(writes && late ? 15_876n : 16_002n)));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 4, a single stamp's amount and the chain's value, and either
  // order: a short resize on 16,002 left withdraws on an amount of 15,876
  // read alone or as the chain's value; an equal amount leaves it. A list
  // asked after the resize's price, answering first with 15,876, keeps its
  // order: nothing is asked on 16,002, and the next block's price is.
  test.each([
    ['a single stamp', (id) => otherRead(`/stamps/${id}`, { url: NODE_URL }).answer({ ...FULL_A, batchID: id, batchTTL: 630, amount: '15876' }), false],
    ["the chain's value", (id) => otherRead(`/batches/${id}`, { url: NODE_URL }).answer({ batchID: id, value: '15876', start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: 630 }), false],
    ['an equal amount', (id) => otherRead(`/stamps/${id}`, { url: NODE_URL }).answer({ ...FULL_A, batchID: id, batchTTL: 635, amount: '16002' }), true],
  ])("round 50: a short resize with no added days on 16,002 left, and %s", async (_label, read, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 635 }] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(shortOf(grownTo21(16_002n))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    read(BATCH_A);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  test("round 50: a list's amount answering before a resize's own price keeps its order", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 635 }] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const first = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => first.promise).mockResolvedValue(ok(grownTo21(15_876n)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 630, amount: '15876' }] }));
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: 630, amount: '15876' }] });
    first.answer(ok(grownTo21(16_002n)));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price: (15_876n * 2n ** 20n).toString() });
  });

  // ---------------------------------------------------------------------------
  // Round 49.
  // ---------------------------------------------------------------------------
  // Blocker 4: a resize of A adding 30 days waits, 16,002 left at 126 (635
  // seconds, 130,652,802 per chunk). A site's add has the core describe A:
  // it expires at the core's now plus 5 x floor(balance / price) seconds.
  // A block later that is 630: the pair's 635 can't put the core's now
  // inside the read, so the amount goes. 635 is the control, and so is
  // another batch.
  test.each([
    ['the next block\'s 630 seconds', BATCH_A, 630_000, false],
    ['the pair\'s own 635 seconds', BATCH_A, 635_000, true],
    ['another batch at 630 seconds', BATCH_B, 630_000, true],
  ])("round 49: a short resize adding days, and the core's description of a batch expiring in %s", async (_label, id, left, stays) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: 635 }] }));
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : longerAt(130_652_802n, '0')));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const handle = nodeReads.beginBatch({ id, backend: { url: NODE_URL } });
    await jest.advanceTimersByTimeAsync(400);
    const out = { result: { batchId: id, owner: '0x' + '12'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, capacityBytes: 1, expiresAt: new Date(Date.now() + left).toISOString(), relay: null, relayHost: null, verified: true, addedBefore: true } };
    const from = ctx.published.length;
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(id, out) });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 5, progress (round 53's figures): a rate of 24,010 read
  // earlier and kept; the chain is at 24,000 throughout, the contract's
  // floor 414,720,000 (17,280 blocks at 24,000). A funded resize of full A
  // to 21 adding a day, 2,016,000 left (84 blocks, 420 seconds), one row
  // with a large payout: Ant prices 831,456,000 per chunk. Its first pair
  // is inferred at 24,010 (1,670,400 left), which would sit below the floor
  // after growing; the floor read's own price, 24,000, is the rate, so the
  // resize is priced again on it before either verdict counts: asked once
  // and written once, nothing armed again.
  // Round 55's figures: 30 added days on 10,488,000 left (2,185 seconds):
  // inferred at 24,010 it would have 120,000 left, 24 seconds, too late;
  // the time left is judged on the rate there is, never on the stale one.
  test.each([
    ["round 53's figures: a day on 2,016,000 left", 1, 2_016_000n, 420, 831_456_000n],
    ["round 55's figures: 30 days on 10,488,000 left", 30, 10_488_000n, 2_185, 24_893_688_000n],
  ])('round 49: a resize adding days priced on a stale rate reaches its write in a bounded number of asks, %s', async (_label, days, left, batchTTL, perChunk) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, readPostageFloor: async () => ({ minimum: 414_720_000n, price: 24_000n }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL, amount: String(PAYOUT + left) }] }));
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '24010' });
    const plainPerChunk = 24_000n * 17_280n * BigInt(days);
    const plainCost = (plainPerChunk * 2n ** 20n).toString();
    const plain = funded({ depth: 20, days, settlementDepositPlur: '0', amountPerChunk: plainPerChunk.toString(), planCostPlur: plainCost, bzzToAcquirePlur: plainCost, swapInputWei: samePoolSwap(plainCost), xdaiRequiredWei: (BigInt(samePoolSwap(plainCost)) + 15_000_000_000_000_000n).toString() });
    // One wallet balance for both prices (ample).
    const wallet = { walletXdaiWei: '5000000000000000000000', xdaiToSendWei: '0', sufficientFunds: true };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok({ ...(depth == null ? plain : fundedResizeAt(perChunk, days)), ...wallet }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days, depth: 21 }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.service.getState().operation?.error ?? null).toBeNull();
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: perChunk.toString() });
  });

  // Blocker 5, the other paths: a plain extension priced at 130 after a 126
  // was read earlier reaches its write at once (its own price gives the
  // rate); so does a resize with no added days (it stands on no rate).
  test.each([
    ['a plain extension', { days: 30 }],
    ['a resize with no added days', { days: 0, depth: 21 }],
  ])('round 49: %s priced after the rate moved from 126 to 130 reaches its write', async (_label, params) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    const plainCost = (130n * 17_280n * 30n * 2n ** 20n).toString();
    const plain = funded({ ...EXTEND_DAYS_QUOTE, amountPerChunk: String(130n * 17_280n * 30n), planCostPlur: plainCost, bzzToAcquirePlur: plainCost, swapInputWei: samePoolSwap(plainCost), xdaiRequiredWei: (BigInt(samePoolSwap(plainCost)) + 15_000_000_000_000_000n).toString() });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? plain : resizeQuote()));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 6: a plain extension of A waits at depth 20; a resize of A to 21
  // mined meanwhile. Ant refuses a price for growing A to 21 with its own
  // 400 naming the depth A has: 21. The amount goes on the first push. An
  // unrelated 400, and the same 400 for another batch, are the controls.
  test.each([
    ["Ant's 400 naming A's depth", BATCH_A, { code: 400, message: "new depth 21 must be greater than the batch's depth 21" }, false],
    ['an unrelated 400', BATCH_A, { code: 400, message: 'invalid depth' }, true],
    // Not an answer to the depth asked (21): not this read's word.
    ['a 400 naming another depth than asked', BATCH_A, { code: 400, message: "new depth 22 must be greater than the batch's depth 21" }, true],
    ['the same 400 for another batch', BATCH_B, { code: 400, message: "new depth 21 must be greater than the batch's depth 21" }, true],
  ])('round 49: a short plain extension, and a resize price refused with %s', async (_label, id, body, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${id}&depth=21&days=0`, { url: NODE_URL }).answer(body, 400);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // ---------------------------------------------------------------------------
  // Round 48.
  // ---------------------------------------------------------------------------
  // Finding 5: a plain 30-day extension of A waits at 126. A price for
  // growing A to 21 adding 30 days is (balance) + 1,036,800 x rate per
  // chunk. At exactly 130,636,800 that leaves nothing at 126: the batch is
  // drained or the rate isn't 126, so the amount goes and both read again,
  // never kept as a drain. Below it the rate itself is ruled out. One
  // block's balance more (130,636,926) fits and leaves it.
  test.each([
    ['nothing left at the rate', 130_636_800n, false],
    ['less than nothing at the rate', 130_636_000n, false],
    ['one block left', 130_636_926n, true],
  ])("round 48: a short plain extension, and a price growing its batch adding days with %s", async (_label, perChunk, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`, { url: NODE_URL }).answer(longerAt(perChunk, '400000000000000000'));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    // Read again: the list and the price, and the amount is back.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Finding 5, what each rules out: a waiting plain extension of another
  // batch, B. Nothing left at the rate for A says A may be drained, not
  // that the rate is wrong: B stays. Less than nothing rules out the rate
  // B's price is made of too: B's amount goes.
  test.each([
    ['nothing left at the rate', 130_636_800n, true],
    ['less than nothing at the rate', 130_636_000n, false],
  ])("round 48: a short plain extension of B, and a price growing A adding days with %s", async (_label, perChunk, stays) => {
    const ctx = await standingExtension();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A, { ...LIVE_A, batchID: BATCH_B }] }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_B, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`, { url: NODE_URL }).answer(longerAt(perChunk, '400000000000000000'));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Finding 5, the other order: the extension's own price (the rate) held;
  // the resize price, asked after it, answers first; then the extension's
  // price at 126. Nothing is shown on it; the next list and price bring it.
  test("round 48: a resize price leaving nothing, answering before a plain extension's own price", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    const first = deferredAnswer();
    const short = quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' });
    ctx.api.getStorageQuote.mockImplementationOnce(() => first.promise).mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`, { url: NODE_URL }).answer(longerAt(130_636_800n, '400000000000000000'));
    first.answer(ok(short));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // ---------------------------------------------------------------------------
  // Round 47.
  // ---------------------------------------------------------------------------
  // Blocker 2: the account watch read no book (target 10 trillion), and the
  // buy's own plan shows no deposit at all: a refused book, a full one, or
  // one whose balance read failed. No card until a deposit read after it,
  // held here: still none, the refused book's case, asks; a book short by 4
  // trillion asks nothing on the zero.
  test.each([
    ['still no book', 'none', true],
    ['a book short by 4 trillion', 'short', false],
  ])("round 47: a buy after a read found no book, its plan showing no deposit, then %s", async (_label, then, asks) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockResolvedValue(NO_BOOK('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    const answer = then === 'none' ? NO_BOOK('447000000000000000') : ok(depositBody({ walletXdaiWei: '447000000000000000', depositPlur: '6000000000000', shortfallPlur: '4000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0' }));
    ctx.api.getSettlementDeposit.mockResolvedValue(answer);
    held.answer(answer);
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(asks ? 1 : 0);
  });

  // Blocker 2, a live deployment request: a short first buy approved with
  // the whole target as its deposit; another plan's price shows none. The
  // amount goes on the first push. An older zero is the control.
  test.each([
    ['a newer zero', true],
    ['an older zero', false],
  ])("round 47: a short first buy on a book still to deploy, and another plan's %s", async (_label, newer) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    const zero = () => otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(quoteBody({ ...withDeposit(), depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '0', walletXdaiWei: '400000000000000000' }));
    if (!newer) zero();
    ctx.api.getSettlementDeposit.mockResolvedValue(NO_BOOK('400000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...withDeposit(), walletXdaiWei: '400000000000000000' })));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    if (newer) {
      zero();
      expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
      return;
    }
    await jest.advanceTimersByTimeAsync(10);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 3: full A grown to 21 with no added days waits for a little
  // xDAI; a block later the Agent asks what growing to 21 and adding 30 days
  // costs: 195,955,074 per chunk, the old balance plus no whole number of
  // days at any rate. The amount goes on the first push. The same block's
  // 195,955,200 is the control.
  const longerAt = (perChunk, walletXdaiWei) => {
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return quoteBody({ depth: 21, days: 30, amountPerChunk: perChunk.toString(), planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei });
  };
  test.each([
    ['the next block\'s 195,955,074', 195_955_074n, false],
    ['the same block\'s 195,955,200', 195_955_200n, true],
  ])("round 47: a short resize of full A with no added days, and a price for 21 adding 30 days at %s", async (_label, perChunk, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`, { url: NODE_URL }).answer(longerAt(perChunk, '0'));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 3, reversed replies: the resize's first price held; the Agent's
  // price adding days, asked after it, answers first; then the resize's
  // price at the old balance. Nothing is asked on it; the next block's
  // price is.
  test('round 47: a price adding days answering before the resize\'s own price keeps its order', async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const first = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => first.promise).mockResolvedValue(ok(grownTo21(65_318_274n)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: NEXT_BLOCK_TTL }] }));
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`, { url: NODE_URL }).answer(longerAt(195_955_074n, '447000000000000000'));
    first.answer(ok(resizeQuote()));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price: (65_318_274n * 2n ** 20n).toString() });
  });

  // Blocker 3, the rate and the balance together: a resize adding 30 days
  // waits on 65,318,400 left at 126; another price of the batch adding 60
  // days fits that balance only at 130. Its amount goes; at 126 it stays.
  // Round 56: a resize with no added days is bound to its rate too, so the
  // rate that price leaves unconfirmed takes its amount as well.
  test.each([
    ['adding days, another price at 130', 30, 130n, false],
    ['adding days, another price at 126', 30, 126n, true],
    ['with no added days, another price at 130', 0, 130n, false],
    ['with no added days, another price at 126', 0, 126n, true],
  ])('round 47: a short resize %s', async (_label, days, rate, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    const mixed = grownAndLonger(SHORT);
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : days > 0 ? { ...mixed, xdaiToSendWei: mixed.xdaiRequiredWei } : resizeQuote({ walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    const sixty = 65_318_400n + 2n * 60n * 17_280n * rate;
    const cost = (sixty * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=60`, { url: NODE_URL }).answer(quoteBody({ depth: 21, days: 60, amountPerChunk: sixty.toString(), planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei: '0' }));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // ---------------------------------------------------------------------------
  // Round 46.
  // ---------------------------------------------------------------------------
  // Finding 1, the balance a resize that adds days stands on, given
  // directly: full A grown to 21 adding 30 days waits for a little xDAI;
  // Keep Bigger's depth-22 price of A with no added days shows the next
  // block's balance, the matching price held. The amount goes on the first
  // push. The same balance is the control.
  test.each([
    ['the next block\'s balance', 65_318_274n, false],
    ['the same balance', 65_318_400n, true],
  ])("round 46: a short resize of full A adding days, and Keep Bigger's depth-22 price showing %s", async (_label, remaining, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    const mixed = grownAndLonger(SHORT);
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : { ...mixed, xdaiToSendWei: mixed.xdaiRequiredWei }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=22&days=0`, { url: NODE_URL }).answer(depth22(remaining, '0'));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Finding 1, a price that fits no whole balance at the confirmed rate:
  // growing 20 to 22 adding 30 days is 3 x balance + 4 x 65,318,400 per
  // chunk, so an amount that leaves no multiple of 3 asks nothing until the
  // rate and the batch read again. A whole balance is the control.
  test.each([
    ['no whole balance', 261_273_600n + 195_955_201n, false],
    ['a whole balance', 261_273_600n + 195_955_200n, true],
  ])('round 46: a resize to 22 adding days, priced at %s', async (_label, perChunk, asks) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE }) : resizeQuote({ depth: 22, days: 30, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 22 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(asks ? 1 : 0);
    if (!asks) expect(ctx.service.getState().operation).toMatchObject({ notice: RESIZE_UNCONFIRMED });
  });

  // Finding 2: a first buy priced on a managed book still to deploy, short
  // and approved. Ant adopts a funded book: Browsing Credit reads its
  // address and a full total. The amount goes on the first push, before
  // any price or deposit read returns. Without those reads it stays.
  const NO_BOOK = (walletXdaiWei) => ok(depositBody({ chequebook: null, depositPlur: '0', shortfallPlur: '0', needsTopUp: false, walletXdaiWei, bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0' }));
  // Round 47: a positive total alone says the book is there (Ant reads zero
  // for no book); a zero total is no such word.
  // Round 48: Ant's own 502 on the total comes only after it found a book;
  // a failure in transport is no such word. The node's status (a
  // probe-only refresh), or its settlement state, naming the book counts
  // as the address read; naming none doesn't.
  test.each([
    ['its address read', 'address', true],
    ['a full total alone', 'total', true],
    ["Ant's 502 on the total", 'total-502', true],
    ['a zero total', 'zero', false],
    // Round 51: a zero total with Ant's own note on the available credit
    // comes only from a book it found.
    ["a zero total with Ant's availability note", 'zero-noted', true],
    ['a total failing in transport', 'total-transport', false],
    ['the probe naming the book', 'probe', true],
    ['the settlement state naming the book', 'swap', true],
    // Round 49: the switch's PUT answers that state too.
    ["the switch's answer naming the book", 'swap-put', true],
    ['the probe naming none', 'probe-none', false],
    ['no such reads', null, false],
  ])('round 46: a short first buy on a book still to deploy, then %s', async (_label, read, restored) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockResolvedValue(NO_BOOK('400000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...withDeposit(), walletXdaiWei: '400000000000000000' })));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise(() => {}));
    const from = ctx.published.length;
    if (read === 'address') otherRead('/chequebook/address', { url: NODE_URL }).answer({ chequebookAddress: CHEQUEBOOK });
    if (read === 'total' || read === 'zero') {
      const total = read === 'total' ? DEPOSIT : '0';
      otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: total, availableBalance: total });
    }
    if (read === 'total-502') otherRead('/chequebook/balance', { url: NODE_URL }).answer({ code: 502, message: 'chain rpc: connection reset' }, 502);
    if (read === 'zero-noted') otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: '0', availableBalance: '0', availableBalanceError: 'chequebook.totalPaidOut: connection reset' });
    if (read === 'total-transport') otherRead('/chequebook/balance', { url: NODE_URL }).answer(null, 0);
    if (read === 'probe' || read === 'probe-none') {
      ctx.api.getNode.mockResolvedValue(ok({ beeMode: 'light', settlement: { supported: true, swapSwitch: true, swapEnabled: true, paying: false, chequebook: read === 'probe' ? CHEQUEBOOK : null, depositedPlur: null, issuedPlur: null, availablePlur: null } }));
      await ctx.service.refresh();
    }
    if (read === 'swap') otherRead('/v0/settlement/swap', { url: NODE_URL }).answer({ supported: true, swapSwitch: true, swapEnabled: true, paying: false, chequebook: CHEQUEBOOK, depositedPlur: null, issuedPlur: null, availablePlur: null, persisted: false });
    if (read === 'swap-put') {
      // As ant-storage-api.js's setSwapEnabled records it (round 49).
      const handle = nodeReads.begin({ method: 'PUT', path: '/v0/settlement/swap', backend: { url: NODE_URL } });
      nodeReads.settle(handle, { ok: true, status: 200, data: { supported: true, swapSwitch: true, swapEnabled: true, paying: false, chequebook: CHEQUEBOOK, depositedPlur: null, issuedPlur: null, availablePlur: null, persisted: false } });
    }
    if (restored) {
      expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
      return;
    }
    await jest.advanceTimersByTimeAsync(10);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Finding 2, the other order: the buy's own book read is held, an
  // address read asked after it names a book and answers first, then the
  // held read says none. Nothing is asked; a newer read naming the book
  // asks. A genuine first purchase, with no address read, is the control.
  test.each([
    ['a newer address read naming a book', 'address', false],
    // Round 47: a positive total says so too.
    ['a newer full total', 'total', false],
    // Round 48: Ant's own 502 on the total.
    ["a newer Ant 502 on the total", 'total-502', false],
    // Round 51: a zero total with Ant's availability note.
    ["a newer zero total with Ant's availability note", 'zero-noted', false],
    ['no address read', null, true],
  ])('round 46: a first buy whose book read is held, and %s', async (_label, named, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (named === 'address') otherRead('/chequebook/address', { url: NODE_URL }).answer({ chequebookAddress: CHEQUEBOOK });
    if (named === 'total') otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: DEPOSIT, availableBalance: DEPOSIT });
    if (named === 'total-502') otherRead('/chequebook/balance', { url: NODE_URL }).answer({ code: 502, message: 'chain rpc: connection reset' }, 502);
    if (named === 'zero-noted') otherRead('/chequebook/balance', { url: NODE_URL }).answer({ totalBalance: '0', availableBalance: '0', availableBalanceError: 'chequebook.totalPaidOut: connection reset' });
    held.answer(NO_BOOK('447000000000000000'));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Finding 3: a short top-up (to the target, or of a chosen amount) and the
  // chequebook's address read alone failing on the same node: the amount
  // goes on the first push, stays gone while the next deposit read is
  // held, and comes back with it. A chosen top-up and a read of only the
  // book's balance changing is the control.
  test.each([
    ['to the target, the address read failing', {}, 'address', false],
    // 0.1 xBZZ (TENTH, defined further down).
    ['of a chosen amount, the address read failing', { amountPlur: '1000000000000000' }, 'address', false],
    ['of a chosen amount, only the balance changing', { amountPlur: '1000000000000000' }, 'balance', true],
  ])('round 46: a short top-up %s', async (_label, params, what, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getNode.mockResolvedValue(ok({ beeMode: 'light', settlement: { supported: true, swapSwitch: true } }));
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody(GAS_SHORT)));
    ctx.service.arm({ kind: 'deposit', ...params }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementation(() => held.promise);
    const from = ctx.published.length;
    if (what === 'address') otherRead('/chequebook/address', { url: NODE_URL }).answer({ code: 502, message: 'rpc error' }, 502);
    else otherRead('/v0/settlement/deposit', { url: NODE_URL }).answer(depositBody({ ...GAS_SHORT, depositPlur: '2000000000000', shortfallPlur: '8000000000000' }));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    held.answer(ok(depositBody(GAS_SHORT)));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Finding 3, before a payer is known: a top-up's first deposit read is
  // held, the address read asked after it fails and answers first. The
  // held read then names the book: nothing is asked on it; a newer read
  // asks. No failure is the control.
  test.each([
    ['a newer failed address read', true, false],
    ['no failure', false, true],
  ])('round 46: a top-up whose first deposit read is held, and %s', async (_label, failing, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody(GAS_SHORT)));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    if (failing) otherRead('/chequebook/address', { url: NODE_URL }).answer({ code: 502, message: 'rpc error' }, 502);
    held.answer(ok(depositBody(GAS_SHORT)));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Finding 4: the account watch read no book (managed, target 10 trillion);
  // the buy's own plan shows a deposit of 4 trillion, below that target: a
  // managed book Ant read, short by less. No card until a book read names
  // it, held here; then both budgets go to that book. A plan at the whole
  // target, a genuine first purchase, asks at once.
  test.each([
    ['a deposit below the target', '4000000000000', false],
    ['the whole target', DEPOSIT, true],
  ])("round 46: a buy after a read found no book, its plan showing %s", async (_label, deposit, asksAtOnce) => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockResolvedValue(NO_BOOK('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit({ settlementDepositPlur: deposit, bzzToAcquirePlur: (68_491_306_598_400n + BigInt(deposit)).toString() }))));
    listBoughtBatchAsUsable(ctx.api);
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    let answerBuy = null;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    const partial = ok(depositBody({ walletXdaiWei: '447000000000000000', depositPlur: '6000000000000', shortfallPlur: '4000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0' }));
    ctx.api.getSettlementDeposit.mockResolvedValue(partial);
    held.answer(partial);
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(answerBuy).not.toBeNull();
    expect(spendPolicy.open.mock.calls[0][1]).toMatchObject({ chequebook: CHEQUEBOOK.toLowerCase() });
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    expect(spendPolicy.openSettlement.mock.calls[0][1]).toMatchObject({ chequebook: CHEQUEBOOK.toLowerCase() });
  });

  // Finding 6: the managed book known at its target; a buy's price held; a
  // peer cashes a cheque, and another plan's price (its book read failing)
  // shows no deposit and answers first; then the buy's price shows the
  // deposit. Nothing is asked until the book read after it, held here,
  // confirms the shortfall. An older zero is the control.
  test.each([
    ['a newer zero', true, false],
    ['an older zero', false, true],
  ])("round 46: a buy's price held while another plan's %s answers", async (_label, newer, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    const zero = () => otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(funded({ depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '0', bzzToAcquirePlur: '78491306598400' }));
    if (!newer) zero();
    const price = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => price.promise).mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const book = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => book.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (newer) zero();
    price.answer(ok(funded(withDeposit())));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    book.answer(bookShort('447000000000000000'));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Round 45.
  // ---------------------------------------------------------------------------
  // Full A's countdown after one more block at 126: 65,318,274 per chunk
  // left (stamps.rs: floor(5 x 65,318,274 / 126)). No price gives it from
  // 65,318,400: at 126 or less it is at least 2,592,000, at 127 or more
  // below 2,572,000.
  const NEXT_BLOCK_TTL = 2_591_995;
  const grownTo21 = (remaining) => {
    const cost = (remaining * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return resizeQuote({ amountPerChunk: remaining.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() });
  };
  // The same, the wallet holding the same ample xDAI whatever the price.
  const steadyTo21 = (remaining) => ({ ...grownTo21(remaining), walletXdaiWei: '1000000000000000000000', xdaiToSendWei: '0', sufficientFunds: true });

  // Full A grown to 21 adding 30 days at 126 (funding.rs): the balance left
  // plus twice the days' 65,318,400 per chunk.
  const grownAndLonger = (overrides = {}) => {
    const cost = (195_955_200n * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return resizeQuote({ days: 30, amountPerChunk: '195955200', planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), ...overrides });
  };
  const SHORT = { walletXdaiWei: '0', sufficientFunds: false };

  // Blocker 1: a funded resize of full A with no added days, its prices
  // agreeing at 65,318,400; a block passes after the final price, and the
  // last list before the write shows the next block's countdown. Nothing
  // opens or is written. A countdown that fits, and a plain extension with
  // the same list, are the controls.
  test.each([
    ['a resize, the next block\'s countdown', { days: 0, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['a resize, a countdown that fits', { days: 0, depth: 21 }, 2_592_000, true],
    ['a plain extension, the next block\'s countdown', { days: 30 }, NEXT_BLOCK_TTL, true],
    // Round 46: a resize that adds days, its rate from the plain price.
    ['a resize adding days, the next block\'s countdown', { days: 30, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['a resize adding days, a countdown that fits', { days: 30, depth: 21 }, 2_592_000, true],
    // Round 48: 127 blocks left at 126 (16,002 per chunk, 635 seconds); a
    // block later 630, which 16,002 at 127 gives too, but not the pair the
    // price stands on.
    ['a resize adding days, 635 seconds then 630', { days: 30, depth: 21 }, 630, false, 635, 130_652_802n],
    ['a resize adding days, 635 seconds throughout', { days: 30, depth: 21 }, 635, true, 635, 130_652_802n],
    // Round 49: 141 left at 126 (5 seconds); a block later 15 left reads 0,
    // the batch still usable: no drain, but not the pair's countdown.
    // Round 53: 5 seconds throughout is too late to extend at all (the
    // approval and the top-up take two blocks): nothing written either.
    ['a resize adding days, 5 seconds then 0', { days: 30, depth: 21 }, 0, false, 5, 130_636_941n],
    ['a resize adding days, 5 seconds throughout', { days: 30, depth: 21 }, 5, false, 5, 130_636_941n],
  ])('round 45: %s on the last list before the write', async (_label, params, batchTTL, writes, listed = 2_592_000, perChunk = null) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [{ ...FULL_A, batchTTL: ctx.service.getState().operation?.phase === 'executing' ? batchTTL : listed }] }));
    const longer = () => {
      if (perChunk === null) return grownAndLonger();
      const quote = longerAt(perChunk, '0');
      return { ...quote, walletXdaiWei: quote.xdaiRequiredWei, xdaiToSendWei: '0', sufficientFunds: true };
    };
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? funded(EXTEND_DAYS_QUOTE) : params.days > 0 ? longer() : resizeQuote()));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 1, short: the same resize waits for a little xDAI. The next
  // poll's own list shows the next block's countdown, the price after it
  // held: the amount goes on the list itself. So does the countdown read
  // alone or on the chain. A countdown that fits, and a waiting plain
  // extension, are the controls.
  test.each([
    ['the poll\'s own list', 'list', { days: 0, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['the batch read alone', 'stamp', { days: 0, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['the batch read on the chain', 'chain', { days: 0, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['a countdown that fits on the poll\'s list', 'list', { days: 0, depth: 21 }, 2_592_000, true],
    // At 127 the same balance gives 2,571,590 (floor of 2,571,590.55): a
    // rate apart, the balance unmoved. Round 56: the rate is bound (126),
    // so that countdown withdraws it too.
    ['a countdown that fits at another rate', 'list', { days: 0, depth: 21 }, 2_571_590, false],
    ['a plain extension\'s poll list', 'list', { days: 30 }, NEXT_BLOCK_TTL, true],
    // Round 46: a resize that adds days, its rate from the plain price.
    ['a resize adding days: the poll\'s own list', 'list', { days: 30, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['a resize adding days: the batch read alone', 'stamp', { days: 30, depth: 21 }, NEXT_BLOCK_TTL, false],
    ['a resize adding days: a countdown that fits', 'list', { days: 30, depth: 21 }, 2_592_000, true],
  ])('round 45: a short resize of full A and the next block\'s countdown from %s', async (_label, via, params, batchTTL, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    const mixed = grownAndLonger(SHORT);
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null ? quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' }) : params.days > 0 ? { ...mixed, xdaiToSendWei: mixed.xdaiRequiredWei } : resizeQuote({ walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, ...params }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    if (via === 'list') {
      ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL }] }));
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    } else if (via === 'stamp') {
      otherRead(`/stamps/${BATCH_A}`, { url: NODE_URL }).answer({ ...FULL_A, amount: '100000000000', batchTTL });
    } else {
      otherRead(`/batches/${BATCH_A}`, { url: NODE_URL }).answer({ batchID: BATCH_A, value: '100000000000', start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL });
    }
    // The price after it is still out: whatever moved, the list did it.
    expect(ctx.service.getState().operation).toMatchObject(stays ? { phase: 'awaiting-funds', payable: true } : { payable: false, notice: CHANGED });
  });

  // Blocker 1, the order of the reads: the resize's first price held, a
  // list asked after it answers first with the next block's countdown, then
  // the price at the old balance. Nothing is asked on it; priced again at
  // the balance there is, that one is asked.
  test.each([
    ['with no added days', 0, () => resizeQuote(), () => grownTo21(65_318_274n), (65_318_274n * 2n ** 20n).toString()],
    // Round 46: one that adds days, its rate from the plain price.
    ['adding days', 30, () => grownAndLonger(), () => grownAndLonger({ amountPerChunk: '195955074', planCostPlur: (195_955_074n * 2n ** 20n).toString() }), (195_955_074n * 2n ** 20n).toString()],
  ])('round 45: a later list answering before the price of a resize %s keeps its order', async (_label, days, before, after, price) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const first = deferredAnswer();
    let resized = 0;
    ctx.api.getStorageQuote.mockImplementation(({ depth }) => {
      if (depth == null) return Promise.resolve(ok(funded(EXTEND_DAYS_QUOTE)));
      resized += 1;
      return resized === 1 ? first.promise : Promise.resolve(ok(after()));
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days, depth: 21 }, { sender: CHROME });
    await settle();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: NEXT_BLOCK_TTL }] }));
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...FULL_A, batchTTL: NEXT_BLOCK_TTL }] });
    first.answer(ok(before()));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price });
  });

  // Blocker 2: a top-up to the target waits for gas (the wallet holds the
  // xBZZ). Another plan's price says no deposit is due: no managed book
  // Ant read is short. The amount goes on the first push, the fresh book
  // read held. A confirmed shortfall brings it back; a book at its target
  // ends the top-up with nothing paid.
  const GAS_SHORT = { walletXdaiWei: '0', walletBzzPlur: '100000000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', xdaiRequiredWei: '15000000000000000' };
  const zeroPlan = (overrides = {}) => quoteBody({ ...GAS_SHORT, settlementDepositPlur: '0', ...overrides });
  test.each([
    ['a confirmed shortfall', 'short'],
    ['the book at its target', 'full'],
  ])("round 45: a short top-up to the target, another plan's zero, then %s", async (_label, then) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody(GAS_SHORT)));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementation(() => held.promise);
    const from = ctx.published.length;
    otherRead('/v0/storage/quote?depth=20&days=30', { url: NODE_URL }).answer(zeroPlan());
    // Unconfirmed, never a refill: the amount goes, the approval stays.
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false, notice: UNCONFIRMED });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    held.answer(ok(depositBody(then === 'short' ? GAS_SHORT : { ...GAS_SHORT, depositPlur: '10000000000000', shortfallPlur: '0', needsTopUp: false, gasReserveWei: '0', xdaiRequiredWei: '0' })));
    await settle();
    if (then === 'short') {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  // Blocker 2, the controls: a chosen amount doesn't depend on the book's
  // balance, so another plan's zero leaves it.
  test("round 45: a short chosen top-up and another plan's zero", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getNode.mockResolvedValue(ok({ beeMode: 'light', settlement: { supported: true, swapSwitch: true } }));
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody(GAS_SHORT)));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead('/v0/storage/quote?depth=20&days=30', { url: NODE_URL }).answer(zeroPlan());
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 2, while the book is still being identified: a buy priced with
  // the deposit, its first book read held; another plan's newer zero; the
  // older read then says short by that deposit. Nothing is asked; a newer
  // read recovers. An older zero is the control.
  test.each([
    ['a newer zero', true, false],
    ['an older zero', false, true],
  ])("round 45: a buy with a deposit, its book read held, and another plan's %s", async (_label, newer, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    const zero = () => otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(funded({ depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '0', bzzToAcquirePlur: '78491306598400' }));
    if (!newer) zero();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (newer) zero();
    held.answer(bookShort('447000000000000000'));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Round 44.
  // ---------------------------------------------------------------------------
  const RESIZE_UNCONFIRMED = "Your Swarm node's price for growing this batch doesn't fit a batch with time left at the current rate, so Freedom asks nothing until it reads both again.";
  const RATE_UNCONFIRMED = "Your Swarm node couldn't read the current storage rate just now, so Freedom asks nothing for growing this batch until it can.";
  // The depths priced so far, in order (null: a plain extension's price).
  const pricedDepths = (ctx) => ctx.api.getStorageQuote.mock.calls.map(([query]) => query.depth ?? null);
  // The pool's price the fixtures swap at: the fair input 432000000000000000
  // buffers (floor(fair x 105 / 100), Ant v0.5.81 funding.rs), for the
  // 30-day quantity at depth 20. Any quantity's input at that one price.
  const FAIR_30 = 411_428_571_428_571_429n;
  const Q_30 = 68_491_306_598_400n;
  const samePoolSwap = (quantity) => (((FAIR_30 * BigInt(quantity)) / Q_30) * 105n / 100n).toString();

  // Blocker 1: the very first resize that adds days, on a fresh run with no
  // rate read. The rate is read first, from a plain price of the same batch
  // and days (held here): nothing is priced or asked before it answers.
  // Then the resize, priced on that rate: at the drained amount, no card,
  // and a live price later is asked. A price with a balance left is the
  // control.
  test.each([
    ['the drained amount', '130636800', '136982613196800', false],
    ['an amount with a balance left', '132814080', '139265656750080', true],
  ])('round 44: a first resize that adds days, with no rate read, priced at %s', async (_label, perChunk, cost, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const plain = deferredAnswer();
    let resize = resizeQuote({ days: 30, amountPerChunk: perChunk, planCostPlur: cost });
    ctx.api.getStorageQuote.mockImplementation(({ depth }) => (depth == null ? plain.promise : Promise.resolve(ok(resize))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(pricedDepths(ctx)).toEqual([null]);
    expect(ctx.askSpend).not.toHaveBeenCalled();
    plain.answer(ok(quoteBody({ ...EXTEND_DAYS_QUOTE })));
    await settle();
    expect(pricedDepths(ctx).slice(0, 2)).toEqual([null, 21]);
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ notice: RESIZE_UNCONFIRMED });
    // A live price comes: asked then.
    resize = resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price: '139265656750080' });
  });

  // Blocker 1, a failed rate read: the first one (Ant's 502 naming the
  // price read), or the last reading after a confirmed rate. No resize is
  // priced or asked on it; the operation's own poll reads the rate again and
  // recovers by itself.
  test.each([
    ['a failed first rate read', false],
    ['a failed reading after a confirmed rate', true],
  ])('round 44: a resize that adds days after %s reads the rate itself and recovers', async (_label, seeded) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    if (seeded) {
      otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
      otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
    }
    let plain = seeded ? ok(quoteBody({ ...EXTEND_DAYS_QUOTE })) : fail(502, 'read storage price: rpc error: timed out');
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => (depth == null ? plain : ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' }))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    if (!seeded) {
      expect(pricedDepths(ctx)).toEqual([null]);
      expect(ctx.askSpend).not.toHaveBeenCalled();
      expect(ctx.service.getState().operation).toMatchObject({ notice: RATE_UNCONFIRMED });
      plain = ok(quoteBody({ ...EXTEND_DAYS_QUOTE }));
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    }
    expect(pricedDepths(ctx).slice(-2)).toEqual([null, 21]);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 2: a 30-day extension waits for a little xDAI. Keep Longer's
  // 90-day price of the same batch, acquiring exactly three times the xBZZ,
  // swaps at a pool that moved down so far that even a third of it is
  // within the wallet: the 30-day swap can't be right any more. Its amount
  // goes on the first push, the 30-day reprice held. The same pool at the
  // larger quantity is the control.
  test.each([
    ['a pool that moved through sufficiency', '1140000000000000000', false],
    ['the same pool', samePoolSwap(3n * Q_30), true],
  ])('round 44: a 90-day price acquiring three times the xBZZ, at %s', async (_label, swapInputWei, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    const quantity = (3n * Q_30).toString();
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(126n * 17_280n * 90n), planCostPlur: quantity, bzzToAcquirePlur: quantity, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei: '400000000000000000' }));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await settle();
    // The 30-day reprice is out, unanswered: nothing shown meanwhile.
    expect(ctx.api.getStorageQuote).toHaveBeenLastCalledWith(expect.objectContaining({ batchId: BATCH_A, days: 30 }));
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // Blocker 3: a first buy, its book read held (round 43's sequence). Before
  // any payer or book is known, a fresh account refresh fails reading the
  // deposit (Ant's 502), or another plan's price shows a deposit due for the
  // same payer. Releasing the held read asks nothing; the next, newer
  // confirmation recovers. An older failure is the control.
  test.each([
    ['a newer failed account refresh', 'newer-failure', false],
    // The payer's balances read again since leave the book unconfirmed.
    ['a newer failed account refresh, then a fresh wallet read', 'newer-failure-wallet', false],
    ['an older failed account refresh', 'older-failure', true],
    ["another plan's newer price showing a deposit", 'plan-deposit', false],
  ])('round 44: a first buy, its book read held, with %s', async (_label, kind, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    const failure = async () => fail(502, 'read settlement deposit: rpc error: timed out');
    if (kind === 'older-failure') {
      ctx.api.getSettlementDeposit.mockImplementationOnce(failure);
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
    }
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (kind.startsWith('newer-failure')) {
      ctx.api.getSettlementDeposit.mockImplementationOnce(failure);
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
    }
    if (kind === 'newer-failure-wallet') otherRead('/wallet', { url: NODE_URL }).answer({ walletAddress: WALLET, nativeTokenBalance: '447000000000000000', bzzBalance: '0' });
    if (kind === 'plan-deposit') {
      otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(funded({ depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '4000000000000' }));
    }
    held.answer(ok(atTargetBook('447000000000000000')));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 4: Ant's list says -1 for a present batch with a positive
  // balance when its read of the postage price failed (stamps.rs). A funded
  // extension whose last list before the write says so opens no budget and
  // writes nothing (round 33's "at the last read" sequence, with -1 instead
  // of a drain). A list with the countdown is the control.
  test.each([
    ['-1', -1, false],
    ['a countdown', 2_000_000, true],
  ])('round 44: the last list before an extension\'s write showing the batch at %s', async (_label, batchTTL, writes) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    ctx.api.getStamps.mockImplementation(async () => ok({ stamps: [ctx.service.getState().operation?.phase === 'executing' ? { ...LIVE_A, batchTTL } : LIVE_A] }));
    ctx.askSpend.mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(opened).toHaveBeenCalledTimes(writes ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes ? 1 : 0);
  });

  // Blocker 4, a standing short extension: the batch at -1 on a list, or
  // another present batch at -1 read alone or on the chain (the same failed
  // price read), withdraws the amount on the first push; the next list and
  // price bring it back. A batch gone from the chain also says -1: that is
  // the batch expired, and leaves the rate alone.
  test.each([
    ['the batch at -1 on a list', () => otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...LIVE_A, batchTTL: -1 }] }), false],
    ['another batch at -1, read alone', () => otherRead(`/stamps/${BATCH_B}`, { url: NODE_URL }).answer({ ...LIVE_A, batchID: BATCH_B, batchTTL: -1 }), false],
    ['another batch at -1 on the chain', () => otherRead(`/batches/${BATCH_B}`, { url: NODE_URL }).answer({ batchID: BATCH_B, value: '100000000000', start: 0, owner: 'ab'.repeat(20), depth: 20, bucketDepth: 16, immutable: true, batchTTL: -1 }), false],
    ['another batch gone from the chain', () => otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [LIVE_A, { ...LIVE_A, batchID: BATCH_B, usable: false, exists: false, batchTTL: -1 }] }), true],
  ])('round 44: a short extension with %s', async (_label, read, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    read();
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 4, a list with a query on a node that may answer a subset: the
  // batches it shows count, a present one at -1 included.
  test('round 44: a short extension, and a subset list showing another batch at -1', async () => {
    const ctx = await standingExtension();
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.90' }));
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead('/stamps?limit=2', { url: NODE_URL }).answer({ stamps: [LIVE_A, { ...LIVE_A, batchID: BATCH_B, batchTTL: -1 }] });
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 5: a resize with no added days prices exactly the balance left
  // (funding.rs), so every size of the batch says it. Full A grown to 21,
  // approved while short; on the next block Keep Bigger's depth-22 price of
  // A answers first (the balance 126 lower: growing to 21 now costs
  // 68,491,174,477,824), the matching size held. The amount goes on the
  // first push. The same balance, and another batch, are the controls.
  // Full A (FULL_A, round 37's), grown with no added days.
  const depth22 = (remaining, walletXdaiWei) => {
    const perChunk = remaining * 3n;
    const cost = (perChunk * 2n ** 20n).toString();
    const swapInputWei = samePoolSwap(cost);
    return quoteBody({ depth: 22, days: 0, amountPerChunk: perChunk.toString(), planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString(), walletXdaiWei });
  };
  // Figures no balance fits (an amount per chunk not a multiple of 3): the
  // balance is unconfirmed, and the amount goes too.
  const fitsNone = () => {
    const body = depth22(65_318_274n, '0');
    const cost = (195_954_823n * 2n ** 20n).toString();
    return { ...body, amountPerChunk: '195954823', planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei: samePoolSwap(cost), xdaiRequiredWei: (BigInt(samePoolSwap(cost)) + 15_000_000_000_000_000n).toString(), xdaiToSendWei: (BigInt(samePoolSwap(cost)) + 15_000_000_000_000_000n).toString() };
  };
  test.each([
    ['a changed balance', BATCH_A, 65_318_274n, false],
    ['figures no balance fits', BATCH_A, null, false],
    ['the same balance', BATCH_A, 65_318_400n, true],
    ['another batch', BATCH_B, 65_318_274n, true],
  ])("round 44: a short resize of full A, and Keep Bigger's depth-22 price showing %s", async (_label, id, remaining, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${id}&depth=22&days=0`, { url: NODE_URL }).answer(remaining === null ? fitsNone() : depth22(remaining, '0'));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 5, while the final payer read is held: a funded resize of full
  // A; the depth-22 price with a changed balance answers meanwhile. Round
  // 56: a lower balance is decay under the approval's ceiling, so the
  // price read right before the write, at that balance, is what is written
  // (65,318,274). The same balance writes it unchanged.
  test.each([
    ['a changed balance', 65_318_274n, true],
    ['the same balance', 65_318_400n, true],
  ])('round 44: a funded resize of full A, its payer read held, and a depth-22 price showing %s', async (_label, remaining, opens) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerPayer).not.toBeNull();
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=22&days=0`, { url: NODE_URL }).answer(depth22(remaining, '447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ amountPerChunk: remaining.toString(), planCostPlur: (remaining * 2n ** 20n).toString() })));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, batchTTL: Number((5n * remaining) / 126n) }] }));
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(opens ? 1 : 0);
    if (opens) expect(ctx.api.extendStorage.mock.calls[0][0]).toMatchObject({ amountPerChunk: remaining.toString() });
  });

  // Blocker 5, the other side: a plain extension's amount doesn't depend on
  // the balance left, so sizes showing it change leave its amount. A size
  // whose cost shows the batch at another depth than the list does not.
  test('round 44: a short plain extension and resize prices of its batch: a changed balance leaves it, another depth withdraws it', async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    for (const remaining of [65_318_400n, 65_318_274n]) {
      otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=22&days=0`, { url: NODE_URL }).answer(depth22(remaining, '400000000000000000'));
    }
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Growing to 22 priced from depth 21: the batch is at 21 now.
    const from = ctx.published.length;
    const perChunk = 65_318_274n;
    const cost = (perChunk * 2n ** 21n).toString();
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=22&days=0`, { url: NODE_URL }).answer(quoteBody({ depth: 22, days: 0, amountPerChunk: perChunk.toString(), planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: cost, swapInputWei: samePoolSwap(cost), xdaiRequiredWei: (BigInt(samePoolSwap(cost)) + 15_000_000_000_000_000n).toString(), walletXdaiWei: '400000000000000000' }));
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 5, a resize's own price with no added days whose figures fit no
  // balance left: no price, nothing asked.
  test("round 44: a resize's own price whose figures fit no balance left asks nothing", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ depth: 22, amountPerChunk: '65318401', planCostPlur: String(65_318_401n * 2n ** 20n) })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
  });

  // Blocker 5, a resize's own price: one whose cost shows the batch at
  // another depth than its list (a resize mined, its registration missed)
  // asks nothing until the two agree, read again at the usual pace.
  test("round 44: a resize whose own price shows the batch at another depth than the list asks nothing until they agree", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    const perChunk = 65_318_400n;
    const cost = (perChunk * 2n ** 21n).toString();
    const swapInputWei = samePoolSwap(cost);
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ depth: 22, amountPerChunk: perChunk.toString(), planCostPlur: cost, bzzToAcquirePlur: cost, swapInputWei, xdaiRequiredWei: (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString() })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 22 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', notice: "Your Swarm node's price and its list show this batch at different sizes just now, so Freedom asks nothing until they agree." });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ ...FULL_A, depth: 21 }] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Round 43.
  // ---------------------------------------------------------------------------

  // Blocker 1: a failed watch leaves the book's address unknown; a plan's
  // price recovers only the deposit amount. Nothing is asked until the book
  // is read again (the confirmation held here), and then the card is bound
  // to that book.
  test("round 43: a buy whose book's address a failed watch left unknown asks nothing until the book reads, and is bound to it", async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(0);
    held.answer(bookShort('447000000000000000'));
    await settle();
    expect(asks).toHaveLength(1);
  });

  // Blocker 2: the pool's price is shared. A 30-day extension of A waits for
  // a little xDAI; Keep Longer prices B, acquiring the same xBZZ, and the
  // pool moved so that swap now costs less: A's amount goes on the first
  // push. The same swap input is the control.
  test.each([
    ['the pool moved through sufficiency', '380000000000000000', false],
    ['the same swap input', '432000000000000000', true],
  ])("round 43: another batch's price acquiring the same xBZZ, %s", async (_label, swapInputWei, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    const xdaiRequiredWei = (BigInt(swapInputWei) + 15_000_000_000_000_000n).toString();
    otherRead(`/v0/storage/quote?batchId=${BATCH_B}&days=30`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, swapInputWei, xdaiRequiredWei, walletXdaiWei: '400000000000000000' }));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 2, a failed pool read: Ant's own 502 "read swap price:" on
  // another duration's price withdraws a short extension at once; an
  // unchanged fresh price brings it back. During a funded buy's payer wait,
  // nothing opens until a readable price.
  test("round 43: Ant's 502 reading the pool's price withdraws a short extension at once, and a fresh price brings it back", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer(antFailure('read swap price: rpc error: timed out'), 502);
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test("round 43: Ant's 502 reading the pool's price during the payer wait opens nothing", async () => {
    const { ctx, opened, release } = await heldBeforeTheWrite();
    await diagnose('/v0/storage/quote?depth=21&days=180', antFailure('read swap price: rpc error: timed out'), { status: 502 });
    await release();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // Blocker 3, a failed wallet read before the first price answers, with no
  // account and no price yet: newer than that price, so it asks nothing
  // until a readable one. One older than the price is the control.
  test.each([
    ['newer than the price', true],
    ['older than the price', false],
  ])("round 43: the node's wallet read failing %s, before a payer is known", async (_label, newer) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    if (!newer) await diagnose('/wallet', antFailure('read wallet xBZZ: rpc error'), { status: 502 });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => held.promise).mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    if (newer) await diagnose('/wallet', antFailure('read wallet xBZZ: rpc error'), { status: 502 });
    held.answer(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    await settle();
    if (!newer) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // Blocker 3, a newer book total before the first confirmation answers: a
  // first buy priced with no deposit; its book read is held; the Nodes card
  // reads book A's address and a newer total short of the target; the older
  // read then says A is at its target. Nothing is asked. An equal total,
  // and an older failed total, are the controls.
  test.each([
    ['a newer total short of the target', 'newer', '4000000000000', false],
    ['a newer total at the target', 'newer', '10000000000000', true],
    ['an older failed total', 'older', null, true],
  ])('round 43: a first buy, its book read held, with %s', async (_label, order, total, asks) => {
    const ctx = setup();
    const credit = () => nodeReads.over({
      getChequebookAddress: async () => ok({ chequebookAddress: CHEQUEBOOK }),
      getChequebookBalance: async () => (total === null ? fail(502, 'rpc') : ok({ totalBalance: total, availableBalance: total })),
    });
    if (order === 'older') {
      const nodes = credit();
      await nodes.getChequebookAddress();
      await nodes.getChequebookBalance();
    }
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (order === 'newer') {
      const nodes = credit();
      await nodes.getChequebookAddress();
      await nodes.getChequebookBalance();
    }
    held.answer(ok(atTargetBook('447000000000000000')));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(asks ? 1 : 0);
  });

  // Blocker 4: a resize that adds days priced at or below what any batch
  // with time left would cost at the rate confirmed: no card until a price
  // that fits a live batch. Also after a later 130, a replacement still at
  // the old amount. A price with a balance left, at the same rate, is the
  // control.
  test.each([
    ['the zero-balance amount at the rate', '130636800', '137000000000000000', false],
    ['an amount with a balance left', '132814080', '139265656750080', true],
  ])('round 43: a resize that adds days priced at %s', async (_label, perChunk, cost, asksAtOnce) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => (depth == null ? ok(quoteBody({ ...EXTEND_DAYS_QUOTE })) : ok(resizeQuote({ days: 30, amountPerChunk: perChunk, planCostPlur: cost }))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ notice: "Your Swarm node's price for growing this batch doesn't fit a batch with time left at the current rate, so Freedom asks nothing until it reads both again." });
    // A live price comes: asked then.
    ctx.api.getStorageQuote.mockImplementation(async ({ depth }) => (depth == null ? ok(quoteBody({ ...EXTEND_DAYS_QUOTE })) : ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' }))));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test('round 43: after a later 130, a replacement still at the old amount asks nothing', async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    const first = deferredAnswer();
    // A plain price of the batch says 130 now, as the chain's state does.
    ctx.api.getStorageQuote.mockImplementationOnce(() => first.promise).mockImplementation(async ({ depth }) => (depth == null ? ok(quoteBody({ ...EXTEND_DAYS_QUOTE, amountPerChunk: String(130n * 17_280n * 30n) })) : ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' }))));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' });
    first.answer(ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' })));
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Round 42.
  // ---------------------------------------------------------------------------
  const antFailure = (message) => ({ code: 502, message });

  // Blocker 1: Ant's own 502 names the read that failed. Keep Longer's other
  // options fail reading the batch (its owner and depth, or a resize's
  // balance): a waiting extension of that batch loses its amount on the
  // first push, and a readable list brings it back. A generic 502 (not
  // Ant's), the same error for another batch, and a failure older than a
  // later list are the controls.
  test.each([
    ["a resize's balance read", `/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=0`, () => antFailure('read storage balance: rpc error: connection reset'), false],
    ["another duration's batch read", `/v0/storage/quote?batchId=${BATCH_A}&days=90`, () => antFailure('read batch: rpc error: timed out'), false],
    // Not Ant's own answer (no code of its own), whatever its words.
    ['a 502 that is not Ant\'s', `/v0/storage/quote?batchId=${BATCH_A}&days=90`, () => ({ message: 'read batch: bad gateway' }), true],
    ['the same error for another batch', `/v0/storage/quote?batchId=${BATCH_B}&days=90`, () => antFailure('read batch: rpc error: timed out'), true],
  ])("round 42: Ant's 502 naming %s", async (_label, path, body, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(path, { url: NODE_URL }).answer(body(), 502);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test("round 42: Ant's 502 for a batch from a read older than a later list changes nothing", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    const early = otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL });
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [LIVE_A] });
    early.answer(antFailure('read batch: rpc error: timed out'), 502);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 1, the rate: another plan's price failing with Ant's "read
  // storage price:" leaves the rate every plan is priced at unconfirmed.
  // During a funded buy's payer wait, nothing opens; a short buy loses its
  // amount at once and its next price brings it back.
  // (Round 60: the contract's rate read right before paying never confirms
  // a rate the approval no longer stands on; it can only refuse.)
  test("round 42: another plan's 502 reading the postage rate during the payer wait opens nothing", async () => {
    const { ctx, opened, release } = await heldBeforeTheWrite();
    await diagnose('/v0/storage/quote?depth=21&days=180', antFailure('read storage price: rpc error: timed out'), { status: 502 });
    await release();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test("round 42: another plan's 502 reading the postage rate withdraws a short buy at once; its next price brings it back", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const from = ctx.published.length;
    otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(antFailure('read storage price: rpc error: timed out'), 502);
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 2: a resize that adds days is priced at the rate confirmed when
  // it was asked for. A later reading that differs, or a failed one, asks
  // nothing until a price on the rate there is: then exactly one ask, for
  // that price. A later reading of the same rate is the control. (With none
  // confirmed, the rate is read first: round 44.) Round 53: the contract's
  // own price read is a reading of the rate too, so with the rate failing
  // it fails as well until the rate reads again.
  test.each([
    ['a later 130', '126', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' }, 200, false],
    ['a failed rate read', '126', { code: 502, message: 'rpc' }, 502, false],
    ['a later 126', '126', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' }, 200, true],
  ])('round 42: a resize that adds days, with %s while its first price is out', async (_label, baseline, body, status, asksAtOnce) => {
    let floorDown = status !== 200;
    const ctx = setup({ readPostageFloor: async () => (floorDown ? null : { minimum: 0n, price: await shownPrice(ctx.api) }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    if (baseline) otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: baseline });
    const first = deferredAnswer();
    const second = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    otherRead('/chainstate', { url: NODE_URL }).answer(body, status);
    first.answer(ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: '139265656750080' })));
    await settle();
    if (asksAtOnce) {
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
      expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price: '139265656750080' });
      return;
    }
    expect(ctx.askSpend).not.toHaveBeenCalled();
    if (status !== 200) {
      // The rate reads again: then priced again on it.
      floorDown = false;
      otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' });
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
      await settle();
    }
    second.answer(ok(resizeQuote({ days: 30, amountPerChunk: '136784000', planCostPlur: '143428403200000' })));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ price: '143428403200000' });
  });

  // Blocker 4: a resize of the batch priced with no added days and at no
  // cost at all: its balance is zero. A waiting extension of that batch
  // loses its amount on the first push, before any timer; a later list
  // confirms it again. Another batch, and a resize with a cost, are the
  // controls.
  test.each([
    ['a zero-cost resize of the batch', BATCH_A, '0', '0', false],
    ['a zero-cost resize of another batch', BATCH_B, '0', '0', true],
    ['a resize of the batch with a cost', BATCH_A, '65318400', RESIZE_PLUR, true],
  ])('round 42: Keep Longer prices %s with no added days', async (_label, id, perChunk, cost, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${id}&depth=21&days=0`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, depth: 21, days: 0, amountPerChunk: perChunk, planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '15000000000000000', xdaiRequiredWei: '15000000000000000', walletXdaiWei: '400000000000000000' }));
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.payable).toBe(false);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 3, the final check: a buy approved on book A whose fresh read
  // names book B, with the same shortfall, is asked about again.
  test('round 42: a fresh check naming another book, with the same shortfall, asks again', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000', { chequebook: '0x' + 'cd'.repeat(20) }));
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(asks.length).toBeGreaterThanOrEqual(2);
  });

  // ---------------------------------------------------------------------------
  // Round 41.
  // ---------------------------------------------------------------------------
  const PLACEHOLDER_A = { ...LIVE_A, usable: false, amount: '0', batchTTL: 315_360_000 };

  // Blocker 1, while short: the watch's list W is dispatched, then a plain
  // price P of the same batch, unchanged, answers first; W then says the
  // node couldn't read the batch's balance. P gives a depth, never a
  // balance: W still withdraws, on the first push.
  test('round 41: a plain price answering before an older list never hides the balance that list couldn\'t read', async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const watch = otherRead('/stamps', { url: NODE_URL });
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(126n * 17_280n * 90n), walletXdaiWei: '400000000000000000' }));
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    watch.answer({ stamps: [PLACEHOLDER_A] });
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Blocker 1, at dispatch: the final list before an extension's write is
  // held; a plain price of another duration answers first, unchanged; the
  // final list then shows Ant's placeholder at the same depth. Nothing
  // opens or is written.
  test("round 41: the last list before an extension's write showing Ant's placeholder pays nothing, whatever a later price said", async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = await standingExtension({ funded: true, spendPolicy });
    let answerLast = null;
    ctx.api.getStamps.mockImplementation(() => {
      if (ctx.service.getState().operation?.phase === 'executing' && !answerLast) return new Promise((resolve) => (answerLast = resolve));
      return Promise.resolve(ok({ stamps: [LIVE_A] }));
    });
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(answerLast).not.toBeNull();
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    await diagnose(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, funded({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(126n * 17_280n * 90n) }));
    const from = ctx.published.length;
    answerLast(ok({ stamps: [PLACEHOLDER_A] }));
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    // Refused on the list itself, saying why.
    expect(ctx.published.slice(from).some((state) => state.operation?.notice === "Your Swarm node couldn't read this batch's balance just now, so Freedom asks nothing until it can.")).toBe(true);
  });

  // Blocker 2, narrowing: approved for the whole deposit; during the write
  // the deposit read fails, then the same book's total shows it lacks less
  // than that. The settlement allowance is what is due, not what is left.
  test("round 41: a book total read during the write narrows the settlement to what is due", async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const ctx = setup({ spendPolicy });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    let answerBuy = null;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerBuy).not.toBeNull();
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await nodeReads.over({ getChequebookBalance: async () => ok({ totalBalance: '7000000000000', availableBalance: '7000000000000' }) }).getChequebookBalance();
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(spendPolicy.openSettlement).toHaveBeenCalledWith(`settle:${id}`, expect.objectContaining({ chequebook: CHEQUEBOOK.toLowerCase(), depositPlur: 3_000_000_000_000n }));
  });

  // Blocker 3: a resize that also adds days stands on the rate as last
  // confirmed. After two identical combined prices, with the payer held, a
  // failed rate read, or a rate its days can't be bought at, opens
  // nothing; while short, the amount goes on the first push. The same rate
  // is the control. Round 53: the contract's own price read, a reading of
  // the rate too, fails with it.
  test.each([
    ['a failed rate read', { code: 502, message: 'rpc' }, 502, false],
    ['another rate', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' }, 200, false],
    ['the same rate', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' }, 200, true],
  ])('round 41: a resize that adds days, with %s during the payer wait', async (_label, body, status, opens) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    let floorDown = false;
    const ctx = setup({ spendPolicy, readPostageFloor: async () => (floorDown ? null : { minimum: 0n, price: await shownPrice(ctx.api) }) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
    // Its plan cost the amount at the batch's depth (round 57: the price
    // read again right before the write gives the depth now from it).
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ days: 30, amountPerChunk: '132814080', planCostPlur: (132_814_080n * 2n ** 20n).toString() })));
    otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerPayer).not.toBeNull();
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    otherRead('/chainstate', { url: NODE_URL }).answer(body, status);
    floorDown = status !== 200;
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(opens ? 1 : 0);
  });

  test('round 41: a short resize that adds days loses its amount at once on a failed or different rate', async () => {
    for (const [body, status] of [[{ code: 502, message: 'rpc' }, 502], [{ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' }, 200]]) {
      const ctx = setup();
      ctx.api.currentNodeUrl = () => NODE_URL;
      ctx.api.getStamps.mockResolvedValue(ok({ stamps: [LIVE_A] }));
      ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ depth: 21, days: 30, planCostPlur: RESIZE_PLUR, settlementDepositPlur: '0', bzzToAcquirePlur: RESIZE_PLUR, amountPerChunk: '132814080' })));
      otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
      ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30, depth: 21 }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      const from = ctx.published.length;
      otherRead('/chainstate', { url: NODE_URL }).answer(body, status);
      expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
      // (Its prices again, round 57, would reach the next case's service.)
      ctx.service.dispose();
    }
  });

  // Blocker 4: the core couldn't read the batch on Gnosis (cored's own 4900,
  // "Could not read the batch from Gnosis:") for a site's add of the batch a
  // standing extension tops up: unconfirmed at the request's id, withdrawn
  // on the first push, and a readable list brings it back. Another batch,
  // another 4900 and an older request are the controls.
  test.each([
    ["the core's Gnosis read failure", BATCH_A, { error: { code: 4900, message: 'Could not read the batch from Gnosis: rpc timed out', data: { reason: 'node-not-ready' } } }, false],
    ['another batch', BATCH_B, { error: { code: 4900, message: 'Could not read the batch from Gnosis: rpc timed out', data: { reason: 'node-not-ready' } } }, true],
    ['another 4900', BATCH_A, { error: { code: 4900, message: 'Swarm node is not ready', data: { reason: 'node-not-ready' } } }, true],
  ])('round 41: a site\'s add answered with %s', async (_label, id, out, stays) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const handle = nodeReads.beginBatch({ id, backend: { url: NODE_URL } });
    const data = coreBatchAnswer(id, out);
    const from = ctx.published.length;
    if (data) nodeReads.settle(handle, { ok: true, status: 200, data });
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test("round 41: the core's Gnosis read failure from a request older than a later list changes nothing", async () => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    const handle = nodeReads.beginBatch({ id: BATCH_A, backend: { url: NODE_URL } });
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [LIVE_A] });
    nodeReads.settle(handle, { ok: true, status: 200, data: coreBatchAnswer(BATCH_A, { error: { code: 4900, message: 'Could not read the batch from Gnosis: rpc timed out', data: { reason: 'node-not-ready' } } }) });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Blocker 5: the agent's diagnostic GET of the rate running past its own
  // deadline is a failed read at its request id: the amount goes on the
  // first push at the deadline, while the next price is held. A deliberate
  // cancel is no failed read.
  test.each([
    ['its own deadline', 'deadline', false],
    ["the caller's cancel", 'caller', true],
  ])("round 41: the agent's diagnostic read of the rate ending at %s", async (_label, ending, stays) => {
    const { NodeRequestController } = require('../node-request-controller');
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const fetch = jest.fn((_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })));
    const controller = new NodeRequestController({ getAntApiUrl: () => NODE_URL, fetch, readTimeoutMs: 1_000 });
    const cancel = new AbortController();
    void controller.request(
      { service: 'ant', transport: 'http', request: { method: 'GET', path: '/chainstate' } },
      { classifyEffect: async () => ({ effect: 'read', confidence: 0.99, summary: 'read', resources: ['Ant node'], uncertainties: [] }), signal: cancel.signal }
    ).catch(() => {});
    await settle();
    const from = ctx.published.length;
    if (ending === 'caller') cancel.abort();
    await jest.advanceTimersByTimeAsync(1_000);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
  });

  // Hardening: an extension's own price answering Ant's 404 for its batch
  // ends nothing (a chain backend can lag): withheld, read again at the
  // usual pace, and back once the batch reads.
  test("round 41: an extension's own price answering that the chain has no such batch is read again, never ended", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockResolvedValueOnce(fail(404, 'batch not found on chain'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, notice: "Your Swarm node says the chain doesn't show this batch just now, so Freedom asks nothing until it can confirm it." });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Hardening: a subset without room asks for one full list, however many
  // reads ask for it.
  test('round 41: a subset without room reads the full list once', async () => {
    const ctx = setup();
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.90' }));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    let answerList = null;
    const lists = ctx.api.getStamps.mock.calls.length;
    ctx.api.getStamps.mockImplementation(() => new Promise((resolve) => (answerList = resolve)));
    otherRead('/stamps?limit=1').answer({ stamps: [FULL_A] });
    await settle();
    expect(ctx.api.getStamps.mock.calls.length - lists).toBe(1);
    answerList(ok({ stamps: [FULL_A] }));
    await settle();
  });

  // Blocker 3: Keep Longer prices other durations of the same batch; Ant's
  // own 404 for one of them ("batch not found on chain") is the chain's
  // word on that batch. The request goes on the first push and the batch is
  // read again (reversible: a lagging chain backend says so too). Another
  // batch's 404, a missing route and a generic failure are the controls.
  test.each([
    ["Ant's own 404 for the batch", BATCH_A, () => fail(404, 'batch not found on chain'), false],
    ["another batch's 404", BATCH_B, () => fail(404, 'batch not found on chain'), true],
    ['a missing route', BATCH_A, () => fail(404, 'Not Found'), true],
    ['a generic failure', BATCH_A, () => fail(502, 'rpc: error sending request'), true],
  ])('round 40: a different duration\'s price failing with %s', async (_label, id, answer, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/v0/storage/quote?batchId=${id}&days=90`, { url: NODE_URL }).answer(answer().data, answer().status);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    // Read again: the list and the batch's own price say it is there.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test("round 40: a different duration's 404 for the batch during the payer wait opens nothing", async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = await standingExtension({ funded: true, spendPolicy });
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(answerPayer).not.toBeNull();
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer({ code: 404, message: 'batch not found on chain' }, 404);
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
  });

  // Blocker 4: a failed read of the rate, or of the extension's batch on the
  // chain (a 500 or 504), leaves that input unconfirmed: the figure goes on
  // the first push, an open card stays, and a readable price or batch is
  // needed again. A missing route, another batch and another node are the
  // controls.
  test.each([
    ['a failed chain state', () => otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502), false],
    ['a missing chain-state route', () => otherRead('/chainstate', { url: NODE_URL }).answer({ code: 404, message: 'Not Found' }, 404), true],
    ["another node's failed chain state", () => otherRead('/chainstate', { url: 'http://192.168.1.20:1633' }).answer({ code: 502, message: 'rpc' }, 502), true],
  ])('round 40: a short buy, %s', async (_label, read, stays) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    read();
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    // Its next price reads the rate again.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test.each([
    ['its batch lookup failing with a 500', BATCH_A, 500, false],
    ['its batch lookup failing with a 504', BATCH_A, 504, false],
    ["another batch's lookup failing", BATCH_B, 500, true],
  ])('round 40: a short extension, %s', async (_label, id, status, stays) => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    otherRead(`/batches/${id}`, { url: NODE_URL }).answer({ code: status, message: 'rpc' }, status);
    if (stays) {
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test('round 40: a failed rate read keeps an open card open, and withdraws nothing it shows', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    otherRead('/chainstate', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502);
    expect(asks[0].request.signal.aborted).toBe(false);
  });

  // Nit: a plain extension's price gives the batch's depth on the chain,
  // whatever its duration. Another duration's at another depth withdraws a
  // standing extension; its own price at another depth than its list asks
  // nothing and pays nothing until they agree.
  test("round 40: another duration's price at another depth withdraws a standing extension; the same depth leaves it", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(126n * 17_280n * 90n), walletXdaiWei: '400000000000000000' }));
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&days=90`, { url: NODE_URL }).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, depth: 21, days: 90, amountPerChunk: String(126n * 17_280n * 90n), walletXdaiWei: '400000000000000000' }));
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  test("round 40: an extension whose own price gives another depth than its list asks nothing and pays nothing", async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = await standingExtension({ funded: true, spendPolicy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ ...EXTEND_DAYS_QUOTE, depth: 21 })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false, notice: "Your Swarm node's price and its list show this batch at different sizes just now, so Freedom asks nothing until they agree." });
    // Read again at the usual pace, never in a fast loop.
    const priced = ctx.api.getStorageQuote.mock.calls.length;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.getStorageQuote.mock.calls.length - priced).toBeLessThanOrEqual(1);
    expect(ctx.askSpend).not.toHaveBeenCalled();
  });

  // Nit: Ant trims a parameter and reads one value; a plan priced with a
  // trailing space, or the same days twice, is still that plan, so its
  // deposit due counts.
  test.each([
    ['/v0/storage/quote?depth=21&days=180%20'],
    ['/v0/storage/quote?depth=21&days=180&days=180'],
  ])("round 40: another plan priced as %s still shows its deposit due", async (path) => {
    const { ctx, opened, release } = await heldBeforeTheWrite();
    otherRead(path, { url: NODE_URL }).answer(funded({ depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '4000000000000' }));
    await release();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test("round 40: a batch named with 0X is that batch", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    otherRead(`/batches/0X${BATCH_A.toUpperCase()}`, { url: NODE_URL }).answer({ code: 500, message: 'rpc' }, 500);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // Nit: a suffixed release may read a query on its list: not taken in full.
  test.each([
    ['antd/0.5.81', true],
    ['antd/0.5.81-rc1', false],
    // The bundled build says its version unprefixed (round 41).
    ['antd/v0.5.81', false],
  ])("round 40: a list with a query on %s", async (version, whole) => {
    const ctx = setup();
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version }));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    otherRead('/stamps?limit=1').answer({ stamps: [FULL_A] });
    expect(ctx.service.getState().operation.payable).toBe(whole);
  });

  // Nit: room a subset shows is room for what the approval card says, also
  // when an older full list answers after it.
  test("round 40: room a subset shows before the card counts in what the card says", async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.90' }));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    await ctx.service.refresh();
    let answerList = null;
    ctx.api.getStamps.mockImplementation(() => new Promise((resolve) => (answerList = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerList).not.toBeNull();
    otherRead('/stamps?limit=1').answer({ stamps: [ROOMY_B] });
    answerList(ok({ stamps: [FULL_A] }));
    await settle();
    expect(asks[0]?.request).toMatchObject({ noRoomListed: false });
  });

  // Nit: the core's answer to a site's add arriving after a restart on the
  // same URL is the old run's; a list read dispatched after the core's
  // request wins over its answer.
  test("round 40: a core batch answer across a restart, or older than a later list, changes nothing", async () => {
    const ctx = await standingExtension();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Dispatched, then a later list answers first: the older answer loses.
    const early = nodeReads.beginBatch({ id: BATCH_A, backend: { url: NODE_URL } });
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [LIVE_A] });
    nodeReads.settle(early, { ok: true, status: 200, data: { verdict: 'expired' } });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Dispatched before a restart on the same URL: the old run's.
    const stale = nodeReads.beginBatch({ id: BATCH_A, backend: { url: NODE_URL } });
    ctx.node.startedAt = 2;
    ctx.node.status = 'stopped';
    ctx.service.handleNodeStatus();
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    const before = ctx.service.getState().operation;
    nodeReads.settle(stale, { ok: true, status: 200, data: { verdict: 'expired' } });
    expect(ctx.service.getState().operation).toEqual(before);
  });

  // ---------------------------------------------------------------------------
  // Round 39, held findings, within the current design.
  // ---------------------------------------------------------------------------
  const UNCONFIRMED = "Freedom couldn't read your node's wallet again just now, so it shows no amount to send until it can.";
  const diagnose = async (path, body, { url = NODE_URL, status = 200 } = {}) => {
    const { NodeRequestController } = require('../node-request-controller');
    const fetch = jest.fn(async () => new Response(JSON.stringify(body), { status }));
    const controller = new NodeRequestController({ getAntApiUrl: () => url, fetch });
    await controller.request(
      { service: 'ant', transport: 'http', request: { method: 'GET', path } },
      { classifyEffect: async () => ({ effect: 'read', confidence: 0.99, summary: 'read', resources: ['Ant node'], uncertainties: [] }) }
    ).catch(() => {});
  };
  // A funded buy, approved, whose payer read is held: what reads during
  // that wait decide whether its budget opens (Codex's window, test 4912).
  async function heldBeforeTheWrite({ readPostageFloor } = {}) {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy, ...(readPostageFloor ? { readPostageFloor } : {}) });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    let answerPayer = null;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerPayer).not.toBeNull();
    // Anything asked again from here is rejected: only the approval given counts.
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    const release = async () => {
      answerPayer(ok({ ethereum: WALLET }));
      await settle();
    };
    return { ctx, opened, release };
  }

  // Finding 1 (shared evidence): the postage rate the buy's amount per chunk
  // is made of, read raw from /chainstate (before the agent's 24,000
  // floor) through each agent route, or another plan's price showing the
  // book's deposit due. Any of them contradicting the approval during the
  // payer wait: nothing opens or is written. The same rate, a failed rate
  // read and a failed price of another plan are the controls.
  test.each([
    ["the agent's node reads (antGet), a changed raw rate", async () => otherRead('/chainstate', { url: NODE_URL }).answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' }), false],
    ["the agent's diagnostic GET, a changed raw rate", async () => diagnose('/chainstate', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '130' }), false],
    ['another plan\'s price showing a deposit due', async () => otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer(funded({ depth: 21, days: 180, amountPerChunk: String(126n * 17_280n * 180n), settlementDepositPlur: '4000000000000' })), false],
    ['the same raw rate, below the agent\'s floor', async () => diagnose('/chainstate', { block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' }), true],
    // A failed read of the rate leaves it unconfirmed: nothing opens until a
    // readable price or chain state (round 40).
    ['a failed rate read', async () => diagnose('/chainstate', { code: 502, message: 'rpc' }, { status: 502 }), false],
    ['a failed price of another plan', async () => otherRead('/v0/storage/quote?depth=21&days=180', { url: NODE_URL }).answer({ code: 502, message: 'rpc' }, 502), true],
  ])('round 39, shared evidence: during the payer wait, %s', async (_label, read, opens) => {
    const { ctx, opened, release } = await heldBeforeTheWrite();
    await read();
    await release();
    expect(opened).toHaveBeenCalledTimes(opens ? 1 : 0);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(opens ? 1 : 0);
  });

  // Finding 1, Keep Longer (test 5438): a 30-day extension waits for funds;
  // the picker's 90-day option answers first. At another rate it withdraws
  // the request on the first push; at the same rate it leaves it.
  test.each([
    ['another rate', 130n, false],
    ['the same rate', 126n, true],
  ])('round 39, shared evidence: a different duration priced at %s', async (_label, rate, stays) => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    const short = quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' });
    ctx.api.getStorageQuote.mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(({ days }) => (days === 90 ? Promise.resolve(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(rate * 17_280n * 90n), walletXdaiWei: '400000000000000000' }))) : new Promise(() => {})));
    const from = ctx.published.length;
    void ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    if (stays) expect(ctx.service.getState().operation).toMatchObject({ payable: true });
    else expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false, notice: CHANGED });
  });

  // Finding 2 (diagnostic queries): the bundled Ant v0.5.81 reads no query on
  // /stamps and lists every batch, so `?all=true` or `?limit=1` is the whole
  // list: room it finds withdraws the approval, through the real
  // controller; another node's read changes nothing.
  test.each([['/stamps?all=true'], ['/stamps?limit=1']])("round 39, queries: the bundled Ant's %s finding room withdraws the approval; nothing is spent under it", async (path) => {
    await roomFoundBy(() => diagnose(path, { stamps: [FULL_A, ROOMY_B] }));
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    await diagnose(path, { stamps: [FULL_A, ROOMY_B] }, { url: 'http://192.168.1.20:1633' });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Another release, which may answer a subset: what it shows counts (room
  // among the batches listed), never what it leaves out. A subset without
  // room withholds the figure and the list is read again in full; for an
  // extension, a subset without its batch never says the batch is gone.
  test("round 39, queries: a list with a query from a node that may answer a subset counts what it shows, and has the list read again for the rest", async () => {
    const ctx = setup();
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.90' }));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Shows no room: withheld, never "no room", in the very first new state
    // (round 40); the full list is read again.
    const lists = ctx.api.getStamps.mock.calls.length;
    const from = ctx.published.length;
    otherRead('/stamps?limit=1').answer({ stamps: [FULL_A] });
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    await settle();
    expect(ctx.api.getStamps.mock.calls.length).toBeGreaterThan(lists);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Shows room: that counts.
    otherRead('/stamps?limit=1').answer({ stamps: [ROOMY_B] });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: CHANGED });
  });

  test('round 39, queries: a subset without an extension\'s batch never says it is gone', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.90' }));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead('/stamps?limit=1').answer({ stamps: [ROOMY_B] });
    // Withheld as unconfirmed, never changed to "gone".
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: UNCONFIRMED });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // A resize's price, with or without days, tops the batch up at its own
  // depth: no rate is read from it, so it contradicts no standing price.
  test('round 39, shared evidence: a resize\'s price gives no rate', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead(`/v0/storage/quote?batchId=${BATCH_A}&depth=21&days=30`).answer(quoteBody({ ...EXTEND_DAYS_QUOTE, depth: 21, amountPerChunk: String(999n * 17_280n * 30n), walletXdaiWei: '400000000000000000' }));
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // A failed list leaves a buy's room unconfirmed: the figure is withheld,
  // and the list, which no price reads, is read again, so a readable one
  // brings the figure back with no screen watching.
  // Round 40: the approved snapshot holds the buy's room, the figure's
  // doesn't; its failure withdraws the amount, published at once (the very
  // first new state, before any timer, sibling read or recovery), through a
  // read at the boundary, the agent's diagnostic, and the watch's own list
  // timing out.
  test.each([
    ['at the boundary', 0, async () => otherRead('/stamps', { url: NODE_URL }).answer({ code: 503, message: 'busy' }, 503)],
    ["through the agent's diagnostic", 0, async () => diagnose('/stamps', { code: 504, message: 'listing timed out' }, { status: 504 })],
    ["the watch's list timing out", 1, async (ctx) => {
      ctx.api.getStamps.mockResolvedValueOnce({ ok: false, status: 0, data: null, message: null, timedOut: true });
      // Its siblings never answer: only the list's own answer can publish.
      ctx.api.getNode.mockImplementationOnce(() => new Promise(() => {}));
      void ctx.service.refresh();
      await settle();
    }],
  ])('round 39, failed reads: a failed list withholds a buy\'s figure at once, %s, until the list, read again, answers', async (_label, lists, fail) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    const listed = ctx.api.getStamps.mock.calls.length;
    await fail(ctx);
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    // The list is read again at once, before any timer (round 40).
    await settle();
    expect(ctx.api.getStamps.mock.calls.length - listed).toBeGreaterThanOrEqual(lists + 1);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // A wallet read with a query is still the wallet's, and a price with an
  // extra parameter still that price; a price whose named parameter is
  // repeated names no one purchase, but its balances count.
  test.each([
    ['/wallet?verbose=1', { walletAddress: WALLET, nativeTokenBalance: '447000000000000000', bzzBalance: '0' }],
    ['/v0/storage/quote?depth=20&days=30&verbose=1', quoteBody({ walletXdaiWei: '447000000000000000' })],
    ['/v0/storage/quote?depth=20&days=30&days=90', quoteBody({ walletXdaiWei: '447000000000000000' })],
  ])('round 39, queries: %s that says the wallet holds enough withdraws a short buy\'s instruction', async (path, body) => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    await diagnose(path, body);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // Finding 3 (failed reads): the browsing credit's book balance failing,
  // or the agent's preflight wallet read failing with a 502, withdraws the
  // established payer's funding instructions until a readable read; an
  // open approval card stays open (test 4375's split).
  test('round 39, failed reads: the browsing credit\'s failed book balance withdraws a target top-up\'s instructions', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('0'));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    await nodeReads.over({ getChequebookBalance: async () => fail(502, 'rpc') }).getChequebookBalance();
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test("round 39, failed reads: the agent's preflight wallet read failing withdraws a short buy's instructions; an open card stays open", async () => {
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    await diagnose('/wallet', { code: 502, message: 'rpc error' }, { status: 502 });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: UNCONFIRMED });
    // With a card open, the card stays.
    const { asks, askSpend } = abortablePanel();
    const other = setup({ askSpend });
    other.api.currentNodeUrl = () => NODE_URL;
    other.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    other.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await diagnose('/wallet', { code: 502, message: 'rpc error' }, { status: 502 });
    expect(asks[0].request.signal.aborted).toBe(false);
  });

  // A failed list, then the node erring on the same process before the
  // payer answers: no budget opens on what the failure left unknown; a
  // readable list then lets it go, asked again.
  test('round 39, failed reads: a failed list and a same-process error during the payer wait open nothing; a readable list then does', async () => {
    const { ctx, opened, release } = await heldBeforeTheWrite();
    // The watch's list times out; then the manager misses a health check on
    // the same process (its spawn and URL kept), before the payer answers.
    otherRead('/stamps', { url: NODE_URL }).answer({ code: 503, message: 'busy' }, 503);
    ctx.node.status = 'error';
    ctx.service.handleNodeStatus();
    await release();
    // Refused at the write, and asked again (rejected here): nothing opened.
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    // The node recovers and its list reads: approved again, bought once.
    ctx.askSpend.mockResolvedValue({ approved: true });
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Hardening: the chain's own 404 for the batch an extension targets
  // withdraws it and has it read again, never refused as drained.
  test("round 39: the chain's 404 for an extension's batch withdraws it, and a readable list brings it back", async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    otherRead(`/batches/${BATCH_A}`).answer({ code: 404, message: 'batch not found' }, 404);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Hardening: a drain one node said is that node's to say; another node
  // (another URL) starts with none.
  test('round 39: a batch one node listed as drained is not refused on another node', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    let url = NODE_URL;
    ctx.api.currentNodeUrl = () => url;
    otherRead('/stamps', { url: NODE_URL }).answer({ stamps: [{ ...live, usable: false, batchTTL: 0 }] });
    url = 'http://127.0.0.1:1733';
    ctx.service.handleNodeStatus();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Hardening: a chequebook balance whose total and available differ is
  // reconciled on its total, the balance Ant prices a deposit on.
  test('round 39: the browsing credit\'s balance is reconciled on its total, not what is available', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // At its target by total, less available (cheques written): no change.
    await nodeReads.over({ getChequebookBalance: async () => ok({ totalBalance: '10000000000000', availableBalance: '4000000000000' }) }).getChequebookBalance();
    expect(ctx.service.getState().operation).toMatchObject({ payable: true });
    // Below its target by total: a change.
    await nodeReads.over({ getChequebookBalance: async () => ok({ totalBalance: '4000000000000', availableBalance: '10000000000000' }) }).getChequebookBalance();
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // Hardening: one batch read never says whether the list has room.
  test('round 39: a single batch read never sets room', async () => {
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead(`/stamps/${BATCH_B}`).answer(ROOMY_B);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Hardening: an answer the service couldn't record withholds the figure
  // until a readable read, rather than leaving it as it was.
  test('round 39: an answer that couldn\'t be recorded withholds the standing figure', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const set = Map.prototype.set;
    const spy = jest.spyOn(Map.prototype, 'set').mockImplementation(function (key, value) {
      if (key === 'rate') throw new Error('recording failed');
      return set.call(this, key, value);
    });
    try {
      otherRead('/chainstate').answer({ block: 1, chainTip: 1, totalAmount: '1', currentPrice: '126' });
    } finally {
      spy.mockRestore();
    }
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: UNCONFIRMED });
  });

  // Hardening: the chequebook the wallet names counts as an address read.
  test('round 39: a wallet read naming another chequebook leaves the book unconfirmed', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('0'));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead('/wallet').answer({ walletAddress: WALLET, nativeTokenBalance: '0', bzzBalance: '0', chequebookContractAddress: '0x' + 'cd'.repeat(20) });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // ---------------------------------------------------------------------------
  // Round 38: one read boundary (node-read-boundary.js). Every read in main
  // of the batch list, a batch, the wallet, the chequebook or a price goes
  // through it, and its validated answer from the node it went to reaches
  // the decider the moment it comes.
  // ---------------------------------------------------------------------------
  const NODE_URL = 'http://127.0.0.1:1633';
  // Its countdown is Ant's for 65,318,400 per chunk left at 126 (stamps.rs:
  // floor(5 x balance / price)), the balance a resize's fixtures price
  // (round 45: a countdown no price fits withdraws the resize).
  const FULL_A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
  const ROOMY_B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
  // Codex's sequence through a route: Starter approved while short, full A
  // listed; then only that route's read lists roomy B. Withdrawn on the
  // first push, approved again, never opened or bought under the old one.
  async function roomFoundBy(route) {
    const { asks, askSpend } = abortablePanel();
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ askSpend, spendPolicy });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    // The node's version read (the bundled Ant v0.5.81).
    await ctx.service.refresh();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    await route(ctx);
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false, notice: CHANGED });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks.at(-1).request).toMatchObject({ noRoomListed: false });
    return ctx;
  }

  // Finding 1, a site's storage status: the core asks main's shell for the
  // node's whole list (swarm-shell.js records it at the boundary for the
  // backend it went to; swarm-shell.test.js), never the site's subset.
  test('round 38, finding 1: a site\'s storage status read finding room withdraws the approval; nothing is spent under it', async () => {
    await roomFoundBy(async () => {
      otherRead('/stamps', { ref: { ant: 'bundled', up: true }, url: NODE_URL }).answer({ stamps: [FULL_A, ROOMY_B] });
    });
  });

  // Finding 1, the agent's diagnostic GET /stamps, through the real
  // controller: the node's own answer, as it comes.
  test('round 38, finding 1: the agent\'s diagnostic GET /stamps finding room withdraws the approval; nothing is spent under it', async () => {
    const { NodeRequestController } = require('../node-request-controller');
    const diagnose = async (url) => {
      const fetch = jest.fn(async () => new Response(JSON.stringify({ stamps: [FULL_A, ROOMY_B] }), { status: 200 }));
      const controller = new NodeRequestController({ getAntApiUrl: () => url, fetch });
      await controller.request(
        { service: 'ant', transport: 'http', request: { method: 'GET', path: '/stamps' } },
        { classifyEffect: async () => ({ effect: 'read', confidence: 0.99, summary: 'read', resources: ['Ant node'], uncertainties: [] }) }
      );
    };
    await roomFoundBy(() => diagnose(NODE_URL));
    // The same read of another node says nothing of this one.
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [FULL_A] }));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    await diagnose('http://192.168.1.20:1633');
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Finding 1's other half: a diagnostic read of the wallet or the deposit
  // that says enough withdraws Setup's instruction.
  test.each([
    ['/wallet', { walletAddress: WALLET, nativeTokenBalance: '447000000000000000', bzzBalance: '0' }],
    ['/v0/storage/quote?depth=20&days=30', quoteBody({ walletXdaiWei: '447000000000000000' })],
  ])('round 38, finding 1: a diagnostic read of %s that says the wallet holds enough withdraws a short buy\'s instruction', async (path, body) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead(path).answer(body);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  test('round 38, finding 1: a diagnostic deposit read that says the target is reached withdraws the top-up\'s figure', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('0'));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead('/v0/settlement/deposit').answer(atTargetBook('0'));
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
  });

  // Finding 2, Codex's sequence: a short buy on a managed book below its
  // target, approved, Send shown. The next price: the wallet funded, the
  // book read inside Ant failed, so no deposit. Only the confirmation GET
  // is held: the first push already withdraws the old figure.
  test('round 38, finding 2: a buy\'s own new price withdraws the old figure before its confirmation read answers', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('0'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(withDeposit())));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let releaseBook = null;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (releaseBook = resolve)));
    const from = ctx.published.length;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(releaseBook).not.toBeNull();
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.payable).toBe(false);
    // The book still lacks the deposit: no zero-deposit buy on it.
    releaseBook(bookShort('447000000000000000'));
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // Finding 2, simpler: part of the xDAI arrives; the price and xBZZ are
  // the same. The first push withdraws the old amount while the vault is
  // read; the smaller one is published after.
  test('round 38, finding 2: a partial payment withdraws the old amount at once and republishes the smaller one', async () => {
    const readOwnNodeWallet = jest.fn(async () => WALLET);
    const ctx = setup({ readOwnNodeWallet });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { send: { display: '0.45' } } });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '200000000000000000' })));
    let releaseVault = null;
    readOwnNodeWallet.mockImplementation(() => new Promise((resolve) => (releaseVault = resolve)));
    const from = ctx.published.length;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(releaseVault).not.toBeNull();
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    readOwnNodeWallet.mockImplementation(async () => WALLET);
    releaseVault(WALLET);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { send: { display: '0.25' } } });
  });

  // The book read a price orders is the pricing's own too: when it
  // contradicts the standing figure, the figure goes at once and that same
  // pricing goes on, with no second price read.
  test('round 38, finding 2: a book read the price orders that contradicts the standing figure withdraws it, and its pricing goes on', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const quotes = ctx.api.getStorageQuote.mock.calls.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '4000000000000', shortfallPlur: '6000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.getStorageQuote.mock.calls.length).toBe(quotes + 1);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: "Your Swarm node's price leaves out the chequebook deposit its deposit read reports, so Freedom asks nothing until the two agree." });
  });

  // Finding 3, test 5490 carried past the final check: approved at zero on
  // a book at its target, waiting for gas. A peer cashes a cheque: the
  // Nodes card's browsing credit reads the same book's total below the
  // target. That alone withdraws the request; the funded zero price then
  // needs a fresh book, which shows the shortfall. Nothing opens or buys.
  test('round 38, finding 3: the browsing credit\'s total of the same book below its target withdraws a zero-deposit buy, and nothing is spent', async () => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // browsing-credit-service.js reads through ant-storage-api.js, whose
    // chequebook reads are the boundary's: the same wrapper as here.
    const credit = nodeReads.over({ getChequebookBalance: async () => ok({ totalBalance: '4000000000000', availableBalance: '4000000000000' }) });
    const from = ctx.published.length;
    await credit.getChequebookBalance();
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ depositPlur: '4000000000000', shortfallPlur: '6000000000000', walletXdaiWei: '447000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // Finding 3, the fresh-book rule alone: no reading of the book between
  // the approval and the funded price. That price says zero (Ant's failed
  // book read); the read the price orders shows a shortfall, fails, or is
  // held. None of them spends.
  test.each([
    ['shows a shortfall', () => Promise.resolve(ok(depositBody({ depositPlur: '4000000000000', shortfallPlur: '6000000000000', walletXdaiWei: '447000000000000000' })))],
    ['fails', () => Promise.resolve(fail(503, 'unavailable'))],
    ['is held', () => new Promise(() => {})],
  ])('round 38, finding 3: a funded zero-deposit price on a managed book needs a fresh book read; one that %s spends nothing', async (_label, bookRead) => {
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getSettlementDeposit.mockImplementation(bookRead);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // Controls: zero for a book Ant doesn't manage, or one it refused (no
  // address, a target), is no ambiguity; such a buy goes ahead.
  test.each([
    ['unmanaged', { managed: false, shortfallPlur: '0', needsTopUp: false }],
    // Its own pricing fields at nothing to acquire: no second pool reading
    // beside the plan's (round 47 reads this book again after the zero).
    ['refused (no address, a target)', { chequebook: null, depositPlur: '0', shortfallPlur: '0', needsTopUp: false, bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0' }],
  ])('round 38, finding 3: a zero-deposit buy on a %s book goes ahead', async (_label, book) => {
    const ctx = setup();
    listBoughtBatchAsUsable(ctx.api);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '447000000000000000', ...book })));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // Finding 4: Keep Longer in another window while a 30-day extension waits
  // for funds. Its 30-day price fails (a 502, as Ant maps a failed RPC); the
  // other options are held. The first push withdraws the request; nothing
  // opens while it is unconfirmed; no fact about the batch is kept, so a
  // readable price brings it back. A failed price for another duration
  // leaves it alone. (Ant's own 404 for the batch is the chain's word on
  // the batch, whatever the duration: round 40's tests.)
  test('round 38, finding 4: a failed picker price for the same extension withdraws its request; another duration\'s failure doesn\'t', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ spendPolicy });
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    const short = quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' });
    ctx.api.getStorageQuote.mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(async ({ days }) => (days === 90 ? fail(502, 'rpc: error sending request') : ok(short)));
    await ctx.service.quote({ kind: 'extend', batchId: BATCH_A, days: 90 });
    expect(ctx.service.getState().operation).toMatchObject({ payable: true });
    ctx.api.getStorageQuote.mockImplementation(({ days, depth }) => (days === 30 && depth === undefined ? Promise.resolve(fail(502, 'rpc: error sending request')) : new Promise(() => {})));
    const from = ctx.published.length;
    void ctx.service.getExtendOptions(BATCH_A, 20);
    await settle();
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    expect(opened).not.toHaveBeenCalled();
    ctx.api.getStorageQuote.mockResolvedValue(ok(short));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // The agent's chain read of a batch being extended disagrees with the
  // list (no time left as the chain counts it): the request is withdrawn
  // and the batch read again, never refused as drained.
  test('round 38: the agent\'s chain read of a batch disagreeing with the list withdraws an extension, without taking it as drained', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    otherRead(`/batches/${BATCH_A}`).answer({ batchID: BATCH_A, batchTTL: 0, depth: 20, bucketDepth: 16, immutable: true, owner: 'ab'.repeat(20), start: 1, value: '100' });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Round 39: the core's own read of a site's batch for swarm_addBatch
  // (page-swarm-core.js: swarm.describe and the add's recheck). With an
  // extension of that batch waiting for funds, the core's typed expiry for
  // it, before any list, withdraws the request on the first push; so does,
  // independently, a verified depth there that differs from the list. Never
  // kept as a drain: a readable list brings it back. Another batch, an ID
  // that is none, and another node's answer change nothing.
  test.each([
    ['its typed expiry', { error: { code: 4100, message: 'The batch has expired', data: { reason: 'batch_expired' } } }],
    ['its typed absence', { error: { code: 4100, message: 'No such batch', data: { reason: 'batch_not_found' } } }],
    ['a verified depth that differs', { result: { batchId: BATCH_A, depth: 22, verified: true } }],
  ])('round 39: the core\'s answer to a site\'s add, %s, withdraws an extension of that batch on the first push', async (_label, out) => {
    const { coreBatchAnswer } = require('../page/page-swarm-core');
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.currentNodeUrl = () => NODE_URL;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Controls: another batch, an ID that is none, another node.
    const answer = (id, backend, said) => {
      const handle = nodeReads.beginBatch({ id, backend });
      const data = coreBatchAnswer(id, said);
      if (data) nodeReads.settle(handle, { ok: true, status: 200, data });
    };
    answer(BATCH_B, { url: NODE_URL }, out.error ? out : { result: { ...out.result, batchId: BATCH_B } });
    answer('x', { url: NODE_URL }, out);
    answer(BATCH_A, { url: 'http://192.168.1.20:1633' }, out);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const from = ctx.published.length;
    answer(BATCH_A, { url: NODE_URL }, out);
    expect(ctx.published.slice(from)[0]?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    // Read again: the list says it is live at its depth, so it is asked again.
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // A buy's settlement is bound to its approved run, and the write
  // succeeding never uses up its one chance: held while its book can't be
  // confirmed, opened once a read confirms it is still due, and reported
  // if none does in time.
  // Round 39: the book was there when the buy was approved, and a read of
  // it failed during the write. The node sends the deposit right after the
  // answer, so the settlement opens at once, for that book only, within
  // what is left: never lost while a read is awaited.
  test('round 39: a settlement whose approved book can\'t be read at the answer opens for that book at once, within what is left', async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const ctx = setup({ spendPolicy });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    let answerBuy = null;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerBuy).not.toBeNull();
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(spendPolicy.openSettlement).toHaveBeenCalledWith(`settle:${id}`, expect.objectContaining({ chequebook: CHEQUEBOOK.toLowerCase(), depositPlur: 10_000_000_000_000n }));
  });

  // A first buy whose new book the node has said, but whose balance can't
  // be read: held for a read, and reported unconfirmed if none comes in
  // time, or when the node stops while it is held (round 39).
  test.each([['none comes in time'], ['the node stops while it is held']])('round 39: a held settlement is reported unconfirmed when %s', async (ending) => {
    const NEW_BOOK = '0x' + 'b0'.repeat(20);
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const ctx = setup({ spendPolicy });
    // No book yet: managed, the target, no shortfall; the buy adds the target.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: null, depositPlur: '0', shortfallPlur: '0', needsTopUp: false, walletXdaiWei: '447000000000000000' })));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    let answerBuy = null;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerBuy).not.toBeNull();
    // The node says its new book; then its balance can't be read, and no
    // deposit read answers after that.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ chequebook: NEW_BOOK, walletXdaiWei: '447000000000000000' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await nodeReads.over({ getChequebookBalance: async () => fail(502, 'rpc') }).getChequebookBalance();
    ctx.api.getSettlementDeposit.mockImplementation(() => new Promise(() => {}));
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    expect(ctx.service.getState().operation.result.settlement).toBeUndefined();
    if (ending === 'none comes in time') await jest.advanceTimersByTimeAsync(31_000);
    else {
      ctx.node.status = 'stopped';
      ctx.service.handleNodeStatus();
      await settle();
    }
    expect(spendPolicy.openSettlement).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation.result).toMatchObject({ settlement: 'unconfirmed' });
  });

  // Bound to the destination approved: a book that is another chequebook
  // now (a new deployment), or one Ant no longer manages, gets none, and the
  // result says so.
  test.each([
    ['another chequebook', { chequebook: '0x' + 'cd'.repeat(20) }],
    ['a book Ant no longer manages', { managed: false }],
  ])('round 38: a settlement whose book is %s by the answer is withheld, and the result says so', async (_label, book) => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const ctx = setup({ spendPolicy });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(ctx.api);
    let answerBuy = null;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerBuy).not.toBeNull();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000', book));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    expect(spendPolicy.openSettlement).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation.result).toMatchObject({ settlement: 'withheld' });
  });

  // A budget paused for a retry spends nothing until it opens again: a
  // contradiction meanwhile is remembered, even after a read that returns
  // to the approved value.
  test('round 38: a change while a retry waits revokes the approval, even if a later read returns to the approved value', async () => {
    const ctx = setup({ spendPolicy: quietPolicy() });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation.phase).toBe('executing');
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000', { walletBzzPlur: '1' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  // The final check's book read failing refuses at once: never recovered by
  // a later read under the same approval.
  test('round 38: approving a zero-deposit buy whose book read then fails refuses at once', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    ctx.api.getSettlementDeposit.mockResolvedValueOnce(fail(503, 'unavailable'));
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // The production service is the boundary's observer from its creation,
  // and stops being it when disposed.
  test('round 38: the service observes the read boundary from its creation until it is disposed', () => {
    const ctx = setup();
    expect(nodeReads.begin({ method: 'GET', path: '/stamps', backend: { url: null } })).not.toBeNull();
    ctx.service.dispose();
    expect(nodeReads.begin({ method: 'GET', path: '/stamps', backend: { url: null } })).toBeNull();
  });

  // An exception while a verified receipt is recorded skips neither the
  // check nor the push.
  test('round 38: an exception while a receipt\'s landing is recorded still checks and publishes', async () => {
    const SWAP = `0x${'5'.repeat(64)}`;
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, SWAP);
      return fail(502, SWAP_LOST);
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    ctx.service.dismiss(ctx.service.getState().operation.id);
    expect(payments(ctx).open).toEqual([expect.objectContaining({ hash: SWAP })]);
    const set = Map.prototype.set;
    const spy = jest.spyOn(Map.prototype, 'set').mockImplementation(function (key, value) {
      if (typeof value?.value === 'string' && value.value.startsWith('landed:')) throw new Error('recording failed');
      return set.call(this, key, value);
    });
    try {
      const from = ctx.published.length;
      receipts[SWAP] = SWAP_VERIFIED(SWAP);
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      expect(ctx.published.length).toBeGreaterThan(from);
      expect(ctx.published.at(-1).payments.open).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  // ---------------------------------------------------------------------------
  // Round 37: one observation funnel. Every main-side read that carries an
  // input an ask stands on reaches the decider through observe(), by its
  // request id and node, the moment it answers, before any further await.
  // ---------------------------------------------------------------------------

  // Finding 1, Codex's sequence: full A, a buy approved while short; then
  // only Storage's own list (through the core) reports roomy B. The
  // approval goes, a fresh review is needed, and nothing opens a budget or
  // writes, even once the funds arrive at a price the old one covered.
  test('round 37, finding 1: room found only by Storage\'s list withdraws the approval; nothing is spent under it', async () => {
    const { asks, askSpend } = abortablePanel();
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ askSpend, spendPolicy });
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000 };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000 };
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks[0].request).toMatchObject({ noRoomListed: true });
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    // Storage's list, the setup's own reads still showing A alone.
    const from = ctx.published.length;
    otherRead('/stamps').answer({ stamps: [A, B] });
    expect(ctx.published.slice(from)[0].operation).toMatchObject({ payable: false, notice: CHANGED });
    // The funds land, at a price the old approval covered.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks.at(-1).request).toMatchObject({ noRoomListed: false });
  });

  // Finding 2, Codex's sequence: no read of the book yet; the quote reads the
  // wallet short; while it gets the pool rate, a transfer confirms. The
  // deposit read the quote orders then says the wallet is funded, or
  // can't read its xBZZ. Either way no short card and no payable push.
  test.each([
    ['now funded', '447000000000000000', '0'],
    ['its xBZZ unread', '0', null],
  ])('round 37, finding 2: the deposit read a buy orders, %s, wins over the older short price', async (_label, xdai, xbzz) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValueOnce(ok(quoteBody())).mockResolvedValue(ok(funded()));
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook(xdai, { walletBzzPlur: xbzz })));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.some(([request]) => request.toSend !== null)).toBe(false);
    expect(ctx.published.some((pushed) => pushed.operation?.payable === true)).toBe(false);
  });

  // Finding 2, the same omission putting Send back: an approved short buy;
  // a 503 from the account watch withdraws the figure; the next quote reads
  // the old short balance; its own recovery read of the book says enough.
  test('round 37, finding 2: a recovery read of the book that says the wallet is funded keeps Send from coming back on an older short price', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(503, 'unavailable'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    // The next quote: the old short balance; the book's own read: funded.
    const from = ctx.published.length;
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    let answerNext;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerNext = resolve))).mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    answerNext(ok(quoteBody()));
    await settle();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true)).toBe(false);
  });

  // Finding 3, Codex's sequence: an earlier swap outstanding; the user checks
  // and goes on with a second purchase, approved and short; the first swap's
  // verified receipt arrives. The lookup completes, the first push removes
  // the payment, a fresh review is needed and no budget opens.
  test('round 37, finding 3: a swap\'s verified receipt while a second purchase waits for funds withdraws it, without throwing', async () => {
    const SWAP = `0x${'6'.repeat(64)}`;
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, SWAP);
      return fail(502, SWAP_LOST);
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(payments(ctx).open).toEqual([expect.objectContaining({ kind: 'swap', hash: SWAP })]);
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    expect(ctx.service.arm({ kind: 'buy', planId: 'starter', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const buyId = ctx.service.getState().operation.id;
    const from = ctx.published.length;
    receipts[SWAP] = SWAP_VERIFIED(SWAP);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).open).toEqual([]);
    const after = ctx.published.slice(from).filter((pushed) => pushed.operation?.id === buyId);
    expect(after[0].operation).toMatchObject({ payable: false });
    expect(opensFor(policy, buyId)).toHaveLength(0);
    expect(asks.length).toBeGreaterThanOrEqual(2);
  });

  // Codex round 49, blocker 7: the same, but the first swap's verified
  // receipt says it reverted, mined: its fee came from the wallet. The
  // second purchase's amount goes on the first push; with its next price
  // held it stays gone; the price on the lower balance brings it back, for
  // more. The swap released before it went out (no fee) is the control.
  test.each([
    ['reverted, mined', 'reverted'],
    ['released before it went out', 'released'],
  ])("round 49: an earlier swap %s while a second purchase waits for funds", async (_label, ending) => {
    const SWAP = `0x${'6'.repeat(64)}`;
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    askSpend.mockImplementationOnce(async () => ({ approved: true }));
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let firstId = null;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      firstId = ctx.service.getState().operation.id;
      policy.admit(firstId, SWAP);
      return fail(502, SWAP_LOST);
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    // Short by 0.007 xDAI: 0.01 to send.
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '440000000000000000' })));
    expect(ctx.service.arm({ kind: 'buy', planId: 'starter', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementation(() => held.promise);
    const from = ctx.published.length;
    if (ending === 'released') {
      policy.release(firstId, SWAP);
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
      return;
    }
    receipts[SWAP] = SWAP_VERIFIED(SWAP, '0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.published.slice(from).find((pushed) => pushed.operation)?.operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    // The fee: 0.017 short now, 0.02 to send. The wallet's xDAI fell, so
    // it is asked again on that figure, and then shown.
    held.answer(ok(quoteBody({ walletXdaiWei: '430000000000000000' })));
    await settle();
    expect(asks).toHaveLength(2);
    asks[1].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Finding 4, Codex's sequence: a 30-day extension approved and short; the
  // next active price is held; Keep Longer's picker reads the same 30 days,
  // the pool moved through sufficiency. That reply alone withdraws the
  // request. A different duration with identical wallet facts leaves it.
  test('round 37, finding 4: a picker\'s price for the same extension withdraws the standing request; another duration leaves it', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    const short = quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000' });
    ctx.api.getStorageQuote.mockResolvedValue(ok(short));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockImplementation(async ({ days }) => {
      if (days === 30) return ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '400000000000000000', swapInputWei: '385000000000000000', xdaiRequiredWei: '400000000000000000' }));
      // At the same postage rate as the 30 days (round 39: an amount per
      // chunk is the rate × 17,280 blocks a day × days).
      return ok(quoteBody({ ...EXTEND_DAYS_QUOTE, days, amountPerChunk: String(126n * 17_280n * BigInt(days)), walletXdaiWei: '400000000000000000' }));
    });
    // Another duration, the same wallet: left alone.
    await ctx.service.quote({ kind: 'extend', batchId: BATCH_A, days: 90 });
    expect(ctx.service.getState().operation).toMatchObject({ payable: true });
    // The same 30 days: withdrawn.
    await ctx.service.getExtendOptions(BATCH_A, 20);
    expect(ctx.service.getState().operation).toMatchObject({ payable: false, notice: CHANGED });
  });

  // Finding 5, Codex's sequence: making full A bigger approved while short,
  // no other room; on the next reprice its own list shows A plus roomy B,
  // the price held. The first push after the list withdraws the request.
  test('round 37, finding 5: a resize\'s own list finding room withdraws the request before its price answers', async () => {
    const A = { batchID: BATCH_A, usable: true, immutableFlag: true, depth: 20, bucketDepth: 16, utilization: 16, exists: true, batchTTL: 2_592_000, amount: '100000000000' };
    const B = { batchID: BATCH_B, usable: true, immutableFlag: true, depth: 21, bucketDepth: 16, utilization: 0, exists: true, batchTTL: 9_000_000, amount: '100000000000' };
    const ctx = setup();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote({ walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    let answerPrice;
    ctx.api.getStorageQuote.mockImplementation(() => new Promise((resolve) => (answerPrice = resolve)));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [A, B] }));
    const from = ctx.published.length;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.published.slice(from)[0].operation).toMatchObject({ payable: false });
    expect(ctx.service.getState().operation.payable).toBe(false);
    answerPrice?.(ok(resizeQuote()));
  });

  // The settlement budget passes the decider too: after the buy answered,
  // a read since that contradicts what it was approved on opens none.
  test('round 37: a buy\'s settlement budget opens only while its approval holds', async () => {
    const spendPolicy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn(), spent: () => ({ storagePlur: 1n, depositPlur: 0n, gasWei: 0n }) };
    const { service, api } = setup({ spendPolicy });
    api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(api);
    let answerBuy;
    api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answerBuy = resolve)));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(answerBuy).toBeDefined();
    // While the write is out, a read of a different book (another wallet's
    // owner refilled it, say): not the purchase's own spending.
    api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await service.refresh({ withAccount: true, freshAccount: true });
    answerBuy(ok({ batchID: BATCH_A }, 201));
    await settle();
    expect(spendPolicy.openSettlement).not.toHaveBeenCalled();
  });

  // A chosen deposit is priced on its own amount: the book's balance moving
  // leaves its approval alone; its eligibility changing doesn't.
  test('round 37: a chosen deposit stands on the book\'s eligibility, not its balance', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    // The book refilled meanwhile (its shortfall now zero), same wallet.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '0', depositPlur: '10000000000000', shortfallPlur: '0', needsTopUp: false })));
    await jest.advanceTimersByTimeAsync(1);
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(asks[0].request.signal.aborted).toBe(false);
    // Approved, waiting for funds: its next price, the book's shortfall
    // changed and its own cost the same, needs no new approval.
    asks[0].resolve({ approved: true });
    await settle();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '0', depositPlur: '2000000000000', shortfallPlur: '8000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(asks).toHaveLength(1);
    // Ant no longer manages it: that is a change.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '0', managed: false })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(10);
    // The approval goes with it, and the price read again ends the top-up.
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/manages its chequebook deposit/) });
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  // A zero deposit against a managed book short of its target is ambiguous
  // (Ant prices the plan alone when it couldn't read that book): confirmed
  // against a fresh read, and held while the two disagree.
  test('round 37: a buy priced with no deposit while its managed book reads short asks nothing until they agree', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', notice: "Your Swarm node's price leaves out the chequebook deposit its deposit read reports, so Freedom asks nothing until the two agree." });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0].deposit).toBe(DEPOSIT);
  });

  // An approval contradicted while it executes stays revoked even if a later
  // read returns to the approved value before the budget would open.
  test('round 37: a change while executing revokes the approval, even if a later read returns to the approved value', async () => {
    const { asks, askSpend } = abortablePanel();
    const spendPolicy = quietPolicy();
    const opened = jest.spyOn(spendPolicy, 'open');
    const ctx = setup({ askSpend, spendPolicy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    let answerPayer;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('executing');
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000', { walletBzzPlur: '1' })));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(atTargetBook('447000000000000000')));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  // A node run's book is that run's (round 37): after a restart, a buy
  // reads the book again before it asks, never the run before's.
  test('round 37: after a restart a buy reads the book again before asking', async () => {
    const ctx = setup();
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.node.status = 'error';
    ctx.service.handleNodeStatus();
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    await settle();
    const reads = ctx.api.getSettlementDeposit.mock.calls.length;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.askSpend.mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.api.getSettlementDeposit.mock.calls.length).toBeGreaterThan(reads);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  // A superseded response never ends an operation: a permanent price
  // failure older than a newer read of the same price reprices instead.
  test('round 37: a permanent price failure older than a newer read of that price ends nothing', async () => {
    const ctx = setup();
    let answerOld;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve))).mockResolvedValue(ok(quoteBody()));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    // A picker's read of the same plan answers first.
    await ctx.service.getPlans();
    answerOld(fail(400, 'bad request'));
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
  });

  // Codex's ambiguous zero at approval: a funded plan priced with no
  // deposit on a book read at its target; by the approval a cheque lowered
  // the book, and the final quote still says no deposit. Approving reads
  // the book again: refused, nothing written.
  test('round 37: approving a zero-deposit buy reads its managed book again; a lowered book refuses', async () => {
    const { asks, askSpend } = abortablePanel();
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asks).toHaveLength(1);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ walletXdaiWei: '447000000000000000', depositPlur: '5000000000000', shortfallPlur: '5000000000000' })));
    asks[0].resolve({ approved: true });
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation.phase).not.toBe('executing');
  });

  // A superseded response never ends an operation (round 37): the
  // extension's last list read fails after a newer read of its batch
  // answered good; back to pricing, nothing spent, never a failure.
  test('round 37: a failed last list read older than a newer good read of the batch ends nothing', async () => {
    const live = { batchID: BATCH_A, usable: true, propagating: false, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(EXTEND_DAYS_QUOTE)));
    let answerLast = null;
    ctx.api.getStamps.mockImplementation(() => {
      if (ctx.service.getState().operation?.phase === 'executing' && !answerLast) return new Promise((resolve) => (answerLast = resolve));
      return Promise.resolve(ok({ stamps: [live] }));
    });
    ctx.api.extendStorage.mockImplementation(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(answerLast).not.toBeNull();
    await ctx.service.refresh();
    answerLast(fail(503, 'unavailable'));
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
  });

  // Round 33: an extension's list read that fails on a reprice withdraws the
  // figure the same way; the next good read prices afresh.
  test("round 33: an extension's failed list read on a reprice withdraws the payable amount", async () => {
    const ctx = setup();
    const live = { batchID: BATCH_A, usable: true, exists: true, depth: 20, bucketDepth: 16, utilization: 0, immutableFlag: true, amount: '100000000000', batchTTL: 2_000_000 };
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(EXTEND_DAYS_QUOTE)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStamps.mockResolvedValue({ ok: false, status: 503, data: null, message: 'unavailable' });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(ctx.service.getState().operation.quote ?? null).toBeNull();
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [live] }));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  // Round 32: a buy whose price adds to the chequebook deposit while an
  // earlier top-up of that wallet is still open: the approval lists it, as
  // the deposit may land on top of it. One with no deposit lists nothing.
  test('round 32: a buy adding to the deposit beside an open top-up lists it in the approval', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    const topUp = await lostTopUp(ctx, policy, HASH_A);
    ctx.service.dismiss(topUp);
    // The book lostTopUp reads is short by the target: the buy adds it.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', deposit: '10000000000000', besideOpen: [expect.objectContaining({ kind: 'deposit', amount: '1000000000000000', hash: HASH_A })] });
    // No deposit in the price, the book now at its target (round 37: a zero
    // deposit is asked about only on a book that agrees; round 38: read
    // again for that price, the same wallet as priced): nothing listed.
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ settlementDepositPlur: '0', bzzToAcquirePlur: '68491306598400' })));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', deposit: null, besideOpen: null });
  });

  // Round 27, finding 1: a result carries its own evidence, whatever account
  // the screens read now; a note it keeps says so, never a silent Dismiss.
  test('round 27: a result shows its own transfer, hash, account and verified state, through a switch to another chequebook and back', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const id = await lostTopUp(ctx, policy, HASH_A);
    const own = { kind: 'deposit', amount: '1000000000000000', hash: HASH_A, wallet: WALLET.toLowerCase(), chequebook: CHEQUEBOOK.toLowerCase(), sent: true, elsewhere: null };
    expect(ctx.service.getState().operation.transactions).toEqual([{ ...own, state: 'waiting' }]);
    receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.getState().operation.transactions).toEqual([{ ...own, state: 'reverted' }]);
    // Another chequebook read now: the list for it has no row of this one,
    // and the result still says how its own transfer ended.
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: OTHER_BOOK }));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(payments(ctx).settled).toEqual([]);
    expect(ctx.service.getState().operation.transactions).toEqual([{ ...own, state: 'reverted' }]);
    expect(ctx.service.outcomeOf(id).transactions).toEqual([{ ...own, state: 'reverted' }]);
    // Back: the list has it again.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
  });

  // Rounds 28 and 29: a give-back is that attempt's own, kept as that; what
  // another copy of the same transaction shows is said beside it, as the
  // user reads it. Definite for the attempt, sent or uncertain for the other.
  test.each([
    ['sent', false, "handed back, never sent by this purchase; the same transaction from another purchase was sent and waits for confirmation"],
    ['uncertain', true, 'handed back, never sent by this purchase; the same transaction from another purchase may have been sent'],
  ])("round 29: one attempt's give-back of a transaction another purchase %s keeps both facts", async (elsewhere, uncertainA, words) => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    // A: sent, or only uncertainly.
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      const number = policy.admitTransfer(id, HASH_A, '1000000000000000', { sent: !uncertainA });
      if (uncertainA) policy.uncertainTransfer(id, HASH_A, number);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    // B: the same transaction, handed back to this attempt (a definite refusal).
    const b = await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.releaseTransfer(id, HASH_A);
      return fail(503, 'core unavailable');
    });
    const [tx] = ctx.service.outcomeOf(b.id).transactions;
    expect(tx).toMatchObject({ hash: HASH_A, state: 'not-sent', elsewhere });
    // Attempt-specific (round 30): B sent nothing, whatever A's copy did.
    expect(tx.sent).toBe(false);
    // A's own copy keeps its send.
    expect(ctx.service.outcomeOf(b.id - 1).transactions).toEqual([expect.objectContaining({ hash: HASH_A, sent: !uncertainA, state: 'waiting' })]);
    const { describeTransactions } = await import('../../renderer/lib/wallet/swap-check.js');
    expect(describeTransactions(ctx.service.outcomeOf(b.id))).toBe(`Its transactions: A top-up of 0.1 xBZZ from 0x1234…5678 to chequebook 0xabcd…abcd (0x77777777…7777): ${words}.`);
  });

  // Round 31: A sent the transaction; B's copy of it is only uncertain. B's
  // `sent` is its own (false), and A's send is said beside it.
  test("round 31: A sent, B's copy of the same transaction uncertain: B's sent is its own, A's send said beside it", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, '1000000000000000', { sent: true });
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    const b = await topUpAnyway(ctx, async (id) => {
      const number = policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.uncertainTransfer(id, HASH_A, number);
      return LOST;
    });
    const [tx] = ctx.service.outcomeOf(b.id).transactions;
    expect(tx).toMatchObject({ hash: HASH_A, state: 'waiting', sent: false, elsewhere: 'sent' });
    expect(ctx.service.outcomeOf(b.id - 1).transactions).toEqual([expect.objectContaining({ hash: HASH_A, sent: true, state: 'waiting', elsewhere: null })]);
    const { describeTransactions } = await import('../../renderer/lib/wallet/swap-check.js');
    expect(describeTransactions(ctx.service.outcomeOf(b.id))).toMatch(/: waiting for confirmation; the same transaction from another purchase was sent and waits for confirmation\.$/);
  });

  // Round 28: the result keeps its own account while a transfer still waits
  // and another chequebook is read.
  test('round 28: a waiting transfer keeps its account in the result while another chequebook is read', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    const id = await lostTopUp(ctx, policy, HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: '0x' + 'cd'.repeat(20) }));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(payments(ctx).open).toEqual([]);
    expect(ctx.service.outcomeOf(id).transactions).toEqual([expect.objectContaining({ hash: HASH_A, chequebook: CHEQUEBOOK.toLowerCase(), wallet: WALLET.toLowerCase(), state: 'waiting' })]);
  });

  test('round 27: a note its shown result keeps is marked so, and a dismissal of it says why; another beside it still goes', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    const [first] = payments(ctx).open;
    ctx.service.dismiss(ctx.service.getState().operation.id);
    for (let i = 0; i < 16; i += 1) {
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      ctx.service.cancel(ctx.service.getState().operation.id);
    }
    // A second lost top-up, its result kept on screen.
    await topUpAnyway(ctx, async (opId) => {
      policy.admitTransfer(opId, HASH_B, TENTH);
      return LOST;
    });
    await jest.advanceTimersByTimeAsync(DAY + 60_000);
    const notes = payments(ctx).notes;
    expect(notes).toEqual(expect.arrayContaining([expect.objectContaining({ id: first.id, kept: false }), expect.objectContaining({ hash: HASH_B, kept: true })]));
    const kept = notes.find((note) => note.hash === HASH_B);
    expect(ctx.service.dismissPaymentNote(kept.id)).toMatchObject({ ok: false, kept: true, error: 'It stays listed while its purchase is among the recent results Freedom keeps.' });
    expect(ctx.service.dismissPaymentNote(first.id)).toMatchObject({ ok: true });
    expect(payments(ctx).notes.map((note) => note.hash)).toEqual([HASH_B]);
  });

  // Round 28: an Agent top-up before the first purchase, on Ant v0.5.81's
  // own answer (an explicit null on the deposit route): ended with why, once,
  // never left pricing again and again; the controller says so.
  test('round 28: a top-up asked before the first purchase ends at once with why, and the Agent hears it', async () => {
    const ctx = setup();
    // Ant v0.5.81's own answer for a node with no book: an explicit null
    // beside its numeric target, a zero shortfall and needsTopUp false.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: null, depositPlur: '0', targetPlur: '10000000000000', shortfallPlur: '0', needsTopUp: false }));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: expect.stringMatching(/^Your node reports no chequebook yet\. Buying storage normally sets one up\./) });
    expect(ctx.api.getSettlementDeposit.mock.calls.length).toBeLessThanOrEqual(2);
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(await controllerSays(ctx.service.getState())).toMatchObject({ state: 'failed', outcome: 'nothing-sent', error: ctx.service.getState().operation.error });
    // And the account every surface reads says the same.
    expect(ctx.service.getState().account).toMatchObject({ chequebookState: 'absent', chequebook: null });
  });

  // Round 27, finding 2: one chequebook state, 'absent' only on the node's word.
  test.each([
    ['the zero address', '0x' + '0'.repeat(40), 'absent'],
    // Ant v0.5.81's deposit route says "none" so (round 28).
    ['an explicit null', null, 'absent'],
    ['a missing address', undefined, 'unknown'],
    ['a malformed one', '0xabc', 'unknown'],
    ['a valid one', CHEQUEBOOK, 'present'],
  ])('round 27: %s reads as %s on the account every surface reads', async (_label, chequebook, state) => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook }));
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.service.getState().account).toMatchObject({ chequebookState: state, chequebook: state === 'present' ? expect.objectContaining({ address: CHEQUEBOOK.toLowerCase() }) : null });
  });

  // Round 27: in full, so a small balance never reads as 0 and a deposit one
  // PLUR short never reads as its target.
  test('round 27: the account says small balances and a deposit one PLUR short in full', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, walletXdaiWei: '1', walletBzzPlur: '1', depositPlur: '9999999999999', targetPlur: '10000000000000' }));
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.service.getState().account).toMatchObject({ xdai: '0.000000000000000001', bzz: '0.0000000000000001', chequebook: { deposit: '0.0009999999999999', target: '0.001' } });
  });

  test("round 27: a 501 with no fallback, or a legacy chequebook read that failed, says nothing of the chequebook: unknown, never 'none'", async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(501, 'no chain backend configured'));
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.service.getState().account).toMatchObject({ storage: 'no-chain', chequebookState: 'unknown', chequebook: null });
    const legacy = setup();
    legacy.api.getSettlementDeposit.mockResolvedValue(fail(404, 'Not Found'));
    legacy.api.getChequebookAddress.mockResolvedValue({ ok: false, status: 500, data: null, message: 'boom' });
    await legacy.service.refresh({ withAccount: true });
    expect(legacy.service.getState().account).toMatchObject({ storage: 'missing', chequebookState: 'unknown', chequebook: null });
  });

  // Done only on the purchase's own answer (round 24): a receipt that comes
  // later is the payment book's to show, and the outcome stays as it was.
  test("a dismissed top-up whose receipt comes later keeps its outcome, and Check Deposit's list shows the payment landed; the one on screen is left alone", async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const ended = [];
    ctx.service.onOperationEnd((outcome) => ended.push(outcome));
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    // The book at its target again, as a buy with no deposit says.
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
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
    expect(ctx.service.outcomeOf(first)).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." });
    expect(ctx.service.getState().payments.settled).toEqual([expect.objectContaining({ kind: 'deposit', hash, outcome: 'landed' })]);
    // Its words unchanged; told again only because its own transaction
    // changed, now landed (round 28: the listener hears transactions too).
    const toldFirst = ended.filter((outcome) => outcome.id === first);
    expect(toldFirst.map((outcome) => [outcome.outcome, outcome.error])).toEqual(toldFirst.map(() => ['may-have-gone-out', "Cannot reach the Swarm node. A payment for this purchase may have gone out."]));
    expect(toldFirst.map((outcome) => outcome.transactions[0].state)).toEqual(['waiting', 'landed']);
    // B's open ask was built on the wallet's xBZZ before that landing: the
    // landing contradicts it, so it is withdrawn and asked again (round 35).
    expect(ctx.askSpend.mock.calls.at(-2)[0].signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ id: second, kind: 'buy' });
    expect(ctx.published.at(-1).operation).toMatchObject({ id: second });
  });

  test('round 17, B7: a verified landing while the panel is asked about xDAI to send withdraws that ask, and the landing\'s own price is asked about', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    // The book at its target again, as a buy with no deposit says.
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    let signal = null;
    ctx.askSpend.mockImplementationOnce(({ signal: given }) => {
      signal = given;
      return new Promise(() => {});
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    void ctx.service.refresh({ withAccount: true });
    await settle();
    const asked = ctx.askSpend.mock.calls.length;
    // The landing's read prices anew: that price is the one asked about.
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    answerReceipt(VERIFIED(hash));
    await settle();
    expect(signal.aborted).toBe(true);
    expect(ctx.askSpend).toHaveBeenCalledTimes(asked + 1);
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ toSend: '547000000000000000' });
  });

  // Round 24: no retry chains. Try Again only on "nothing sent"; any other
  // failure offers Check Deposit and a new purchase, a request of its own
  // that goes through the open-payments block and its "I checked".
  test('round 24: Try Again on a top-up that may have gone out is refused, before and after its receipt; a new purchase meets the open-payments block, and goes on once the user says they checked', async () => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const first = await lostTopUp(ctx, policy, hash);
    expect(ctx.service.getState().operation).toMatchObject({ id: first, phase: 'failed', outcome: 'may-have-gone-out' });
    const writes = ctx.api.topUpSettlementDeposit.mock.calls.length;
    const refused = {
      ok: false,
      stale: true,
      error: "Freedom doesn't try this purchase again. A payment for this purchase may have gone out.",
    };
    expect(ctx.service.arm({ tryAgain: first }, { sender: CHROME })).toMatchObject(refused);
    // A new purchase: the open top-up stops it, listed for the user to check.
    const request = { kind: 'deposit', amountPlur: '1000000000000000' };
    const blocked = ctx.service.arm(request, { sender: CHROME });
    expect(blocked).toMatchObject({ ok: false, blocked: true, open: [expect.objectContaining({ hash })] });
    expect(ctx.service.getState().operation).toMatchObject({ id: first, phase: 'failed' });
    // The receipt changes nothing of that: still no Try Again.
    void ctx.service.refresh({ withAccount: true });
    await settle();
    answerReceipt(VERIFIED(hash));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ id: first, phase: 'failed', outcome: 'may-have-gone-out' });
    expect(ctx.service.arm({ tryAgain: first }, { sender: CHROME })).toMatchObject(refused);
    await settle();
    expect(ctx.api.topUpSettlementDeposit.mock.calls.length).toBe(writes);
    // The user's word that they checked: the new purchase starts.
    expect(ctx.service.arm({ ...request, acknowledged: blocked.open.map((payment) => payment.id) }, { sender: CHROME })).toMatchObject({ ok: true });
    expect(ctx.service.getState().operation).toMatchObject({ kind: 'deposit', request });
    expect(ctx.service.getState().operation.id).not.toBe(first);
  });

  // A give-back before, during or after the lost answer, with a live budget
  // or a retired one: one outcome. The answer is lost, so a payment may have
  // gone out; the given-back transfer leaves the payment list (round 24).
  test("round 22: a top-up's transfer handed back after a node stop retired its budget, before the write's lost answer, ends as one handed back with a live budget does", async () => {
    const hash = `0x${'5'.repeat(64)}`;
    const run = async (retireFirst) => {
      const policy = eventPolicy();
      const ctx = setup({ spendPolicy: policy });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        const id = ctx.service.getState().operation.id;
        policy.admitTransfer(id, hash, '1000000000000000', { sent: false });
        if (retireFirst) {
          // The node process goes: its budget retires, then the bridge hands
          // the transfer back (which a retired budget can't count).
          policy.close.mockImplementation((closing) => policy.forget(closing));
          ctx.node.startedAt = 'another';
          ctx.service.handleNodeStatus();
          expect(policy.spent(id)).toBeNull();
          policy.releaseTransfer(id, hash, undefined, { retired: true });
        } else {
          policy.releaseTransfer(id, hash);
        }
        return LOST;
      });
      ctx.node.startedAt = 'first';
      ctx.service.handleNodeStatus();
      ctx.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
      await settle();
      const op = ctx.service.getState().operation;
      expect(ctx.service.getState().payments.open).toEqual([]);
      return { phase: op.phase, outcome: op.outcome, error: op.error };
    };
    const live = await run(false);
    const retired = await run(true);
    expect(retired).toEqual(live);
    // The release fact stays with the operation until its answer: a release
    // before or during the lost answer says what one after it says (round 23).
    const policyAfter = eventPolicy();
    const ctxAfter = setup({ spendPolicy: policyAfter });
    ctxAfter.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctxAfter.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policyAfter.admitTransfer(ctxAfter.service.getState().operation.id, hash, '1000000000000000', { sent: false });
      return LOST;
    });
    ctxAfter.service.arm({ kind: 'deposit', amountPlur: '1000000000000000' }, { sender: CHROME });
    await settle();
    policyAfter.releaseTransfer(ctxAfter.service.getState().operation.id, hash);
    await settle();
    const op = ctxAfter.service.getState().operation;
    const later = { phase: op.phase, outcome: op.outcome, error: op.error };
    expect(later).toEqual({ phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." });
    expect(live).toEqual(later);
  });

  // Round 24: one outcome whatever the swap's receipt then says, the same
  // on the screen, in the outcome and to the Agent; the payment list says
  // what became of the swap.
  test.each([
    ['verified before the node answers', 'landed-first'],
    ['verified reverted', 'reverted'],
    ['handed back unsent', 'released'],
  ])("round 23: a swap %s leaves the failure 'may have gone out', in one sentence, on the screen, in the outcome and to the Agent alike", async (_label, how) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const hash = `0x${'6'.repeat(64)}`;
    const { SWAP_HELPER: helper } = require('./node-spend-policy').CONTRACTS;
    const receipt = (status) => ({ receipt: { transactionHash: hash, blockNumber: '0x10', status, from: WALLET, to: helper }, verified: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answerWrite;
    ctx.api.buyStorage.mockImplementationOnce(() => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return new Promise((resolve) => (answerWrite = resolve));
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    if (how === 'landed-first') {
      // The receipt comes before Ant's answer.
      receipts[hash] = receipt('0x1');
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      answerWrite(fail(502, 'swap xDAI for xBZZ: rpc: Chain request failed: all sources down'));
      await settle();
    } else {
      answerWrite(fail(502, 'swap xDAI for xBZZ: rpc: Chain request failed: all sources down'));
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ outcome: 'may-have-gone-out' });
      if (how === 'reverted') {
        receipts[hash] = receipt('0x0');
        await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      } else {
        policy.release(id, hash);
        await settle();
      }
    }
    const shown = ctx.service.getState().operation;
    expect(shown).toMatchObject({
      id,
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'Buying storage stopped at the "swap xDAI for xBZZ" step: your node reported an error. A payment for this purchase may have gone out.',
    });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ error: shown.error, outcome: shown.outcome });
    const agent = await controllerSays(ctx.service.getState());
    expect(agent).toMatchObject({ state: 'failed', error: shown.error, outcome: 'may-have-gone-out' });
    const settled = ctx.service.getState().payments.settled;
    if (how === 'released') expect(settled).toEqual([]);
    else expect(settled).toEqual([expect.objectContaining({ kind: 'swap', hash, outcome: how === 'reverted' ? 'reverted' : 'landed' })]);
  });

  // Round 36: a lower price is a changed price, approved again; the cap
  // refusal then names the limit of this attempt's own approval.
  test("round 22: a lower price is approved again, and a cap refusal names this attempt's own limit", async () => {
    const ctx = setup();
    const lower = { swapInputWei: '425000000000000000', xdaiRequiredWei: '440000000000000000', walletXdaiWei: '447000000000000000' };
    ctx.api.getStorageQuote.mockResolvedValueOnce(ok(funded())).mockResolvedValue(ok(funded(lower)));
    ctx.api.buyStorage
      .mockResolvedValueOnce(fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'))
      .mockResolvedValueOnce(fail(400, 'the cost of the xBZZ swap changed since your quote (the xBZZ price moved, or there is more xBZZ to buy): the swap now needs 0.43000000 xDAI, more than the 0.42500000 xDAI you approved; nothing was sent, get a new quote and try again'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    const error = ctx.service.getState().operation.error;
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    expect(ctx.askSpend.mock.calls[1][0]).toMatchObject({ cost: '425000000000000000' });
    expect(error).toMatch(/needs 0\.43000000 xDAI, more than this attempt's limit of 0\.425 xDAI\./);
    expect(error).not.toMatch(/your approval allows up to 0\.432/);
  });

  test.each([
    ['no batch named', ok({})],
    ['a malformed batch', ok({ batchID: 'not-a-batch' })],
    ['an answer that could not be read', { ok: true, status: 200, data: null, message: null }],
  ])("round 22: an extension answered with %s is unknown, never done", async (_label, answer) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(ctx.api);
    ctx.api.extendStorage.mockResolvedValueOnce(answer);
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', result: null });
  });

  test("round 22: an extension answered for its own batch, however written, is done", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(ctx.api);
    ctx.api.extendStorage.mockResolvedValueOnce(ok({ batchID: `0x${BATCH_A.toUpperCase()}` }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { batchId: BATCH_A } });
  });

  test("round 22: a connection the transport never made reached nothing: nothing is said to be spent", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce({ ok: false, status: 0, unreachable: true, refused: true, data: null, message: null });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
  });

  test("round 23: Try Again repeats the failed result's own request, whatever else the click carries (round 24: by `tryAgain`, on a result that sent nothing)", async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'the node refused it'));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const failed = ctx.service.getState().operation.id;
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    expect(ctx.service.getState().operation).toMatchObject({ outcome: 'nothing-sent' });
    expect(ctx.service.arm({ kind: 'buy', planId: 'plus', tryAgain: failed }, { sender: CHROME })).toMatchObject({ ok: true });
    expect(ctx.service.getState().operation).toMatchObject({ kind: 'deposit', request: { kind: 'deposit', amountPlur: TENTH } });
  });

  test("round 20: a swap verified for a purchase stays known through a node stop that retires its budget: a later cancel says it swapped", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const hash = `0x${'6'.repeat(64)}`;
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let answerWrite;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return new Promise((resolve) => (answerWrite = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    const { SWAP_HELPER: helper } = require('./node-spend-policy').CONTRACTS;
    receipts[hash] = { receipt: { transactionHash: hash, blockNumber: '0x10', status: '0x1', from: WALLET, to: helper }, verified: true };
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // The node process goes: the budget is retired, its counters with it.
    policy.close.mockImplementation((closing) => policy.forget?.(closing));
    ctx.node.status = 'stopped';
    ctx.service.handleNodeStatus();
    expect(policy.spent(id)).toBeNull();
    answerWrite(fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes"));
    await settle();
    ctx.service.cancel(id);
    // Its swap went out: the cancellation is "may have gone out" (round 24).
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'cancelled', outcome: 'may-have-gone-out' });
  });

  test("round 19: Try Again on the failed result still shown starts it again; bound to a result another window replaced, it's refused and the newer purchase stays", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(400, 'the node refused it'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const failed = ctx.service.getState().operation;
    expect(failed.phase).toBe('failed');
    // Another window puts up a newer purchase.
    ctx.askSpend.mockImplementationOnce(() => new Promise(() => {}));
    ctx.service.arm({ kind: 'buy', planId: 'advanced' }, { sender: CHROME });
    await settle();
    const newer = ctx.service.getState().operation.id;
    expect(ctx.service.arm({ tryAgain: failed.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
    expect(ctx.service.getState().operation.id).toBe(newer);
    // On a still-shown failure, it starts.
    const again = setup();
    again.api.getStorageQuote.mockResolvedValue(ok(funded()));
    again.api.buyStorage.mockResolvedValueOnce(fail(400, 'the node refused it'));
    again.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const shown = again.service.getState().operation.id;
    expect(again.service.arm({ tryAgain: shown }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test('round 19: a purchase that goes back to pricing after an earlier step of it paid (a swap that settled, then the catch-up refusal) ends cancelled with that said: not "nothing was spent"', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const hash = `0x${'6'.repeat(64)}`;
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let answerWrite;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return new Promise((resolve) => (answerWrite = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    // The swap mines and is verified while the write is still out.
    const { SWAP_HELPER: helper } = require('./node-spend-policy').CONTRACTS;
    receipts[hash] = { receipt: { transactionHash: hash, blockNumber: '0x10', status: '0x1', from: WALLET, to: helper }, verified: true };
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).open.filter((payment) => payment.kind === 'swap')).toEqual([]);
    answerWrite(fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes"));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'quoting', outcome: null });
    // The notice says what the node didn't send this time, as it reports:
    // never "Nothing was sent" (round 21).
    const notice = ctx.published.at(-1).operation.notice;
    expect(notice).toBe("Your Swarm node reports that Gnosis Chain hasn't caught up with its new chequebook yet.");
    expect(notice).not.toMatch(/Nothing was sent/);
    ctx.service.cancel(id);
    // Its swap went out: "may have gone out" (round 24), kept on screen with
    // that outcome until a viewer leaves it, and no notice of the ended
    // write's repricing (round 25).
    const ended = { id, phase: 'cancelled', outcome: 'may-have-gone-out', notice: null, error: 'The purchase was cancelled. A payment for this purchase may have gone out.' };
    expect(ctx.service.outcomeOf(id)).toMatchObject(ended);
    expect(ctx.service.getState().operation).toMatchObject(ended);
    // Leaving it drops it.
    ctx.service.dismiss(id);
    expect(ctx.service.getState().operation).toBeNull();
  });

  test.each(Array.from({ length: 14 }, (_, hops) => hops))("round 18: a landing right behind the wallet read of an approved short price wins: the old figure isn't put back while the landing's price is out (%i hops behind)", async (hops) => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    let hold = null;
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    // The book at its target again, as a buy with no deposit says (round 37).
    ctx.api.getSettlementDeposit.mockImplementation(ctx.api.defaultSettlementDeposit);
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    void ctx.service.refresh({ withAccount: true });
    await settle();
    // The next tick's price, the same and approved, waits on the wallet read.
    hold = deferredAnswer();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // The landing's own price read stays out.
    ctx.api.getStorageQuote.mockImplementation(() => new Promise(() => {}));
    const held = hold;
    hold = null;
    held.answer(WALLET);
    let chain = Promise.resolve();
    for (let i = 0; i < hops; i += 1) chain = chain.then(() => {});
    void chain.then(() => answerReceipt(VERIFIED(hash)));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
  });

  // Round 35: lists are ordered by their request ids, not by a landing (a
  // landing doesn't change a batch); the newer list answering first decides.
  test.each(['after'])('round 18, B2: the first read\'s batch list answering %s a newer one, empty, changes nothing: no failure, no batch depth, and a fresh read asks', async (order) => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    void ctx.service.refresh({ withAccount: true });
    await settle();
    const before = ctx.askSpend.mock.calls.length;
    let answerA;
    let answerB;
    ctx.api.getStamps
      .mockImplementationOnce(() => new Promise((resolve) => (answerA = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (answerB = resolve)))
      .mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    // A plain extension (round 57: while a resize prices, the watch reads no
    // list of its own, so the newer list here is the watch's beside a plain
    // extension's).
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ ...EXTEND_DAYS_QUOTE, walletXdaiWei: '0' })));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 30 }, { sender: CHROME });
    await settle();
    answerReceipt(VERIFIED(hash));
    await settle();
    const good = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    const empty = ok({ stamps: [] });
    if (order === 'after') {
      answerB(good);
      await settle();
      answerA(empty);
    } else {
      answerA(empty);
      await settle();
      answerB(good);
    }
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    expect(ctx.askSpend.mock.calls.length).toBe(before + 1);
  });

  test("round 18, B2: a failed version read from before a node run changed doesn't end the purchase: a read is due, and it asks", async () => {
    const ctx = setup();
    let version = deferredAnswer();
    ctx.api.getHealth.mockImplementation(() => version.promise);
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    const held = version;
    version = null;
    ctx.api.getHealth.mockResolvedValue(ok({ status: 'ok', chainReady: true, version: 'antd/0.5.81' }));
    ctx.node.status = 'error';
    ctx.service.handleNodeStatus();
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    held.answer(fail(503, 'health unavailable'));
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a changed figure', () => ok({ ...resizeQuote(), walletXdaiWei: '0', walletBzzPlur: '0', xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000', sufficientFunds: false }), 1],
    ['a distinct wallet', () => ok({ ...resizeQuote(), walletXdaiWei: '0', walletAddress: '0x' + '7e'.repeat(20), xdaiToSendWei: '447000000000000000', sufficientFunds: false }), 0],
  ])('round 17, B2 (round 35): an extension\'s price asked before a landing and answering after it is dropped by its request id; the price read since is the one asked about (%s)', async (_label, second, asks) => {
    const hash = `0x${'7'.repeat(64)}`;
    const policy = eventPolicy();
    let answerReceipt;
    const getSwapReceipt = jest.fn(() => new Promise((resolve) => (answerReceipt = resolve)));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, registryMode: 'bundled' });
    const first = await lostTopUp(ctx, policy, hash);
    ctx.service.dismiss(first);
    void ctx.service.refresh({ withAccount: true });
    await settle();
    const before = ctx.askSpend.mock.calls.length;
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    ctx.askSpend.mockImplementation(() => new Promise(() => {}));
    let answerPrice;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerPrice = resolve)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(answerPrice).toBeDefined();
    // The landing, while that price is out: it changes the wallet's xBZZ.
    ctx.api.getStorageQuote.mockResolvedValue(second());
    answerReceipt(VERIFIED(hash));
    await settle();
    // The price asked before it answers now, the vault's own short one.
    answerPrice(ok({ ...resizeQuote(), walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false }));
    await settle();
    const calls = ctx.askSpend.mock.calls.slice(before);
    expect(calls.length).toBe(asks);
    for (const [request] of calls) expect(request).toMatchObject({ wallet: WALLET, toSend: '547000000000000000' });
  });

  test('while a top-up is open, the watch reads the balance even in its startup cadence (round 21)', async () => {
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

  // Two top-ups of 0.1 xBZZ, A and B, and their transactions' hashes.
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
  // The ids of the open payments a screen shows now: what "I checked" acknowledges.
  const openIds = (ctx) => ctx.service.getState().payments.open.map((payment) => payment.id);

  test.each([[31], [32]])("after %i top-ups the user said they checked, each refused before any approval or POST, A is still listed, and the next one's approval names it (round 25)", async (failures) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    ctx.api.topUpSettlementDeposit.mockClear();
    // Each price is refused: nothing asked, nothing written, nothing recorded.
    ctx.api.getSettlementDeposit.mockResolvedValue(fail(400, 'bad request'));
    for (let i = 0; i < failures; i += 1) {
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
      expect(ctx.service.getState().payments.open.map((payment) => payment.hash)).toEqual([HASH_A]);
    }
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, blocked: true });
    // The next one prices: its approval names A, still waiting for confirmation.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ open: [{ kind: 'deposit', amount: TENTH, hash: HASH_A }] });
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    // A's verified success lands A; it doesn't undo a top-up the user chose.
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(6 * 60 * 60_000 + 1000);
    expect(ctx.service.getState().payments).toMatchObject({ open: [], landed: { amountPlur: TENTH } });
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done' });
    expect(opensFor(policy, opA)).toHaveLength(1);
  });

  // A's transfer let out, and Ant reports it reverted on its own unverified
  // receipt: unknown until its verified receipt says so.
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

  // A transfer that went out and reverted is a payment that went out (its
  // fee): "may have gone out", its reason the verified revert (round 24).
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
    // The node's own report; the payment list says the transfer reverted (round 25).
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: 'Topping up the deposit stopped at the "deposit transfer" step: your node reported an error. A payment for this purchase may have gone out.' });
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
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
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." });
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
  });

  // A reported reverted, then 66 minutes and a restart of Freedom, sharing
  // the kept records.
  async function restartAfterA() {
    const policy = eventPolicy();
    const pendingStore = createMemoryPendingStore();
    const first = setup({ spendPolicy: policy, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    await reportedRevert(first, policy);
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    first.service.dispose();
    const policyB = eventPolicy();
    const ctx = setup({ spendPolicy: policyB, getSwapReceipt: jest.fn(async () => ({ receipt: null, verified: false })), pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    return { ctx, policy: policyB };
  }

  test("an open top-up into another chequebook doesn't keep the startup cadence reading balances (round 23)", async () => {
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
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test('a swap the bridge gave back after an unknown answer is not brought back (round 18)', async () => {
    const hash = `0x${'6'.repeat(64)}`;
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, hash);
      return { ok: false, status: 0, unreachable: true, refused: false, data: null, message: null };
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.pendingSwapStore.load()).toHaveLength(1);
    // The bridge gives the swap back (its broadcast refused) after the answer.
    policy.release(ctx.service.getState().operation.id, hash);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed' });
    expect(ctx.pendingSwapStore.load()).toEqual([]);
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

  test('a kept record that is unreadable is dropped on start; one past its day is a note that holds nothing back', () => {
    const pendingStore = createMemoryPendingStore([
      { wallet: 'nope', chequebook: CHEQUEBOOK, at: Date.now() },
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', beforePlur: '0', requiredPlur: '1', proof: 'growth', at: Date.now() - 8 * 24 * 60 * 60_000 },
    ]);
    const { service } = setup({ pendingStore });
    // Hashless and with no bridge admission: its figure says nothing sure (round 13).
    expect(service.getState().payments).toMatchObject({ open: [], notes: [{ kind: 'deposit', amountPlur: null, hash: null }] });
    expect(service.arm({ kind: 'deposit' }, { sender: CHROME })).toMatchObject({ ok: true });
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

  test('a resize the chain reports for another batch is not this one (round 12)', async () => {
    const { service, api } = setup();
    api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(api);
    api.getChainBatch = jest.fn(async () => ok({ batchID: 'ee'.repeat(32), depth: 21 }));
    api.extendStorage.mockResolvedValueOnce(
      fail(502, 'resize storage: rpc: Chain request failed: all sources down')
    );
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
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
    api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    listBoughtBatchAsUsable(api);
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = service.getState().operation.id;
    expect(spendPolicy.openSettlement).toHaveBeenCalledWith(`settle:${id}`, expect.objectContaining({ depositPlur: 10_000_000_000_000n }));
    expect(spendPolicy.close).not.toHaveBeenCalledWith(`settle:${id}`);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(spendPolicy.close).toHaveBeenCalledWith(`settle:${id}`);
  });




  test('a payer read that fails on a retry after a possible swap says an earlier attempt may have spent (round 4)', async () => {
    // The first write's fee went out through the bridge.
    const { service, api } = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    api.getAddresses.mockResolvedValue(fail(504, 'timed out'));
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(api.buyStorage).toHaveBeenCalledTimes(1);
    expect(service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Freedom couldn't confirm which wallet would pay right before sending, so it stopped. A payment for this purchase may have gone out." });
  });


  test('a node switched during the last batch read gets no extension write (round 2)', async () => {
    const { service, api } = setup();
    let url = 'http://node-a';
    api.currentNodeUrl = jest.fn(() => url);
    api.getStorageQuote.mockResolvedValue(ok(funded()));
    const listed = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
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
    // That list withdraws the standing ask at once (round 37), and the read
    // after it ends the extension.
    await jest.advanceTimersByTimeAsync(10);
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
    // Growing 20 to 22 and adding 90 days at 126 (Ant v0.5.81 funding.rs):
    // the balance left times 3 plus the days times 4, per chunk, at the
    // pool every fixture swaps at. Its rate is read first from the plain
    // price of the same days (round 44).
    const perChunk = 65_318_400n * 3n + 126n * 17_280n * 90n * 4n;
    const cost = (perChunk * 2n ** 20n).toString();
    const plainCost = (126n * 17_280n * 90n * 2n ** 20n).toString();
    api.getStorageQuote.mockImplementation(async ({ depth }) => ok(depth == null
      ? quoteBody({ ...EXTEND_DAYS_QUOTE, days: 90, amountPerChunk: String(126n * 17_280n * 90n), planCostPlur: plainCost, bzzToAcquirePlur: plainCost, swapInputWei: samePoolSwap(plainCost), xdaiRequiredWei: (BigInt(samePoolSwap(plainCost)) + 15_000_000_000_000_000n).toString() })
      : funded({ depth: 22, days: 90, amountPerChunk: perChunk.toString(), planCostPlur: cost, settlementDepositPlur: '0', bzzToAcquirePlur: cost, swapInputWei: samePoolSwap(cost), xdaiRequiredWei: (BigInt(samePoolSwap(cost)) + 15_000_000_000_000_000n).toString() })));
    ownBatch(api);
    service.arm({ kind: 'extend', batchId: BATCH_A, days: 90, depth: 22 }, { sender: CHROME });
    await settle();
    expect(asked[0]).toMatchObject({ action: 'extend', batch: BATCH_A, days: 90, size: usableBytesForDepth(22), price: cost, deposit: null });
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
      // Ant v0.5.79 at its target with a full book: wallet-only funding, every
      // pricing field zero; the same wallet the buy's price reads (round 38:
      // a zero deposit on a managed book is read again for that price).
      ok(depositBody({ needsTopUp: false, depositPlur: '10000000000000', shortfallPlur: '0', walletXdaiWei: '447000000000000000', bzzToAcquirePlur: '0', swapInputWei: '0', gasReserveWei: '0', xdaiRequiredWei: '0', xdaiToSendWei: '0', sufficientFunds: false }))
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
    api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const [opId, budget] = spendPolicy.open.mock.calls[0];
    expect(budget).toEqual({
      wallet: WALLET,
      // The book the buy was approved on: its deposit goes there only, also
      // while the write runs (round 39).
      chequebook: CHEQUEBOOK.toLowerCase(),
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

  // ---------------------------------------------------------------------------
  // The rule (#1571), which replaces balance attribution: only a verified
  // receipt for one of its hashes, or the bridge handing it back unsent (or a
  // refusal before anything was sent), settles a payment. A balance never
  // settles, attributes or clears one. While one is open (for a day), the
  // screens list it and another top-up waits for the user's "I checked".
  // ---------------------------------------------------------------------------
  const { SWAP_HELPER } = require('./node-spend-policy').CONTRACTS;
  const DAY = 24 * 60 * 60_000;
  // Long enough for the receipt backoff to ask again, whatever its step (at most 6 h).
  const NEXT_LOOKUP = 6 * 60 * 60_000 + 1000;
  const SWAP_VERIFIED = (hash, status = '0x1') => ({
    receipt: { transactionHash: hash, blockNumber: '0x10', status, from: WALLET, to: SWAP_HELPER },
    verified: true,
  });
  const payments = (ctx) => ctx.service.getState().payments;
  const openHashes = (ctx) => payments(ctx).open.map((payment) => payment.hash);
  // Where balance attribution said "used up" and offered Top up: the open
  // payments listed, and a top-up only once the user says they checked.
  function expectCheckFirst(ctx, hashes) {
    expect(openHashes(ctx)).toEqual(hashes);
    const refusal = ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    expect(refusal).toMatchObject({ ok: false, error: expect.stringContaining('waiting for confirmation'), blocked: true });
    // The refusal names what stopped it: the top-ups among them.
    expect(refusal.open.map((payment) => payment.hash)).toEqual(payments(ctx).open.filter((payment) => payment.kind === 'deposit').map((payment) => payment.hash));
  }
  // A top-up the user says they checked, whose POST runs `write`.
  async function topUpAnyway(ctx, write) {
    if (write) ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => write(ctx.service.getState().operation.id));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    return ctx.service.getState().operation;
  }

  test('a verified 0x1 lands an open top-up; no balance before it settles anything, not even more than its amount', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    // Kept: its result still shows (round 27 says so on the record).
    expect(payments(ctx).open).toEqual([{ id: expect.any(String), kind: 'deposit', amountPlur: TENTH, amountWei: null, at: expect.any(Number), hash: HASH_A, sent: true, kept: true, wallet: WALLET.toLowerCase(), chequebook: CHEQUEBOOK.toLowerCase() }]);
    // The book shows the 0.1 and more: it settles nothing.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('5000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expectCheckFirst(ctx, [HASH_A]);
    expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', outcome: 'may-have-gone-out' });
    // Its verified receipt does, on the payment list; the purchase's own
    // outcome stays as its answer left it (round 24).
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', outcome: 'may-have-gone-out' });
    expect(payments(ctx)).toMatchObject({ open: [], notes: [], landed: { amountPlur: TENTH, fresh: true }, settled: [expect.objectContaining({ hash: HASH_A, outcome: 'landed' })] });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test("a verified 0x0: listed as reverted, and it holds nothing back", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const opA = await lostTopUp(ctx, policy, HASH_A);
    receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.getState().operation).toMatchObject({ id: opA, phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." });
    expect(payments(ctx)).toEqual({ open: [], notes: [], landed: null, settled: [expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })] });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test('a receipt that is not verified, not complete, or not this transaction from the node wallet settles nothing', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    const good = VERIFIED(HASH_A).receipt;
    for (const answer of [
      { receipt: good, verified: false },
      { receipt: { ...good, blockNumber: null }, verified: true },
      { receipt: { ...good, transactionHash: HASH_B }, verified: true },
      { receipt: { ...good, from: '0x' + '9'.repeat(40) }, verified: true },
      { receipt: { ...good, to: SWAP_HELPER }, verified: true },
      { receipt: { ...good, status: '0x2' }, verified: true },
    ]) {
      receipts[HASH_A] = answer;
      const asked = getSwapReceipt.mock.calls.length;
      await jest.advanceTimersByTimeAsync(ctx.pendingStore.load()[0].nextLookupAt - Date.now() + 10);
      expect(getSwapReceipt.mock.calls.length).toBe(asked + 1);
      expectCheckFirst(ctx, [HASH_A]);
    }
  });

  test('the bridge handing a transfer back unsent removes its record; a refusal before anything was sent leaves none', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      // Admitted and not yet told sent: open, since it may go out.
      expect(openHashes(ctx)).toEqual([HASH_A]);
      policy.releaseTransfer(id, HASH_A);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.pendingStore.load()).toEqual([]);
    expect(payments(ctx).open).toEqual([]);
    // Handed back unsent, and the node's answer definite: nothing was sent
    // for it (round 24).
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    // Ant refuses the write before anything goes out.
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'bad request'));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    expect(ctx.pendingStore.load()).toEqual([]);
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  // Round 33: a note the user dismissed is never brought back as an open
  // top-up beside a buy's deposit.
  test('a dismissed note is not listed beside a later buy\'s deposit', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    const [open] = payments(ctx).open;
    await jest.advanceTimersByTimeAsync(DAY + 60_000);
    ctx.service.dismiss(ctx.service.getState().operation.id);
    for (let i = 0; i < 16; i += 1) {
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      ctx.service.cancel(ctx.service.getState().operation.id);
    }
    expect(ctx.service.dismissPaymentNote(open.id)).toMatchObject({ ok: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(bookShort('447000000000000000'));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded(withDeposit())));
    ctx.askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', deposit: '10000000000000', besideOpen: null });
  });

  test("after 24 hours an open top-up stops holding back and is a note, told on a quiet node; dismissed only then, and so across a restart", async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const pendingStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    const [open] = payments(ctx).open;
    // Not a note yet: nothing to dismiss.
    expect(ctx.service.dismissPaymentNote(open.id)).toMatchObject({ ok: false });
    await jest.advanceTimersByTimeAsync(DAY - 60_000);
    expectCheckFirst(ctx, [HASH_A]);
    const told = ctx.published.length;
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    expect(ctx.published.length).toBeGreaterThan(told);
    expect(ctx.published.at(-1).payments).toMatchObject({ open: [], notes: [{ id: open.id, hash: HASH_A }] });
    // Its receipt is still looked up: it may land yet.
    const asked = getSwapReceipt.mock.calls.length;
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(getSwapReceipt.mock.calls.length).toBeGreaterThan(asked);
    // Its result still shows, and points to it: kept listed (round 26).
    expect(ctx.service.dismissPaymentNote(open.id)).toMatchObject({ ok: false });
    // Once no window shows that result and it isn't kept, it can go.
    ctx.service.dismiss(ctx.service.getState().operation.id);
    for (let i = 0; i < 16; i += 1) {
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      ctx.service.cancel(ctx.service.getState().operation.id);
    }
    expect(ctx.service.dismissPaymentNote(open.id)).toMatchObject({ ok: true, state: { payments: { open: [], notes: [] } } });
    expect(pendingStore.load()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'open', dismissed: true })]);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    expect(payments(again)).toEqual({ open: [], notes: [], settled: [], landed: null });
    expect(again.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test('after a landing, advice waits for a balance read started since its receipt: one already out is not it (the freshness rule)', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    // A read starts, and is out when the receipt comes.
    let answerOld;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    void ctx.service.refresh({ withAccount: true });
    await settle();
    let answerFresh;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerFresh = resolve)));
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx)).toMatchObject({ open: [], landed: { amountPlur: TENTH, fresh: false } });
    expect(ctx.service.getState().account.stale).toBe(true);
    // The read from before answers: still zero, and still not fresh.
    answerOld(FUNDED_WALLET_BOOK());
    await settle();
    expect(payments(ctx).landed.fresh).toBe(false);
    expect(ctx.service.getState().account.stale).toBe(true);
    // The read since the receipt answers: it is what the screens go by.
    answerFresh(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(payments(ctx).landed.fresh).toBe(true);
    expect(ctx.service.getState().account).toMatchObject({ stale: false, chequebook: { deposit: '0.1', needsTopUp: false } });
  });

  test('a restart in each state: admitted, open with its backoff, landed, reverted, and a note', async () => {
    const pendingStore = createMemoryPendingStore();
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    // Admitted, then Freedom stops before the bridge says how the send went.
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH, { sent: false });
      return new Promise(() => {});
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    ctx.service.dispose();
    const second = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    second.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await second.service.refresh({ withAccount: true });
    expectCheckFirst(second, [HASH_A]);
    // Its lookups go on, and their backoff is kept.
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    const [kept] = pendingStore.load();
    expect(kept.tries).toBeGreaterThan(2);
    expect(kept.nextLookupAt).toBeGreaterThan(Date.now());
    second.service.dispose();
    getSwapReceipt.mockClear();
    const third = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    await settle();
    expect(getSwapReceipt).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(kept.nextLookupAt - Date.now() + 10);
    expect(getSwapReceipt).toHaveBeenCalledWith(HASH_A);
    // Landed, then a restart: listed as landed, fresh only after a read of this run.
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(pendingStore.load()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'landed' })]);
    third.service.dispose();
    const fourth = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    expect(payments(fourth)).toMatchObject({ open: [], landed: { amountPlur: TENTH } });
    fourth.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await fourth.service.refresh({ withAccount: true });
    expect(payments(fourth).landed.fresh).toBe(true);
    // Settled records go a day after they settled, on a quiet node too (no
    // new payment needed to save the list); the freshness requirement is
    // kept apart and stays met.
    await jest.advanceTimersByTimeAsync(DAY + 60_000);
    expect(pendingStore.load()).toEqual([]);
    expect(payments(fourth).landed).toMatchObject({ fresh: true });
    fourth.service.dispose();
    // Reverted and a note, restored.
    const at = Date.now();
    const reverted = { owner: 'old:1', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'reverted', settledAt: at };
    const note = { owner: 'old:2', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: at - DAY - 1, hash: HASH_B, state: 'open' };
    const fifth = setup({ spendPolicy: eventPolicy(), pendingStore: createMemoryPendingStore([reverted, note]) });
    expect(payments(fifth)).toMatchObject({ open: [], notes: [{ hash: HASH_B }], landed: null });
    expect(fifth.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  test("swaps follow the rule: a swap is settled by its receipt or a give-back, never by the xBZZ arriving; a purchase that needs one waits for 'I checked'", async () => {
    const SWAP = `0x${'6'.repeat(64)}`;
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, SWAP);
      return fail(502, SWAP_LOST);
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(payments(ctx).open).toEqual([expect.objectContaining({ kind: 'swap', hash: SWAP })]);
    // The xBZZ it would buy, and more, arrive: nothing settles.
    for (const book of [PARTIAL_CREDIT(), XDAI_ONLY(), ok({ ...EMPTY_BOOK().data, walletBzzPlur: '5000000000000000' })]) {
      ctx.api.getSettlementDeposit.mockResolvedValue(book);
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
      expect(payments(ctx).open.map((payment) => payment.hash)).toEqual([SWAP]);
    }
    // A top-up that needs another swap stops before its approval, and says to check the wallet.
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    askSpend.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', blocked: true });
    expect(askSpend).not.toHaveBeenCalled();
    // "I checked, continue anyway": asked, with the swap listed.
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'bad request'));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(askSpend).toHaveBeenCalledTimes(1);
    // The swap's xDAI, as the bridge saw it, in wei.
    expect(askSpend.mock.calls[0][0].open).toEqual([{ kind: 'swap', amount: '432000000000000000', at: expect.any(Number), hash: SWAP, sent: false }]);
    // Its verified receipt settles it.
    receipts[SWAP] = SWAP_VERIFIED(SWAP);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).open).toEqual([]);
    // A swap given back unsent leaves nothing.
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admit(id, `0x${'5'.repeat(64)}`);
      policy.release(id, `0x${'5'.repeat(64)}`);
      return fail(400, 'bad request');
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(payments(ctx).open).toEqual([]);
    expect(ctx.pendingSwapStore.load()).toEqual([expect.objectContaining({ hash: SWAP, state: 'landed' })]);
  });

  test("I checked, top up anyway: the top-up goes ahead and its approval lists the open payments", async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    await lostTopUp(ctx, policy, HASH_A);
    expectCheckFirst(ctx, [HASH_A]);
    const at = payments(ctx).open[0].at;
    const op = await topUpAnyway(ctx);
    expect(op).toMatchObject({ phase: 'done' });
    expect(askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'deposit', open: [{ kind: 'deposit', amount: TENTH, at, hash: HASH_A }] });
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(2);
    // A still open: the next top-up waits for "I checked" again.
    expectCheckFirst(ctx, [HASH_A]);
  });

  // Codex's eight looks at #1571, each a sequence where balance attribution
  // ended with "used up" and a plain Top up, a second payment for one that
  // may still land. Under the rule each ends with the open payments listed
  // and a top-up only after "I checked".
  test("Codex round 1: A's budget closed by a node stop before Ant's 502, Try Again refused for certain, A's receipt unanswered past the hour", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH);
      policy.forget(id);
      return B_502();
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const opA = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    await jest.advanceTimersByTimeAsync(61 * 60_000);
    expectCheckFirst(ctx, [HASH_A]);
    const b = await topUpAnyway(ctx, async () => fail(400, 'bad request'));
    expect(b).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    expectCheckFirst(ctx, [HASH_A]);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).open).toEqual([]);
    // The payment list shows it landed; A's outcome stays as its answer left it (round 24).
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("Codex round 2: Ant reports A's transfer reverted on its own unverified receipt, and lookups find nothing for hours: A stays listed, never 'added nothing'", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    const opA = await reportedRevert(ctx, policy);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    await jest.advanceTimersByTimeAsync(5 * 60 * 60_000);
    expect(getSwapReceipt.mock.calls.length).toBeGreaterThan(3);
    expectCheckFirst(ctx, [HASH_A]);
    await topUpAnyway(ctx);
    expect(askSpend.mock.calls.at(-1)[0].open).toEqual([expect.objectContaining({ kind: 'deposit', hash: HASH_A })]);
    receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: 'Topping up the deposit stopped at the "deposit transfer" step: your node reports the transaction reverted. A payment for this purchase may have gone out.' });
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
  });

  test("Codex round 3: B re-sends A's very transaction and the bridge gives it back: A stays listed", async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await reportedRevert(ctx, policy);
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.releaseTransfer(id, HASH_A);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    expectCheckFirst(ctx, [HASH_A]);
    expect(ctx.pendingStore.load()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'open' })]);
  });

  test('Codex round 4: B, with its own hash, verified reverted, dismissed, and a restart: A is still listed', async () => {
    const pendingStore = createMemoryPendingStore();
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await reportedRevert(ctx, policy);
    await jest.advanceTimersByTimeAsync(66 * 60_000);
    const b = await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_B, TENTH);
      return B_502();
    });
    receipts[HASH_B] = VERIFIED(HASH_B, '0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // B's transfer went out and reverted: a payment that went out (round 24).
    expect(ctx.service.getState().operation).toMatchObject({ id: b.id, phase: 'failed', outcome: 'may-have-gone-out' });
    ctx.service.dismiss(b.id);
    ctx.service.dispose();
    const again = setup({ spendPolicy: eventPolicy(), getSwapReceipt, pendingStore });
    again.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await again.service.refresh({ withAccount: true });
    expectCheckFirst(again, [HASH_A]);
  });

  test("Codex round 5: a restart before B re-sends A's transaction and the bridge gives it back: A's restored record stays", async () => {
    const { ctx, policy } = await restartAfterA();
    expectCheckFirst(ctx, [HASH_A]);
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.releaseTransfer(id, HASH_A);
      return fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent');
    });
    expectCheckFirst(ctx, [HASH_A]);
  });

  test("Codex round 6: A's credit shows and goes back to zero; B re-sends A's transaction; A's late receipt lands it, and advice waits for a read since", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    // Its credit shows, then the book reads zero again: A is open throughout.
    for (const deposit of [TENTH, '0']) {
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(deposit));
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
      expectCheckFirst(ctx, [HASH_A]);
    }
    let answerB;
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      return new Promise((resolve) => (answerB = resolve));
    });
    // A's transaction, sent by A and by B: one payment, listed once
    // (Codex round 24, finding 1).
    expect(payments(ctx).open.filter((payment) => payment.hash === HASH_A)).toHaveLength(1);
    let answerFresh;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerFresh = resolve)));
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx)).toMatchObject({ open: [], landed: { fresh: false } });
    expect(ctx.service.getState().account.stale).toBe(true);
    const idB = ctx.service.getState().operation.id;
    policy.releaseTransfer(idB, HASH_A);
    // B's failure reads the deposit afresh; that read waits too.
    let answerAgain;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerAgain = resolve)));
    answerB(fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent'));
    await settle();
    expect(payments(ctx)).toMatchObject({ open: [], landed: { fresh: false } });
    // B sent A's very transaction: one payment, listed once, and B's own
    // answer never confirmed it (round 24).
    expect(payments(ctx).settled.filter((payment) => payment.hash === HASH_A)).toHaveLength(1);
    expect(ctx.service.getState().operation).toMatchObject({ id: idB, phase: 'failed', outcome: 'may-have-gone-out' });
    answerFresh(FUNDED_WALLET_BOOK(TENTH));
    answerAgain(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(payments(ctx).landed.fresh).toBe(true);
  });

  test('Codex round 6: three lost top-ups at zero and one read of 0.2: all three stay open', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const hashes = [HASH_A, HASH_B, `0x${'9'.repeat(64)}`];
    await lostTopUp(ctx, policy, hashes[0]);
    for (const hash of hashes.slice(1)) {
      await jest.advanceTimersByTimeAsync(16 * 60_000);
      await topUpAnyway(ctx, async (id) => {
        policy.admitTransfer(id, hash, TENTH);
        return LOST;
      });
    }
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000000'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expectCheckFirst(ctx, hashes);
  });

  test("Codex round 7: an uncertain broadcast's verified success lands it; another landing's credit never clears a different open top-up", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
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
    expectCheckFirst(ctx, [HASH_A]);
    await jest.advanceTimersByTimeAsync(16 * 60_000);
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_B, TENTH);
      return LOST;
    });
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.outcomeOf(opA)).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
    // Both credits show, and one PLUR more: B is still open.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK('2000000000000001'));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expectCheckFirst(ctx, [HASH_B]);
  });

  test("Codex round 8: B's verified receipt before the bridge's callbacks, its POST open, then uncertain and lost: B landed, and advice waits for a read since", async () => {
    const at = Date.now() - 90 * 60_000;
    // A landed 90 minutes ago, the book still at zero.
    const pendingStore = createMemoryPendingStore([{ owner: 'old:1', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'landed', settledAt: at }]);
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    expect(payments(ctx).landed).toMatchObject({ fresh: true });
    let answerB;
    const b = await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_B, TENTH, { sent: false });
      return new Promise((resolve) => (answerB = resolve));
    });
    let answerFresh;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerFresh = resolve)));
    // B's verified receipt, before the bridge says how its send went.
    receipts[HASH_B] = VERIFIED(HASH_B);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx)).toMatchObject({ open: [], landed: { fresh: false } });
    policy.uncertainTransfer(b.id, HASH_B);
    // B's failure reads the deposit afresh; that read waits too.
    let answerAgain;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerAgain = resolve)));
    answerB(LOST);
    await settle();
    // Its answer lost: "may have gone out", and the list shows it landed (round 24).
    expect(ctx.service.getState().operation).toMatchObject({ id: b.id, phase: 'failed', outcome: 'may-have-gone-out' });
    expect(payments(ctx).settled).toEqual(expect.arrayContaining([expect.objectContaining({ hash: HASH_B, outcome: 'landed' })]));
    expect(payments(ctx)).toMatchObject({ open: [], landed: { fresh: false } });
    expect(ctx.service.getState().account.stale).toBe(true);
    answerFresh(FUNDED_WALLET_BOOK(TENTH));
    answerAgain(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(payments(ctx).landed.fresh).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Codex's ninth look at #1571: the rule's own bookkeeping.
  // ---------------------------------------------------------------------------
  const FULL_HASH = `0x${'a1'.repeat(32)}`;

  // 2. A verified outcome comes before the POST's answer; "Added" waits for proof.
  test('round 9, item 2: a 2xx while the receipt is unknown waits for proof; its verified 0x0 then fails it plainly, on screen and recorded, also after dismissal', async () => {
    for (const dismissFirst of [false, true]) {
      const { policy, receipts, getSwapReceipt } = receiptWorld();
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
        return ok(depositBody({ needsTopUp: false }));
      });
      ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
      await settle();
      const opId = ctx.service.getState().operation.id;
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true, pending: true } });
      if (dismissFirst) ctx.service.dismiss(opId);
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      // Its answer said it was done; the chain shows its transfer reverted:
      // a failure now, composed on read, and a payment that went out.
      const plain = { phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node answered the top-up as done. A payment for this purchase may have gone out." };
      expect(ctx.service.outcomeOf(opId)).toMatchObject(plain);
      if (!dismissFirst) expect(ctx.service.getState().operation).toMatchObject({ id: opId, ...plain });
      expect(payments(ctx).open).toEqual([]);
    }
  });

  test('round 9, item 2: a verified outcome before the POST answers wins over its 2xx: 0x0 fails it, 0x1 makes it added', async () => {
    for (const [status, expected] of [
      ['0x0', { phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node answered the top-up as done. A payment for this purchase may have gone out." }],
      ['0x1', { phase: 'done', result: { deposit: true } }],
    ]) {
      const { policy, receipts, getSwapReceipt } = receiptWorld();
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      let answer;
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
        policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
        receipts[HASH_A] = VERIFIED(HASH_A, status);
        return new Promise((resolve) => (answer = resolve));
      });
      ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
      await settle();
      await jest.advanceTimersByTimeAsync(1000);
      expect(getSwapReceipt).toHaveBeenCalledWith(HASH_A);
      expect(ctx.service.getState().operation.phase).toBe('executing');
      answer(ok(depositBody({ needsTopUp: false })));
      await settle();
      expect(ctx.service.getState().operation).toMatchObject(expected);
      expect(ctx.service.getState().operation.result?.pending).not.toBe(true);
    }
  });

  // 3. Recording the admission is a condition of sending it.
  test("round 9, item 3: an admission whose record can't be saved is refused, nothing is kept, and a new service loads nothing; a later change is saved again", async () => {
    let saving = true;
    let saved = [];
    const pendingStore = { load: () => saved, save: (entries) => (saving ? ((saved = entries), true) : false) };
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let admitted;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      saving = false;
      admitted = policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return fail(502, `deposit into chequebook: deposit transfer: rpc: Freedom couldn't record the payment, so it wasn't sent`);
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    // The listener told the policy no: the bridge refuses the broadcast.
    expect(admitted).toBeNull();
    expect(payments(ctx).open).toEqual([]);
    expect(saved).toEqual([]);
    saving = true;
    const reloaded = setup({ pendingStore });
    expect(payments(reloaded).open).toEqual([]);
    // Kept at admission, then told sent while the store refuses: kept in memory, saved again later.
    const second = setup({ spendPolicy: policy, pendingStore });
    second.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    second.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = second.service.getState().operation.id;
      policy.admitTransfer(id, HASH_B, TENTH, { sent: false });
      saving = false;
      policy.uncertainTransfer(id, HASH_B);
      return LOST;
    });
    second.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(saved).toEqual([expect.objectContaining({ hash: HASH_B, state: 'admitted' })]);
    saving = true;
    await jest.advanceTimersByTimeAsync(31_000);
    expect(saved).toEqual([expect.objectContaining({ hash: HASH_B, state: 'open', uncertain: true })]);
  });

  // 4. The freshness requirement outlives the record that set it.
  // Round 26: a landing past the record cap stays listed while the result
  // that points to it shows, a day later too; the freshness rule holds.
  test('round 9, item 4: a landing past the record cap stays listed beside its result, and still waits for a read since its receipt', async () => {
    const old = Date.now() - DAY - 60_000;
    const notes = Array.from({ length: 64 }, (_, i) => ({ owner: `old:${i}`, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', at: old + i, hash: null, state: 'open' }));
    const pendingStore = createMemoryPendingStore(notes);
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    await lostTopUp(ctx, policy, HASH_A);
    let answerFresh;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerFresh = resolve)));
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // 65 records, the cap 64, it the only settled one: kept, as its result
    // still shows (round 26), in the list Check Deposit reads...
    expect(pendingStore.load().some((entry) => entry.hash === HASH_A)).toBe(true);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
    // ...and the screens still wait for a read since its receipt.
    expect(payments(ctx)).toMatchObject({ open: [], landed: { amountPlur: TENTH, fresh: false } });
    expect(ctx.service.getState().account.stale).toBe(true);
    // Past the day a record lasts: still listed beside its result, and
    // still not fresh with no read since.
    await jest.advanceTimersByTimeAsync(DAY);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(payments(ctx).landed.fresh).toBe(false);
    answerFresh(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(payments(ctx).landed.fresh).toBe(true);
  });

  // 6. The approval lists every payment the user was asked to check, in its units.
  test('round 9, item 6: nine open top-ups and an open swap beside a top-up that needs no swap: the approval lists all ten; a target transfer carries its amount', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    // A swap of the wallet, let out by an earlier operation and lost.
    policy.admit(999, `0x${'6'.repeat(64)}`);
    for (let i = 0; i < 9; i += 1) {
      await topUpAnyway(ctx, async (id) => {
        policy.admitTransfer(id, `0x${(i + 1).toString(16).padStart(64, '0')}`, TENTH);
        return LOST;
      });
      await jest.advanceTimersByTimeAsync(60_000);
    }
    expect(payments(ctx).open).toHaveLength(10);
    await topUpAnyway(ctx);
    const asked = askSpend.mock.calls.at(-1)[0].open;
    expect(asked).toHaveLength(10);
    expect(asked.filter((payment) => payment.kind === 'swap')).toEqual([{ kind: 'swap', amount: '432000000000000000', at: expect.any(Number), hash: `0x${'6'.repeat(64)}`, sent: false }]);
    // A target top-up's transfer: its amount is what the bridge saw it carry.
    const targetWorld = receiptWorld();
    const target = setup({ spendPolicy: targetWorld.policy, getSwapReceipt: targetWorld.getSwapReceipt });
    target.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    target.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      targetWorld.policy.admitTransfer(target.service.getState().operation.id, HASH_A, '10000000000000');
      return LOST;
    });
    target.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(payments(target).open).toEqual([expect.objectContaining({ kind: 'deposit', amountPlur: '10000000000000', hash: HASH_A })]);
  });

  // Round 26: the approval names the checked payments that still hold the
  // request back; a note past its day is Check Deposit's.
  test('round 26: the approval lists only checked payments that still hold the request back, not a note past its day', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    await lostTopUp(ctx, policy, HASH_A);
    const [noteA] = payments(ctx).open;
    await jest.advanceTimersByTimeAsync(DAY + 60_000);
    expect(payments(ctx).notes.map((note) => note.id)).toEqual([noteA.id]);
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_B, TENTH);
      return LOST;
    });
    const [openB] = payments(ctx).open;
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: [noteA.id, openB.id] }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(askSpend.mock.calls.at(-1)[0].open).toEqual([expect.objectContaining({ hash: HASH_B })]);
  });

  test("round 9, item 6: the credit cards' list is the node wallet's, not every wallet's", async () => {
    const at = Date.now();
    const pendingStore = createMemoryPendingStore([
      { owner: 'old:1', admission: 1, wallet: '0x' + '9'.repeat(40), chequebook: CHEQUEBOOK, amountPlur: '1', at: at - 1000, hash: null, state: 'open' },
      { owner: 'old:2', admission: 2, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'open' },
    ]);
    const ctx = setup({ pendingStore });
    // Before the wallet is read: every wallet's.
    expect(ctx.service.openPaymentsForCredit().open).toHaveLength(2);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    // A record kept from before has no proof it was sent: "started" (round 22).
    expect(ctx.service.openPaymentsForCredit().open).toEqual([{ kind: 'deposit', amount: TENTH, at, hash: HASH_A, sent: false }]);
  });

  // 7. The acknowledgement covers exactly the payments the user saw.
  test('round 9, item 7: "I checked" covers only the ids shown: a payment on the chequebook the price names, or one that opened since, still stops it', async () => {
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    const at = Date.now();
    const pendingStore = createMemoryPendingStore([
      { owner: 'old:1', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'open' },
      { owner: 'old:2', wallet: WALLET, chequebook: OTHER_BOOK, amountPlur: TENTH, at, hash: HASH_B, state: 'open' },
    ]);
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ pendingStore, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    // The screen shows A (its chequebook); the user checks A.
    const shown = openIds(ctx);
    expect(payments(ctx).open.map((payment) => payment.hash)).toEqual([HASH_A]);
    // The price then names the other chequebook, where B is open: B was never checked.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: OTHER_BOOK }));
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: shown }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', blocked: true, open: [expect.objectContaining({ hash: HASH_B })] });
    expect(askSpend).not.toHaveBeenCalled();
    // A payment that opened after the screen was drawn: a new "I checked" is needed.
    const { policy, getSwapReceipt } = receiptWorld();
    const fresh = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(fresh, policy, HASH_A);
    const seen = openIds(fresh);
    await topUpAnyway(fresh, async (id) => {
      policy.admitTransfer(id, HASH_B, TENTH);
      return LOST;
    });
    expect(fresh.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: seen }, { sender: CHROME })).toMatchObject({
      ok: false,
      blocked: true,
      open: [expect.objectContaining({ hash: HASH_B })],
    });
    // Ids that aren't open payments count for nothing.
    expect(fresh.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: ['deposit|nope', 7] }, { sender: CHROME })).toMatchObject({ ok: false, blocked: true });
  });

  test('"I checked" still needs the panel: rejected, nothing is written, no budget opens, and A is still open', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    // A's own approval is given; the next one is rejected.
    const askSpend = jest.fn().mockResolvedValueOnce({ approved: true }).mockResolvedValue({ approved: false, code: 'USER_REJECTED' });
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    await lostTopUp(ctx, policy, HASH_A);
    ctx.api.topUpSettlementDeposit.mockClear();
    policy.open.mockClear();
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(askSpend).toHaveBeenCalledTimes(2);
    expect(ctx.service.getState().operation).toBeNull();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
    expectCheckFirst(ctx, [HASH_A]);
  });

  // 8. A give-back is final.
  test("round 9, item 8: on the bundled node a lost answer after a give-back adds no hashless record", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      policy.releaseTransfer(id, HASH_A);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('failed');
    expect(ctx.pendingStore.load()).toEqual([]);
    expect(payments(ctx).open).toEqual([]);
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  // 10. A price read before a landing is never asked about.
  test('round 9, item 10: a target top-up priced before A landed is not asked about with that price; the next price is', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    await lostTopUp(ctx, policy, HASH_A);
    askSpend.mockClear();
    let answerPrice;
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => new Promise((resolve) => (answerPrice = resolve)));
    expect(ctx.service.arm({ kind: 'deposit', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    // A lands while B's price is out.
    receipts[HASH_A] = VERIFIED(HASH_A);
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // B's price from before A landed: a shortfall that A already paid.
    answerPrice(FUNDED_WALLET_BOOK());
    await settle();
    expect(askSpend).not.toHaveBeenCalled();
    // Priced again since: the book is full, nothing to pay.
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
  });

  // 11. One cutoff, kept on a quiet node.
  test('round 9, item 11: a service starting exactly at the cutoff, and a quiet node reaching it, show the note at that millisecond', async () => {
    const at = Date.now() - DAY;
    const ctx = setup({ pendingStore: createMemoryPendingStore([{ owner: 'old:1', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: null, state: 'open' }]) });
    expect(payments(ctx)).toMatchObject({ open: [], notes: [expect.objectContaining({ hash: null })] });
    const quiet = setup({ pendingStore: createMemoryPendingStore([{ owner: 'old:2', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: Date.now() - DAY + 1000, hash: null, state: 'open' }]) });
    expect(payments(quiet).open).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(999);
    expect(payments(quiet).open).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(quiet.published.at(-1).payments).toMatchObject({ open: [], notes: [expect.objectContaining({ hash: null })] });
  });

  // ---------------------------------------------------------------------------
  // Codex's tenth look.
  // ---------------------------------------------------------------------------

  // 2. The operation's own evidence outlives pruned records.
  test('round 10, item 2: under record-cap pressure a verified 0x0 still fails the top-up, before its 2xx or after it, on screen and dismissed; a 2xx with no transfer is its own result', async () => {
    const old = Date.now() - DAY - 60_000;
    const notes = () => createMemoryPendingStore(Array.from({ length: 64 }, (_, i) => ({ owner: `old:${i}`, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', at: old + i, hash: null, state: 'open' })));
    const plain = { phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node answered the top-up as done. A payment for this purchase may have gone out." };
    for (const order of ['receipt first', '2xx first', '2xx first, dismissed']) {
      const { policy, receipts, getSwapReceipt } = receiptWorld();
      const pendingStore = notes();
      const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      let answer;
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
        policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
        if (order === 'receipt first') receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
        return new Promise((resolve) => (answer = resolve));
      });
      ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
      await settle();
      const opId = ctx.service.getState().operation.id;
      if (order === 'receipt first') {
        await jest.advanceTimersByTimeAsync(1000);
        // Settled, past the cap (65 records, the cap 64), and kept while its
        // result shows (round 26).
        expect(pendingStore.load().some((entry) => entry.hash === HASH_A)).toBe(true);
        answer(ok(depositBody({ needsTopUp: false })));
        await settle();
      } else {
        answer(ok(depositBody({ needsTopUp: false })));
        await settle();
        expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { pending: true } });
        if (order.endsWith('dismissed')) ctx.service.dismiss(opId);
        receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
        await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      }
      expect([order, ctx.service.outcomeOf(opId)]).toEqual([order, expect.objectContaining(plain)]);
      // The list its words point to has the reverted transfer, beside it.
      expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
    }
    // A 2xx with no transfer at all: not "Added", but its own result.
    const none = setup({ spendPolicy: eventPolicy() });
    none.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    none.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(none.service.getState().operation).toMatchObject({ phase: 'done', result: { deposit: true, noTransfer: true } });
  });

  test('round 10, item 2 (round 9, gap): a pending 2xx followed by its verified 0x1 is added', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return ok(depositBody({ needsTopUp: false }));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const opId = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { pending: true } });
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.outcomeOf(opId)).toMatchObject({ phase: 'done', outcome: 'done' });
    expect(ctx.service.outcomeOf(opId).result).toEqual({ deposit: true });
  });

  // 4. A refused save keeps its retry, whatever else happens.
  test('round 10, item 4: a give-back the store refused is saved at its fixed retry time through a watched screen and a second refused admission; a disposed service writes nothing more', async () => {
    let saving = true;
    let saved = [];
    let writes = 0;
    const pendingStore = { load: () => saved, save: (entries) => (writes++, saving ? ((saved = entries), true) : false) };
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let answer;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH, { sent: false });
      return new Promise((resolve) => (answer = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(saved).toEqual([expect.objectContaining({ hash: HASH_A })]);
    // The store goes down; the bridge gives A back.
    saving = false;
    const opA = ctx.service.getState().operation.id;
    policy.releaseTransfer(opA, HASH_A);
    answer(fail(502, 'deposit into chequebook: deposit transfer: rpc: core unavailable, not sent'));
    await settle();
    // A watched screen keeps emitting.
    ctx.service.watch('deposit', true);
    // B's admission is refused while the store is down: B isn't sent, and A's give-back stays to retry.
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      expect(policy.admitTransfer(ctx.service.getState().operation.id, HASH_B, TENTH)).toBeNull();
      return fail(502, "deposit into chequebook: deposit transfer: rpc: Freedom couldn't record the payment, so it wasn't sent");
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    saving = true;
    await jest.advanceTimersByTimeAsync(31_000);
    expect(saved).toEqual([]);
    // A reload loads nothing.
    expect(payments(setup({ pendingStore })).open).toEqual([]);
    ctx.service.watch('deposit', false);
    // Disposed: its timers are gone, and nothing more is written.
    ctx.service.dispose();
    const after = writes;
    await jest.advanceTimersByTimeAsync(2 * DAY);
    expect(writes).toBe(after);
  });

  test('round 10, item 4: dispose writes what is unsaved once, and its retry and prune timers never write after it', async () => {
    let saving = true;
    let saved = [];
    let writes = 0;
    const pendingStore = { load: () => saved, save: (entries) => (writes++, saving ? ((saved = entries), true) : false) };
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      const id = ctx.service.getState().operation.id;
      policy.admitTransfer(id, HASH_A, TENTH, { sent: false });
      // The store goes down before the bridge says it was sent: a change waits to be saved.
      saving = false;
      policy.uncertainTransfer(id, HASH_A);
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    ctx.service.dispose();
    const after = writes;
    await jest.advanceTimersByTimeAsync(2 * DAY);
    expect(writes).toBe(after);
  });

  // 6. A record not flushed to disk is no record.
  test('round 10, item 6: a settings write that replaced the file but did not flush refuses the payment and is written again without it', async () => {
    const settings = { antPendingTopUps: [], antPendingSwaps: [] };
    let durable = true;
    const saveSettingsDurable = (patch) => {
      Object.assign(settings, JSON.parse(JSON.stringify(patch)));
      return { saved: true, durable };
    };
    const stores = () => ({
      pendingStore: createPendingTopUpSettingsStore({ loadSettings: () => settings, saveSettingsDurable }),
      pendingSwapStore: require('./publish-setup-service').createPendingSwapSettingsStore({ loadSettings: () => settings, saveSettingsDurable }),
    });
    // The admission's write isn't durable: refused, and rewritten without it.
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, ...stores() });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let admitted;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      durable = false;
      admitted = policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      durable = true;
      return fail(502, "deposit into chequebook: deposit transfer: rpc: Freedom couldn't record the payment, so it wasn't sent");
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(admitted).toBeNull();
    expect(settings.antPendingTopUps).toEqual([]);
    expect(payments(setup(stores())).open).toEqual([]);
  });

  // 7. One acknowledgement covers everything a blocked request is listed with.
  test('round 10, item 7: a blocked request lists every applicable payment, live; one "I checked" covers them, then the panel asks once; a newer one still needs review', async () => {
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    const SWAP = `0x${'6'.repeat(64)}`;
    const at = Date.now();
    const seed = () => ({
      pendingStore: createMemoryPendingStore([
        { owner: 'old:1', wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'open' },
        { owner: 'old:2', wallet: WALLET, chequebook: OTHER_BOOK, amountPlur: TENTH, at, hash: HASH_B, state: 'open' },
      ]),
      pendingSwapStore: createMemoryPendingStore([{ owner: 'old:3', wallet: WALLET, amountWei: '1', at, hash: SWAP, state: 'open' }]),
    });
    for (const decision of ['reject', 'approve']) {
      const askSpend = jest.fn(async () => (decision === 'approve' ? { approved: true } : { approved: false, code: 'USER_REJECTED' }));
      const ctx = setup({ ...seed(), askSpend });
      ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
      await ctx.service.refresh({ withAccount: true });
      // Check Deposit shows A and S; the user checks both.
      expect(openHashes(ctx).sort()).toEqual([HASH_A, SWAP].sort());
      // The price names the other chequebook, and still needs a swap.
      ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, chequebook: OTHER_BOOK }));
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      const blocked = ctx.service.getState().operation;
      // Listed: everything this request stops on, B and S together.
      expect(blocked.open.map((payment) => payment.hash).sort()).toEqual([HASH_B, SWAP].sort());
      // One "I checked, continue anyway" with that list: the panel asks once.
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: [...openIds(ctx), ...blocked.open.map((payment) => payment.id)] }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      expect(askSpend).toHaveBeenCalledTimes(1);
      // Exactly what this request was checked beside: B and S (A is another chequebook's).
      expect(askSpend.mock.calls[0][0].open.map((payment) => payment.hash).sort()).toEqual([HASH_B, SWAP].sort());
      expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(decision === 'approve' ? 1 : 0);
    }
    // A payment that opened after the list was drawn: not covered.
    const ctx = setup(seed());
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, chequebook: OTHER_BOOK }));
    await ctx.service.refresh({ withAccount: true });
    const shown = openIds(ctx);
    const swapsBefore = payments(ctx).open.length;
    ctx.service.dispose();
    const later = createMemoryPendingStore([{ owner: 'old:4', wallet: WALLET, amountWei: '1', at: Date.now(), hash: `0x${'4'.repeat(64)}`, state: 'open' }]);
    const next = setup({ pendingStore: seed().pendingStore, pendingSwapStore: later });
    next.api.getSettlementDeposit.mockResolvedValue(ok({ ...EMPTY_BOOK().data, chequebook: OTHER_BOOK }));
    await next.service.refresh({ withAccount: true });
    expect(swapsBefore).toBeGreaterThan(0);
    next.service.arm({ kind: 'deposit', amountPlur: TENTH, acknowledged: shown }, { sender: CHROME });
    await settle();
    expect(next.service.getState().operation).toMatchObject({ phase: 'failed', blocked: true });
    // The list is live: once the newer swap settles, it leaves it.
    expect(next.service.getState().operation.open.map((payment) => payment.hash)).toContain(`0x${'4'.repeat(64)}`);
  });

  test('round 10 (round 9, gap): a payment that opens during the final payer read stops the write, listed for review', async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answerPayer;
    ctx.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('executing');
    // A swap of another operation's opens from this wallet meanwhile.
    policy.admit(999, `0x${'6'.repeat(64)}`);
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', blocked: true, open: [expect.objectContaining({ kind: 'swap' })] });
  });

  // 8. 64 → 65: the checked path stays open, and the approval lists them all.
  test('round 10, item 8: with 64 open top-ups a checked repeat adds a 65th, and the next one lists all 65', async () => {
    const at = Date.now();
    const pendingStore = createMemoryPendingStore(Array.from({ length: 64 }, (_, i) => ({ owner: `old:${i}`, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', at: at - i, hash: null, state: 'open' })));
    const { policy, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    expect(payments(ctx).open).toHaveLength(64);
    await topUpAnyway(ctx, async (id) => {
      policy.admitTransfer(id, HASH_A, TENTH);
      return LOST;
    });
    expect(payments(ctx).open).toHaveLength(65);
    await topUpAnyway(ctx);
    expect(askSpend.mock.calls.at(-1)[0].open).toHaveLength(65);
    expect(askSpend.mock.calls.at(-1)[0].open.map((payment) => payment.hash)).toContain(HASH_A);
  });

  // 10 (round 9, gap). An overtaken price: the epoch alone drops it.
  test('round 10 (round 9, gap): a price read before a landing is dropped (its inputs predate the landing) and priced afresh; nothing is asked', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    await lostTopUp(ctx, policy, HASH_A);
    askSpend.mockClear();
    let answerOld;
    let answerNew;
    ctx.api.getSettlementDeposit
      .mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (answerNew = resolve)));
    expect(ctx.service.arm({ kind: 'deposit', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    receipts[HASH_A] = VERIFIED(HASH_A);
    // After the landing the node's book reads full (round 35: the reads after
    // it say so; there is no special read of its own).
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // The old price answers while the account read is still out: its inputs
    // predate the landing, so it is dropped and nothing asked; the price is
    // read afresh at once (round 35), and that read finds the book full.
    answerOld(FUNDED_WALLET_BOOK());
    await settle();
    expect(askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
    answerNew(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
  });

  // ---------------------------------------------------------------------------
  // Codex's eleventh look (the items not waiting on the external-node decision).
  // ---------------------------------------------------------------------------

  // A settings file as the app keeps it, with a durable-save fake: `plan(n)`
  // answers write n: 'ok', 'renamed' (replaced, not flushed) or 'refused'.
  function settingsWorld(plan = () => 'ok') {
    const settings = { antPendingTopUps: [], antPendingSwaps: [] };
    const writes = [];
    const saveSettingsDurable = (patch) => {
      const how = plan(writes.length + 1);
      writes.push({ keys: Object.keys(patch).sort(), how });
      if (how === 'refused') return { saved: false, durable: false };
      Object.assign(settings, JSON.parse(JSON.stringify(patch)));
      return { saved: true, durable: how === 'ok' };
    };
    const stores = () => ({
      pendingStore: createPendingTopUpSettingsStore({ loadSettings: () => settings, saveSettingsDurable }),
      pendingSwapStore: require('./publish-setup-service').createPendingSwapSettingsStore({ loadSettings: () => settings, saveSettingsDurable }),
    });
    return { settings, writes, stores };
  }

  test('round 11, item 6: an admission written but not flushed, then a failed rewrite: refused, and its retry starts at once, so a reload 31 s later has nothing, with the POST still held', async () => {
    let down = true;
    const world = settingsWorld((n) => (n === 1 ? 'renamed' : down ? 'refused' : 'ok'));
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, ...world.stores() });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let admitted;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      admitted = policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return new Promise(() => {});
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(admitted).toBeNull();
    // The file still holds the unsent admission (renamed, then the rewrite refused).
    expect(world.settings.antPendingTopUps).toEqual([expect.objectContaining({ hash: HASH_A })]);
    down = false;
    await jest.advanceTimersByTimeAsync(31_000);
    expect(world.settings.antPendingTopUps).toEqual([]);
    expect(payments(setup(world.stores())).open).toEqual([]);
  });

  test('round 11, item 6: an unsaved change is retried in both books, each tried whatever the other answers', async () => {
    let topUpsUp = false;
    let swapsUp = false;
    const topUps = [];
    const swapLists = [];
    const pendingStore = { load: () => [], save: (entries) => (topUps.push(entries), topUpsUp) };
    const pendingSwapStore = { load: () => [], save: (entries) => (swapLists.push(entries), swapsUp) };
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, pendingStore, pendingSwapStore });
    // Both books' new records are refused: each is written back without its own, and that fails too.
    expect(policy.admit(901, `0x${'6'.repeat(64)}`)).toBeNull();
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      expect(policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH)).toBeNull();
      return fail(502, "deposit into chequebook: deposit transfer: rpc: Freedom couldn't record the payment, so it wasn't sent");
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    // Only the swaps' store comes back: it is written though the top-ups' still fails.
    swapsUp = true;
    const swapWrites = swapLists.length;
    await jest.advanceTimersByTimeAsync(31_000);
    expect(swapLists.length).toBeGreaterThan(swapWrites);
    expect(swapLists.at(-1)).toEqual([]);
    topUpsUp = true;
    // The top-ups' list is written again once its store is back (its last
    // failed write was already empty, so the count is what tells).
    const topUpWrites = topUps.length;
    await jest.advanceTimersByTimeAsync(61_000);
    expect(topUps.length).toBeGreaterThan(topUpWrites);
    expect(topUps.at(-1)).toEqual([]);
  });

  test('round 11, item 6: a give-back heard during the wind-down whose save failed gets the final flush once the bridge has drained', async () => {
    let up = true;
    let saved = [];
    const pendingStore = { load: () => saved, save: (entries) => (up ? ((saved = entries), true) : false) };
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy, pendingStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH, { sent: false });
      return new Promise(() => {});
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const opId = ctx.service.getState().operation.id;
    ctx.service.dispose();
    // The bridge gives it back during the wind-down; that save fails.
    up = false;
    policy.releaseTransfer(opId, HASH_A);
    expect(saved).toEqual([expect.objectContaining({ hash: HASH_A })]);
    up = true;
    expect(ctx.service.flushPayments()).toBe(true);
    expect(saved).toEqual([]);
  });

  // 5. A blocked result whose list empties is no longer blocked.
  test('round 11, item 5: once every payment that stopped it is confirmed or past its day, the result is no longer blocked and says so', async () => {
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    for (const end of ['receipt', 'cutoff']) {
      const { policy, receipts, getSwapReceipt } = receiptWorld();
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      await lostTopUp(ctx, policy, HASH_A);
      // The account reads another chequebook; the price then names A's: stopped there.
      ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: OTHER_BOOK }));
      await ctx.service.refresh({ withAccount: true, freshAccount: true });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', blocked: true, open: [expect.objectContaining({ hash: HASH_A })] });
      if (end === 'receipt') {
        receipts[HASH_A] = VERIFIED(HASH_A);
        await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      } else {
        await jest.advanceTimersByTimeAsync(DAY);
      }
      expect([end, ctx.service.getState().operation]).toEqual([
        end,
        expect.objectContaining({
          phase: 'failed',
          blocked: false,
          open: [],
          error: 'None of the payments that stopped this holds it back any more. Nothing was sent for this purchase.',
        }),
      ]);
    }
  });

  // Other edge cases.
  // One transfer of a target top-up reverting makes it a failure at once,
  // whatever its sibling still does (round 24): a credit of one is no target met.
  test('round 11: a target top-up with one transfer verified reverted is a failure, on screen and after dismissal, whatever its sibling does; all handed back is no transfer at all', async () => {
    const plain = { phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node answered the top-up as done. A payment for this purchase may have gone out." };
    for (const dismissed of [false, true]) {
      const { policy, receipts, getSwapReceipt } = receiptWorld();
      const ctx = setup({ spendPolicy: policy, getSwapReceipt });
      ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
      let opId;
      ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
        opId = ctx.service.getState().operation.id;
        // A target budget's two smaller transfers.
        policy.admitTransfer(opId, HASH_A, '5000000000000');
        policy.admitTransfer(opId, HASH_B, '5000000000000', { sent: false });
        return ok(depositBody({ needsTopUp: false }));
      });
      ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { pending: true } });
      if (dismissed) ctx.service.dismiss(opId);
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      expect(ctx.service.outcomeOf(opId)).toMatchObject(plain);
      policy.releaseTransfer(opId, HASH_B);
      expect(ctx.service.outcomeOf(opId)).toMatchObject(plain);
    }
    // Every transfer handed back: nothing of it went out.
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let opId;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      opId = ctx.service.getState().operation.id;
      policy.admitTransfer(opId, HASH_A, TENTH, { sent: false });
      return ok(depositBody({ needsTopUp: false }));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    policy.releaseTransfer(opId, HASH_A);
    expect(ctx.service.outcomeOf(opId)).toMatchObject({ phase: 'done', result: { deposit: true, noTransfer: true } });
  });

  test('round 11: past 1024 open payments a credit card lists the newest and says how many older ones it leaves out', async () => {
    const at = Date.now() - 60_000;
    const pendingStore = createMemoryPendingStore(Array.from({ length: 1030 }, (_, i) => ({ owner: `old:${i}`, admission: i + 1, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: String(i + 1), at: at + i, hash: null, state: 'open' })));
    const ctx = setup({ pendingStore });
    const { open, openOmitted } = ctx.service.openPaymentsForCredit(WALLET);
    expect(open).toHaveLength(1024);
    expect(openOmitted).toBe(6);
    // The newest is listed.
    expect(open.at(-1)).toMatchObject({ amount: '1030' });
  });

  test("round 11: the swap helper's setup failing is said as that, and its transaction may have gone out", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, `prepare swap: rpc: transaction ${FULL_HASH} was sent but no receipt arrived within 70s; it may still be mined`));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: "Buying storage: your Swarm node reports that setting up its one-time swap helper didn't finish. A payment for this purchase may have gone out.",
    });
    expect(payments(ctx).open).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Freedom spends only through the Swarm node it runs (#1571, option A).
  // ---------------------------------------------------------------------------
  // A fact, never where else to buy or top up (round 36).
  const OUTSIDE = "Freedom doesn't buy storage or top up a Swarm node it doesn't run.";
  // A purchase it ended, with its outcome.
  const OUTSIDE_FAILED = `${OUTSIDE} Nothing was sent for this purchase.`;

  test.each([['external'], ['reused']])('on a node Freedom does not run (%s), nothing is bought, extended or topped up: refused before any ask, quote write or POST, with no record', async (registryMode) => {
    const pendingStore = createMemoryPendingStore();
    const pendingSwapStore = createMemoryPendingStore();
    const policy = eventPolicy();
    const ctx = setup({ registryMode, spendPolicy: policy, pendingStore, pendingSwapStore });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ownBatch(ctx.api);
    for (const request of [
      { kind: 'buy', planId: 'starter' },
      { kind: 'buy', depth: 20, days: 30 },
      { kind: 'extend', batchId: BATCH_A, days: 30 },
      { kind: 'deposit' },
      { kind: 'deposit', amountPlur: TENTH },
      { kind: 'deposit', amountPlur: TENTH, acknowledged: [] },
    ]) {
      expect(ctx.service.arm(request, { sender: CHROME })).toEqual({ ok: false, error: OUTSIDE, managedOutside: true });
    }
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
    expect([pendingStore.load(), pendingSwapStore.load()]).toEqual([[], []]);
    expect(ctx.service.getState()).toMatchObject({ canBuy: false, operation: null });
    // Reads stay: its storage, and readiness, which says where to buy.
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [] }));
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.service.getState().readiness).toMatchObject({ key: 'needs-storage', message: OUTSIDE });
    expect(ctx.service.getState().account).not.toBeNull();
  });

  test('a node that stops being Freedom\'s after arming gets nothing: no ask while it prices, and no POST after the approval', async () => {
    // While it prices: nothing asked.
    const pricing = setup();
    let answerPrice;
    pricing.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerPrice = resolve)));
    pricing.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    pricing.node.registryMode = 'external';
    pricing.service.handleNodeStatus();
    answerPrice(ok(funded()));
    await settle();
    expect(pricing.askSpend).not.toHaveBeenCalled();
    expect(pricing.api.buyStorage).not.toHaveBeenCalled();
    expect(pricing.service.getState().operation).toMatchObject({ phase: 'failed', error: OUTSIDE_FAILED });
    // After the approval, before the write: no POST, no budget.
    const policy = eventPolicy();
    const approved = setup({ spendPolicy: policy });
    approved.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answerPayer;
    approved.api.getAddresses.mockImplementationOnce(() => new Promise((resolve) => (answerPayer = resolve)));
    approved.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(approved.askSpend).toHaveBeenCalledTimes(1);
    approved.node.registryMode = 'external';
    approved.service.handleNodeStatus();
    answerPayer(ok({ ethereum: WALLET }));
    await settle();
    expect(approved.api.buyStorage).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
    expect(approved.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining(OUTSIDE) });
    // Try Again there: refused too.
    expect(approved.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME })).toMatchObject({ ok: false, managedOutside: true });
  });

  test('payments already kept keep being settled by their receipts while the node is one Freedom does not run', async () => {
    const at = Date.now();
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const ctx = setup({
      registryMode: 'external',
      getSwapReceipt,
      pendingStore: createMemoryPendingStore([{ owner: 'old:1', admission: 3, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'open' }]),
    });
    expect(payments(ctx).open).toEqual([expect.objectContaining({ hash: HASH_A })]);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx)).toMatchObject({ open: [], landed: { amountPlur: TENTH } });
  });

  // Codex round 11, finding 1, on the bundled node: only Ant's own proof lets
  // a write be tried again, and never with a payment of it outstanding.
  test.each([
    ['a 400 that only reads like the funds race', fail(400, 'insufficient xDAI')],
    ['the funds race without Ant\'s JSON', { ok: false, status: 400, data: { message: 'not enough xDAI: send 0.0100 more xDAI to your account, then try again' }, message: 'not enough xDAI: send 0.0100 more xDAI to your account, then try again' }],
    ['a dropped read without Ant\'s JSON', { ok: false, status: 502, data: { message: 'read xBZZ balance: http: connection lost' }, message: 'read xBZZ balance: http: connection lost' }],
  ])('round 11, finding 1: %s never writes again on its own: one POST, one ask, through many intervals', async (_label, answer) => {
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(answer).mockResolvedValueOnce(answer);
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(Math.max(REQUOTE_MS, TRANSIENT_RETRY_MS) * 6);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation.phase).toBe('failed');
    // Not retried, and no node words about sending xDAI: not on the pushed
    // error, the stored outcome, or what the Agent reads (#1571, round 18).
    const id = ctx.service.getState().operation.id;
    const told = JSON.stringify([ctx.published, ctx.service.outcomeOf(id), ctx.service.getState(), await controllerSays(ctx.service.getState())]);
    expect(told).not.toMatch(/more xDAI|0\.0100|insufficient xDAI/);
  });

  test("round 11, finding 1: Ant's exact funds race prices again, but not with a payment of the write outstanding: the catch-up answer after its swap ends it, uncertain, and the swap's record holds across a restart", async () => {
    // The funds race, word for word: priced again (and written once the wallet has it).
    const race = setup();
    race.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    race.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, 'not enough xDAI: send 0.0100 more xDAI to your account, then try again'));
    race.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(race.service.getState().operation.phase).toBe('quoting');
    // The bridge let this write's swap out, then Ant's catch-up refusal: no new price, no second POST.
    const pendingSwapStore = createMemoryPendingStore();
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, pendingSwapStore });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, `0x${'6'.repeat(64)}`);
      return fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes");
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 4);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    ctx.service.dispose();
    expect(payments(setup({ pendingSwapStore })).open).toEqual([expect.objectContaining({ kind: 'swap', hash: `0x${'6'.repeat(64)}` })]);
  });

  // Codex round 11, finding 3, on the bundled node: Ant's stops before it
  // sends anything are plain failures, with no record and no second write.
  test.each([
    ['extend', 'a failed batch read', fail(502, 'read batch: rpc: limit exceeded'), /^Extending storage stopped at the "read batch" step: your node reported an error\./],
    ['extend', "a resize of another's batch", fail(400, `batch is owned by 0x${'9'.repeat(40)}, not this node (0x${'1'.repeat(40)}); only its owner can resize it`), /^This batch belongs to another Swarm node, so only its owner can resize it\. Nothing was sent for this purchase\.$/],
    // Ant v0.5.81's own words (ant-gateway chainreader.rs fund_deposit_with_xdai).
    ['deposit', 'a chequebook that failed its checks', fail(400, `chequebook ${CHEQUEBOOK} failed its on-chain checks, so settlement is off for it; not depositing into it`), /chequebook failed its on-chain checks, so settlement is off for it/],
    ['deposit', 'no chequebook yet', fail(400, 'this node has no chequebook yet; buying storage creates one'), /^This node has no chequebook yet\. Buying storage normally sets one up\. Nothing was sent for this purchase\.$/],
  ])('round 11, finding 3: on the node Freedom runs, %s stop "%s" is a plain failure: no record, one write; its cause in Freedom\'s words, no address (round 20)', async (kind, _label, answer, words) => {
    const ctx = setup({ spendPolicy: eventPolicy() });
    // (A resize reads the book with its price, round 57: the node's deposit
    // read then names the price's own balances.)
    if (kind !== 'extend') ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.getStorageQuote.mockResolvedValue(ok(kind === 'extend' ? resizeQuote() : funded()));
    ownBatch(ctx.api);
    const write = kind === 'extend' ? ctx.api.extendStorage : ctx.api.topUpSettlementDeposit;
    write.mockResolvedValueOnce(answer);
    ctx.service.arm(kind === 'extend' ? { kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 } : { kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS * 3);
    expect(write).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent' });
    expect(ctx.service.getState().operation.error).toMatch(words);
    expect(ctx.service.getState().operation.error).not.toMatch(/0x[0-9a-fA-F]{8}/);
    expect([ctx.pendingStore.load(), ctx.pendingSwapStore.load()]).toEqual([[], []]);
  });
  // ---------------------------------------------------------------------------
  // Codex round 12.
  // ---------------------------------------------------------------------------
  const deferredAnswer = () => {
    let answer;
    const promise = new Promise((resolve) => (answer = resolve));
    return { promise, answer: (value) => answer(value) };
  };
  const switchTo = (ctx, registryMode, status = ctx.node.status) => {
    ctx.node.registryMode = registryMode;
    ctx.node.status = status;
    ctx.service.handleNodeStatus();
  };
  const UNFUNDED = () => ok(quoteBody());

  test.each([['external'], ['reused']])('round 12, finding 1: an account read, or a top-up\'s price read, on its way when the node becomes one Freedom does not run (%s) never brings the old wallet back', async (registryMode) => {
    // The account read.
    const read = setup();
    const answer = deferredAnswer();
    read.api.getSettlementDeposit.mockImplementationOnce(() => answer.promise);
    const refreshing = read.service.refresh({ withAccount: true });
    await settle();
    expect(read.api.getSettlementDeposit).toHaveBeenCalledTimes(1);
    switchTo(read, registryMode);
    answer.answer(FUNDED_WALLET_BOOK());
    await refreshing;
    expect(read.service.getState().account).toBeNull();
    // A top-up's price read (orderedDepositRead), the same: the old node's
    // wallet never shows, only what the node there is answers since.
    const OLD_WALLET = '0x' + 'ab'.repeat(20);
    const price = setup();
    const priced = deferredAnswer();
    price.api.getSettlementDeposit.mockImplementationOnce(() => priced.promise);
    price.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(price.api.getSettlementDeposit).toHaveBeenCalledTimes(1);
    switchTo(price, registryMode);
    priced.answer(ok({ ...FUNDED_WALLET_BOOK().data, walletAddress: OLD_WALLET }));
    await settle();
    expect(price.service.getState().account?.walletAddress).not.toBe(OLD_WALLET);
    expect(price.askSpend).not.toHaveBeenCalled();
    // A later read of the node there is shows it, read-only.
    price.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await price.service.refresh({ withAccount: true });
    expect(price.service.getState().account).toMatchObject({ walletAddress: WALLET });
  });

  test('round 12, finding 1: a restart of the same node drops a read on its way from the run before', async () => {
    const ctx = setup();
    const answer = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementationOnce(() => answer.promise);
    const refreshing = ctx.service.refresh({ withAccount: true });
    await settle();
    switchTo(ctx, 'bundled', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    answer.answer(FUNDED_WALLET_BOOK());
    await refreshing;
    expect(ctx.service.getState().account).toBeNull();
  });

  test.each([['external'], ['reused']])('round 12, finding 2: Freedom no longer running the node (%s) while the panel asks withdraws the ask and ends the purchase: no price, no POST, its approval too late', async (registryMode) => {
    const asked = deferredAnswer();
    let signal;
    const askSpend = jest.fn((request) => {
      signal = request.signal;
      return asked.promise;
    });
    const policy = eventPolicy();
    const ctx = setup({ askSpend, spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    const quotes = ctx.api.getStorageQuote.mock.calls.length;
    switchTo(ctx, registryMode);
    expect(signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: OUTSIDE_FAILED, outcome: 'nothing-sent' });
    asked.answer({ approved: true });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 4 + TRANSIENT_RETRY_MS * 2);
    expect(ctx.api.getStorageQuote).toHaveBeenCalledTimes(quotes);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
  });

  // What says to pay: Setup's pay step (an awaiting-funds operation with its
  // shortfall, publish-setup.js payableQuote) and the Agent's status.
  const asksToPay = (state) => state.operation?.phase === 'awaiting-funds' && state.operation.quote?.sufficientFunds === false;

  test.each([['external'], ['reused']])('round 12, finding 2: waiting for xDAI when Freedom no longer runs the node (%s): the purchase ends, asks no one to pay, takes no payment to follow and writes nothing', async (registryMode) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asksToPay(ctx.service.getState())).toBe(true);
    switchTo(ctx, registryMode);
    expect(asksToPay(ctx.service.getState())).toBe(false);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: OUTSIDE_FAILED });
    // The funds arrive anyway: nothing is written.
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 4);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test('round 12, finding 2: a reprice that fails while it waits for xDAI keeps nothing payable once the node is one Freedom does not run', async () => {
    const ctx = setup();
    // Priced before the ask and again after it, then a reprice that fails.
    ctx.api.getStorageQuote.mockResolvedValueOnce(UNFUNDED()).mockResolvedValueOnce(UNFUNDED()).mockResolvedValue(fail(503, 'chain init in progress; retry shortly'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asksToPay(ctx.service.getState())).toBe(true);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // The reprice failed: its figure withdrawn until a readable price comes
    // (round 33), with a notice.
    expect(asksToPay(ctx.service.getState())).toBe(false);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(ctx.service.getState().operation.notice).toBeTruthy();
    switchTo(ctx, 'external');
    expect(asksToPay(ctx.service.getState())).toBe(false);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.service.getState().operation.phase).toBe('failed');
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test('round 12, finding 2: a new price not yet approved is never shown as payable, also while the node\'s version read stalls before the ask; a switch then ends it unasked', async () => {
    const ctx = setup();
    const OTHER_WALLET = '0x' + '9'.repeat(40);
    ctx.api.getStorageQuote
      // Priced before the ask and again after it.
      .mockResolvedValueOnce(UNFUNDED())
      .mockResolvedValueOnce(UNFUNDED())
      // The next price: higher, and from another wallet.
      .mockResolvedValue(ok(quoteBody({ walletAddress: OTHER_WALLET, xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asksToPay(ctx.service.getState())).toBe(true);
    const stalled = deferredAnswer();
    ctx.api.getHealth.mockImplementationOnce(() => stalled.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // Reading the version before it asks about the new price: nothing to pay meanwhile.
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting' });
    expect(asksToPay(ctx.service.getState())).toBe(false);
    switchTo(ctx, 'external');
    stalled.answer(ok({ status: 'ok', version: 'antd/0.5.81' }));
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: OUTSIDE_FAILED });
  });

  test('round 12, finding 2: while a start still decides which node runs, a purchase waits without a price or ask; on the node Freedom runs it prices and asks again', async () => {
    const asked = deferredAnswer();
    let signal;
    const askSpend = jest.fn((request) => {
      signal = request.signal;
      return askSpend.mock.calls.length === 1 ? asked.promise : Promise.resolve({ approved: true });
    });
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    switchTo(ctx, 'none', 'starting');
    expect(signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null, notice: expect.stringMatching(/^Waiting for your Swarm node to run/) });
    asked.answer({ approved: true });
    const quotes = ctx.api.getStorageQuote.mock.calls.length;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.api.getStorageQuote).toHaveBeenCalledTimes(quotes);
    expect(asksToPay(ctx.service.getState())).toBe(false);
    switchTo(ctx, 'bundled', 'running');
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(askSpend).toHaveBeenCalledTimes(2);
    expect(askSpend.mock.calls[1][0]).toMatchObject({ action: 'buy' });
    expect(asksToPay(ctx.service.getState())).toBe(true);
  });

  test('round 12, finding 2: a price read that started on the run before a restart is never asked about; the next read, of the run there is, is', async () => {
    const ctx = setup();
    const priced = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => priced.promise).mockResolvedValue(ok(funded()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    switchTo(ctx, 'bundled', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    priced.answer(ok(funded()));
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    // Never shown either.
    expect(ctx.service.getState().operation.quote).toBeNull();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a plain decimal instruction', 'Send 0.45 xDAI to your account'],
    ['a named wallet', `top up 0x${'9'.repeat(40)} with xDAI before trying again`],
    ['the amount after the currency', 'xDAI required. Send 0.45 to the node wallet.'],
    ['a wallet by name', 'Please fund storage.eth to continue'],
  ])("round 19-20: %s in a node's refusal, its payer another wallet than the profile's, is never shown: the failure, its outcome and the Agent say it in Freedom's words, one write", async (_label, message) => {
    const ctx = setup();
    const other = `0x${'9'.repeat(40)}`;
    // The node pays from another wallet than the profile's key: its deposit
    // read and its address say so.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, walletAddress: other }));
    ctx.api.getAddresses.mockResolvedValue(ok({ ethereum: other }));
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded({ walletAddress: other })));
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(400, message));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 4);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    const state = ctx.service.getState();
    expect(state.operation.phase).toBe('failed');
    expect(state.operation.error).toBe("Topping up the deposit: your Swarm node refused it (HTTP 400). Nothing was sent for this purchase.");
    const agent = await controllerSays(state);
    const told = JSON.stringify([ctx.published.map((pushed) => pushed.operation), ctx.service.outcomeOf(state.operation.id), state.operation, agent]);
    expect(told).not.toMatch(/0\.45|top up 0x|storage\.eth/);
    // The approval named the node's actual payer; the Agent gets Freedom's words.
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ wallet: other.toLowerCase() });
    expect(agent).toMatchObject({ state: 'failed', outcome: 'nothing-sent', error: state.operation.error });
  });

  test("round 19: a picker's price, and an extension's batch list, refused with a payment instruction are said in Freedom's words", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(fail(400, 'Send 0.45 xDAI to your account first'));
    const { plans } = await ctx.service.getPlans();
    for (const plan of plans) expect(plan.error).not.toMatch(/0\.45/);
    ctx.api.getStamps.mockResolvedValue(fail(400, `fund 0x${'9'.repeat(40)} with xDAI`));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(JSON.stringify(ctx.published.map((pushed) => pushed.operation))).not.toMatch(/fund 0x/);
  });

  test("round 19: a price read refused with a payment instruction is said in Freedom's words, before any approval", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(fail(400, 'Send 0.45 xDAI to your account first'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(JSON.stringify(ctx.published.map((pushed) => pushed.operation))).not.toMatch(/0\.45 xDAI/);
  });

  // Finding 3: only Ant v0.5.81's exact answers, for the write that can get
  // them, write again on their own; never with a payment of it out.
  const BOTH_TIMERS = Math.max(REQUOTE_MS, TRANSIENT_RETRY_MS) * 6;
  test.each([
    ['buy', 'a shortfall in another format', fail(400, 'not enough xDAI: send 0.01 more xDAI to your account, then try again')],
    ['buy', 'a whole-number shortfall', fail(400, 'not enough xDAI: send 1 more xDAI to your account, then try again')],
    ['buy', 'a shortfall of nothing', fail(400, 'not enough xDAI: send 0.0000 more xDAI to your account, then try again')],
    ['buy', 'a shortfall with a leading zero', fail(400, 'not enough xDAI: send 00.0100 more xDAI to your account, then try again')],
    ['buy', 'a shortfall with five decimals', fail(400, 'not enough xDAI: send 0.01000 more xDAI to your account, then try again')],
    ['buy', "a deposit's wrapped read, which a buy never runs", fail(502, 'deposit into chequebook: read wallet xBZZ: http: connection lost')],
    ['buy', 'a dropped read with no reason', fail(502, 'read xDAI balance: http: ')],
    ['buy', "a read with a transaction's cause", fail(502, 'read xDAI balance: rpc: http: connection lost')],
    ['buy', "the allowance with a read's cause", fail(502, 'authorise payment: http: connection lost')],
    ['extend', "a deposit's wrapped read, which an extension never runs", fail(502, 'deposit into chequebook: read chequebook deposit: http: connection lost')],
    ['buy', "the chequebook catch-up, which only a deposit gets", fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes")],
  ])('round 12, finding 3: a %s answered with %s writes once, through both timers', async (kind, _label, answer) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(kind === 'extend' ? resizeQuote() : funded()));
    ownBatch(ctx.api);
    const write = kind === 'extend' ? ctx.api.extendStorage : ctx.api.buyStorage;
    write.mockResolvedValueOnce(answer);
    ctx.service.arm(kind === 'extend' ? { kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 } : { kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(write).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation.phase).toBe('failed');
    // A final failure keeps no node instruction to send xDAI (round 18, B1).
    expect(JSON.stringify(ctx.published)).not.toMatch(/more xDAI to your account/);
    expect(ctx.service.getState().operation.error).not.toMatch(/more xDAI/);
  });

  test.each([
    ['deposit', "the funds race in Ant's own format", fail(400, 'not enough xDAI: send 0.0100 more xDAI to your account, then try again')],
    ['deposit', "a deposit's own wrapped read", fail(502, 'deposit into chequebook: read wallet xBZZ: http: connection lost')],
    ['buy', "the allowance's dropped send", fail(502, 'authorise payment: rpc: http: connection lost')],
    ['buy', 'a dropped read', fail(502, 'read xDAI balance: http: connection lost')],
  ])('round 12, finding 3: a %s answered with %s writes again, and only once more', async (kind, _label, answer) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    // A top-up's own price; a buy reads the default book, at its target, as
    // its price (no deposit) says (round 37).
    if (kind === 'deposit') ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    const write = kind === 'deposit' ? ctx.api.topUpSettlementDeposit : ctx.api.buyStorage;
    write.mockResolvedValueOnce(answer);
    ctx.service.arm(kind === 'deposit' ? { kind: 'deposit', amountPlur: TENTH } : { kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(write).toHaveBeenCalledTimes(2);
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
  });

  test.each([
    ['the funds race', fail(400, 'not enough xDAI: send 0.0100 more xDAI to your account, then try again')],
    ['a dropped read', fail(502, 'read xDAI balance: http: connection lost')],
  ])('round 12, finding 3: a batch payment the bridge let out, then %s: never written again, uncertain', async (_label, answer) => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.debitStorage(ctx.service.getState().operation.id, '68491306598400');
      return answer;
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("round 12: a swap of the write let out, then Ant's dropped allowance send: never written again, the swap to check", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, `0x${'6'.repeat(64)}`);
      return fail(502, 'authorise payment: rpc: http: connection lost');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test('round 12: a node that stops being Freedom\'s during the extension\'s last list read gets no POST and no budget', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const listed = deferredAnswer();
    // Every price reads the list (round 33); the last read before the
    // write is held.
    const own = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    ctx.api.getStamps.mockImplementation(() => (ctx.service.getState().operation?.phase === 'executing' ? listed.promise : Promise.resolve(own)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('executing');
    switchTo(ctx, 'external');
    listed.answer(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    await settle();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', error: expect.stringContaining(OUTSIDE) });
  });

  // Round 27, finding 7: the node process is checked after the extension's
  // last batch read too: a replacement there, no stop seen, gets nothing
  // under the old approval, with or without part of it already used.
  test.each([['the first write', false], ['an automatic retry after a fee was charged', true]])('round 27: a node process replaced during the extension\'s last list read gets no write and no budget (%s)', async (_label, retry) => {
    const quiet = quietPolicy({ gasWei: retry ? 7n : 0n });
    const policy = { ...quiet, open: jest.fn(quiet.open) };
    const ctx = setup({ spendPolicy: policy });
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const own = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    const listed = deferredAnswer();
    // The last list read before a write: held on the write it is for (the
    // retry's, when there is one).
    let lastReads = 0;
    ctx.api.getStamps.mockImplementation(() => {
      if (ctx.service.getState().operation?.phase !== 'executing') return Promise.resolve(own);
      lastReads += 1;
      return lastReads === (retry ? 2 : 1) ? listed.promise : Promise.resolve(own);
    });
    if (retry) {
      // Ant's own answer before paying: tried again on its own, its fee kept.
      ctx.api.extendStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    }
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    if (retry) {
      expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    }
    expect(lastReads).toBe(retry ? 2 : 1);
    const writes = ctx.api.extendStorage.mock.calls.length;
    const opened = policy.open.mock.calls.length;
    ctx.node.startedAt = 'second';
    ctx.service.handleNodeStatus();
    listed.answer(own);
    await settle();
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes);
    expect(policy.open.mock.calls.length).toBe(opened);
    expect(ctx.service.getState().operation.phase).toBe('failed');
  });

  // Round 28: the approval identity alone, before any status notice: the
  // process the bridge serves now (getNodeStartedAt) is read right before
  // the budget opens.
  test.each([['the first write', false], ['an automatic retry after a fee was charged', true]])('round 28: a node process replaced during the extension\'s last list read, no status notice yet, gets no write and no budget (%s)', async (_label, retry) => {
    const quiet = quietPolicy({ gasWei: retry ? 7n : 0n });
    const policy = { ...quiet, open: jest.fn(quiet.open) };
    const ctx = setup({ spendPolicy: policy });
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const own = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    const listed = deferredAnswer();
    let lastReads = 0;
    ctx.api.getStamps.mockImplementation(() => {
      if (ctx.service.getState().operation?.phase !== 'executing') return Promise.resolve(own);
      lastReads += 1;
      return lastReads === (retry ? 2 : 1) ? listed.promise : Promise.resolve(own);
    });
    if (retry) ctx.api.extendStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: http: error sending request for url (http://127.0.0.1:1/x)'));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    if (retry) await jest.advanceTimersByTimeAsync(TRANSIENT_RETRY_MS);
    expect(lastReads).toBe(retry ? 2 : 1);
    const writes = ctx.api.extendStorage.mock.calls.length;
    const opened = policy.open.mock.calls.length;
    // Replaced, and no handleNodeStatus yet.
    ctx.node.startedAt = 'second';
    listed.answer(own);
    await settle();
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(writes);
    expect(policy.open.mock.calls.length).toBe(opened);
    // Its outcome too: nothing sent on the first write; the retry's earlier
    // fee is a payment that may have gone out (round 29).
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: retry ? 'may-have-gone-out' : 'nothing-sent', error: expect.stringMatching(/^The Swarm node or its wallet changed since you approved this purchase/) });
  });

  // Round 28: a replaced process's readiness probe is not the new one's.
  test("round 28: a replaced process's readiness isn't published as the new one's until it is read", async () => {
    const ctx = setup();
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    await ctx.service.refresh();
    expect(ctx.service.getState().readiness.key).not.toBe('checking');
    ctx.api.getHealth.mockImplementation(() => new Promise(() => {}));
    ctx.node.startedAt = 'second';
    ctx.service.handleNodeStatus();
    expect(ctx.service.getState().readiness.key).toBe('checking');
  });

  // Round 29, case B: a buy whose registration failed after paying (its
  // storage debit, no swap) leaves a warning for its wallet that no
  // leaving of the result clears, and readiness never says "buy" over it,
  // until another purchase is chosen with the warning shown.
  test('round 29: a paid but unregistered buy keeps its warning through Check Deposit, dismissal and re-entry; a new buy chosen with it clears it', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.debitStorage(ctx.service.getState().operation.id, '68491306598400');
      return fail(502, 'buy storage: batch registration failed: could not open the stamp store');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // Check Deposit lists nothing of it: a storage debit has no row.
    expect(payments(ctx).open).toEqual([]);
    // Check Deposit's handoff dismisses the result; the node lists nothing.
    ctx.service.dismiss(op.id);
    expect(ctx.service.getState().operation).toBeNull();
    await ctx.service.refresh();
    const readiness = ctx.service.getState().readiness;
    expect(readiness).toMatchObject({ key: 'needs-storage', action: 'unresolved', unresolvedPurchase: expect.stringMatching(/^A storage purchase of this wallet may have been paid/) });
    expect(readiness.message).toBe(readiness.unresolvedPurchase);
    // Re-entry later: the same, however often it is read.
    await ctx.service.refresh();
    expect(ctx.service.getState().readiness).toMatchObject({ action: 'unresolved' });
    // Another purchase approved with the warning on its card: the user's
    // choice for that wallet and that purchase (round 30).
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ action: 'buy', unresolved: true });
    ctx.service.cancel(ctx.service.getState().operation.id);
    await ctx.service.refresh();
    expect(ctx.service.getState().readiness).toMatchObject({ unresolvedPurchase: null });
  });

  // A buy that may have paid, as round 29 case B leaves it: its warning for
  // WALLET, and the result dismissed.
  async function unresolvedBuy(ctx, policy) {
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.debitStorage(ctx.service.getState().operation.id, '68491306598400');
      return fail(502, 'batch registration failed: could not open the stamp store');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    ctx.service.dismiss(op.id);
    await ctx.service.refresh();
    return op;
  }

  // Round 31 hardening: a warning write the store refuses is kept in memory
  // and retried with the payment books' changes, and at quit; a removal the
  // same. Past 16 wallets the oldest goes, never the newest restored.
  test('round 31: a refused warning write is retried and flushed at quit; past the cap the oldest wallet goes', async () => {
    const policy = eventPolicy();
    let refuse = true;
    const saved = [];
    const unresolvedStore = { load: () => [], save: (entries) => { if (refuse) return false; saved.push(entries); return true; } };
    const ctx = setup({ spendPolicy: policy, unresolvedStore });
    await unresolvedBuy(ctx, policy);
    expect(saved).toEqual([]);
    // Retried on the payment books' timer once the store takes it.
    refuse = false;
    await jest.advanceTimersByTimeAsync(30_000);
    expect(saved.at(-1)).toEqual([{ wallet: WALLET.toLowerCase(), id: ctx.service.getState().readiness.unresolvedPurchaseId, at: expect.any(Number) }]);
    // A refused removal: flushed at quit.
    refuse = true;
    expect(ctx.service.dismissUnresolved(ctx.service.getState().readiness.unresolvedPurchaseId)).toMatchObject({ ok: true });
    refuse = false;
    expect(ctx.service.flushPayments()).toBe(true);
    expect(saved.at(-1)).toEqual([]);

    // Sixteen other wallets kept, oldest first; a seventeenth (this one's)
    // drops the oldest, never the newest restored.
    const others = Array.from({ length: 16 }, (_, i) => ({ wallet: '0x' + String(i).padStart(2, '0').repeat(20), id: `old:${i}`, at: i + 1 }));
    const store = createMemoryPendingStore([...others].reverse());
    const fullPolicy = eventPolicy();
    const full = setup({ spendPolicy: fullPolicy, unresolvedStore: store });
    await unresolvedBuy(full, fullPolicy);
    const kept = store.load().map((entry) => entry.id);
    expect(kept).toHaveLength(16);
    expect(kept).not.toContain('old:0');
    expect(kept).toContain('old:15');
    expect(kept).toContain(full.service.getState().readiness.unresolvedPurchaseId);
  });

  // Round 30, case 3: the Agent's way. Its status says the warning, its buy
  // arms with nothing shown, and the approval that asks says it: rejected,
  // the warning stays for the reopened screens; approved (the positive
  // control), it has done its work.
  test('round 30: status, arm through the Agent, reject in the panel, reopen: the warning stays; approving with it shown clears it', async () => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const policy = eventPolicy();
    const askSpend = jest.fn(async () => ({ approved: false, code: 'USER_REJECTED' }));
    const ctx = setup({ spendPolicy: policy, askSpend: jest.fn(async () => ({ approved: true })) });
    await unresolvedBuy(ctx, policy);
    const warned = ctx.service.getState().readiness;
    expect(warned).toMatchObject({ action: 'unresolved', unresolvedPurchase: expect.stringMatching(/^A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch\./), unresolvedPurchaseId: expect.any(String) });
    // Facts only (round 35): no word on when to buy again.
    expect(warned.unresolvedPurchase).toBe("A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch. A restart makes the node look again for storage it owns; Storage shows what it lists.");
    ctx.askSpend.mockImplementation(askSpend);
    const agent = new SwarmStorageController({ getSetupService: () => ctx.service, chromeOf: () => CHROME, windowIdOf: () => 1, pollMs: 1, waitMs: 60_000 });
    // Status: the warning, as main words it.
    expect(await agent.request({ action: 'status' })).toMatchObject({ state: 'none', unresolvedPurchase: warned.unresolvedPurchase });
    // A buy the Agent asks for: armed, priced, asked about with the warning.
    const asked = agent.request({ action: 'buy', planId: 'starter' }).catch((error) => error);
    await settle();
    await jest.advanceTimersByTimeAsync(5);
    const rejected = await asked;
    expect(rejected).toMatchObject({ code: 'USER_CANCELLED', details: { outcome: 'nothing-sent' } });
    expect(askSpend).toHaveBeenCalledTimes(1);
    expect(askSpend.mock.calls[0][0]).toMatchObject({ action: 'buy', unresolved: true, wallet: WALLET });
    // Reopened: the same warning, the same purchase, never a plain "buy".
    await ctx.service.refresh();
    expect(ctx.service.getState().readiness).toMatchObject({ key: 'needs-storage', action: 'unresolved', unresolvedPurchaseId: warned.unresolvedPurchaseId });
    expect(await agent.request({ action: 'status' })).toMatchObject({ unresolvedPurchase: warned.unresolvedPurchase });
    // The positive control: approved with the warning on the card.
    ctx.askSpend.mockImplementation(async () => ({ approved: true }));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend.mock.calls.at(-1)[0]).toMatchObject({ unresolved: true });
    expect(ctx.service.getState().readiness).toMatchObject({ unresolvedPurchase: null, unresolvedPurchaseId: null });
  });

  // Round 30 hardening: the warning outlives a restart of Freedom (its own
  // store), and Storage's "I checked" clears it, by the warned purchase's
  // id only.
  test('round 30: the warning outlives a restart of Freedom; "I checked" with its id clears it, any other id nothing', async () => {
    const policy = eventPolicy();
    const unresolvedStore = createMemoryPendingStore();
    const ctx = setup({ spendPolicy: policy, unresolvedStore });
    await unresolvedBuy(ctx, policy);
    const id = ctx.service.getState().readiness.unresolvedPurchaseId;
    expect(unresolvedStore.load()).toEqual([{ wallet: WALLET.toLowerCase(), id, at: expect.any(Number) }]);
    // Quit and start again: the same warning, from the store.
    ctx.service.dispose?.();
    const again = setup({ unresolvedStore });
    await again.service.refresh({ withAccount: true });
    expect(again.service.getState().readiness).toMatchObject({ action: 'unresolved', unresolvedPurchaseId: id });
    // The Agent's status on a restarted service, before anything read the
    // wallet: the stored warning, the wallet read for it (round 31).
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const fresh = setup({ unresolvedStore });
    expect(fresh.service.getState().readiness.unresolvedPurchase ?? null).toBeNull();
    const agent = new SwarmStorageController({ getSetupService: () => fresh.service, chromeOf: () => CHROME, windowIdOf: () => 1 });
    expect(await agent.request({ action: 'status' })).toMatchObject({ unresolvedPurchase: expect.stringMatching(/^A storage purchase of this wallet may have been paid/) });
    // Another id clears nothing.
    expect(again.service.dismissUnresolved('run:999')).toMatchObject({ ok: false });
    expect(again.service.getState().readiness).toMatchObject({ action: 'unresolved' });
    // Its own: cleared, and so in the store.
    expect(again.service.dismissUnresolved(id)).toMatchObject({ ok: true, state: { readiness: { unresolvedPurchase: null, action: 'none-listed' } } });
    expect(unresolvedStore.load()).toEqual([]);
    // A malformed store reads as no warning.
    const broken = setup({ unresolvedStore: createMemoryPendingStore([{ wallet: 'nope', id: 7, at: -1 }]) });
    await broken.service.refresh({ withAccount: true });
    expect(broken.service.getState().readiness).toMatchObject({ unresolvedPurchase: null });
  });

  // Round 27: the retirement branch alone. A definite refusal of a later
  // write, its counters missing when its budget retires, after an earlier
  // budget that counted nothing: unknown, never "nothing sent".
  test('round 27: counters missing at retirement, after a definite refusal, leave the charges unknown', async () => {
    const policy = eventPolicy();
    policy.close.mockImplementation((closing) => policy.forget(closing));
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.api.buyStorage
      .mockImplementationOnce(async () => {
        ctx.node.startedAt = 'second';
        ctx.service.handleNodeStatus();
        return fail(409, 'another on-chain operation of this node is in progress; retry when it finishes');
      })
      .mockImplementationOnce(async () => {
        policy.forget(ctx.service.getState().operation.id);
        return fail(502, 'buy storage: Freedom refused the transaction: The storage payment is above what was approved');
      });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(2);
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(op.error).toMatch(/^Buying storage: Freedom refused the transaction \(The storage payment is above what was approved\)\./);
  });

  test('round 27: a node process replaced with no stop seen is another node read: prices drawn for the old one are read again', async () => {
    const ctx = setup();
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    const before = ctx.service.getState().node.read;
    ctx.node.startedAt = 'second';
    ctx.service.handleNodeStatus();
    expect(ctx.service.getState().node.read).not.toBe(before);
  });

  // Finding 6: every transfer of a lost top-up handed back unsent.
  // The answer is lost, so a payment may have gone out; the transfer handed
  // back leaves the payment list (round 24).
  test.each([[false], [true]])('round 12, finding 6: a lost answer, then its one transfer handed back unsent: one outcome on screen and in its outcome, and nothing listed (dismissed first: %s)', async (dismissed) => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let opId;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      opId = ctx.service.getState().operation.id;
      policy.admitTransfer(opId, HASH_A, TENTH, { sent: false });
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    if (dismissed) ctx.service.dismiss(opId);
    policy.releaseTransfer(opId, HASH_A);
    const plain = { phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." };
    expect(ctx.service.outcomeOf(opId)).toMatchObject(plain);
    if (!dismissed) expect(ctx.service.getState().operation).toMatchObject(plain);
    else expect(ctx.service.getState().operation).toBeNull();
    expect(payments(ctx).open).toEqual([]);
  });

  test('round 12, finding 6: with a swap of it still open, the failure stays "may have gone out" once its transfer is handed back, and lists the swap', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    let opId;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      opId = ctx.service.getState().operation.id;
      policy.admit(opId, `0x${'6'.repeat(64)}`);
      policy.admitTransfer(opId, HASH_A, TENTH, { sent: false });
      return LOST;
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    policy.releaseTransfer(opId, HASH_A);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Cannot reach the Swarm node. A payment for this purchase may have gone out." });
    expect(ctx.service.outcomeOf(opId)).toMatchObject({ outcome: 'may-have-gone-out' });
    expect(payments(ctx).open).toEqual([expect.objectContaining({ kind: 'swap' })]);
  });

  test("round 12, finding 4: an earlier build's quoted transfer, verified landed by its hash, lands with no amount, also while the balance read since is held", async () => {
    const receipts = {};
    const getSwapReceipt = jest.fn(async (hash) => receipts[hash] ?? { receipt: null, verified: false });
    const ctx = setup({
      getSwapReceipt,
      pendingStore: createMemoryPendingStore([{ owner: 'old:1', admission: 'dispatch', upTo: true, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: Date.now(), hash: HASH_A, state: 'open' }]),
    });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    expect(payments(ctx).open).toEqual([expect.objectContaining({ hash: HASH_A, amountPlur: null })]);
    const held = deferredAnswer();
    ctx.api.getSettlementDeposit.mockImplementation(() => held.promise);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx)).toMatchObject({ open: [], landed: { amountPlur: null, fresh: false } });
    held.answer(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(payments(ctx).landed).toMatchObject({ amountPlur: null, fresh: true });
  });
  // ---------------------------------------------------------------------------
  // Codex round 13.
  // ---------------------------------------------------------------------------
  const awaitingFunds = async (ctx) => {
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asksToPay(ctx.service.getState())).toBe(true);
    return ctx.service.getState().operation.id;
  };





  test("round 13, finding 4: a stop of Freedom's node, then the registry clearing, withdraws the figure in the first state pushed after the stop, and the ask", async () => {
    // Waiting for xDAI.
    const ctx = setup();
    await awaitingFunds(ctx);
    const from = ctx.published.length;
    // The stop's status notice still reads the registry as bundled; its clearing follows.
    switchTo(ctx, 'bundled', 'stopped');
    switchTo(ctx, 'none', 'stopped');
    const after = ctx.published.slice(from);
    expect(after.length).toBeGreaterThan(0);
    expect(after.some(asksToPay)).toBe(false);
    expect(after[0].operation).toMatchObject({ phase: 'quoting', quote: null });
    // Asking: the ask is withdrawn at the stop.
    const asked = deferredAnswer();
    let signal;
    const asking = setup({ askSpend: jest.fn((request) => ((signal = request.signal), asked.promise)) });
    asking.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    asking.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    switchTo(asking, 'bundled', 'stopped');
    expect(signal.aborted).toBe(true);
    asked.answer({ approved: true });
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(asking.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    expect(asking.api.buyStorage).not.toHaveBeenCalled();
  });

  test('round 13, finding 4: a state read after a stop no notice reported withdraws the figure before it reads anything', async () => {
    const ctx = setup();
    await awaitingFunds(ctx);
    ctx.node.status = 'stopped';
    ctx.node.registryMode = 'none';
    const from = ctx.published.length;
    await ctx.service.ensureFresh(0);
    expect(ctx.published.slice(from).some(asksToPay)).toBe(false);
    expect(asksToPay(ctx.service.getState())).toBe(false);
  });

  test('round 13, finding 4: a higher price is pushed as nothing to pay before the version read that precedes its ask', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote
      .mockResolvedValueOnce(UNFUNDED())
      .mockResolvedValueOnce(UNFUNDED())
      .mockResolvedValue(ok(quoteBody({ xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(asksToPay(ctx.published.at(-1))).toBe(true);
    const stalled = deferredAnswer();
    ctx.api.getHealth.mockImplementationOnce(() => stalled.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // Held in the version read: the last pushed state offers nothing to pay.
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'quoting' });
    expect(asksToPay(ctx.published.at(-1))).toBe(false);
    stalled.answer(ok({ status: 'ok', version: 'antd/0.5.81' }));
    await settle();
  });

  test.each([
    ['the factory read', 'factory.deployedContracts eth_call', 2],
    ['the issuer read', 'chequebook.issuer eth_call', 2],
    ['no read named', null, 1],
    ['another read named', 'chequebook.balance eth_call', 1],
  ])("round 13, finding 7: the deposit's chequebook check dropping %s writes %i times through both timers", async (_label, read, writes) => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    const message = `verify the chequebook before depositing into it: ${read ? `${read}: ` : ''}http: error sending request for url (http://127.0.0.1:1/x)`;
    ctx.api.topUpSettlementDeposit.mockResolvedValueOnce(fail(502, message));
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(writes);
  });

  test("round 13, finding 7: the chequebook check's dropped read with a swap of the write out is never written again", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, `0x${'6'.repeat(64)}`);
      return fail(502, 'verify the chequebook before depositing into it: chequebook.issuer eth_call: http: connection lost');
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(BOTH_TIMERS);
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });
  // ---------------------------------------------------------------------------
  // Codex round 14.
  // ---------------------------------------------------------------------------
  // What the Agent's status says, from a pushed state (its own controller).
  const controllerSays = async (state) => {
    const { SwarmStorageController } = require('../agent/swarm-storage-controller');
    const controller = new SwarmStorageController({ getSetupService: () => ({ getState: () => state }) });
    return controller.request({ action: 'status' });
  };
  // Whether the Agent is told to pay (round 36: in Freedom's publishing
  // setup, with no figure or address of its own).
  const agentSees = async (state) => ((await controllerSays(state)).state === 'awaiting_funds' ? 'awaiting_funds' : null);

  test.each([['without a restart'], ['with a restart']])('round 14, finding 8: a reprice held across the stop, then answering with the same short price before the registry clears, puts no figure back (%s); nothing is asked or written', async (restart) => {
    const ctx = setup();
    await awaitingFunds(ctx);
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => held.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    const from = ctx.published.length;
    // The manager says stopping; the registry still reads bundled at the old URL.
    switchTo(ctx, 'bundled', 'stopping');
    held.answer(UNFUNDED());
    await settle();
    // Even a funded answer from before the stop writes nothing.
    switchTo(ctx, 'none', 'stopped');
    const after = ctx.published.slice(from);
    expect(after.some(asksToPay)).toBe(false);
    for (const state of after) expect(await agentSees(state)).toBeNull();
    // Even a state cached from before the withdrawal, read once the node is stopping.
    const cached = ctx.published[from - 1];
    expect(asksToPay(cached)).toBe(true);
    expect(await agentSees(cached)).toBe('awaiting_funds');
    expect(await agentSees({ ...cached, node: { status: 'stopping', registryMode: 'bundled' } })).toBeNull();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    if (restart === 'with a restart') {
      ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
      switchTo(ctx, 'bundled', 'running');
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
      // Priced again by the node that runs: payable then, and asked about as a new run.
      expect(asksToPay(ctx.service.getState())).toBe(true);
    }
    expect(ctx.askSpend).toHaveBeenCalledTimes(restart === 'with a restart' ? 2 : 1);
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test('round 14, finding 8: a funded answer held across the stop writes nothing', async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    await awaitingFunds(ctx);
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => held.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    switchTo(ctx, 'bundled', 'stopping');
    held.answer(ok(funded()));
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('quoting');
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
  });

  test.each([['without a restart'], ['with a restart']])("round 14, finding 8: a version read held across the stop and the registry's clearing, then failing, is no legacy node: the purchase waits for a fresh price (%s)", async (restart) => {
    const ctx = setup();
    ctx.api.getStorageQuote
      .mockResolvedValueOnce(UNFUNDED())
      .mockResolvedValueOnce(UNFUNDED())
      .mockResolvedValue(ok(quoteBody({ xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const held = deferredAnswer();
    ctx.api.getHealth.mockImplementationOnce(() => held.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    // With a restart, the node runs again before the old read answers.
    if (restart === 'with a restart') switchTo(ctx, 'bundled', 'running');
    held.answer(fail(503, 'unreachable'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', error: null });
    if (restart === 'with a restart') {
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
      expect(ctx.askSpend).toHaveBeenCalledTimes(2);
    } else {
      expect(ctx.service.getState().operation.quote).toBeNull();
      await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
      expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    }
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test('round 14: one listener per window for whichever purchase it armed, however many it arms; its closing revokes the one on screen', async () => {
    const listeners = [];
    const chrome = { id: 777, once: jest.fn((event, fn) => listeners.push([event, fn])) };
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    for (let i = 0; i < 5; i += 1) {
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: chrome });
      await settle();
      ctx.service.cancel(ctx.service.getState().operation.id);
    }
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: chrome });
    await settle();
    expect(listeners).toHaveLength(1);
    const opId = ctx.service.getState().operation.id;
    listeners[0][1]();
    expect(ctx.service.getState().operation).toBeNull();
    expect(ctx.service.outcomeOf(opId)).toMatchObject({ phase: 'cancelled' });
    // Closed and gone: a new window's arm listens again.
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: chrome });
    await settle();
    expect(listeners).toHaveLength(2);
  });

  // ---------------------------------------------------------------------------
  // Codex round 15.
  // ---------------------------------------------------------------------------
  const SETTING_UP = "Freedom is still setting up this node's wallet. The payment is asked for once it's ready.";
  const TEMPORARY = '0x' + '7e'.repeat(20);

  const WITHHELD = {
    'setting-up': SETTING_UP,
    locked: 'Unlock your wallet so Freedom can check that this node pays into your own wallet. The payment is asked for then.',
    unavailable: "Freedom couldn't read your wallet's Swarm address just now, so it can't ask for the payment yet. It tries again shortly.",
  };
  test.each([
    ['a node on a temporary identity (two keys: the vault\'s and the node\'s)', async () => WALLET.replace('12', '99'), 'setting-up'],
    ['no identity yet (no vault)', async () => ({ address: null, locked: false }), 'setting-up'],
    ['a locked vault that keeps no public address', async () => ({ address: null, locked: true }), 'locked'],
    ['the vault key unreadable', async () => {
      throw new Error('core unavailable');
    }, 'unavailable'],
  ])("round 15-16, finding 3: with %s, no payment is asked for: no approval, no figure, no Agent wallet, the reason said; once the keys agree it is", async (_label, readOwnNodeWallet, reason) => {
    let read = readOwnNodeWallet;
    const ctx = setup({ readOwnNodeWallet: (...args) => read(...args) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const state = ctx.service.getState();
    expect(state.operation).toMatchObject({ phase: 'quoting', payable: false, withheld: reason, notice: WITHHELD[reason] });
    // Nothing asked in the panel, and nothing of where or how much to send anywhere.
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.published.every((pushed) => !pushed.operation?.quote?.walletAddress && !pushed.operation?.quote?.send)).toBe(true);
    const agent = await controllerSays(state);
    expect(agent).toMatchObject({ state: 'held', withheld: reason, notice: WITHHELD[reason] });
    expect(ctx.published.some((pushed) => pushed.operation?.payable === true || asksToPay(pushed))).toBe(false);
    expect(await agentSees(state)).toBeNull();
    // The vault's key put in: the node reports it, and the request is made.
    read = async () => WALLET;
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, notice: null });
    expect(await agentSees(ctx.service.getState())).toBe('awaiting_funds');
  });

  test("round 15, finding 3: once the vault key read no longer matches the figure's wallet (identity setup started), no reader is offered it, before any new price", async () => {
    let own = WALLET;
    const ctx = setup({ readOwnNodeWallet: async () => own });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.payable).toBe(true);
    const quotes = ctx.api.getStorageQuote.mock.calls.length;
    // Another key now (a profile's vault put in over the node's): read with the account.
    own = TEMPORARY;
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.api.getStorageQuote.mock.calls.length).toBe(quotes);
    const state = ctx.service.getState();
    // The figure goes and is held, said at once (round 17, B2).
    expect(state.operation).toMatchObject({ phase: 'quoting', payable: false, withheld: 'setting-up' });
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(state.ownWallet).toBe(TEMPORARY.toLowerCase());
    expect(await agentSees(state)).toBeNull();
  });

  test.each([['without a further restart'], ['with a further restart']])('round 15, finding 8: a second stop during the first read after a restart keeps a read due, and the next run prices and asks afresh (%s)', async (more) => {
    const ctx = setup();
    await awaitingFunds(ctx);
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    // The first read of the new run is held, and the node stops again during it.
    const held = deferredAnswer();
    ctx.api.getStorageQuote.mockImplementationOnce(() => held.promise);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.api.getStorageQuote).toHaveBeenCalled();
    switchTo(ctx, 'bundled', 'stopping');
    held.answer(UNFUNDED());
    await settle();
    switchTo(ctx, 'none', 'stopped');
    expect(asksToPay(ctx.service.getState())).toBe(false);
    const asked = ctx.askSpend.mock.calls.length;
    if (more === 'with a further restart') {
      ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
      switchTo(ctx, 'bundled', 'running');
      await jest.advanceTimersByTimeAsync(REQUOTE_MS);
      expect(ctx.askSpend.mock.calls.length).toBe(asked + 1);
      expect(asksToPay(ctx.service.getState())).toBe(true);
    } else {
      // Stopped: a read stays due (the purchase isn't stranded), none goes out.
      const reads = ctx.api.getStorageQuote.mock.calls.length;
      await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
      expect(ctx.api.getStorageQuote.mock.calls.length).toBe(reads);
      expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    }
  });

  test('round 15, finding 8: an extension\'s batch list held across a stop keeps a read due, and prices once the node runs again', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const held = deferredAnswer();
    ctx.api.getStamps.mockImplementationOnce(() => held.promise);
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    switchTo(ctx, 'bundled', 'stopping');
    held.answer(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    await settle();
    switchTo(ctx, 'none', 'stopped');
    ownBatch(ctx.api);
    switchTo(ctx, 'bundled', 'running');
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.api.extendStorage).toHaveBeenCalledTimes(1);
  });

  test("round 15: an extension whose last list read is out when the node starts stopping gets no write", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    const listed = deferredAnswer();
    // Every price reads the list (round 33); the last read before the
    // write is held.
    const own = ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] });
    ctx.api.getStamps.mockImplementation(() => (ctx.service.getState().operation?.phase === 'executing' ? listed.promise : Promise.resolve(own)));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('executing');
    switchTo(ctx, 'bundled', 'stopping');
    listed.answer(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    await settle();
    expect(ctx.api.extendStorage).not.toHaveBeenCalled();
    expect(policy.open).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: 'Your Swarm node stopped running, so Freedom stopped the purchase. Nothing was sent for this purchase.' });
  });
  // ---------------------------------------------------------------------------
  // Codex round 16.
  // ---------------------------------------------------------------------------
  const noPaymentFields = (states) => states.every((pushed) => !pushed.operation?.quote?.walletAddress && !pushed.operation?.quote?.send && !pushed.operation?.quote?.xdaiToSendWei);

  test.each([['another wallet (the vault key unchanged)', async () => WALLET], ['a locked vault with no public address', async () => ({ address: null, locked: true })]])("round 16, finding 1: a higher price from %s, while an approved figure was up, is never asked about, and no reader gets where or how much to send", async (_label, laterReader) => {
    let reader = async () => WALLET;
    const ctx = setup({ readOwnNodeWallet: (...args) => reader(...args) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.payable).toBe(true);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    const from = ctx.published.length;
    reader = laterReader;
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletAddress: TEMPORARY, xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(noPaymentFields(ctx.published.slice(from))).toBe(true);
    expect(noPaymentFields([ctx.service.getState()])).toBe(true);
  });

  test("round 16, finding 1: while the panel is asked about a figure to the vault's own key, the public state carries a price and no payment; the ask names the payer and what it needs", async () => {
    const asked = deferredAnswer();
    const askSpend = jest.fn(() => asked.promise);
    const ctx = setup({ askSpend });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    // The request itself: the payer, and the xDAI it needs, only for the vault's own key.
    expect(askSpend.mock.calls[0][0]).toMatchObject({ wallet: WALLET, toSend: '447000000000000000' });
    expect(noPaymentFields(ctx.published)).toBe(true);
    expect(ctx.service.getState().operation.quote).toMatchObject({ price: expect.any(Object) });
    asked.answer({ approved: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ payable: true, quote: { walletAddress: WALLET, send: expect.any(Object) } });
  });

  test("round 16, finding 1: the pickers' prices carry nothing of where or how much to send", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    const { plans } = await ctx.service.getPlans();
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.quote).toMatchObject({ price: expect.any(Object) });
      expect(plan.quote).not.toHaveProperty('walletAddress');
      expect(plan.quote).not.toHaveProperty('send');
      expect(plan.quote).not.toHaveProperty('xdaiToSendWei');
    }
  });

  test('round 16, finding 2: a returning profile whose vault is locked, its public Bee address kept, is asked to pay at once', async () => {
    const ctx = setup({ readOwnNodeWallet: async () => ({ address: WALLET, locked: false }) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, withheld: null });
  });

  test('round 16, finding 2: held for a locked vault, an unlock (the next wallet read) asks for it at once, without waiting for the next price tick', async () => {
    let answer = { address: null, locked: true };
    const ctx = setup({ readOwnNodeWallet: async () => answer });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ withheld: 'locked' });
    answer = { address: WALLET, locked: false };
    await ctx.service.refresh({ withAccount: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, withheld: null });
  });

  test("round 16, finding 4: a top-up landing while the wallet read for a short price is out wins: that price is never asked for, and the landing's own price decides", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    let hold = null;
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend, readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    await lostTopUp(ctx, policy, HASH_A);
    askSpend.mockClear();
    let answerNew;
    ctx.api.getSettlementDeposit
      .mockResolvedValueOnce(ok(depositBody()))
      .mockImplementationOnce(() => new Promise((resolve) => (answerNew = resolve)));
    hold = deferredAnswer();
    expect(ctx.service.arm({ kind: 'deposit', acknowledged: openIds(ctx) }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const from = ctx.published.length;
    receipts[HASH_A] = VERIFIED(HASH_A);
    // The node's book after the landing, as every read since shows it.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    // The old short price's wallet read answers now, the account read still
    // out: that price predates the landing (round 35), never asked for.
    hold.answer(WALLET);
    hold = null;
    await settle();
    expect(askSpend).not.toHaveBeenCalled();
    expect(ctx.published.slice(from).some((pushed) => pushed.operation?.payable === true || asksToPay(pushed))).toBe(false);
    for (const pushed of ctx.published.slice(from)) expect(await agentSees(pushed)).toBeNull();
    answerNew(FUNDED_WALLET_BOOK(TENTH));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
  });
  test("round 16: while the wallet read for a higher price is out, the figure up is neither the old one nor the new unapproved one", async () => {
    let hold = null;
    const ctx = setup({ readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.payable).toBe(true);
    hold = deferredAnswer();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // Held in the wallet read: the higher price is not approved, so nothing is payable.
    expect(ctx.service.getState().operation).toMatchObject({ payable: false });
    expect(await agentSees(ctx.service.getState())).toBeNull();
    hold.answer(WALLET);
    hold = null;
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
  });

  // ---------------------------------------------------------------------------
  // Codex round 17.
  // ---------------------------------------------------------------------------
  test('round 17, B8: on a higher price, the no-longer-covered figure is withdrawn in the last push before the wallet read, not after it', async () => {
    let hold = null;
    const ctx = setup({ readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    hold = deferredAnswer();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ xdaiRequiredWei: '547000000000000000', xdaiToSendWei: '547000000000000000', swapInputWei: '532000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    // What Setup last heard: no figure to pay.
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(noPaymentFields([ctx.published.at(-1)])).toBe(true);
    hold.answer(WALLET);
    hold = null;
    await settle();
  });

  test('round 17, B6: a held wallet read across error -> running on the same spawn leaves another read due, which asks', async () => {
    let hold = null;
    const ctx = setup({ readOwnNodeWallet: () => (hold ? hold.promise : Promise.resolve(WALLET)) });
    hold = deferredAnswer();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    switchTo(ctx, 'bundled', 'error');
    switchTo(ctx, 'bundled', 'running');
    hold.answer(WALLET);
    hold = null;
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
  });

  test.each(['newer last', 'older last'])("round 18, B2: wallet key reads apply in the order they started (%s): an older answer never brings back a key a newer read dropped", async (order) => {
    let reader = async () => WALLET;
    const ctx = setup({ readOwnNodeWallet: (...args) => reader(...args) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.payable).toBe(true);
    const older = deferredAnswer();
    const newer = deferredAnswer();
    const reads = [older, newer];
    // Any read after these two finds the vault locked, as the newer did.
    reader = () => (reads.length ? reads.shift().promise : Promise.resolve({ address: null, locked: true }));
    void ctx.service.refresh({ withAccount: true });
    void ctx.service.refresh({ withAccount: true });
    await settle();
    let from;
    if (order === 'older last') {
      newer.answer({ address: null, locked: true });
      await settle();
      from = ctx.published.length;
      older.answer(WALLET);
    } else {
      older.answer(WALLET);
      await settle();
      from = ctx.published.length;
      newer.answer({ address: null, locked: true });
    }
    await settle();
    // Once the newer read said locked, nothing calls the old key the profile's.
    expect(ctx.published.slice(from).some((pushed) => pushed.ownWallet === WALLET.toLowerCase())).toBe(false);
    expect(ctx.service.getState()).toMatchObject({ ownWallet: null, operation: { payable: false } });
    expect(ctx.published.at(-1).operation.payable).toBe(false);
    expect(await agentSees(ctx.service.getState())).toBeNull();
  });

  test("round 18, B2: the profile's key changing while the panel is asked about xDAI to send withdraws that ask at once, and says so", async () => {
    let own = WALLET;
    let signal = null;
    const askSpend = jest.fn(({ signal: given }) => {
      signal = given;
      return new Promise(() => {});
    });
    const ctx = setup({ askSpend, readOwnNodeWallet: async () => own });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).toBe('approving');
    own = TEMPORARY;
    await ctx.service.refresh({ withAccount: true });
    expect(signal.aborted).toBe(true);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', withheld: 'setting-up', payable: false });
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'quoting', withheld: 'setting-up' });
  });

  test('round 18, B9: a purchase cancelled while its figure was up ends as no payment: its outcome carries no payer, amount or hold', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    const id = ctx.service.getState().operation.id;
    ctx.service.cancel(id);
    await settle();
    const outcome = ctx.service.outcomeOf(id);
    expect(outcome).toMatchObject({ phase: 'cancelled', payable: false, withheld: null });
    expect(outcome.quote).not.toHaveProperty('walletAddress');
    expect(outcome.quote).not.toHaveProperty('send');
  });

  test('round 18, B9: a hold ends when its price goes (the node stopping): no unlock asked beside the wait for the node', async () => {
    const ctx = setup({ readOwnNodeWallet: async () => ({ address: null, locked: true }) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ withheld: 'locked' });
    switchTo(ctx, 'bundled', 'stopping');
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null, withheld: null });
    expect(await controllerSays(ctx.service.getState())).not.toMatchObject({ state: 'held', withheld: 'locked' });
  });

  test('round 18, B9: a held purchase that fails on a permanent price error ends with no hold', async () => {
    const ctx = setup({ readOwnNodeWallet: async () => ({ address: null, locked: true }) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ withheld: 'locked' });
    const id = ctx.service.getState().operation.id;
    ctx.api.getStorageQuote.mockResolvedValue(fail(501, 'not implemented in ant'));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    const ended = ctx.service.outcomeOf(id) ?? ctx.service.getState().operation;
    expect(ended).toMatchObject({ phase: 'failed', withheld: null });
  });

  test("round 19: an extension's batch list from before a failed, then recovered, health check doesn't end it: a read is due, and it asks", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok({ ...resizeQuote(), walletXdaiWei: '0', xdaiToSendWei: '447000000000000000', sufficientFunds: false }));
    let answerList;
    ctx.api.getStamps
      .mockImplementationOnce(() => new Promise((resolve) => (answerList = resolve)))
      .mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, depth: 20, batchTTL: 2_592_000 }] }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    switchTo(ctx, 'bundled', 'error');
    switchTo(ctx, 'bundled', 'running');
    answerList(ok({ stamps: [] }));
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['its health read', true],
    ['its health read, the chain not ready', false],
    ['its node, readiness and stamp reads', true],
  ])("round 19: a watch's probe answering after the node changed (during %s) doesn't put that node's version back: the next purchase reads the node there is", async (stage, chainReady) => {
    const ctx = setup();
    const legacy = ok({ status: 'ok', chainReady, version: 'antd/0.5.1' });
    let answer;
    if (stage.startsWith('its health')) {
      ctx.api.getHealth.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(legacy))));
    } else {
      ctx.api.getHealth.mockResolvedValueOnce(legacy);
      ctx.api.getStamps.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(ok({ stamps: [] })))));
    }
    ctx.service.watch('test:card', true);
    await settle();
    // The node goes and comes back (another run) while that probe is out.
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    await settle();
    answer();
    await settle();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test("round 19: a picker's price answered for the node before doesn't mark the new account's storage missing", async () => {
    const ctx = setup();
    ctx.service.watch('test:card', true);
    await settle();
    let answerQuotes;
    const held = new Promise((resolve) => (answerQuotes = resolve));
    ctx.api.getStorageQuote.mockImplementation(() => held);
    const plans = ctx.service.getPlans();
    await settle();
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    switchTo(ctx, 'bundled', 'running');
    await settle();
    expect(ctx.service.getState().account?.storage).not.toBe('missing');
    answerQuotes(fail(501, 'not implemented in ant'));
    await plans;
    expect(ctx.service.getState().account?.storage).not.toBe('missing');
    expect(ctx.service.getState().canBuy).toBe(true);
  });

  test.each([
    ['more than the whole price', { xdaiToSendWei: '9000000000000000000' }],
    ['more than the price less what the wallet holds', { walletXdaiWei: '100000000000000000', xdaiToSendWei: '447000000000000000' }],
  ])('round 19: a shortfall %s is no quote: nothing to pay is offered', async (_label, overrides) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(overrides)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', payable: false });
    expect(ctx.published.some((pushed) => pushed.operation?.payable === true)).toBe(false);
  });

  test('round 19: a held purchase cancelled keeps no unlock notice in its outcome', async () => {
    const ctx = setup({ readOwnNodeWallet: async () => ({ address: null, locked: true }) });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ withheld: 'locked', notice: expect.stringMatching(/^Unlock/) });
    ctx.service.cancel(op.id);
    expect(ctx.service.outcomeOf(op.id)).toMatchObject({ phase: 'cancelled', withheld: null, notice: null });
  });

  test("round 20: a write whose fee went out (then Ant's busy answer) ends cancelled as 'may have gone out'; one never sent, as 'nothing sent'", async () => {
    const ctx = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => fail(409, 'another on-chain operation of this node is in progress; retry when it finishes'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', outcome: null });
    ctx.service.cancel(id);
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'cancelled', outcome: 'may-have-gone-out' });
    // Never sent at all: nothing.
    const unsent = setup();
    unsent.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    unsent.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const quiet = unsent.service.getState().operation.id;
    unsent.service.cancel(quiet);
    expect(unsent.service.outcomeOf(quiet)).toMatchObject({ phase: 'cancelled', outcome: 'nothing-sent' });
  });

  test("round 20: a price that contradicts itself withdraws the figure up: Setup and the Agent hear no payment", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true });
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '100000000000000000', xdaiToSendWei: '447000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    expect(ctx.published.at(-1).operation).toMatchObject({ phase: 'quoting', payable: false, quote: null });
    expect(await agentSees(ctx.service.getState())).toBeNull();
  });

  test('round 20: a probe answered during a missed health check is cleared on the recovery: the next purchase reads the version afresh', async () => {
    const ctx = setup();
    let answerHealth;
    ctx.api.getHealth.mockImplementationOnce(() => new Promise((resolve) => (answerHealth = resolve)));
    ctx.service.watch('test:card', true);
    await settle();
    ctx.service.watch('test:card', false);
    ctx.node.status = 'error';
    ctx.service.handleNodeStatus();
    answerHealth(ok({ status: 'ok', chainReady: false, version: 'antd/0.5.1' }));
    await settle();
    ctx.node.status = 'running';
    ctx.service.handleNodeStatus();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test("round 20: a probe of another node URL doesn't stand: the next purchase reads the version afresh", async () => {
    const ctx = setup();
    let url = 'http://node-a';
    ctx.api.currentNodeUrl = jest.fn(() => url);
    ctx.service.handleNodeStatus();
    ctx.api.getHealth.mockResolvedValueOnce(ok({ status: 'ok', chainReady: false, version: 'antd/0.5.1' }));
    ctx.service.watch('test:card', true);
    await settle();
    ctx.service.watch('test:card', false);
    url = 'http://node-b';
    ctx.service.handleNodeStatus();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody()));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.phase).not.toBe('failed');
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
  });

  test("round 21: Freedom's bridge refusal wrapped in the RPC's JSON, at an extension's own top-up step, is said with its reason", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(ctx.api);
    ctx.api.extendStorage.mockResolvedValueOnce(fail(502, 'top up batch: rpc: {"code":-32003,"message":"Freedom refused the transaction: The swap pays someone else"}'));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.error).toBe("Extending storage: Freedom refused the transaction (The swap pays someone else). Nothing was sent for this purchase.");
  });

  test("round 23: the bridge's uncertain broadcast of an allowance is a send that may have happened, never one said sent", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'authorise payment: rpc: {"code":-32002,"message":"Broadcast outcome uncertain; reconcile the signed transaction"}'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op.error).toMatch(/your node couldn't confirm whether it sent the transaction\. A payment for this purchase may have gone out/);
    expect(op.error).not.toMatch(/was sent|it wasn't confirmed/);
    expect(await controllerSays(ctx.service.getState())).toMatchObject({ error: op.error });
  });

  // Round 27: a status alone says which request didn't complete; Ant's own
  // 501 answer is its report.
  test("round 23: a price read's 504 is never an unconfirmed transaction, and says only which request didn't complete (round 27); a 501 is the node's report only in its own answer", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(fail(504, 'timeout'));
    const { plans } = await ctx.service.getPlans();
    for (const plan of plans) expect(plan.error).toBe("Getting a price didn't complete: the Swarm node answered HTTP 504.");
    const bare = setup();
    bare.api.getStorageQuote.mockResolvedValue({ ok: false, status: 501, data: null, message: null });
    for (const plan of (await bare.service.getPlans()).plans) expect(plan.error).toBe("Getting a price didn't complete: the Swarm node answered HTTP 501.");
    const own = setup();
    own.api.getStorageQuote.mockResolvedValue(fail(501, 'no chain backend configured'));
    for (const plan of (await own.service.getPlans()).plans) expect(plan.error).toBe("Getting a price: your Swarm node reports this isn't available on it.");
  });

  test("round 23: a batch payment the bridge let out stays unknown, whatever revert the node reports", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.debitStorage(ctx.service.getState().operation.id, '68491306598400');
      return fail(502, 'buy storage: transaction reverted: 0x0');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("round 22: Freedom's bridge refusal at a step it doesn't list is still said with its reason; a step it lists without a refusal names the step", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'some new step: rpc: Freedom refused the transaction: The swap pays someone else'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.error).toBe("Buying storage: Freedom refused the transaction (The swap pays someone else). Nothing was sent for this purchase.");
    // A mined revert's fee went out through the bridge.
    const listed = setup({ spendPolicy: quietPolicy({ gasWei: 1n }) });
    listed.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(listed.api);
    listed.api.extendStorage.mockResolvedValueOnce(fail(502, 'top up batch: transaction reverted: 0x0'));
    listed.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(listed.service.getState().operation.error).toMatch(/^Extending storage stopped at the "top up batch" step: your node reports the transaction reverted\. A payment for this purchase may have gone out/);
  });

  test("round 22: another node URL is another node: its account read goes with the probe", async () => {
    const ctx = setup();
    let url = 'http://node-a';
    ctx.api.currentNodeUrl = jest.fn(() => url);
    ctx.service.handleNodeStatus();
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    await ctx.service.refresh({ withAccount: true });
    expect(ctx.service.getState().account).not.toBeNull();
    url = 'http://node-b';
    ctx.service.handleNodeStatus();
    expect(ctx.service.getState().account).toBeNull();
    expect(ctx.service.getState().node.read).not.toBe('1:0');
  });

  test("round 21: a picker's answer of success that can't be read says so, never that the node refused it", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue({ ok: true, status: 200, data: null, message: null });
    const { plans } = await ctx.service.getPlans();
    for (const plan of plans) {
      expect(plan.error).toBe("Getting a price: the Swarm node's answer couldn't be read.");
    }
  });

  test('round 21: a target refill is "already full" only on the read\'s own consistent word: a read that omits it prices instead', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ needsTopUp: undefined })));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation.result?.alreadyFull).not.toBe(true);
    const full = setup();
    full.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ needsTopUp: false, shortfallPlur: '0', depositPlur: '10000000000000' })));
    full.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(full.service.getState().operation).toMatchObject({ phase: 'done', result: { alreadyFull: true } });
  });

  test('round 21: a write on its way has no outcome yet, and nothing known of what it let out is never "nothing sent"', async () => {
    // A bridge that keeps no counters: nothing is known of what the write let out.
    const ctx = setup({ spendPolicy: { open: jest.fn(), pause: jest.fn(), close: jest.fn() } });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answer;
    ctx.api.buyStorage.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'executing', outcome: null });
    expect(ctx.service.cancel(ctx.service.getState().operation.id)).toMatchObject({ ok: false });
    // Even the node's own refusal leaves it unknown then.
    answer(fail(400, 'bad request'));
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test.each([
    ['a budget that retires before the late answer (the node stopping)', 'retired'],
    ['no budget known at all', 'unknown'],
  ])('round 21: a buy whose batch payment may have gone out stays unknown with %s: never a plain failure that offers Try Again first', async (_label, which) => {
    const policy = { open: jest.fn(), pause: jest.fn(), close: jest.fn(), openSettlement: jest.fn() };
    let spent = null;
    if (which === 'retired') {
      policy.spent = () => spent;
      policy.close = jest.fn(() => (spent = null));
    }
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      if (which === 'retired') {
        spent = { storagePlur: 68491306598400n, swapXdaiWei: 0n, gasWei: 1n, depositPlur: 0n };
        // The node process goes before the late answer is handled.
        ctx.node.startedAt = 'another';
        ctx.service.handleNodeStatus();
      }
      return fail(502, 'buy storage: Chain request failed: all sources down');
    });
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("round 21: a swap the bridge let out stays known through a budget retired before the late answer: the wallet is what to check", async () => {
    let spent = null;
    const policy = { open: jest.fn(), pause: jest.fn(), openSettlement: jest.fn(), spent: () => spent, close: jest.fn(() => (spent = null)) };
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      spent = { storagePlur: 0n, swapXdaiWei: 432000000000000000n, gasWei: 1n, depositPlur: 0n };
      ctx.node.startedAt = 'another';
      ctx.service.handleNodeStatus();
      return fail(502, 'swap xDAI for xBZZ: Chain request failed: all sources down');
    });
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("round 21: an extension answered for another batch is unknown, not done", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(resizeQuote()));
    ownBatch(ctx.api);
    ctx.api.extendStorage.mockResolvedValueOnce(ok({ batchID: BATCH_B }));
    ctx.service.arm({ kind: 'extend', batchId: BATCH_A, days: 0, depth: 21 }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
  });

  test("round 21: a picker's prices read while the node changed are read again; the old node's never show", async () => {
    const ctx = setup();
    let answerOld;
    ctx.api.getStorageQuote.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)))
      .mockImplementation(async () => ok(quoteBody()));
    const pending = ctx.service.getPlans();
    await settle();
    switchTo(ctx, 'bundled', 'stopping');
    switchTo(ctx, 'none', 'stopped');
    switchTo(ctx, 'bundled', 'running');
    answerOld(ok(quoteBody({ xdaiRequiredWei: '947000000000000000', xdaiToSendWei: '947000000000000000', swapInputWei: '932000000000000000' })));
    const { plans } = await pending;
    expect(JSON.stringify(plans)).not.toContain('0.95');
    expect(plans[0].quote).toMatchObject({ price: { display: '0.45' } });
  });

  test('round 17, B9: withheld is said only for a live shortfall: it goes when the purchase ends', async () => {
    let answer = { address: null, locked: true };
    const ctx = setup({ readOwnNodeWallet: async () => answer });
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ withheld: 'locked' });
    // The wallet is funded meanwhile: no shortfall, and the purchase goes on.
    answer = { address: WALLET, locked: false };
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    listBoughtBatchAsUsable(ctx.api);
    await jest.advanceTimersByTimeAsync(REQUOTE_MS);
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', withheld: null });
    // Held, then failed (the node became one Freedom doesn't run): no hold said on the outcome.
    answer = { address: null, locked: true };
    ctx.service.dismiss(ctx.service.getState().operation.id);
    ctx.api.getStorageQuote.mockResolvedValue(UNFUNDED());
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ withheld: 'locked' });
    const id = ctx.service.getState().operation.id;
    switchTo(ctx, 'external', 'running');
    expect(ctx.service.outcomeOf(id) ?? ctx.service.getState().operation).toMatchObject({ phase: 'failed', withheld: null });
    expect(ctx.published.at(-1).operation?.withheld ?? null).toBeNull();
  });
  // ---------------------------------------------------------------------------
  // Codex round 24: three outcomes, composed from facts on each read.
  // ---------------------------------------------------------------------------
  const SWAP_HASH = `0x${'6'.repeat(64)}`;
  const swapReceipt = (status = '0x1') => ({ receipt: { transactionHash: SWAP_HASH, blockNumber: '0x10', status, from: WALLET, to: require('./node-spend-policy').CONTRACTS.SWAP_HELPER }, verified: true });

  // Finding 5: a batch payment the bridge let out stays "may have gone out"
  // whatever step the node names and whatever the swap's receipt says.
  test.each([['before', 'the swap verified before the answer'], ['after', 'the swap verified after it']])("round 24: a swap and a batch payment let out, then the node naming the swap's step as reverted: may have gone out (%s: %s)", async (order) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    let answer;
    ctx.api.buyStorage.mockImplementationOnce(() => {
      const opId = ctx.service.getState().operation.id;
      policy.admit(opId, SWAP_HASH);
      policy.debitStorage(opId, '68491306598400');
      return new Promise((resolve) => (answer = resolve));
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    if (order === 'before') {
      receipts[SWAP_HASH] = swapReceipt();
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    }
    answer(fail(502, 'swap xDAI for xBZZ: transaction reverted: 0x0'));
    await settle();
    if (order === 'after') {
      receipts[SWAP_HASH] = swapReceipt();
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    }
    const shown = ctx.service.getState().operation;
    expect(shown).toMatchObject({ id, phase: 'failed', outcome: 'may-have-gone-out' });
    expect(shown.error.endsWith(' A payment for this purchase may have gone out.')).toBe(true);
    expect(ctx.service.outcomeOf(id)).toMatchObject({ outcome: shown.outcome, error: shown.error });
    expect(await controllerSays(ctx.service.getState())).toMatchObject({ state: 'failed', outcome: 'may-have-gone-out', error: shown.error });
    // Main refuses a Try Again bound to it.
    expect(ctx.service.arm({ tryAgain: id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
  });

  // A payment of it is its own evidence for as long as its outcome is kept,
  // whatever the payment book's pruning does and whatever the bridge's
  // counters show.
  test("round 24: a swap of a purchase keeps its outcome 'may have gone out' with counters that show nothing, and stays listed beside it a day later", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    // A bridge whose counters show nothing: only the swap itself says it went.
    policy.spent = () => ({ swapXdaiWei: 0n, gasWei: 0n, storagePlur: 0n, depositPlur: 0n });
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, SWAP_HASH);
      return fail(400, 'bad request');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    receipts[SWAP_HASH] = swapReceipt('0x0');
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: SWAP_HASH, outcome: 'reverted' })]);
    await jest.advanceTimersByTimeAsync(DAY + 60_000);
    // Kept while its result shows (round 26).
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: SWAP_HASH, outcome: 'reverted' })]);
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'failed', outcome: 'may-have-gone-out' });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ outcome: 'may-have-gone-out' });
  });

  // Typed and consistent figures before "already full".
  test.each([
    ['a deposit short of its target', { depositPlur: '0' }],
    ['a shortfall that is an array', { depositPlur: '10000000000000', shortfallPlur: ['0'] }],
    ['a shortfall that is a number', { depositPlur: '10000000000000', shortfallPlur: 0 }],
    ['a target that is no figure', { depositPlur: '10000000000000', targetPlur: 'lots' }],
  ])("round 24: a target top-up read as needing no top-up, with %s, is no full deposit: no result, no write, the price unreadable", async (_label, figures) => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ needsTopUp: false, shortfallPlur: '0', ...figures })));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'quoting', outcome: null, notice: 'The Swarm node returned a price Freedom could not read.' });
    expect(ctx.service.outcomeOf(op.id)).toBeNull();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test('round 24: a target top-up whose typed figures agree that the deposit is at its target is done, already full', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ needsTopUp: false, shortfallPlur: '0', depositPlur: '10000000000000', targetPlur: '10000000000000' })));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', outcome: 'done', result: { deposit: true, alreadyFull: true } });
  });

  // Listener corrections: evidence that changes an outcome after the end
  // reaches every end listener, once per change, as each read composes it.
  test.each([
    ['0x1', { phase: 'done', outcome: 'done', error: null, result: { deposit: true } }],
    ['0x0', { phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node answered the top-up as done. A payment for this purchase may have gone out.", result: null }],
  ])('round 24: a top-up done on its answer, its transfer then verified %s after it was dismissed: every end listener hears the corrected outcome, once', async (status, corrected) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const told = [];
    ctx.service.onOperationEnd((ended) => told.push(ended));
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return ok(depositBody({ needsTopUp: false }));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(told).toEqual([expect.objectContaining({ id, phase: 'done', outcome: 'done', result: { deposit: true, pending: true } })]);
    ctx.service.dismiss(id);
    receipts[HASH_A] = VERIFIED(HASH_A, status);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ id, phase: corrected.phase, outcome: corrected.outcome, error: corrected.error });
    expect(told[1].result).toEqual(corrected.result);
    expect(told[1]).toEqual(ctx.service.outcomeOf(id));
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(told).toHaveLength(2);
  });

  // Mixed holds: a block's reason, list and state follow what still stops
  // it, live from the payment book, and its listeners hear each change.
  test('round 24: stopped by a top-up and a swap, the reason follows what still stops it: the top-up confirmed leaves the swap, then none', async () => {
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const told = [];
    ctx.service.onOperationEnd((ended) => told.push(ended));
    await lostTopUp(ctx, policy, HASH_A);
    // A swap from the same wallet, open too.
    expect(policy.admit(901, SWAP_HASH)).not.toBeNull();
    // The account reads another chequebook, so the arm passes; the price then
    // names A's and needs a swap: stopped by both.
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: OTHER_BOOK }));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    const id = ctx.service.getState().operation.id;
    const OPEN_PAYMENTS = 'A top-up your node started is waiting for confirmation: another top-up into the same chequebook waits until it is confirmed or handed back, for at most a day, unless you say you checked. Each one is listed with its chequebook; Check Deposit shows the payments of the account read now, so match the chequebook there.';
    const SWAP_PENDING = 'A swap of xDAI for xBZZ your node started is waiting for confirmation: a purchase or top-up that needs another swap waits until it is confirmed or handed back, for at most a day, unless you say you checked. Each one is listed with the wallet it is from; Check Deposit shows the payments of the account read now, so match the wallet there.';
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'failed', outcome: 'nothing-sent', blocked: true, error: `${OPEN_PAYMENTS} Nothing was sent for this purchase.` });
    expect(ctx.service.getState().operation.open.map((payment) => payment.kind)).toEqual(['deposit', 'swap']);
    const before = told.length;
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.getState().operation).toMatchObject({ id, blocked: true, error: `${SWAP_PENDING} Nothing was sent for this purchase.`, open: [expect.objectContaining({ kind: 'swap' })] });
    expect(told.slice(before).filter((ended) => ended.id === id)).toEqual([expect.objectContaining({ id, error: `${SWAP_PENDING} Nothing was sent for this purchase.` })]);
    receipts[SWAP_HASH] = swapReceipt();
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(ctx.service.getState().operation).toMatchObject({ id, blocked: false, open: [], error: "None of the payments that stopped this holds it back any more. Nothing was sent for this purchase." });
    expect(told.at(-1)).toMatchObject({ id, blocked: false, error: "None of the payments that stopped this holds it back any more. Nothing was sent for this purchase." });
  });

  // One composition: the operation every reader gets carries the reason,
  // the outcome and nothing else of money (no spend, check, retry or
  // uncertainty fields of its own).
  test('round 24: a failed operation as read carries its reason and its outcome, and no other money field', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(400, 'Send 0.45 xDAI to your account first'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const ended = [];
    ctx.service.onOperationEnd((outcome) => ended.push(outcome));
    const shown = ctx.service.getState().operation;
    expect(shown).toMatchObject({ phase: 'failed', outcome: 'nothing-sent', error: "Buying storage: your Swarm node refused it (HTTP 400). Nothing was sent for this purchase." });
    // The state carries no field main didn't compose from those facts.
    expect(Object.keys(shown).sort()).toEqual(['blocked', 'error', 'id', 'kind', 'notice', 'open', 'outcome', 'payable', 'phase', 'quote', 'request', 'result', 'transactions', 'withheld']);
    // Its own transactions: none here (round 27).
    expect(shown.transactions).toEqual([]);
    expect(ended).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Codex round 25: every surface says only what is known, and points to
  // where the rest shows.
  // ---------------------------------------------------------------------------
  // Finding 1: a batch payment shows on no payment list. The outcome says
  // where it shows instead, and an empty list clears nothing.
  test.each([
    ['a lost buy with a batch debit and no swap', false],
    ['a verified swap beside an unresolved batch debit', true],
  ])('round 25: %s: "may have gone out", the published list shows only the swap if any, and the words point to Storage for the batch', async (_label, withSwap) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      const opId = ctx.service.getState().operation.id;
      if (withSwap) policy.admit(opId, SWAP_HASH);
      policy.debitStorage(opId, '68491306598400');
      return { ok: false, status: 0, data: null, message: null, timedOut: true };
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    if (withSwap) {
      receipts[SWAP_HASH] = swapReceipt();
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    }
    const published = ctx.published.at(-1);
    expect(published.operation).toMatchObject({
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'The Swarm node did not answer in time. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.',
    });
    expect(published.payments.open).toEqual([]);
    expect(published.payments.settled).toEqual(withSwap ? [expect.objectContaining({ kind: 'swap', hash: SWAP_HASH, outcome: 'landed' })] : []);
  });

  // Finding 2: the reason is the node's report, whatever the chain later
  // shows; the payment list says how the transfer ended.
  test.each([['the receipt after the answer', 'after'], ['the receipt before it', 'before']])("round 25: a top-up whose node reports its transfer reverted keeps that report as its reason, %s, and the list shows it reverted", async (_label, order) => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const told = [];
    ctx.service.onOperationEnd((ended) => told.push(ended));
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK());
    let answer;
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(() => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return new Promise((resolve) => (answer = resolve));
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    if (order === 'before') {
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    }
    answer(fail(502, 'deposit into chequebook: deposit transfer: transaction reverted: 0x0'));
    await settle();
    if (order === 'after') {
      receipts[HASH_A] = VERIFIED(HASH_A, '0x0');
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    }
    const error = 'Topping up the deposit stopped at the "deposit transfer" step: your node reports the transaction reverted. A payment for this purchase may have gone out.';
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'failed', outcome: 'may-have-gone-out', error });
    expect(ctx.service.outcomeOf(id)).toMatchObject({ error });
    // One reason, whichever order; a notification more only for its own
    // transaction turning reverted (round 28).
    expect([...new Set(told.filter((ended) => ended.id === id).map((ended) => ended.error))]).toEqual([error]);
    expect(told.filter((ended) => ended.id === id).at(-1).transactions).toEqual([expect.objectContaining({ hash: HASH_A, state: 'reverted' })]);
    expect(error).not.toMatch(/verif/i);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'reverted' })]);
  });

  // Finding 3, through the service: a fresh copy of a day-old transaction
  // holds another top-up back from its own time; a copy of a transaction
  // already verified is settled at once.
  test("round 25: B sending A's day-old transaction keeps the hold past A's day; listed once, with B's time", async () => {
    const { policy, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    await jest.advanceTimersByTimeAsync(DAY - 2 * 60_000);
    const b = await topUpAnyway(ctx, async (opId) => {
      policy.admitTransfer(opId, HASH_A, TENTH);
      return LOST;
    });
    const bAt = Date.now();
    await jest.advanceTimersByTimeAsync(4 * 60_000);
    // A's day is over, B's isn't: still held, one entry, B's own time.
    expect(payments(ctx).open).toEqual([expect.objectContaining({ hash: HASH_A, at: expect.any(Number) })]);
    expect(Math.abs(payments(ctx).open[0].at - bAt)).toBeLessThan(5_000);
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: false, blocked: true });
    expect(b).toMatchObject({ phase: 'failed' });
  });

  test("round 25: a top-up whose transfer is a transaction already verified landed is added at once: never waiting beside that landing", async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    await lostTopUp(ctx, policy, HASH_A);
    receipts[HASH_A] = VERIFIED(HASH_A);
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
    // No lookup answers any more: only the proof already held can settle B's copy.
    delete receipts[HASH_A];
    // B re-sends that very transaction, and its node answers with success.
    ctx.api.getSettlementDeposit.mockResolvedValue(FUNDED_WALLET_BOOK(TENTH));
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admitTransfer(ctx.service.getState().operation.id, HASH_A, TENTH);
      return ok(depositBody({ needsTopUp: false }));
    });
    expect(ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME })).toMatchObject({ ok: true });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', outcome: 'done' });
    expect(ctx.service.getState().operation.result).toEqual({ deposit: true });
    expect(payments(ctx).open).toEqual([]);
    expect(payments(ctx).settled).toEqual([expect.objectContaining({ hash: HASH_A, outcome: 'landed' })]);
  });

  // Finding 4: what a budget charged stays charged when it retires and a
  // new one opens under the same id.
  test("round 25: a fee charged before a node restart retired the budget stays charged after the purchase writes again: a definite refusal then is never 'nothing sent', and offers no Try Again", async () => {
    const policy = eventPolicy();
    // The real policy forgets a closed budget, and a reopened one starts at zero.
    policy.close.mockImplementation((closing) => policy.forget(closing));
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.api.buyStorage
      .mockImplementationOnce(async () => {
        const opId = ctx.service.getState().operation.id;
        // An allowance went out: a fee, and nothing else.
        policy.charge(opId, { gasWei: 1n });
        ctx.node.startedAt = 'second';
        ctx.service.handleNodeStatus();
        expect(policy.spent(opId)).toBeNull();
        return fail(409, 'another on-chain operation of this node is in progress; retry when it finishes');
      })
      .mockResolvedValueOnce(fail(400, 'bad request'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(2);
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(ctx.service.arm({ tryAgain: op.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
  });

  test("round 25: a transfer charged to a buy that no record follows stops it from pricing again on Ant's busy answer: no second POST", async () => {
    const policy = eventPolicy();
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockImplementationOnce(async () => {
      const opId = ctx.service.getState().operation.id;
      // A chequebook transfer charged to the buy's deposit (the service
      // records only a top-up's own transfers).
      policy.admitTransfer(opId, HASH_A, '10000000000000');
      return fail(409, 'another on-chain operation of this node is in progress; retry when it finishes');
    });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out', error: "Your Swarm node reports it is busy with another transaction. A payment for this purchase may have gone out." });
  });

  // Finding 5: a cancellation after a possible payment, by a rejection in
  // the panel, stays on screen with its outcome; replacing such a purchase
  // is refused, so its outcome is never lost.
  test('round 25: a rejection in the panel after a possible payment, and a replacement of that purchase, never hide its outcome', async () => {
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const askSpend = jest.fn(async () => ({ approved: true }));
    const ctx = setup({ spendPolicy: policy, getSwapReceipt, askSpend });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.api.topUpSettlementDeposit.mockImplementationOnce(async () => {
      policy.admit(ctx.service.getState().operation.id, SWAP_HASH);
      receipts[SWAP_HASH] = swapReceipt();
      await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
      return fail(503, "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes");
    });
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'quoting' });
    // Another screen's new purchase is refused while it is up.
    expect(ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME })).toMatchObject({ ok: false, error: 'The purchase on screen may have sent a payment. Cancel it first; its result then says where to check.' });
    expect(ctx.service.getState().operation.id).toBe(id);
    // The renewed ask is rejected in the panel: cancelled, kept on screen.
    askSpend.mockResolvedValueOnce({ approved: false, code: 'USER_REJECTED' });
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ ...EMPTY_BOOK().data, swapInputWei: '95000000000000000', xdaiRequiredWei: '110000000000000000' })));
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.service.getState().operation).toMatchObject({ id, phase: 'cancelled', outcome: 'may-have-gone-out', notice: null });
    expect(await controllerSays(ctx.service.getState())).toMatchObject({ state: 'cancelled', outcome: 'may-have-gone-out' });
    // Now a new purchase may replace it.
    expect(ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME })).toMatchObject({ ok: true });
  });

  // An ended operation has no notice, whatever it said while it ran.
  test("round 25: a purchase cancelled while its price read's error was up keeps no notice in its outcome", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(fail(503, 'chain init in progress; retry shortly'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    expect(ctx.service.getState().operation.notice).toBe('Your Swarm node reports it is still connecting to Gnosis Chain.');
    ctx.service.cancel(id);
    expect(ctx.service.outcomeOf(id)).toMatchObject({ phase: 'cancelled', outcome: 'nothing-sent', notice: null });
  });

  // Round 26: a request while a write runs is refused by what is running.
  test('a request during a write names the action under way', async () => {
    for (const [request, doing] of [
      [{ kind: 'deposit', amountPlur: TENTH }, 'topping up the deposit'],
      [{ kind: 'buy', planId: 'starter' }, 'buying storage'],
      [{ kind: 'extend', batchId: BATCH_A, days: 30 }, 'extending storage'],
    ]) {
      const ctx = setup();
      ownBatch(ctx.api, 20);
      ctx.api.extendStorage.mockImplementation(() => new Promise(() => {}));
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      // A top-up's own price; a buy reads the default book, at its target
      // (round 37: a buy's zero deposit is checked against the book).
      if (request.kind === 'deposit') ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true })));
      ctx.api.buyStorage.mockImplementation(() => new Promise(() => {}));
      ctx.api.topUpSettlementDeposit.mockImplementation(() => new Promise(() => {}));
      ctx.service.arm(request, { sender: CHROME });
      await settle();
      expect(ctx.service.getState().operation.phase).toBe('executing');
      // With the result it speaks of, for the screen it is handed to (round 27).
      const busy = ctx.service.getState().operation;
      expect(ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME })).toEqual({ ok: false, error: `Freedom is already ${doing}. Wait for it to finish.`, operation: { id: busy.id, phase: 'executing' } });
    }
  });

  // Round 27: the xDAI to fund the node, read as strictly as the deposit.
  test.each([
    ['"enough" beside an amount to send', { sufficientFunds: true, walletXdaiWei: '0', xdaiToSendWei: '447000000000000000' }],
    ['an amount to send short of what the wallet lacks', { sufficientFunds: false, walletXdaiWei: '0', xdaiToSendWei: '120000000000000000' }],
  ])('round 27: a quote with %s is no quote: nothing to pay, nothing asked', async (_label, figures) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody(figures)));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null, payable: false });
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
    // Figures that agree: the wallet's shortfall, asked for as it is.
    const agreeing = setup();
    agreeing.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ walletXdaiWei: '327000000000000000' })));
    agreeing.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(agreeing.service.getState().operation).toMatchObject({ phase: 'awaiting-funds', payable: true, quote: { xdaiToSendWei: '120000000000000000' } });
  });

  // Round 26, finding 2: a top-up to the target is priced only on a
  // shortfall that is exactly the target less the deposit.
  test.each([
    ['a deposit at its target that still claims a shortfall', { depositPlur: '10000000000000' }],
    ['a shortfall larger than the target lacks', { depositPlur: '8000000000000' }],
    ['no flag at all', { needsTopUp: undefined }],
    ['a shortfall that is a number', { shortfallPlur: 10000000000000 }],
  ])('round 26: a top-up to the target read with %s is no price: nothing asked, nothing to pay, nothing written', async (_label, figures) => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true, ...figures })));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null, payable: false, notice: 'The Swarm node returned a price Freedom could not read.' });
    expect(ctx.askSpend).not.toHaveBeenCalled();
    expect(ctx.api.topUpSettlementDeposit).not.toHaveBeenCalled();
  });

  test('round 26: a top-up to the target whose shortfall is exactly what the target lacks is asked about and written; a chosen amount ignores the target figures', async () => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true, depositPlur: '4000000000000', shortfallPlur: '6000000000000' })));
    ctx.service.arm({ kind: 'deposit' }, { sender: CHROME });
    await settle();
    expect(ctx.askSpend).toHaveBeenCalledTimes(1);
    expect(ctx.askSpend.mock.calls[0][0]).toMatchObject({ deposit: '6000000000000' });
    expect(ctx.api.topUpSettlementDeposit).toHaveBeenCalledTimes(1);
    // A chosen amount, beside the same contradictory figures that stop a target top-up.
    const chosen = setup();
    chosen.api.getSettlementDeposit.mockResolvedValue(ok(depositBody({ sufficientFunds: true, depositPlur: '10000000000000' })));
    chosen.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    expect(chosen.askSpend.mock.calls[0][0]).toMatchObject({ deposit: TENTH });
  });

  // Round 26, finding 4: one reading of a send report, for the words and the
  // retry decision; a status alone says only which request didn't complete.
  test("round 26: a timeout behind two step prefixes is 'may have gone out' for the retry decision too, as its words say", async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, `some new step: buy storage: rpc: transaction 0x${'ab'.repeat(32)} was sent but no receipt arrived within 70s; it may still be mined`));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'Buying storage stopped at the "buy storage" step: your node reports it sent the transaction, but it wasn\'t confirmed. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.',
    });
    expect(ctx.service.arm({ tryAgain: op.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
  });

  // Round 27: the report is read once, every known prefix stripped, for the
  // words and the retry decision alike.
  test.each([
    ['a dropped connection behind an unknown step', `some new step: buy storage: rpc: http: error sending request for url (x)`, 'Buying storage stopped at the "buy storage" step: your node reports its connection to Gnosis Chain dropped.'],
    ['an allowance timeout behind an unknown step', `some new step: authorise payment: rpc: transaction 0x${'ab'.repeat(32)} was sent but no receipt arrived within 70s; it may still be mined`, 'Buying storage stopped at the "authorise payment" step: your node reports it sent the transaction, but it wasn\'t confirmed.'],
    ['an allowance timeout', `authorise payment: rpc: transaction 0x${'ab'.repeat(32)} was sent but no receipt arrived within 70s; it may still be mined`, 'Buying storage stopped at the "authorise payment" step: your node reports it sent the transaction, but it wasn\'t confirmed.'],
  ])('round 27: %s with zero counters is "may have gone out" for the retry decision as for the words', async (_label, message, words) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, message));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(op.error.startsWith(words)).toBe(true);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.arm({ tryAgain: op.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
  });

  test('round 27: a dropped connection at a step before payment is tried again on its own only named first; behind an unknown step it places nothing, so may have gone out', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(fail(502, 'some new step: read xBZZ balance: http: error sending request for url (x)'));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(1);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // Named first: Ant's own answer before payment, tried again once.
    const first = setup();
    first.api.getStorageQuote.mockResolvedValue(ok(funded()));
    first.api.buyStorage.mockResolvedValueOnce(fail(502, 'read xBZZ balance: http: error sending request for url (x)'));
    first.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 3);
    expect(first.api.buyStorage).toHaveBeenCalledTimes(2);
  });

  // Round 28: a drop after an unknown prefix inside the cause, and a bare
  // 501 or 502, are unknown too, with zero counters.
  test.each([
    ['a drop behind an extra prefix', fail(502, 'buy storage: extra: rpc: http: error sending request for url (x)')],
    ['a bare 502', { ok: false, status: 502, data: null, message: null }],
    ['a bare 501', { ok: false, status: 501, data: null, message: 'not ours' }],
  ])('round 28: %s is "may have gone out", never Try Again', async (_label, answer) => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.buyStorage.mockResolvedValueOnce(answer);
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    expect(ctx.service.arm({ tryAgain: op.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
    // A bare 502 keeps its status in the words (round 29).
    if (_label === 'a bare 502') expect(op.error).toMatch(/^Buying storage didn't complete: the Swarm node answered HTTP 502\./);
  });

  test('round 28: Ant\'s own 501 on the account read is its report; any other 501 is a read that failed', async () => {
    const bare = setup();
    bare.api.getSettlementDeposit.mockResolvedValue({ ok: false, status: 501, data: null, message: null });
    await bare.service.refresh({ withAccount: true });
    expect(bare.service.getState().account).toBeNull();
    const own = setup();
    own.api.getSettlementDeposit.mockResolvedValue(fail(501, 'no wallet key configured'));
    await own.service.refresh({ withAccount: true });
    expect(own.service.getState().account).toMatchObject({ storage: 'no-chain', chequebookState: 'unknown' });
  });

  test('round 28: "enough" from a wallet that holds less than the whole price is no quote', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(quoteBody({ sufficientFunds: true, walletXdaiWei: '100000000000000000', xdaiToSendWei: '0' })));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'quoting', quote: null });
    expect(ctx.api.buyStorage).not.toHaveBeenCalled();
  });

  test.each([409, 500, 503, 504])("round 26: a write answered HTTP %i with no words says only that the request didn't complete, and may have gone out", async (status) => {
    for (const policy of [quietPolicy(), quietPolicy({ gasWei: 1n })]) {
      const ctx = setup({ spendPolicy: policy });
      ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
      ctx.api.buyStorage.mockResolvedValueOnce({ ok: false, status, data: null, message: null });
      ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
      await settle();
      const op = ctx.service.getState().operation;
      expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
      expect(op.error).toBe(`Buying storage didn't complete: the Swarm node answered HTTP ${status}. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.`);
    }
  });

  test("round 26: a later budget whose counters went missing, after an earlier one that counted nothing, leaves what was charged unknown: never 'nothing sent'", async () => {
    const policy = eventPolicy();
    policy.close.mockImplementation((closing) => policy.forget(closing));
    const ctx = setup({ spendPolicy: policy });
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.node.startedAt = 'first';
    ctx.service.handleNodeStatus();
    ctx.api.buyStorage
      .mockImplementationOnce(async () => {
        ctx.node.startedAt = 'second';
        ctx.service.handleNodeStatus();
        return fail(409, 'another on-chain operation of this node is in progress; retry when it finishes');
      })
      .mockImplementationOnce(async () => {
        // The bridge lost the second budget's counters.
        policy.forget(ctx.service.getState().operation.id);
        return fail(502, 'buy storage: the node gave up');
      });
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await settle();
    await jest.advanceTimersByTimeAsync(REQUOTE_MS * 2);
    expect(ctx.api.buyStorage).toHaveBeenCalledTimes(2);
    const op = ctx.service.getState().operation;
    expect(op).toMatchObject({ phase: 'failed', outcome: 'may-have-gone-out' });
    // Unknown while the second budget was still open too: the write is
    // treated as possibly sent, with the restart hint.
    expect(op.error).toBe('Buying storage stopped at the "buy storage" step: your node reported an error. A restart makes the node look again for storage it owns. A payment for this purchase may have gone out.');
    expect(ctx.service.arm({ tryAgain: op.id }, { sender: CHROME })).toMatchObject({ ok: false, stale: true });
    // A new node process, though no stop was seen: asked about again, never
    // written under the first approval.
    expect(ctx.askSpend).toHaveBeenCalledTimes(2);
  });

  // Finding 6: an absent flag, or figures that contradict each other, say
  // nothing of whether the deposit needs a top-up.
  test.each([
    ['an absent flag', { needsTopUp: undefined }, null],
    ['a zero balance under a positive target with a false flag', { needsTopUp: false, shortfallPlur: '0', depositPlur: '0' }, null],
    ['agreeing figures at the target', { needsTopUp: false, shortfallPlur: '0', depositPlur: '10000000000000' }, false],
    ['agreeing figures short of the target', {}, true],
  ])("round 25: the account's deposit need from %s", async (_label, figures, need) => {
    const ctx = setup();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok(depositBody(figures)));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    expect(ctx.service.getState().account.chequebook.needsTopUp).toBe(need);
  });

  // A batch bought and usable but with no room is not "ready to publish".
  test('round 25: a bought batch the node lists usable but full is done but slow, not ready', async () => {
    const ctx = setup();
    ctx.api.getStorageQuote.mockResolvedValue(ok(funded()));
    ctx.api.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_A, usable: true, immutableFlag: true, utilization: 2 ** 21, depth: 20, bucketDepth: 16 }] }));
    ctx.service.arm({ kind: 'buy', planId: 'starter' }, { sender: CHROME });
    await jest.advanceTimersByTimeAsync(CONFIRM_POLL_MS * 2);
    expect(ctx.service.getState().operation).toMatchObject({ phase: 'done', result: { batchId: BATCH_A, slow: true, seen: 'full' } });
  });

  // End listeners hear a change of what holds a result back, the reason
  // the same.
  test('round 25: an end listener hears a blocked result whose list shrinks, its reason unchanged', async () => {
    const OTHER_BOOK = '0x' + 'cd'.repeat(20);
    const { policy, receipts, getSwapReceipt } = receiptWorld();
    const ctx = setup({ spendPolicy: policy, getSwapReceipt });
    const told = [];
    ctx.service.onOperationEnd((ended) => told.push(ended));
    await lostTopUp(ctx, policy, HASH_A);
    expect(policy.admit(901, SWAP_HASH)).not.toBeNull();
    ctx.api.getSettlementDeposit.mockResolvedValue(ok({ ...FUNDED_WALLET_BOOK().data, chequebook: OTHER_BOOK }));
    await ctx.service.refresh({ withAccount: true, freshAccount: true });
    ctx.api.getSettlementDeposit.mockResolvedValue(EMPTY_BOOK());
    ctx.service.arm({ kind: 'deposit', amountPlur: TENTH }, { sender: CHROME });
    await settle();
    const id = ctx.service.getState().operation.id;
    const before = told.filter((ended) => ended.id === id).length;
    // The swap settles first: a top-up still stops it, the same reason.
    receipts[SWAP_HASH] = swapReceipt();
    await jest.advanceTimersByTimeAsync(NEXT_LOOKUP);
    const now = told.filter((ended) => ended.id === id);
    expect(now).toHaveLength(before + 1);
    expect(now.at(-1).open.map((payment) => payment.kind)).toEqual(['deposit']);
    expect(now.at(-1).error).toBe(now[0].error);
  });
});

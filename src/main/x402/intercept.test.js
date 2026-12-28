jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockHostSend = jest.fn();
jest.mock('electron', () => ({
  webContents: {
    fromId: jest.fn(() => ({ hostWebContents: { send: mockHostSend } })),
  },
}));

const mockRegister = jest.fn();
jest.mock('../webrequest-dispatcher', () => ({
  registerWebRequestHandler: (...args) => mockRegister(...args),
}));

const mockAppendReceipt = jest.fn();
// The history slot each record took over, and each slot given back.
const mockAppendSlots = [];
const mockReleaseSlot = jest.fn();
jest.mock('../payment-history', () => ({
  appendOnce: (entry, slot) => {
    mockAppendSlots.push(slot);
    return mockAppendReceipt(entry);
  },
  reserveHistorySlot: () => ({}),
  releaseHistorySlot: (...args) => mockReleaseSlot(...args),
  KINDS: { X402: 'x402', WALLET_SEND: 'wallet-send', DAPP_SEND: 'dapp-send' },
  STATUSES: {
    PENDING: 'pending', CONFIRMED: 'confirmed', FAILED: 'failed',
    SETTLED: 'settled', NO_RECEIPT: 'no-receipt',
  },
}));

// Auto-pay branch dispatches signAndQueueRetry via a lazy require —
// mock it so detector tests don't drag the whole sign flow in.
const mockSignAndQueueRetry = jest.fn();
jest.mock('./sign-flow', () => ({
  signAndQueueRetry: (...args) => mockSignAndQueueRetry(...args),
  isCapNotCoveredError: (err) => err?.code === 'X402_CAP_NOT_COVERED',
  isCustodyChangedError: (err) => err?.code === 'X402_CUSTODY_CHANGED',
  isPayerChangedError: (err) => err?.code === 'X402_PAYER_CHANGED',
}));


// The identity core (cored 0.18.0, X402-1/X402-2), simulated
// (test/helpers/simulated-approvals.js): its x402 store, which main reads on
// the mirror core/grants.js keeps (the auto-pay pre-check and the inject
// gate, through caps.js), and `x402.settle`, which gives a withheld
// payment's charge back. The core charges a cap as it signs
// (`x402.authorize`), in sign-flow.js, mocked here; a test that needs a
// pending payment's charge takes it from the core directly
// (`coreCharge`).
const mockCore = require('../../../test/helpers/simulated-approvals').simulatedApprovals();
jest.mock('../core/vault-backend', () => ({ vaultBackend: { approval: mockCore.approval, x402: mockCore.x402 } }));

const { webContents } = require('electron');
const grants = require('../core/grants');
const caps = require('./caps');
const { userPageCustodyVersion } = require('../wallet/agent-tab-custody');
const log = require('../logger');
const { netGatewayFetch } = require('../ipfs/gateway-transport');
const { FakeClientRequest } = require('../../../test/helpers/fake-electron-net');
const { VAULT_LOCKED_MESSAGE } = require('../wallet/vault-errors');
const {
  X402_HEADERS,
  installX402Interception,
  captureRequestContextHandler,
  clearRequestContextHandler,
  detectPaymentRequiredHandler,
  injectPaymentSignatureHandler,
  paymentResponseLoggingHandler,
  parsePaymentRequiredHeader,
  setPendingPayment,
  settlePendingPaymentsOnNavigation,
  navigationMark,
  navigationStarts,
  noteNavigationStart,
  navigatedAwaySince,
  getDetectedPayment,
  clearDetectedPayment,
  clearAllPendingPayments,
  clearAllDetectedPayments,
  clearAllAwaitingResponse,
  clearAllRequestContext,
  consumePendingUnlockResume,
  clearAllPendingUnlockResume,
  hasPendingUnlockWait,
  settlePendingUnlockWait,
  clearAllPendingUnlockWaits,
  hasPendingApproval,
  settlePendingApproval,
  abortPendingApproval,
  clearAllPendingApprovals,
  clearAllHostSenders,
  cleanupWebContents,
} = require('./intercept');

// Yield enough microtasks for the detector's retry loop to settle a
// decision, run the sign attempt + catch, fire the result event, and
// re-arm pendingApproval. 5 is the observed minimum across the chain
// (decision-resolve → sign-throw → catch → sendToHost → loop iter →
// new setPendingApproval) — bump if the loop body gains more awaits.
const flushRetryMicrotasks = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

// A settle is fire-and-forget: its reply (and the `x402:cap-consumed` a
// refund sends) lands a turn later.
const flushSettles = () => new Promise((resolve) => setImmediate(resolve));

// The paid origin and its asset as the core keys it (lowercase).
const ORIGIN = 'https://api.example';
const CHAIN = 8453;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

// The mirror main reads caps from, loaded from the simulated core.
const loadCaps = () => grants._useBackendForTests(mockCore.approval);

// A cap the core holds for the paid origin, and main's mirror of it.
async function coverWithCap({ capAmount = '20000', spentAmount = '0', ...rest } = {}) {
  const cap = mockCore.seedCap({ origin: ORIGIN, chainId: CHAIN, asset: USDC, capAmount, spentAmount, ...rest });
  await loadCaps();
  return cap;
}

// A charge the core takes as it signs an auto-pay (`x402.authorize` under
// a cap), as sign-flow.js asks for it: its reservation, which a pending
// payment carries. The mirror is read again, as caps.authorize does.
async function coreCharge({ tab = 7, id = `req-${tab}`, url = `${ORIGIN}/article` } = {}) {
  const reply = await mockCore.x402.authorize({
    account: 0,
    detection: { tab, id, url },
    requirements: sampleRequirements,
    authorization: { cap: { agent: false, attributable: true } },
  });
  await loadCaps();
  return reply.reservation;
}

const coreSettles = () => mockCore.calls.filter(({ method }) => method === 'x402.settle').map(({ params }) => params);
const spentOnCap = () => mockCore.cap(ORIGIN, CHAIN, USDC)?.spentAmount;

beforeEach(async () => {
  clearAllPendingPayments();
  clearAllDetectedPayments();
  clearAllAwaitingResponse();
  clearAllRequestContext();
  clearAllPendingUnlockResume();
  clearAllPendingUnlockWaits();
  clearAllPendingApprovals();
  clearAllHostSenders();
  webContents.fromId.mockReset().mockReturnValue({ hostWebContents: { send: mockHostSend } });
  mockRegister.mockClear();
  mockAppendReceipt.mockReset();
  mockHostSend.mockClear();
  mockSignAndQueueRetry.mockReset().mockResolvedValue(undefined);
  // No cap, by default: every 402 goes to the approval card.
  mockCore.reset();
  await loadCaps();
});

afterAll(() => grants._useBackendForTests(null));

// Canonical Base USDC PaymentRequired (V2). `resource` is an object per
// @x402/core/schemas — see PaymentRequiredV2Schema in
// node_modules/@x402/core/dist/cjs/schemas/index.js. A plain-string
// resource is rejected by the schema even though the x402Client
// happens to accept it.
const sampleRequirements = {
  x402Version: 2,
  resource: { url: 'https://api.example/article' },
  accepts: [
    {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '10000',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      maxTimeoutSeconds: 60,
      // No per-accepts `resource` in V2 — that's a V1 PaymentRequirements
      // field. V2's resource lives at the top level only.
      extra: { name: 'USD Coin', version: '2' },
    },
  ],
};
const sampleRequirementsB64 = Buffer.from(JSON.stringify(sampleRequirements)).toString('base64');

// Canonical V1 PaymentRequired — distinct field set (maxAmountRequired,
// description required, string-network, string-resource).
const sampleRequirementsV1 = {
  x402Version: 1,
  accepts: [
    {
      scheme: 'exact',
      network: 'base',
      maxAmountRequired: '10000',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      maxTimeoutSeconds: 60,
      resource: 'https://api.example/article',
      description: 'Premium article',
      extra: { name: 'USD Coin', version: '2' },
    },
  ],
};
const sampleRequirementsV1B64 = Buffer.from(JSON.stringify(sampleRequirementsV1)).toString('base64');

// === parsePaymentRequiredHeader ==========================================

describe('parsePaymentRequiredHeader', () => {
  test('round-trips valid base64-encoded JSON', () => {
    const result = parsePaymentRequiredHeader(sampleRequirementsB64);
    expect(result).toEqual(sampleRequirements);
  });

  test.each([
    ['empty string', ''],
    ['null', null],
    ['non-string', 42],
    ['base64 of non-JSON', Buffer.from('not json').toString('base64')],
    ['base64 of JSON without x402Version', Buffer.from('{"accepts":[]}').toString('base64')],
    ['base64 of JSON with empty accepts', Buffer.from('{"x402Version":2,"accepts":[]}').toString('base64')],
    ['base64 of JSON with plain-string resource (V2 requires object)', Buffer.from(JSON.stringify({
      x402Version: 2, resource: 'plain-string', accepts: sampleRequirements.accepts,
    })).toString('base64')],
  ])('returns null for %s', (_label, input) => {
    expect(parsePaymentRequiredHeader(input)).toBeNull();
  });
});

// === detectPaymentRequiredHandler ========================================

describe('detectPaymentRequiredHandler', () => {
  const detail = (overrides = {}) => {
    const details = {
      id: 1,
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      ...overrides,
    };
    captureRequestContextHandler(details);
    return details;
  };

  test('on 402 with V2 header: stashes the payment and fires the approval event at the host', async () => {
    // Handler is async (returns a Promise — see the 307 path for why).
    // Non-cap-covered branch still resolves to null; side effects are
    // synchronous before the function ever awaits anything.
    const result = await detectPaymentRequiredHandler(detail());

    expect(result).toBeNull();
    expect(getDetectedPayment(7)).toMatchObject({
      url: 'https://api.example/article',
      requirements: sampleRequirements,
    });
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
      webContentsId: 7,
      url: 'https://api.example/article',
    }));
  });

  test('captures resourceType on the detection so sign-flow can route the retry correctly', () => {
    detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    expect(getDetectedPayment(7)?.resourceType).toBe('xhr');

    clearDetectedPayment(7);
    detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
    expect(getDetectedPayment(7)?.resourceType).toBe('mainFrame');
  });

  test('cap-covered detection is tagged authorizedBy=cap on the stored entry so the resume-after-vault-unlock path preserves consent', async () => {
    await coverWithCap();
    detectPaymentRequiredHandler(detail());
    expect(getDetectedPayment(7)?.authorizedBy).toBe('cap');
  });

  test("the pre-check reads the core's caps: one with too little headroom left, or expired, sends the 402 to the card", async () => {
    await coverWithCap({ capAmount: '20000', spentAmount: '10001' });
    detectPaymentRequiredHandler(detail());
    expect(getDetectedPayment(7)?.authorizedBy).toBeUndefined();

    const now = Math.floor(Date.now() / 1000);
    await coverWithCap({ capAmount: '20000', createdAt: now - 120, expiresAt: now - 1 });
    detectPaymentRequiredHandler(detail({ webContentsId: 8 }));
    expect(getDetectedPayment(8)?.authorizedBy).toBeUndefined();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
  });

  test('non-cap-covered detection has no authorizedBy tag (sidebar approval = manual)', () => {
    // No cap in the core (beforeEach) → no coverage → approval card path.
    detectPaymentRequiredHandler(detail());
    expect(getDetectedPayment(7)?.authorizedBy).toBeUndefined();
  });

  test('subresource cap-covered 402 returns a same-URL 307 redirect (Chromium follows it transparently)', async () => {
    await coverWithCap();
    // mockSignAndQueueRetry defaults to resolve(undefined) in beforeEach
    // — the handler awaits this synchronously before returning the 307.
    const result = await detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: {
        Location: ['https://api.example/article'],
      },
    });
    // The detection and the cap's consent, nothing else: the core picks
    // the entry and charges the cap as it signs (`x402.authorize`).
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, {
      detection: expect.objectContaining({
        url: 'https://api.example/article',
        resourceType: 'xhr',
        detectionId: expect.any(String),
        custodyVersion: userPageCustodyVersion(7),
      }),
      authorizedBy: 'cap',
    });
    // The detector charged nothing and asked the core for nothing but its
    // caps.
    expect(spentOnCap()).toBe('0');
    expect(mockCore.calls.filter(({ method }) => method.startsWith('x402.'))).toEqual([]);
    // No approval-needed event — auto-pay is silent (the spend counter
    // hears of the charge from the sign flow).
    expect(mockHostSend).not.toHaveBeenCalled();
  });

  test('loop guard fires even when the cap no longer covers (rejected retry exhausted the cap; do not fall into approval-card flow)', async () => {
    // Bad interleaving: the rejected signed attempt consumed the last
    // headroom; findCoveringPermission now returns null. Without the
    // guard sitting ABOVE the coverage check, this falls into the
    // approval-card path and prompts the user to re-authorise a charge
    // the server is refusing.
    await coverWithCap({ capAmount: '10000' });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      origin: 'https://api.example',
      chainId: 8453,
      asset: USDC,
      amount: '10000',
      authorizedBy: 'cap',
      reservation,
      charged: true,
      custodyVersion: userPageCustodyVersion(7),
    });
    expect((await injectPaymentSignatureHandler({
      id: 1,
      webContentsId: 7,
      url: 'https://api.example/article',
      requestHeaders: {},
    }))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    // Cap is exhausted: the charge of the signed attempt took it all.
    expect(spentOnCap()).toBe('10000');

    const result = await detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));

    // No 307, no approval-needed event — receipt handler will log failed.
    expect(result).toBeNull();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:approval-needed', expect.anything());
  });

  test('loop guard: 402 on a request we already signed does NOT re-sign (server rejected the signature)', async () => {
    // Set up the "we already signed and injected" state: pending +
    // awaitingResponse both populated. This is what `injectPaymentSignatureHandler`
    // leaves on the map after attaching a PAYMENT-SIGNATURE to an
    // outgoing request — then the server returns 402 (rejected) and
    // we hit the detector again with the same (id, url).
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      origin: 'https://api.example',
      chainId: 8453,
      asset: USDC,
      amount: '10000',
      authorizedBy: 'cap',
      reservation,
      charged: true,
      custodyVersion: userPageCustodyVersion(7),
    });
    expect((await injectPaymentSignatureHandler({
      id: 1,
      webContentsId: 7,
      url: 'https://api.example/article',
      requestHeaders: {},
    }))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    // Cap still covers — without the guard the detector would re-sign.
    expect(spentOnCap()).toBe('10000');

    const result = await detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));

    // No re-sign, no 307; the receipt handler (next in the chain) will
    // see the failed signed attempt and log a `failed` row.
    expect(result).toBeNull();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
  });

  test('subresource cap-covered 402 with locked vault HOLDS the response open until x402:resume-unlock, then retries sign and returns 307', async () => {
    // The detector must NOT return null here — that would lose the
    // original fetch for vanilla `fetch()`/lazy-load/video callers that
    // don't retry. Hold the response open across user unlock instead.
    await coverWithCap();
    mockSignAndQueueRetry.mockReset()
      .mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE))
      .mockResolvedValueOnce(undefined);

    // Don't await — detector hangs on the wait entry.
    const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    // Yield for: sign-attempt-throw, catch, sendToHost, setPendingUnlockWait.
    await flushRetryMicrotasks();

    expect(mockHostSend).toHaveBeenCalledWith('x402:unlock-needed', {
      webContentsId: 7,
      origin: 'https://api.example',
    });
    expect(hasPendingUnlockWait(7)).toBe(true);
    // No resume token on the subresource path — the closure carries the snapshot.
    expect(consumePendingUnlockResume(7)).toBeNull();

    // User unlocks; IPC settles the wait. Detector retries sign → 307.
    settlePendingUnlockWait(7);

    const result = await handlerPromise;
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: { Location: ['https://api.example/article'] },
    });
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(2);
  });

  test('subresource cap-covered locked-vault: tab destruction aborts the wait → handler returns null without re-signing', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

    const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    expect(hasPendingUnlockWait(7)).toBe(true);

    cleanupWebContents(7);

    expect(hasPendingUnlockWait(7)).toBe(false);
    const result = await handlerPromise;
    expect(result).toBeNull();
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
  });

  test('subresource cap-covered locked-vault: if the second sign also fails locked, fires unlock-needed again and re-arms the wait', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset()
      .mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE))
      .mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE))
      .mockResolvedValueOnce(undefined);

    const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    expect(hasPendingUnlockWait(7)).toBe(true);

    settlePendingUnlockWait(7);
    await flushRetryMicrotasks();

    // Second sign also threw locked → new wait registered, second unlock-needed fired.
    expect(hasPendingUnlockWait(7)).toBe(true);
    const unlockCalls = mockHostSend.mock.calls.filter((c) => c[0] === 'x402:unlock-needed');
    expect(unlockCalls).toHaveLength(2);

    settlePendingUnlockWait(7);
    const result = await handlerPromise;
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: { Location: ['https://api.example/article'] },
    });
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(3);
  });

  test('subresource cap-covered locked-vault: the wait entry has a TTL so a same-tab navigation cannot strand it indefinitely', async () => {
    // Without this, a tab that navigates away without firing the
    // `destroyed` event (so cleanupWebContents never runs) leaves the
    // wait entry and the held-open onHeadersReceived sitting in memory.
    await coverWithCap();
    jest.useFakeTimers();
    try {
      mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

      const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
      // flushRetryMicrotasks reaches into queueMicrotask via Promise.resolve;
      // safe under fakeTimers (only setTimeout is faked).
      await flushRetryMicrotasks();
      expect(hasPendingUnlockWait(7)).toBe(true);

      // Advance past the 5-minute TTL (matches UNLOCK_RESUME_TTL_MS).
      jest.advanceTimersByTime(6 * 60 * 1000);

      expect(hasPendingUnlockWait(7)).toBe(false);
      const result = await handlerPromise;
      expect(result).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex's sixth review of #1599: an auto-paid subresource whose page was
  // left while the vault was unlocked ends unpaid, quietly, without a card.
  test('subresource cap-covered locked-vault: the page left while it waited, the retry refused as stale: null, no card, no error logged', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset()
      .mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE))
      .mockRejectedValueOnce(Object.assign(new Error('Not paid: the tab left the page'), { code: 'X402_STALE_AUTO_PAY' }));
    const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    settlePendingUnlockWait(7);
    await expect(handlerPromise).resolves.toBeNull();
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(2);
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed')).toEqual([]);
    expect(log.error.mock.calls.filter(([line]) => String(line).includes('[x402:auto-pay] sign failed'))).toEqual([]);
  });

  // Codex's seventh review of #1599, §2: an auto-paid fetch A whose cap
  // refusal (or unlock) answers after a newer charge B took the tab, or after
  // its page was left, ends unpaid: no card for it, B's record and wait kept.
  test.each([
    ['a cap refusal', () => Object.assign(new Error('no longer within the allowance'), { code: 'X402_CAP_NOT_COVERED' })],
    ['another account active', () => Object.assign(new Error('another account'), { code: 'X402_PAYER_CHANGED' })],
    ['a locked vault', () => new Error(VAULT_LOCKED_MESSAGE)],
  ])("subresource cap-covered: %s answering after another fetch's card took the tab: A ends, B stays", async (_label, refusal) => {
    await coverWithCap();
    let refuseA;
    mockSignAndQueueRetry.mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => (refuseA = () => reject(refusal()))));
    const a = detectPaymentRequiredHandler(detail({ id: 4201, resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    // B: a fetch on the same page to a site no cap covers, held for its card.
    void detectPaymentRequiredHandler(detail({ id: 4202, resourceType: 'xhr', url: 'https://other.example/data' }));
    await flushRetryMicrotasks();
    const b = getDetectedPayment(7);
    expect(b.url).toBe('https://other.example/data');
    expect(hasPendingApproval(b.detectionId)).toBe(true);
    const asked = mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed').length;
    refuseA();
    await expect(a).resolves.toBeNull();
    expect(getDetectedPayment(7)).toBe(b);
    expect(hasPendingApproval(b.detectionId)).toBe(true);
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed').length).toBe(asked);
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:unlock-needed', expect.anything());
  });

  test("subresource cap-covered: a cap refusal answering after the page was left: no card, no unlock", async () => {
    await coverWithCap();
    let refuseA;
    mockSignAndQueueRetry.mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => (refuseA = () => reject(Object.assign(new Error('cap'), { code: 'X402_CAP_NOT_COVERED' })))));
    const a = detectPaymentRequiredHandler(detail({ id: 4203, resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
    refuseA();
    await expect(a).resolves.toBeNull();
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed')).toEqual([]);
  });

  test('subresource cap-covered: another account active after an unlock (same page, still the charge): a new decision on the card', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(Object.assign(new Error('another account'), { code: 'X402_PAYER_CHANGED' }));
    void detectPaymentRequiredHandler(detail({ id: 4204, resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed')).toHaveLength(1);
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
  });

  // #1590: a failed auto-payment is not silent. Anything but a locked vault
  // hands the same charge to the approval card (no unlock loop), and the
  // page only gets its 402 if the user then rejects it.
  test('subresource cap-covered: non-vault-locked sign failure falls back to the approval card', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error('signTypedData reverted'));

    const handlerPromise = detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    await flushRetryMicrotasks();

    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
    expect(hasPendingUnlockWait(7)).toBe(false);
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:unlock-needed', expect.anything());
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
      webContentsId: 7,
      detectionId: 'req-1',
      resourceType: 'xhr',
    }));
    expect(hasPendingApproval('req-1')).toBe(true);

    settlePendingApproval('req-1', { approved: false });
    expect(await handlerPromise).toBeNull();
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
  });

  test('mainFrame cap-covered: non-vault-locked sign failure falls back to the approval card', async () => {
    const guest = { hostWebContents: { send: mockHostSend }, getURL: () => 'https://api.example/article' };
    webContents.fromId.mockImplementation(() => guest);
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error('signTypedData reverted'));

    await detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
    // The 402's own page commits.
    settlePendingPaymentsOnNavigation(7, 'https://api.example/article', 402);
    await new Promise((resolve) => setImmediate(resolve));
    await flushRetryMicrotasks();

    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
      webContentsId: 7,
      url: 'https://api.example/article',
    }));
    expect(getDetectedPayment(7)?.authorizedBy).toBe('manual');
  });

  // Codex on #1648: a navigation from another page to a covered 402 whose
  // auto-pay fails before that 402 commits. The card waits for the 402's
  // own commit, in either order, and a newer navigation, another charge on
  // the tab or its close drops it.
  describe('mainFrame cap-covered: a sign failure before the 402 commits', () => {
    const ARTICLE = 'https://api.example/article';
    let committed;
    const cards = () => mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed');

    beforeEach(async () => {
      cleanupWebContents(7);
      committed = 'https://elsewhere.example/';
      // One guest object: custody is read per guest.
      const guest = { hostWebContents: { send: mockHostSend }, getURL: () => committed };
      webContents.fromId.mockImplementation(() => guest);
      await coverWithCap();
    });
    afterEach(() => cleanupWebContents(7));

    // A navigation to the 402 starts, its headers come and the auto-pay
    // fails at once; `commitFirst`: the 402's document commits before that.
    async function failFast({ commitFirst = false, id = 5101 } = {}) {
      noteNavigationStart(7);
      mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error('Payment::new refused the asset'));
      await detectPaymentRequiredHandler(detail({ id, resourceType: 'mainFrame' }));
      if (commitFirst) {
        committed = ARTICLE;
        settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      }
      await new Promise((resolve) => setImmediate(resolve));
      await flushRetryMicrotasks();
      expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
    }

    test('the 402 commits after the failure: the card goes up at that commit', async () => {
      await failFast();
      expect(cards()).toEqual([]);
      expect(getDetectedPayment(7)?.url).toBe(ARTICLE);
      committed = ARTICLE;
      settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      expect(cards()).toEqual([['x402:approval-needed', expect.objectContaining({ webContentsId: 7, url: ARTICLE })]]);
      expect(getDetectedPayment(7)?.authorizedBy).toBe('manual');
    });

    // A reload: the old document has the 402's URL too, and is not the
    // page that asked; the card waits for the 402's commit all the same.
    test('a reload of the same URL: no card on the old document, the card at the 402\'s commit', async () => {
      committed = ARTICLE;
      await failFast();
      expect(cards()).toEqual([]);
      expect(getDetectedPayment(7)?.url).toBe(ARTICLE);
      settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      expect(cards()).toEqual([['x402:approval-needed', expect.objectContaining({ webContentsId: 7, url: ARTICLE })]]);
      expect(getDetectedPayment(7)?.authorizedBy).toBe('manual');
    });

    test('the 402 commits before the failure: the card goes up at once', async () => {
      await failFast({ commitFirst: true });
      expect(cards()).toEqual([['x402:approval-needed', expect.objectContaining({ webContentsId: 7, url: ARTICLE })]]);
      expect(getDetectedPayment(7)?.authorizedBy).toBe('manual');
      // Nothing waits for a later commit.
      settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      expect(cards()).toHaveLength(1);
    });

    test.each([
      ['a newer navigation starts', () => noteNavigationStart(7)],
      ['another page commits', () => settlePendingPaymentsOnNavigation(7, 'https://other.example/', 200)],
      ['the tab closes', () => cleanupWebContents(7)],
    ])('%s before the 402 commits: no card, and the charge is dropped', async (_label, then) => {
      await failFast();
      then();
      committed = ARTICLE;
      settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      expect(cards()).toEqual([]);
      expect(getDetectedPayment(7)?.authorizedBy).not.toBe('manual');
    });

    test("another charge takes the tab before the 402 commits: no card for the old one", async () => {
      await failFast();
      const old = getDetectedPayment(7).chargeId;
      // A newer 402 of the tab's (its auto-pay held open), then a commit.
      mockSignAndQueueRetry.mockReset().mockReturnValueOnce(new Promise(() => {}));
      await detectPaymentRequiredHandler(detail({ id: 5102, resourceType: 'mainFrame' }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
      expect(getDetectedPayment(7).chargeId).not.toBe(old);
      committed = ARTICLE;
      settlePendingPaymentsOnNavigation(7, ARTICLE, 402);
      expect(cards()).toEqual([]);
    });
  });

  test('a tab in Agent custody never auto-pays from a covering cap; the charge goes to the approval card', async () => {
    const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
    const guest = { hostWebContents: { send: mockHostSend } };
    webContents.fromId.mockImplementation(() => guest);
    setAgentPageCustody(guest, true);
    await coverWithCap();
    try {
      detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
      expect(getDetectedPayment(7)?.authorizedBy).toBeUndefined();
      expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
        webContentsId: 7,
      }));
    } finally {
      setAgentPageCustody(guest, false);
    }
  });

  test.each([
    ['names no live guest', () => undefined],
    ['names a guest already destroyed', () => ({ hostWebContents: { send: mockHostSend }, isDestroyed: () => true })],
  ])('a request whose id %s never auto-pays from a covering cap', async (_label, guestFor) => {
    webContents.fromId.mockImplementation(guestFor);
    await coverWithCap();
    detectPaymentRequiredHandler(detail({ resourceType: 'xhr' }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(getDetectedPayment(7)?.authorizedBy).toBeUndefined();
  });

  test('a request with no webContentsId (a service worker) is ignored, never paid', async () => {
    await coverWithCap();
    await expect(detectPaymentRequiredHandler(detail({ webContentsId: undefined }))).resolves.toBeNull();
    await expect(detectPaymentRequiredHandler(detail({ webContentsId: -1 }))).resolves.toBeNull();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
  });

  test('auto-pay: when an active cap covers the charge, calls signAndQueueRetry with a detection snapshot and authorizedBy=cap', async () => {
    await coverWithCap();
    // Use real timers so the setImmediate inside the auto-pay branch
    // actually fires.
    detectPaymentRequiredHandler(detail({ id: 4242, resourceType: 'mainFrame' }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, {
      detection: expect.objectContaining({
        url: 'https://api.example/article',
        requirements: sampleRequirements,
        resourceType: 'mainFrame',
        // The detection the core's charge is keyed to (`x402.authorize`).
        detectionId: 'req-4242',
      }),
      authorizedBy: 'cap',  // matches AUTHORIZED_BY.CAP
    });
    // Nothing charged at the decision: the core charges the cap as it
    // signs (#1024), in the sign flow.
    expect(spentOnCap()).toBe('0');
    // No card, and no spend-counter event from the detector.
    expect(mockHostSend).not.toHaveBeenCalled();
  });

  test('auto-pay: a locked-vault failure on mainFrame asks the host renderer to unlock AND stashes a resume token with the original snapshot', async () => {
    // mainFrame-specific: the setImmediate dispatch loses the detector
    // closure by the time the user unlocks, so the snapshot has to live
    // in the resume token. (Subresource keeps the snapshot in the
    // awaiting detector's closure — see the wait-loop tests above.)
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

    detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
    await new Promise((resolve) => {
      // Two setImmediate ticks: one to fire signAndQueueRetry, one for
      // the catch handler's microtask + sendToHost call.
      setImmediate(() => setImmediate(() => {
        expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, expect.objectContaining({
          detection: expect.objectContaining({ url: 'https://api.example/article' }),
        }));
        expect(mockHostSend).toHaveBeenCalledWith('x402:unlock-needed', {
          webContentsId: 7,
          origin: 'https://api.example',
        });
        // Resume token captures the original detection + CAP authorization
        // so a newer 402 replacing detectedPayments[7] while the user
        // unlocks can't redirect the resume to sign a different charge.
        const resume = consumePendingUnlockResume(7);
        expect(resume).not.toBeNull();
        expect(resume.detection).toEqual(expect.objectContaining({
          url: 'https://api.example/article',
          requirements: sampleRequirements,
        }));
        expect(resume.authorizedBy).toBe('cap');
        resolve();
      }));
    });
  });

  test("auto-pay: the cap no longer covers it, but the tab left the page meanwhile: nothing reloads the old page", async () => {
    await coverWithCap();
    const { webContents } = require('electron');
    const loadURL = jest.fn().mockResolvedValue();
    let refuse;
    mockSignAndQueueRetry.mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => (refuse = reject)));
    detectPaymentRequiredHandler(detail({ id: 4243, resourceType: 'mainFrame' }));
    webContents.fromId.mockImplementation(() => ({ hostWebContents: { send: mockHostSend }, loadURL }));
    for (let i = 0; i < 10 && typeof refuse !== 'function'; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry.mock.calls.length).toBe(1);
    expect(typeof refuse).toBe('function');
    // The 402 page commits, then the user goes elsewhere in that tab.
    settlePendingPaymentsOnNavigation(7, 'https://api.example/article', 402);
    settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
    mockHostSend.mockClear();
    refuse(Object.assign(new Error('cap no longer covers it'), { code: 'X402_CAP_NOT_COVERED' }));
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    // Neither a reload of the old page nor a card for its charge.
    expect(loadURL).not.toHaveBeenCalled();
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed')).toEqual([]);
    webContents.fromId.mockImplementation(() => ({ hostWebContents: { send: mockHostSend } }));
  });

  test("auto-pay: a stale payment's own error (the tab moved on) brings neither a reload nor a card", async () => {
    await coverWithCap();
    const { webContents } = require('electron');
    const loadURL = jest.fn().mockResolvedValue();
    mockSignAndQueueRetry
      .mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('Not paid: the tab left the page'), { code: 'X402_STALE_AUTO_PAY' }));
    const log = require('../logger');
    log.info.mockClear();
    log.error.mockClear();
    detectPaymentRequiredHandler(detail({ id: 4244, resourceType: 'mainFrame' }));
    webContents.fromId.mockImplementation(() => ({ hostWebContents: { send: mockHostSend }, loadURL }));
    mockHostSend.mockClear();
    for (let i = 0; i < 10 && mockSignAndQueueRetry.mock.calls.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
    expect(loadURL).not.toHaveBeenCalled();
    expect(mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed')).toEqual([]);
    // Taken as what it is, by its own branch: a payment no longer the
    // page's, not a failure to report.
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('[x402:auto-pay] not paid: Not paid: the tab left the page'));
    expect(log.error.mock.calls.filter(([line]) => String(line).includes('[x402:auto-pay] failed'))).toEqual([]);
    webContents.fromId.mockImplementation(() => ({ hostWebContents: { send: mockHostSend } }));
  });

  test('a tab\'s navigation mark counts its main-frame commits: its own 402 document once, nothing else', () => {
    const tab = 9123;
    const mark = navigationMark(tab);
    const page = { resourceType: 'mainFrame', url: 'https://api.example/article' };
    expect(navigatedAwaySince(tab, page, mark)).toBe(false);
    settlePendingPaymentsOnNavigation(tab, 'https://api.example/article#top', 402);
    expect(navigatedAwaySince(tab, page, mark)).toBe(false);
    // A reload's second 402 of the same URL is a newer navigation.
    settlePendingPaymentsOnNavigation(tab, 'https://api.example/article', 402);
    expect(navigatedAwaySince(tab, page, mark)).toBe(true);
    expect(navigatedAwaySince(tab, page, navigationMark(tab) - 1)).toBe(false);
    // The same URL without a 402, or a subresource's page with any commit.
    const after = navigationMark(tab);
    settlePendingPaymentsOnNavigation(tab, 'https://api.example/article', 200);
    expect(navigatedAwaySince(tab, page, after)).toBe(true);
    expect(navigatedAwaySince(tab, { resourceType: 'xhr', url: 'https://api.example/data' }, after)).toBe(true);
    cleanupWebContents(tab);
    expect(navigationMark(tab)).toBe(0);
  });

  // Codex's sixth review of #1599: a navigation that has started and not
  // committed yet leaves the page too, for the page's own 402 and a
  // subresource's alike; the start of the 402's own navigation is in its mark.
  test("a tab's start count: any main-frame start since the 402 leaves its page, before it commits", () => {
    const tab = 9124;
    noteNavigationStart(tab); // the 402's own navigation
    const page = { resourceType: 'mainFrame', url: 'https://api.example/article', startMark: navigationStarts(tab) };
    const fetch = { resourceType: 'xhr', url: 'https://api.example/data', startMark: navigationStarts(tab) };
    const mark = navigationMark(tab);
    settlePendingPaymentsOnNavigation(tab, 'https://api.example/article', 402);
    expect(navigatedAwaySince(tab, page, mark)).toBe(false);
    noteNavigationStart(tab);
    expect(navigatedAwaySince(tab, page, mark)).toBe(true);
    expect(navigatedAwaySince(tab, fetch, navigationMark(tab))).toBe(true);
    // A detection without a start mark is judged by its commits alone.
    expect(navigatedAwaySince(tab, { ...page, startMark: undefined }, mark)).toBe(false);
    cleanupWebContents(tab);
    expect(navigationStarts(tab)).toBe(0);
  });

  test('a detection carries both marks from its 402: a card\'s record, and an auto-pay\'s record once the cap refuses it', async () => {
    const tab = 7;
    noteNavigationStart(tab);
    noteNavigationStart(tab);
    settlePendingPaymentsOnNavigation(tab, 'https://elsewhere.example/', 200);
    const marks = { navigationMark: navigationMark(tab), startMark: navigationStarts(tab) };
    void detectPaymentRequiredHandler(detail({ id: 4101, url: 'https://api.example/segment/9' }));
    expect(getDetectedPayment(tab)).toMatchObject(marks);
    cleanupWebContents(tab);

    // The over-cap record: a covered fetch the core refuses goes to its card,
    // still marked from its 402.
    noteNavigationStart(tab);
    settlePendingPaymentsOnNavigation(tab, 'https://api.example/', 200);
    const overCapMarks = { navigationMark: navigationMark(tab), startMark: navigationStarts(tab) };
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(Object.assign(new Error('cap'), { code: 'X402_CAP_NOT_COVERED' }));
    void detectPaymentRequiredHandler(detail({ id: 4102, url: 'https://api.example/segment/10', resourceType: 'xhr' }));
    await flushRetryMicrotasks();
    expect(getDetectedPayment(tab)).toMatchObject({ ...overCapMarks, detectionId: 'req-4102' });
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(tab, expect.objectContaining({ detection: expect.objectContaining(overCapMarks) }));
    cleanupWebContents(tab);
  });

  test('consumePendingUnlockResume returns null past the TTL', async () => {
    // mainFrame keeps the legacy resume-token path (setImmediate dispatch
    // loses the detector closure, so the snapshot is stashed for the IPC
    // to consume on unlock). The subresource path keeps its snapshot in
    // the awaiting detector's closure and doesn't stash a token at all.
    const realNow = Date.now;
    const t0 = realNow();
    Date.now = () => t0;
    try {
      await coverWithCap();
      mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));
      detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
      await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
      // The token was stashed (the unlock prompt goes with it).
      expect(mockHostSend).toHaveBeenCalledWith('x402:unlock-needed', expect.anything());

      // Jump past the 5-minute TTL.
      Date.now = () => t0 + 6 * 60 * 1000;
      expect(consumePendingUnlockResume(7)).toBeNull();
    } finally {
      Date.now = realNow;
    }
  });

  test('cleanupWebContents drops a stashed mainFrame resume token for the closed tab', async () => {
    await coverWithCap();
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));
    detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    // The token was stashed (the unlock prompt goes with it).
    expect(mockHostSend).toHaveBeenCalledWith('x402:unlock-needed', expect.anything());

    cleanupWebContents(7);
    expect(consumePendingUnlockResume(7)).toBeNull();
  });

  test('accepts a V1 PaymentRequired payload from X-PAYMENT-REQUIRED', () => {
    detectPaymentRequiredHandler(detail({
      responseHeaders: { 'X-PAYMENT-REQUIRED': [sampleRequirementsV1B64] },
    }));
    expect(getDetectedPayment(7)?.requirements.x402Version).toBe(1);
  });

  test('header lookup is case-insensitive (servers vary on casing)', () => {
    detectPaymentRequiredHandler(detail({
      responseHeaders: { 'payment-required': [sampleRequirementsB64] },
    }));
    expect(getDetectedPayment(7)).not.toBeNull();
  });

  test('ignores non-402 responses even with PAYMENT-REQUIRED header', () => {
    detectPaymentRequiredHandler(detail({
      statusLine: 'HTTP/1.1 200 OK',
    }));
    expect(getDetectedPayment(7)).toBeNull();
  });

  test('ignores 402 with no payment header (body-only V1 servers fall through here)', () => {
    detectPaymentRequiredHandler(detail({ responseHeaders: {} }));
    expect(getDetectedPayment(7)).toBeNull();
  });

  test('ignores 402 with an unparseable payment header', () => {
    detectPaymentRequiredHandler(detail({
      responseHeaders: { 'PAYMENT-REQUIRED': ['!!not base64!!'] },
    }));
    expect(getDetectedPayment(7)).toBeNull();
  });

  test('ignores 402 with no webContentsId (service worker, favicon discovery, …)', () => {
    detectPaymentRequiredHandler(detail({ webContentsId: undefined }));
    detectPaymentRequiredHandler(detail({ webContentsId: -1 }));
    expect(mockHostSend).not.toHaveBeenCalled();
  });

  // R1-M1 on #462: a CCIP-Read GET's path is `{sender}/{data}` — the name
  // being resolved — and it now reaches this listener (net.request, no
  // webContents). An unattributed 402 is logged by URL; the app's own gateway
  // dial must not be.
  test("never logs (or acts on) a 402 answering the app's own gateway dial", async () => {
    const url = 'https://gw.example/0xresolver/0x0a7365637265746e616d650365746800.json';
    let request;
    const pending = netGatewayFetch(
      url,
      {},
      { requestImpl: (options) => (request = new FakeClientRequest(options)) }
    );
    log.info.mockClear();
    await detectPaymentRequiredHandler(detail({ url, webContentsId: undefined }));
    expect(log.info).not.toHaveBeenCalled();
    expect(mockHostSend).not.toHaveBeenCalled();
    request.emit('error', new Error('net::ERR_FAILED'));
    await pending.catch(() => {});
    // Control: once no dial of ours is in flight, the unattributed-402 line
    // is back (so the assertion above isn't vacuous).
    await detectPaymentRequiredHandler(detail({ url, webContentsId: undefined }));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('not tied to a webContents'));
  });

  test('separates detections by webContentsId (different tabs)', () => {
    detectPaymentRequiredHandler(detail({ webContentsId: 7 }));
    detectPaymentRequiredHandler(detail({
      webContentsId: 8,
      url: 'https://other.example/page',
    }));

    expect(getDetectedPayment(7)?.url).toBe('https://api.example/article');
    expect(getDetectedPayment(8)?.url).toBe('https://other.example/page');
  });

  test('a fresh detection on the same tab replaces the prior one', () => {
    detectPaymentRequiredHandler(detail({ url: 'https://api.example/article-1' }));
    detectPaymentRequiredHandler(detail({ url: 'https://api.example/article-2' }));
    expect(getDetectedPayment(7)?.url).toBe('https://api.example/article-2');
  });

  test('clearDetectedPayment wipes a single tab', async () => {
    detectPaymentRequiredHandler(detail());
    clearDetectedPayment(7);
    expect(getDetectedPayment(7)).toBeNull();
  });
});

// === WP7.1: approval-card subresource path (Option α) ====================

describe('approval-card subresource path (await user decision, then 307)', () => {
  const detail = (overrides = {}) => ({
    id: 1001,
    webContentsId: 7,
    url: 'https://api.example/segment/0',
    statusLine: 'HTTP/1.1 402 Payment Required',
    responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    resourceType: 'xhr',
    ...overrides,
  });

  test('mints a detectionId and includes it + resourceType in the approval-needed event payload', async () => {
    // No cap in the core (beforeEach) → approval card path.
    // Don't await the detector — it will hang on the approval Promise.
    detectPaymentRequiredHandler(detail());
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
      webContentsId: 7,
      url: 'https://api.example/segment/0',
      detectionId: 'req-1001',
      // resourceType in the payload is what tells the renderer to use
      // x402:reject (subresource) rather than x402:cancel (mainFrame).
      resourceType: 'xhr',
    }));
    abortPendingApproval('req-1001', new Error('test cleanup'));
  });

  test('on approve: signs with MANUAL authorization, returns 307, and fires approval-result success event', async () => {
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: true });

    const result = await handlerPromise;
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: { Location: ['https://api.example/segment/0'] },
    });
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, expect.objectContaining({
      detection: expect.objectContaining({ url: 'https://api.example/segment/0' }),
      authorizedBy: 'manual',
    }));
    // P2: detector signals completion so the sidebar can close the card.
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', {
      detectionId: 'req-1001',
      success: true,
    });
  });

  // The sidebar's signature-flight lock is released ONLY by
  // x402:approval-result. Addressing that event through the paying tab's
  // webContents (the old sendToHost) meant closing the tab while the
  // device prompt was up dropped it — leaking the lock and bricking the
  // whole sidebar until restart. The host is bound at detection time and
  // outlives the tab, so the settle always lands.
  test('delivers approval-result after the paying tab is destroyed mid-signature', async () => {
    let settleSign;
    mockSignAndQueueRetry.mockReset().mockImplementation(
      () => new Promise((resolve) => { settleSign = resolve; })
    );

    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();
    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();
    // Signature is on the device: nothing left to abort in main.
    expect(hasPendingApproval('req-1001')).toBe(false);

    // User closes the paying tab. The guest webContents is gone, so the
    // tab can no longer be used to find the sidebar's window.
    cleanupWebContents(7);
    webContents.fromId.mockReturnValue(undefined);
    mockHostSend.mockClear();

    settleSign();
    await handlerPromise;

    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', {
      detectionId: 'req-1001',
      success: true,
    });
  });

  test('destroying the paying tab cancels its card so a held signature lock is released', async () => {
    let settleSign;
    mockSignAndQueueRetry.mockReset().mockImplementation(
      () => new Promise((resolve) => { settleSign = resolve; })
    );

    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();
    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();
    mockHostSend.mockClear();

    cleanupWebContents(7);

    // `cancelled` tells the card to tear down rather than offer a retry
    // against a detection nothing can settle — and that teardown is what
    // releases the sidebar, without waiting on the device.
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', {
      detectionId: 'req-1001',
      success: false,
      cancelled: true,
      error: 'The tab that requested this payment was closed.',
    });

    settleSign();
    await handlerPromise;
  });

  test('destroying the tab while the user is still deciding cancels the card too', async () => {
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();
    expect(hasPendingApproval('req-1001')).toBe(true);
    mockHostSend.mockClear();

    cleanupWebContents(7);

    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', expect.objectContaining({
      detectionId: 'req-1001',
      cancelled: true,
    }));
    expect(hasPendingApproval('req-1001')).toBe(false);
    await expect(handlerPromise).resolves.toBeNull();
  });

  test('a tab with no x402 card in play sends nothing on destroy', () => {
    cleanupWebContents(99);
    expect(mockHostSend).not.toHaveBeenCalled();
  });

  test('manual approval preserves captured Range requestShape for the signed retry key', async () => {
    captureRequestContextHandler({
      id: 1001,
      webContentsId: 7,
      method: 'GET',
      url: 'https://api.example/segment/0',
      requestHeaders: { Range: 'bytes=0-99' },
      resourceType: 'xhr',
    });
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: true });

    await handlerPromise;
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, expect.objectContaining({
      detection: expect.objectContaining({
        url: 'https://api.example/segment/0',
        requestShape: {
          method: 'GET',
          range: 'bytes=0-99',
        },
      }),
      authorizedBy: 'manual',
    }));
  });

  test('pending subresource approvals expire so held response callbacks cannot hang forever', async () => {
    jest.useFakeTimers();
    try {
      const handlerPromise = detectPaymentRequiredHandler(detail());
      await Promise.resolve();
      expect(hasPendingApproval('req-1001')).toBe(true);

      jest.advanceTimersByTime(6 * 60 * 1000);
      await flushRetryMicrotasks();

      expect(hasPendingApproval('req-1001')).toBe(false);
      expect(getDetectedPayment(7)).toBeNull();
      expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', {
        detectionId: 'req-1001',
        success: false,
        error: 'Approval expired. Reload the resource to retry.',
        // Ended: its card offers no Pay (#1599).
        code: 'X402_EXPIRED',
      });
      await expect(handlerPromise).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex's seventh review of #1599, §2: a failed signature is offered again
  // only while the request is still the page's and the tab's.
  test.each([
    ['another fetch\'s 402 took the tab', () => {
      void detectPaymentRequiredHandler(detail({ id: 1002, url: 'https://api.example/segment/1' }));
    }, 'X402_SUPERSEDED'],
    ['the page was left', () => settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200), 'X402_STALE_AUTO_PAY'],
  ])('a sign failure after %s while it was signed: not re-armed, and the card hears why', async (_label, change, code) => {
    let fail;
    mockSignAndQueueRetry.mockReset().mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = () => reject(new Error('core busy')))));
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();
    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();
    change();
    await flushRetryMicrotasks();
    fail();
    await expect(handlerPromise).resolves.toBeNull();
    expect(hasPendingApproval('req-1001')).toBe(false);
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', expect.objectContaining({ detectionId: 'req-1001', success: false, code }));
    abortPendingApproval('req-1002', new Error('test cleanup'));
  });

  test('on sign failure AFTER approve: fires approval-result error event AND keeps the held response open (retry loop)', async () => {
    // Detector loops on sign failure — re-arms pendingApproval so the
    // renderer's restored card can submit again after the user fixes
    // the cause (typically: unlocks the vault). This test verifies the
    // failure event fires AND the handler does NOT resolve until the
    // user makes a final decision in a follow-up iteration.
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: true });
    // Yield enough times for: decision-resolve, sign-throw, catch,
    // sendToHost, loop iter, new setPendingApproval.
    await flushRetryMicrotasks();

    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result', {
      detectionId: 'req-1001',
      success: false,
      error: VAULT_LOCKED_MESSAGE,
    });
    // A new pending approval entry exists so the user's next click can
    // submit again. The handler is still awaiting it.
    expect(hasPendingApproval('req-1001')).toBe(true);

    // End the test cleanly by rejecting the second iteration.
    settlePendingApproval('req-1001', { approved: false });
    const result = await handlerPromise;
    expect(result).toBeNull();
  });

  test('retry loop: sign failure followed by a successful second click → returns 307; original load resumes', async () => {
    mockSignAndQueueRetry.mockReset()
      .mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE))
      .mockResolvedValueOnce(undefined);

    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    // First click: user thought the vault was unlocked but it wasn't.
    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();

    // Renderer would have restored the card; user unlocks; clicks again.
    expect(hasPendingApproval('req-1001')).toBe(true);
    settlePendingApproval('req-1001', { approved: true });

    const result = await handlerPromise;
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: { Location: ['https://api.example/segment/0'] },
    });
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(2);
    // Both events fired: failure then success.
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result',
      expect.objectContaining({ success: false }));
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-result',
      expect.objectContaining({ success: true }));
  });

  test('retry loop: sign failure followed by Reject on the second click → returns null', async () => {
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();

    // User clicks Reject the second time around.
    settlePendingApproval('req-1001', { approved: false });

    const result = await handlerPromise;
    expect(result).toBeNull();
    // Sign was only attempted once (the second iteration short-circuited
    // on the reject before reaching signAndQueueRetry).
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
  });

  test('retry loop: sign failure followed by tab destroy → returns null', async () => {
    mockSignAndQueueRetry.mockReset().mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: true });
    await flushRetryMicrotasks();

    expect(hasPendingApproval('req-1001')).toBe(true);
    cleanupWebContents(7);

    const result = await handlerPromise;
    expect(result).toBeNull();
  });

  test('on reject: returns null so the page sees the 402', async () => {
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    settlePendingApproval('req-1001', { approved: false });

    const result = await handlerPromise;
    expect(result).toBeNull();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
  });

  test("the approval's confirmation, which binds its grant for the core, rides through to signAndQueueRetry", async () => {
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();

    // As x402:approve holds it (`confirmationFor`): the core's token, and
    // the entry and grant it binds.
    const confirmation = {
      token: 'f'.repeat(64),
      kind: 'x402-payment',
      account: 3,
      payload: {
        detection: { tab: 7, id: 'req-1001', url: 'https://api.example/segment/0' },
        accept_index: 0,
        accept: sampleRequirements.accepts[0],
        grant: { cap_amount: '10000000', window_seconds: 30 * 24 * 60 * 60 },
      },
    };
    settlePendingApproval('req-1001', {
      approved: true,
      grant: { capAmount: '10000000', windowSeconds: 30 * 24 * 60 * 60 },
      selectedAcceptIndex: 0,
      walletIndex: 3,
      confirmation,
    });

    await handlerPromise;
    // The grant rides inside the token, never beside it: the core writes
    // the cap the token binds.
    expect(mockSignAndQueueRetry).toHaveBeenCalledWith(7, {
      detection: {
        url: 'https://api.example/segment/0',
        requirements: sampleRequirements,
        detectionId: 'req-1001',
        resourceType: 'xhr',
        requestShape: { method: 'GET', range: null },
        // Its 402's marks: a page left meanwhile is paid nothing (#1599).
        navigationMark: 0,
        startMark: 0,
      },
      authorizedBy: 'manual',
      confirmation,
      walletIndex: 3,
    });
  });

  test('a newer 402 on the same tab aborts the older pending approval (single-card UI)', async () => {
    const firstPromise = detectPaymentRequiredHandler(detail({ id: 1001, url: 'https://api.example/segment/0' }));
    await Promise.resolve();
    expect(hasPendingApproval('req-1001')).toBe(true);

    // Newer 402 fires.
    const secondPromise = detectPaymentRequiredHandler(detail({ id: 1002, url: 'https://api.example/segment/1' }));
    await Promise.resolve();

    // Older entry gone, newer entry in place.
    expect(hasPendingApproval('req-1001')).toBe(false);
    expect(hasPendingApproval('req-1002')).toBe(true);

    // First handler resolved as null (aborted).
    expect(await firstPromise).toBeNull();

    // Clean up the second.
    settlePendingApproval('req-1002', { approved: false });
    expect(await secondPromise).toBeNull();
  });

  test('tab destruction aborts the pending approval (the dispatcher callback releases instead of hanging)', async () => {
    const handlerPromise = detectPaymentRequiredHandler(detail());
    await Promise.resolve();
    expect(hasPendingApproval('req-1001')).toBe(true);

    cleanupWebContents(7);

    expect(hasPendingApproval('req-1001')).toBe(false);
    expect(await handlerPromise).toBeNull();
  });

  test('mainFrame: NOT awaited; existing behaviour — event fires and handler returns null synchronously', async () => {
    // mainFrame keeps the legacy path: page sees the 402, user clicks
    // Approve later, x402:approve IPC fires wc.loadURL.
    const result = await detectPaymentRequiredHandler(detail({ resourceType: 'mainFrame' }));
    expect(result).toBeNull();
    expect(hasPendingApproval('req-1001')).toBe(false);
    expect(mockHostSend).toHaveBeenCalledWith('x402:approval-needed', expect.objectContaining({
      detectionId: 'req-1001',
    }));
  });

  test('falls back to a generated detectionId when details.id is missing', async () => {
    detectPaymentRequiredHandler(detail({ id: undefined }));
    // mockHostSend is host.send(channel, payload) → [channel, payload]
    const call = mockHostSend.mock.calls.find((c) => c[0] === 'x402:approval-needed');
    const payload = call?.[1];
    expect(payload?.detectionId).toMatch(/^gen-/);
    // Clean up.
    abortPendingApproval(payload.detectionId, new Error('test cleanup'));
  });
});

// === setPendingPayment validation ========================================

describe('setPendingPayment input validation', () => {
  test('throws on an unrecognised header name (catches WP4 typos)', () => {
    expect(() => setPendingPayment(7, 'https://x.example/', {
      header: 'PAYMENT-SIGNAURE', // typo
      value: 'eyJ...',
    })).toThrow(/invalid pending-payment header/);
  });

  test('throws on null/undefined value', () => {
    expect(() => setPendingPayment(7, 'https://x.example/', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: '',
    })).toThrow(/non-empty string/);
  });

  test('accepts the two canonical signature header names', () => {
    expect(() => setPendingPayment(7, 'https://x.example/', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'eyJ...',
    })).not.toThrow();
    expect(() => setPendingPayment(7, 'https://x.example/', {
      header: X402_HEADERS.SIGNATURE_V1,
      value: 'eyJ...',
    })).not.toThrow();
  });
});

// === injectPaymentSignatureHandler =======================================

describe('injectPaymentSignatureHandler', () => {
  const detail = (overrides = {}) => ({
    webContentsId: 7,
    url: 'https://api.example/article',
    requestHeaders: { Accept: 'text/html' },
    ...overrides,
  });

  test('attaches PAYMENT-SIGNATURE when a V2 pending payment exists', async () => {
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'eyJwYXlsb2FkIjp7fX0=',
    });

    const result = await injectPaymentSignatureHandler(detail());
    expect(result).toEqual({
      requestHeaders: {
        Accept: 'text/html',
        'PAYMENT-SIGNATURE': 'eyJwYXlsb2FkIjp7fX0=',
      },
    });
  });

  test('attaches X-PAYMENT when the pending entry is a V1 payload', async () => {
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V1,
      value: 'eyJwYXlsb2FkIjp7fX0=',
    });
    const result = await injectPaymentSignatureHandler(detail());
    expect(result.requestHeaders['X-PAYMENT']).toBeDefined();
    expect(result.requestHeaders['PAYMENT-SIGNATURE']).toBeUndefined();
  });

  test('one-shot: a second request to the same URL gets no injection', async () => {
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
    });
    expect(await injectPaymentSignatureHandler(detail())).not.toBeNull();
    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
  });

  test('passes through when there is no pending payment', async () => {
    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
  });

  test('only fires for the exact (webContentsId, url) pair', async () => {
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
    });

    // Wrong tab — pass through.
    expect(await injectPaymentSignatureHandler(detail({ webContentsId: 9 }))).toBeNull();
    // Wrong URL — pass through.
    expect(await injectPaymentSignatureHandler(detail({
      url: 'https://api.example/different',
    }))).toBeNull();
    // The original pending payment must still be there, not consumed.
    expect(await injectPaymentSignatureHandler(detail())).not.toBeNull();
  });

  // The identity core charges a cap as it signs (#1024, `x402.authorize`):
  // the injector charges nothing. It withholds an auto-pay without the
  // core's charge, or whose cap has gone since (as the core last reported
  // it), and settles each charge with the core (`x402.settle`): `sent` once
  // its header is attached, `withheld` for anything it drops unsent, which
  // gives the charge back to the cap it was taken from.
  const capSigned = (reservation, extra = {}) => ({
    header: X402_HEADERS.SIGNATURE_V2,
    value: 'sig',
    origin: ORIGIN,
    chainId: CHAIN,
    asset: USDC,
    amount: '10000',
    authorizedBy: 'cap',
    reservation,
    charged: true,
    custodyVersion: userPageCustodyVersion(7),
    ...extra,
  });

  // A cap of 20000 the core has charged 10000 for this payment.
  async function chargedByCore() {
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    expect(spentOnCap()).toBe('10000');
    mockCore.calls.length = 0;
    return reservation;
  }

  test('charges nothing at inject: the cap was charged before the sign, and the header that goes out keeps it', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation));

    const result = await injectPaymentSignatureHandler(detail());

    expect(result.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    await flushSettles();
    // The core is asked nothing but to keep the charge.
    expect(mockCore.calls.filter(({ method }) => method === 'x402.authorize')).toEqual([]);
    expect(coreSettles()).toEqual([{ reservation, outcome: 'sent' }]);
    expect(spentOnCap()).toBe('10000');
    expect(mockCore.openReservations()).toBe(0);
  });

  test('skips cap accounting when receipt context is incomplete (defensive)', async () => {
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      // no origin/chainId/asset/amount — production sign-flow always
      // stashes these, but the inject handler shouldn't blow up if a
      // test or future caller skips them.
    });
    expect((await injectPaymentSignatureHandler(detail()))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    await flushSettles();
    expect(mockCore.calls.filter(({ method }) => method.startsWith('x402.'))).toEqual([]);
  });

  test('manual authorization attaches the header whatever the state of a cap (user-explicit consent)', async () => {
    const reservation = await chargedByCore();
    // The cap the approved payment was charged to is revoked before the
    // retry: the click was the consent, not the cap.
    await caps.revoke(ORIGIN, CHAIN, USDC);
    expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toBeNull();
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation, { authorizedBy: 'manual' }));

    const result = await injectPaymentSignatureHandler(detail());

    expect(result.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    await flushSettles();
    expect(coreSettles()).toEqual([{ reservation, outcome: 'sent' }]);
  });

  test('cap authorization: a cap gone since the sign withholds the signature, settles it withheld and drops the entry', async () => {
    // The cap was revoked between the sign and the retry: the cap was the
    // only consent.
    const reservation = await chargedByCore();
    await caps.revoke(ORIGIN, CHAIN, USDC);
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation));

    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
    await flushSettles();
    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
    // Revoked, the cap takes nothing back: the core has no cap to give it to.
    expect(mockCore.cap(ORIGIN, CHAIN, USDC)).toBeNull();
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:cap-consumed', expect.anything());
    // One-shot drop even on withhold — a second inject attempt finds nothing.
    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
  });

  test('cap authorization with no charge withholds the signature', async () => {
    await coverWithCap();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      authorizedBy: 'cap',
      custodyVersion: userPageCustodyVersion(7),
    });

    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
    // One-shot drop even on withhold — a second inject attempt finds nothing.
    expect(await injectPaymentSignatureHandler(detail())).toBeNull();

    // Receipt context, and a cap that covers it, without the core's charge:
    // the same.
    setPendingPayment(7, 'https://api.example/article', capSigned(undefined, { charged: undefined }));
    expect(await injectPaymentSignatureHandler(detail())).toBeNull();
    await flushSettles();
    expect(mockCore.calls.filter(({ method }) => method.startsWith('x402.'))).toEqual([]);
    expect(spentOnCap()).toBe('0');
  });

  test('fires x402:cap-consumed at the host when a withheld signature gives its charge back', async () => {
    // Silent auto-pay (video segments, lazy paragraphs) never round-
    // trips through the renderer; without this event the sidebar's
    // auto-pay banner spend counter would stay stale until the next
    // page navigation. The cap expires between the sign and the retry:
    // main withholds the signature, and the core gives the charge back to
    // the cap it was taken from.
    const now = Math.floor(Date.now() / 1000);
    await coverWithCap({ capAmount: '20000', createdAt: now - 60, expiresAt: now + 2 });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation));
    const realNow = Date.now;
    Date.now = () => realNow() + 3000;
    try {
      expect(await injectPaymentSignatureHandler(detail())).toBeNull();
      await flushSettles();
    } finally {
      Date.now = realNow;
    }
    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
    expect(spentOnCap()).toBe('0');
    // Origin is the only field the renderer needs (to filter multi-tab
    // payments) — full cap state is pulled fresh on the refresh IPC.
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', {
      origin: 'https://api.example',
    });
  });

  test('does NOT fire x402:cap-consumed when a signature goes out: it was charged at the sign', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation));
    await injectPaymentSignatureHandler(detail());
    await flushSettles();
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:cap-consumed', expect.anything());
  });

  test('does NOT fire x402:cap-consumed for a manual pay without an existing cap (nothing to refresh)', async () => {
    setPendingPayment(7, 'https://api.example/article', capSigned(null, { authorizedBy: 'manual', charged: false }));
    await injectPaymentSignatureHandler(detail());
    await flushSettles();
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:cap-consumed', expect.anything());
    expect(coreSettles()).toEqual([]);
  });

  test('default (no authorizedBy field) treats as manual — backward-compatible', async () => {
    // No cap in the core, and no charge: a cap's signature would be withheld.
    setPendingPayment(7, 'https://api.example/article', capSigned(undefined, { authorizedBy: undefined, charged: undefined }));
    const result = await injectPaymentSignatureHandler(detail());
    expect(result?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
  });

  test('drops a stale pending entry past its TTL, does not attach the header, and gives its charge back', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, 'https://api.example/article', capSigned(reservation));
    // Jump Date.now past PENDING_TTL_MS (60s).
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const result = await injectPaymentSignatureHandler(detail());
      expect(result).toBeNull();
      await flushSettles();
      // Never sent: its charge goes back to the cap.
      expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
      expect(spentOnCap()).toBe('0');
      expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: 'https://api.example' });
    } finally {
      Date.now = realNow;
    }
  });

  test('lazy sweep on setPendingPayment drops previously-expired entries from the map', async () => {
    // Stash an entry, jump time past TTL, stash a fresh entry. The
    // fresh setPendingPayment should sweep the old one before adding.
    const reservation = await chargedByCore();
    setPendingPayment(7, 'https://api.example/old', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'old-sig',
      origin: ORIGIN,
      reservation,
      charged: true,
    });
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      setPendingPayment(7, 'https://api.example/new', {
        header: X402_HEADERS.SIGNATURE_V2,
        value: 'new-sig',
      });
      // The swept entry was never sent: its charge went back.
      await flushSettles();
      expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
      expect(spentOnCap()).toBe('0');
      // Old entry is gone (without this test even attempting to inject it).
      expect(await injectPaymentSignatureHandler({
        webContentsId: 7,
        url: 'https://api.example/old',
        requestHeaders: {},
      })).toBeNull();
      // New entry survives.
      const result = await injectPaymentSignatureHandler({
        webContentsId: 7,
        url: 'https://api.example/new',
        requestHeaders: {},
      });
      expect(result?.requestHeaders['PAYMENT-SIGNATURE']).toBe('new-sig');
    } finally {
      Date.now = realNow;
    }
  });
});

// === A cap's payment whose request ends while `sent` settles ============
//
// Codex round 5 on #1299: between taking a cap's payment for a request and
// the core's answer to `sent`, the request or its tab can end. The answer
// then attaches nothing (the header never went out, so the seller holds
// nothing and no record is written), and the payment's history slot goes
// back exactly once, whatever the answer.
describe("a cap's payment whose request ends while the core settles it sent", () => {
  const ARTICLE = `${ORIGIN}/article`;
  let open;
  let settle;

  beforeEach(async () => {
    mockAppendSlots.length = 0;
    mockReleaseSlot.mockClear();
    settle = mockCore.x402.settle;
  });

  afterEach(() => {
    mockCore.x402.settle = settle;
  });

  /** `sent` held until `open(fail)`: answered as the core would, or refused with `fail`. */
  function holdSent() {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    mockCore.x402.settle = async (params, ...rest) => {
      if (params?.outcome !== 'sent') return settle.call(mockCore.x402, params, ...rest);
      const fail = await gate;
      if (fail) throw fail;
      return settle.call(mockCore.x402, params, ...rest);
    };
    open = release;
  }

  async function signedAndHeld(slot) {
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    setPendingPayment(7, ARTICLE, {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      origin: ORIGIN,
      chainId: CHAIN,
      asset: USDC,
      amount: '10000',
      authorizedBy: 'cap',
      reservation,
      charged: true,
      historySlot: slot,
      custodyVersion: userPageCustodyVersion(7),
    });
    holdSent();
    const injecting = injectPaymentSignatureHandler({
      id: 2001,
      webContentsId: 7,
      url: ARTICLE,
      requestHeaders: {},
    });
    await flushSettles();
    return { reservation, injecting };
  }

  const later = () => {
    paymentResponseLoggingHandler({
      id: 2001,
      webContentsId: 7,
      url: ARTICLE,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {},
    });
    clearRequestContextHandler({ id: 2001 });
  };

  test.each([
    ['its request errored', () => clearRequestContextHandler({ id: 2001, error: 'net::ERR_ABORTED' })],
    ['its tab closed', () => cleanupWebContents(7)],
  ])('answered sent after %s: nothing attached or recorded, its slot released once', async (_name, end) => {
    const slot = { slot: 'held' };
    const { injecting } = await signedAndHeld(slot);
    end();
    open(null);
    expect(await injecting).toBeNull();
    later();
    await flushSettles();
    expect(mockAppendReceipt).not.toHaveBeenCalled();
    expect(mockReleaseSlot.mock.calls.filter(([s]) => s === slot)).toHaveLength(1);
    expect(mockAppendSlots).toEqual([]);
  });

  test.each([
    ['its request errored', () => clearRequestContextHandler({ id: 2001, error: 'net::ERR_ABORTED' })],
    ['its tab closed', () => cleanupWebContents(7)],
  ])('refused after %s: nothing attached or recorded, its charge back, its slot released once', async (_name, end) => {
    const slot = { slot: 'refused' };
    const { reservation, injecting } = await signedAndHeld(slot);
    end();
    open(Object.assign(new Error('The identity core is not running'), { code: 'core_unavailable' }));
    expect(await injecting).toBeNull();
    later();
    await flushSettles();
    expect(mockAppendReceipt).not.toHaveBeenCalled();
    expect(mockReleaseSlot.mock.calls.filter(([s]) => s === slot)).toHaveLength(1);
    expect(coreSettles()).toContainEqual({ reservation, outcome: 'withheld' });
    expect(spentOnCap()).toBe('0');
  });

  test('answered sent while its request is live: attached, and recorded once its response comes', async () => {
    const slot = { slot: 'live' };
    const { injecting } = await signedAndHeld(slot);
    open(null);
    expect((await injecting)?.requestHeaders?.[X402_HEADERS.SIGNATURE_V2]).toBe('sig');
    later();
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    expect(mockAppendSlots).toEqual([slot]);
    expect(mockReleaseSlot).not.toHaveBeenCalledWith(slot);
  });
});

// === Unsent signatures settle on their own (TTL timer, navigation) ======
//
// A signature the core charged a cap for and that never went out is
// settled `withheld` at its TTL by its own timer, whether or not the tab
// makes another request, and when its tab commits a navigation elsewhere.
// The paid retry itself still attaches it and settles it `sent`.
describe('unsent signatures settle without a further request', () => {
  const ARTICLE = `${ORIGIN}/article`;
  const retry = (overrides = {}) => ({
    webContentsId: 7,
    url: ARTICLE,
    requestHeaders: {},
    ...overrides,
  });
  const capSigned = (reservation) => ({
    header: X402_HEADERS.SIGNATURE_V2,
    value: 'sig',
    origin: ORIGIN,
    chainId: CHAIN,
    asset: USDC,
    amount: '10000',
    authorizedBy: 'cap',
    reservation,
    charged: true,
    custodyVersion: userPageCustodyVersion(7),
  });

  // A cap of 20000 the core has charged 10000 for this payment, with fake
  // timers from here on (setImmediate stays real for `flushSettles`).
  async function chargedByCore({ tab = 7 } = {}) {
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge({ tab });
    mockCore.calls.length = 0;
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    return reservation;
  }

  afterEach(() => {
    jest.useRealTimers();
  });

  test('an idle tab past the TTL settles its signature withheld, with no further stash or request', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));
    expect(spentOnCap()).toBe('10000');

    jest.advanceTimersByTime(59_000);
    await flushSettles();
    expect(coreSettles()).toEqual([]);

    jest.advanceTimersByTime(1_001);
    await flushSettles();
    // Nothing touched the Map: the entry's own timer settled it.
    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
    expect(spentOnCap()).toBe('0');
    expect(mockCore.openReservations()).toBe(0);
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: ORIGIN });
    // Gone: a late request carries no header.
    expect(await injectPaymentSignatureHandler(retry())).toBeNull();
    await flushSettles();
    expect(coreSettles()).toHaveLength(1);
  });

  test('a same-tab navigation away settles the signature withheld at once, and its timer is stopped', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));

    settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/');
    await flushSettles();

    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
    expect(spentOnCap()).toBe('0');
    expect(mockCore.openReservations()).toBe(0);
    // Coming back to the page later doesn't send the old signature.
    expect(await injectPaymentSignatureHandler(retry())).toBeNull();
    // Settled once: the TTL settles nothing more.
    jest.advanceTimersByTime(61_000);
    await flushSettles();
    expect(coreSettles()).toHaveLength(1);
  });

  test('a subresource signature is settled withheld when its page navigates to another URL', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, `${ORIGIN}/api/chunk`, capSigned(reservation), { method: 'GET', range: 'bytes=0-99' });

    settlePendingPaymentsOnNavigation(7, `${ORIGIN}/next-page`);
    await flushSettles();

    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
    expect(spentOnCap()).toBe('0');
  });

  test("another tab's navigation leaves the signature waiting for its retry", async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));

    settlePendingPaymentsOnNavigation(8, 'https://elsewhere.example/');
    await flushSettles();
    expect(coreSettles()).toEqual([]);

    expect((await injectPaymentSignatureHandler(retry()))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    await flushSettles();
    expect(coreSettles()).toEqual([{ reservation, outcome: 'sent' }]);
  });

  test('the paid retry still sends the header and settles sent; nothing is withheld at the TTL', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));

    // The 402 page commits after its auto-pay has signed, and the retry's
    // own navigation starts: both go to the URL the signature waits for.
    settlePendingPaymentsOnNavigation(7, ARTICLE);
    settlePendingPaymentsOnNavigation(7, `${ARTICLE}#section`);
    await flushSettles();
    expect(coreSettles()).toEqual([]);

    const result = await injectPaymentSignatureHandler(retry());
    expect(result?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
    // The retry commits.
    settlePendingPaymentsOnNavigation(7, ARTICLE);
    await flushSettles();
    expect(coreSettles()).toEqual([{ reservation, outcome: 'sent' }]);
    expect(spentOnCap()).toBe('10000');

    // Its timer was stopped when it was attached.
    jest.advanceTimersByTime(61_000);
    await flushSettles();
    expect(coreSettles()).toEqual([{ reservation, outcome: 'sent' }]);
    expect(spentOnCap()).toBe('10000');
  });

  test("a closed tab's signature is settled withheld once, and its timer is stopped", async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));

    cleanupWebContents(7);
    jest.advanceTimersByTime(61_000);
    await flushSettles();

    expect(coreSettles()).toEqual([{ reservation, outcome: 'withheld' }]);
  });

  test('clearing every pending payment stops their timers', async () => {
    const reservation = await chargedByCore();
    setPendingPayment(7, ARTICLE, capSigned(reservation));

    clearAllPendingPayments();
    expect(jest.getTimerCount()).toBe(0);
  });
});

// === Request-shape keying (concurrent Range, FIFO buckets, loop guard) ===
//
// Tests bridging-state behaviour added in WP-Range.2: pendingPayments
// keyed by request shape, awaitingResponse keyed by followed-request id.

describe('request-shape retry keying', () => {
  test('two concurrent Range requests on the same URL each get their own signature (no swap)', async () => {
    // Detector saw two 402s for the same URL with different Range
    // headers — sign-flow stashes each under the matching retry key.
    setPendingPayment(7, 'https://x.example/media', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-bytes-0-99',
      origin: 'https://x.example',
      chainId: 8453,
      asset: '0xabc',
      amount: '10000',
    }, { method: 'GET', range: 'bytes=0-99' });
    setPendingPayment(7, 'https://x.example/media', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-bytes-100-199',
      origin: 'https://x.example',
      chainId: 8453,
      asset: '0xabc',
      amount: '10000',
    }, { method: 'GET', range: 'bytes=100-199' });

    // Followed request for bytes=100-199 gets the bytes=100-199 sig —
    // not the bytes=0-99 one that was queued first.
    const r1 = await injectPaymentSignatureHandler({
      id: 101,
      webContentsId: 7,
      url: 'https://x.example/media',
      requestHeaders: { Range: 'bytes=100-199' },
    });
    expect(r1.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-bytes-100-199');

    // And the other followed request gets the other sig.
    const r2 = await injectPaymentSignatureHandler({
      id: 102,
      webContentsId: 7,
      url: 'https://x.example/media',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    expect(r2.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-bytes-0-99');
  });

  test('identical-shape requests share a FIFO bucket — first in, first out', async () => {
    // Two truly indistinguishable requests (same URL, same Range). Each
    // gets a signature in the order it was queued.
    setPendingPayment(7, 'https://x.example/dup', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-first',
    });
    setPendingPayment(7, 'https://x.example/dup', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-second',
    });

    const r1 = await injectPaymentSignatureHandler({
      id: 201,
      webContentsId: 7,
      url: 'https://x.example/dup',
      requestHeaders: {},
    });
    const r2 = await injectPaymentSignatureHandler({
      id: 202,
      webContentsId: 7,
      url: 'https://x.example/dup',
      requestHeaders: {},
    });
    const r3 = await injectPaymentSignatureHandler({
      id: 203,
      webContentsId: 7,
      url: 'https://x.example/dup',
      requestHeaders: {},
    });

    expect(r1.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-first');
    expect(r2.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-second');
    // Bucket empty — third request passes through unsigned.
    expect(r3).toBeNull();
  });

  test('different webContents IDs never share a bucket even with identical URL+Range', async () => {
    setPendingPayment(7, 'https://x.example/v', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-tab-7',
    }, { range: 'bytes=0-99' });
    setPendingPayment(9, 'https://x.example/v', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-tab-9',
    }, { range: 'bytes=0-99' });

    const r7 = await injectPaymentSignatureHandler({
      id: 301, webContentsId: 7, url: 'https://x.example/v',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    const r9 = await injectPaymentSignatureHandler({
      id: 302, webContentsId: 9, url: 'https://x.example/v',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    expect(r7.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-tab-7');
    expect(r9.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-tab-9');
  });

  test('Range header lookup is case-insensitive (matches getHeaderValue)', async () => {
    // Servers and clients can spell Range with arbitrary casing; the
    // bridging key has to normalize.
    setPendingPayment(7, 'https://x.example/m', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
    }, { range: 'bytes=0-99' });
    // Chromium might emit `range` lowercase; either casing must match.
    const result = await injectPaymentSignatureHandler({
      id: 400,
      webContentsId: 7,
      url: 'https://x.example/m',
      requestHeaders: { range: 'bytes=0-99' },
    });
    expect(result?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');
  });

  test('a request with no Range never shares a bucket with a Range-tagged signature', async () => {
    // Defensive: queue a Range-tagged sig; a non-Range request for the
    // same URL must not pick it up.
    setPendingPayment(7, 'https://x.example/m', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'range-sig',
    }, { range: 'bytes=0-99' });

    const r = await injectPaymentSignatureHandler({
      id: 500, webContentsId: 7, url: 'https://x.example/m',
      requestHeaders: {},
    });
    expect(r).toBeNull();
  });

  test('awaitingResponse is keyed by followed-request id (not url) so concurrent retries attribute correctly', async () => {
    // Arm two awaitingResponse entries from two distinct inject calls.
    setPendingPayment(7, 'https://x.example/media', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-A',
      origin: 'https://x.example', chainId: 8453,
      asset: '0xabc', amount: '10000',
    }, { range: 'bytes=0-99' });
    setPendingPayment(7, 'https://x.example/media', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-B',
      origin: 'https://x.example', chainId: 8453,
      asset: '0xdef', amount: '20000',
    }, { range: 'bytes=100-199' });

    await injectPaymentSignatureHandler({
      id: 601, webContentsId: 7, url: 'https://x.example/media',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    await injectPaymentSignatureHandler({
      id: 602, webContentsId: 7, url: 'https://x.example/media',
      requestHeaders: { Range: 'bytes=100-199' },
    });

    // Two distinct receipts get logged, each tagged with the right amount.
    const responseB64 = Buffer.from(JSON.stringify({ txHash: '0xtx', success: true })).toString('base64');
    paymentResponseLoggingHandler({
      id: 601, webContentsId: 7, url: 'https://x.example/media',
      statusLine: 'HTTP/1.1 206 Partial Content',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    paymentResponseLoggingHandler({
      id: 602, webContentsId: 7, url: 'https://x.example/media',
      statusLine: 'HTTP/1.1 206 Partial Content',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(2);
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({ amount: '10000' }));
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({ amount: '20000' }));
  });

  test('loop guard fires by followed-request id (not url)', async () => {
    // Set up "already signed" state for id=701; a 402 on id=701 must NOT
    // re-sign even though the URL is the same.
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2, value: 'sig',
      origin: 'https://api.example', chainId: 8453,
      asset: USDC, amount: '10000', authorizedBy: 'cap',
      reservation, charged: true,
      custodyVersion: userPageCustodyVersion(7),
    });
    expect((await injectPaymentSignatureHandler({
      id: 701, webContentsId: 7, url: 'https://api.example/article',
      requestHeaders: {},
    }))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');

    // Cap still covers; without the id-based loop guard the detector
    // would re-sign.
    expect(spentOnCap()).toBe('10000');
    const result = await detectPaymentRequiredHandler({
      id: 701,
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      resourceType: 'xhr',
    });
    expect(result).toBeNull();
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
  });

  test('loop guard does NOT fire when a NEW request id 402s the same URL (a different request shape on the wire)', async () => {
    // First-signed (id=801) already in awaitingResponse from inject.
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2, value: 'sig',
      origin: 'https://api.example', chainId: 8453,
      asset: USDC, amount: '10000', authorizedBy: 'cap',
      reservation, charged: true,
      custodyVersion: userPageCustodyVersion(7),
    });
    expect((await injectPaymentSignatureHandler({
      id: 801, webContentsId: 7, url: 'https://api.example/article',
      requestHeaders: {},
    }))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig');

    // A SECOND request to the same URL (different id) 402s. Loop guard
    // shouldn't fire — this is a fresh request, not a rejected retry.
    // The cap has headroom for it.
    expect(spentOnCap()).toBe('10000');
    captureRequestContextHandler({ id: 802, webContentsId: 7, method: 'GET', url: 'https://api.example/article' });
    const result = await detectPaymentRequiredHandler({
      id: 802,
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      resourceType: 'xhr',
    });
    // Cap-covered auto-pay branch fires.
    expect(result).toEqual({
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      responseHeaders: { Location: ['https://api.example/article'] },
    });
    expect(mockSignAndQueueRetry).toHaveBeenCalledTimes(1);
  });
});

// === requestContext capture + cleanup ====================================

describe('captureRequestContextHandler', () => {
  test('stores method + url + range + webContentsId keyed by details.id', () => {
    captureRequestContextHandler({
      id: 900,
      webContentsId: 7,
      method: 'GET',
      url: 'https://x.example/m',
      requestHeaders: { Range: 'bytes=0-99' },
      resourceType: 'media',
    });
    // Verify via the detector's downstream consumer — feed a 402 with
    // the same id and assert requestShape rides into the detection.
    detectPaymentRequiredHandler({
      id: 900,
      webContentsId: 7,
      url: 'https://x.example/m',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      resourceType: 'media',
    });
    expect(getDetectedPayment(7)?.requestShape).toEqual({
      method: 'GET',
      range: 'bytes=0-99',
    });
  });

  test('synthetic fallback when capture did not run (e.g. SW request or test driving the detector directly)', async () => {
    // No prior capture for id=901. Detection falls back to synthetic shape.
    await detectPaymentRequiredHandler({
      id: 901,
      webContentsId: 7,
      url: 'https://x.example/m',
      method: 'POST',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    expect(getDetectedPayment(7)?.requestShape).toEqual({
      method: 'POST',
      range: null,
    });
  });

  test.each(['image', 'stylesheet', 'font', 'script'])(
    'a paywalled %s retains request custody and Range for cap authorization',
    async (resourceType) => {
      const details = {
        id: 801,
        webContentsId: 7,
        method: 'GET',
        url: `https://x.example/${resourceType}`,
        requestHeaders: { Range: 'bytes=0-99' },
        resourceType,
      };
      captureRequestContextHandler(details);
      await coverWithCap({ origin: 'https://x.example' });
      expect(
        await detectPaymentRequiredHandler({
          ...details,
          statusLine: 'HTTP/1.1 402 Payment Required',
          responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
        })
      ).toMatchObject({ statusLine: 'HTTP/1.1 307 Temporary Redirect' });
      expect(getDetectedPayment(7)?.requestShape).toEqual({ method: 'GET', range: 'bytes=0-99' });
      expect(mockSignAndQueueRetry).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ authorizedBy: 'cap' })
      );
    }
  );

  test('Range header case-insensitive on capture (lowercase from Chromium / proxies)', () => {
    captureRequestContextHandler({
      id: 902,
      webContentsId: 7,
      method: 'GET',
      url: 'https://x.example/m',
      requestHeaders: { range: 'bytes=0-99' },
    });
    detectPaymentRequiredHandler({
      id: 902,
      webContentsId: 7,
      url: 'https://x.example/m',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    expect(getDetectedPayment(7)?.requestShape).toEqual({
      method: 'GET',
      range: 'bytes=0-99',
    });
  });
});

describe('clearRequestContextHandler', () => {
  test('drops the requestContext entry for the given details.id', async () => {
    captureRequestContextHandler({
      id: 1000,
      webContentsId: 7,
      method: 'GET',
      url: 'https://x.example/m',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    clearRequestContextHandler({ id: 1000 });

    // A subsequent 402 with the same id finds no captured context →
    // synthetic fallback kicks in.
    await detectPaymentRequiredHandler({
      id: 1000,
      webContentsId: 7,
      url: 'https://x.example/m',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    expect(getDetectedPayment(7)?.requestShape).toEqual({
      method: 'GET',
      range: null,
    });
  });

  // Codex round 4 on #1299: a request whose header went out was paid for as
  // far as main can tell, whatever became of its response: it is recorded
  // `no-receipt` once, its history slot handed to the record, and a
  // response arriving later adds nothing.
  const attachTo = async (id, slot) => {
    setPendingPayment(7, 'https://x.example/m', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig',
      origin: 'https://x.example',
      chainId: 8453,
      asset: '0xa',
      amount: '1',
      historySlot: slot,
    });
    await injectPaymentSignatureHandler({
      id,
      webContentsId: 7,
      url: 'https://x.example/m',
      requestHeaders: {},
    });
  };
  const lateResponse = (id) =>
    paymentResponseLoggingHandler({
      id,
      webContentsId: 7,
      url: 'https://x.example/m',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {
        'PAYMENT-RESPONSE': [Buffer.from(JSON.stringify({ txHash: '0xabababababababababababababababababababababababababababababababab' })).toString('base64')],
      },
    });

  test.each([
    [
      'errors before response headers',
      { error: 'net::ERR_CONNECTION_RESET' },
      { cleanupReason: 'request failed', requestError: 'net::ERR_CONNECTION_RESET' },
    ],
    [
      'completes without response headers seen',
      {},
      { cleanupReason: 'completed without response headers' },
    ],
  ])('a signed retry that %s is recorded no-receipt once, and a late response adds nothing', async (_name, ending, metadata) => {
    mockAppendSlots.length = 0;
    mockReleaseSlot.mockClear();
    const slot = { slot: 1010 };
    await attachTo(1010, slot);

    clearRequestContextHandler({ id: 1010, ...ending });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'x402',
      url: 'https://x.example/m',
      amount: '1',
      status: 'no-receipt',
      txHash: null,
      metadata,
    }));
    // Its slot became the record: handed over, not given back.
    expect(mockAppendSlots).toEqual([slot]);
    expect(mockReleaseSlot).not.toHaveBeenCalledWith(slot);

    lateResponse(1010);
    clearRequestContextHandler({ id: 1010, ...ending });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
  });

  test('a payment attached again to the same request records the earlier one no-receipt, not unsent', async () => {
    mockAppendSlots.length = 0;
    mockReleaseSlot.mockClear();
    const first = { slot: 1020 };
    const second = { slot: 1021 };
    await attachTo(1020, first);
    await attachTo(1020, second);
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'no-receipt',
      metadata: { cleanupReason: 'request reissued' },
    }));
    expect(mockAppendSlots).toEqual([first]);
    expect(mockReleaseSlot).not.toHaveBeenCalledWith(first);
    // The second is answered as its own.
    lateResponse(1020);
    expect(mockAppendReceipt).toHaveBeenCalledTimes(2);
    expect(mockAppendReceipt).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'settled', txHash: '0xabababababababababababababababababababababababababababababababab' }));
    expect(mockAppendSlots).toEqual([first, second]);
  });

  test('a request that ends with no payment attached records nothing', () => {
    clearRequestContextHandler({ id: 1030, error: 'net::ERR_ABORTED' });
    clearRequestContextHandler({ id: 1031 });
    expect(mockAppendReceipt).not.toHaveBeenCalled();
  });

  test('TTL backstop: capture sweeps entries past TTL on each set()', () => {
    captureRequestContextHandler({
      id: 1100,
      webContentsId: 7,
      method: 'GET',
      url: 'https://x.example/old',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    // Jump past the 60s TTL.
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      captureRequestContextHandler({
        id: 1101,
        webContentsId: 7,
        method: 'GET',
        url: 'https://x.example/new',
        requestHeaders: {},
      });
      // Old entry was swept. Detection on id=1100 falls back to synthetic.
      detectPaymentRequiredHandler({
        id: 1100,
        webContentsId: 7,
        url: 'https://x.example/old',
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      });
      expect(getDetectedPayment(7)?.requestShape).toEqual({
        method: 'GET',
        range: null,
      });
    } finally {
      Date.now = realNow;
    }
  });

  test('cleanupWebContents drops this tab\'s requestContext entries (without touching other tabs)', () => {
    captureRequestContextHandler({
      id: 1200, webContentsId: 7, method: 'GET',
      url: 'https://x.example/a',
      requestHeaders: { Range: 'bytes=0-99' },
    });
    captureRequestContextHandler({
      id: 1201, webContentsId: 9, method: 'GET',
      url: 'https://x.example/b',
      requestHeaders: { Range: 'bytes=0-99' },
    });

    cleanupWebContents(7);

    // Tab 7's entry is gone; tab 9's survives. Verify via the detector.
    detectPaymentRequiredHandler({
      id: 1200, webContentsId: 7,
      url: 'https://x.example/a',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    expect(getDetectedPayment(7)?.requestShape).toEqual({
      method: 'GET',
      range: null, // synthetic — captured shape was cleaned up
    });

    detectPaymentRequiredHandler({
      id: 1201, webContentsId: 9,
      url: 'https://x.example/b',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    expect(getDetectedPayment(9)?.requestShape).toEqual({
      method: 'GET',
      range: 'bytes=0-99', // captured shape preserved
    });
  });
});

// === cleanupWebContents ==================================================

describe('cleanupWebContents', () => {
  test('drops detected payment for the closed tab and leaves other tabs', () => {
    detectPaymentRequiredHandler({
      webContentsId: 7,
      url: 'https://a.example/',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    detectPaymentRequiredHandler({
      webContentsId: 8,
      url: 'https://b.example/',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });

    cleanupWebContents(7);

    expect(getDetectedPayment(7)).toBeNull();
    expect(getDetectedPayment(8)).not.toBeNull();
  });

  test('drops only the closed tab\'s pending payments (not the URL on other tabs)', async () => {
    setPendingPayment(7, 'https://x.example/', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-7',
    });
    setPendingPayment(8, 'https://x.example/', {
      header: X402_HEADERS.SIGNATURE_V2,
      value: 'sig-8',
    });

    cleanupWebContents(7);

    expect(await injectPaymentSignatureHandler({
      webContentsId: 7,
      url: 'https://x.example/',
      requestHeaders: {},
    })).toBeNull();
    expect(await injectPaymentSignatureHandler({
      webContentsId: 8,
      url: 'https://x.example/',
      requestHeaders: {},
    })).not.toBeNull();
  });

  test("gives back the charges of the closed tab's unsent signatures, and no other tab's", async () => {
    // One cap the core charged twice, once for each tab's signature.
    await coverWithCap({ capAmount: '20000' });
    const seven = await coreCharge({ tab: 7 });
    const eight = await coreCharge({ tab: 8 });
    expect(spentOnCap()).toBe('20000');
    mockCore.calls.length = 0;
    const signed = (value, reservation, tab) => ({
      header: X402_HEADERS.SIGNATURE_V2, value, authorizedBy: 'cap',
      origin: ORIGIN, chainId: CHAIN, asset: USDC, amount: '10000',
      reservation, charged: true, custodyVersion: userPageCustodyVersion(tab),
    });
    setPendingPayment(7, `${ORIGIN}/a`, signed('sig-7', seven, 7));
    setPendingPayment(8, `${ORIGIN}/a`, signed('sig-8', eight, 8));

    cleanupWebContents(7);
    await flushSettles();

    expect(coreSettles()).toEqual([{ reservation: seven, outcome: 'withheld' }]);
    expect(spentOnCap()).toBe('10000');
    // Tab 8's signature still goes out, keeping its charge.
    expect((await injectPaymentSignatureHandler({
      webContentsId: 8, url: `${ORIGIN}/a`, requestHeaders: {},
    }))?.requestHeaders['PAYMENT-SIGNATURE']).toBe('sig-8');
    await flushSettles();
    expect(coreSettles()).toEqual([
      { reservation: seven, outcome: 'withheld' },
      { reservation: eight, outcome: 'sent' },
    ]);
    expect(spentOnCap()).toBe('10000');
  });

  test('drops only the closed tab\'s in-flight awaitingResponse entries (keyed by request id, value-tagged with webContentsId)', async () => {
    // Arm two in-flight entries from two tabs.
    setPendingPayment(7, 'https://x.example/a', {
      header: X402_HEADERS.SIGNATURE_V2, value: 'sig-7',
      origin: 'https://x.example', chainId: 8453, asset: '0xa', amount: '1',
    });
    setPendingPayment(8, 'https://x.example/a', {
      header: X402_HEADERS.SIGNATURE_V2, value: 'sig-8',
      origin: 'https://x.example', chainId: 8453, asset: '0xa', amount: '1',
    });
    await injectPaymentSignatureHandler({
      id: 1300, webContentsId: 7, url: 'https://x.example/a',
      requestHeaders: {},
    });
    await injectPaymentSignatureHandler({
      id: 1301, webContentsId: 8, url: 'https://x.example/a',
      requestHeaders: {},
    });

    cleanupWebContents(7);

    // Tab 7's in-flight signed request is recorded as no-receipt on cleanup.
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      origin: 'https://x.example',
      chainId: 8453,
      asset: '0xa',
      amount: '1',
      status: 'no-receipt',
      metadata: { cleanupReason: 'tab destroyed' },
    }));

    // Tab 7's later response no longer attributes a second time.
    const responseB64 = Buffer.from(JSON.stringify({ txHash: '0xtx' })).toString('base64');
    paymentResponseLoggingHandler({
      id: 1300, webContentsId: 7, url: 'https://x.example/a',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);

    // Tab 8's response still attributes.
    paymentResponseLoggingHandler({
      id: 1301, webContentsId: 8, url: 'https://x.example/a',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(2);
  });
});

// === isStatus402 edge cases (via detector) ===============================

describe('isStatus402 edge cases (via detector pass-through)', () => {
  // Drive through the detector to avoid exporting the inner helper just
  // for tests — the behaviour we care about is "non-402 status lines
  // never trigger a detection."
  const driveWith = (statusLine) => {
    detectPaymentRequiredHandler({
      webContentsId: 7,
      url: 'https://x.example/',
      statusLine,
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    });
    return getDetectedPayment(7);
  };

  test.each([
    ['undefined statusLine', undefined, false],
    ['null statusLine', null, false],
    ['number statusLine', 42, false],
    ['empty string', '', false],
    ['HTTP/2 402 Payment Required (with reason phrase)', 'HTTP/2 402 Payment Required', true],
    // HTTP/2 status lines can omit the reason phrase — Electron emits
    // just "HTTP/2 402" with no trailing space. The 402 must still be
    // detected; the regex anchors to end-of-string for this.
    ['HTTP/2 402 (no reason phrase)', 'HTTP/2 402', true],
  ])('%s', (_label, statusLine, expectDetected) => {
    const result = driveWith(statusLine);
    if (expectDetected) {
      expect(result).not.toBeNull();
    } else {
      expect(result).toBeNull();
    }
  });

  test('a 4022 status line (no padded boundary) is not a 402', () => {
    expect(driveWith('HTTP/1.1 4022 Something')).toBeNull();
  });
});

// === installX402Interception =============================================

describe('installX402Interception', () => {
  test('registers capture+inject on onBeforeSendHeaders, detect+receipt on onHeadersReceived, cleanup on onCompleted+onErrorOccurred', () => {
    installX402Interception();

    expect(mockRegister).toHaveBeenCalledTimes(6);
    expect(mockRegister).toHaveBeenCalledWith(
      'onBeforeSendHeaders',
      'x402-capture',
      captureRequestContextHandler
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onBeforeSendHeaders',
      'x402-inject',
      injectPaymentSignatureHandler
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onHeadersReceived',
      'x402-detect',
      detectPaymentRequiredHandler
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onHeadersReceived',
      'x402-receipt',
      paymentResponseLoggingHandler
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onCompleted',
      'x402-cleanup',
      clearRequestContextHandler
    );
    expect(mockRegister).toHaveBeenCalledWith(
      'onErrorOccurred',
      'x402-cleanup',
      clearRequestContextHandler
    );
  });

});

describe('paymentResponseLoggingHandler', () => {
  // A real x402 SettleResponse, encoded the way @x402/core's server does
  // it. The hash field is `transaction` (#1591), not `txHash`.
  const { encodePaymentResponseHeader } = require('@x402/core/http');
  const TX = '0x' + 'ab'.repeat(32);
  const settleResponse = (overrides = {}) => ({
    success: true,
    payer: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    transaction: TX,
    network: 'eip155:8453',
    ...overrides,
  });
  const responseB64 = encodePaymentResponseHeader(settleResponse());

  test('short-circuits without iterating headers when no injection is awaiting', async () => {
    // Set a header that would otherwise be picked up. The handler must
    // not touch responseHeaders unless armed via injectPaymentSignatureHandler.
    const responseHeaders = {
      get [Symbol.iterator]() {
        throw new Error('paymentResponseLoggingHandler must not iterate headers on the miss path');
      },
    };
    const result = paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      responseHeaders,
    });
    expect(result).toBeNull();
  });

  const armInjection = (overrides = {}) => {
    setPendingPayment(7, 'https://api.example/article', {
      header: 'PAYMENT-SIGNATURE',
      value: 'sig',
      origin: 'https://api.example',
      chainId: 8453,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '10000',
      ...overrides,
    });
    injectPaymentSignatureHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      requestHeaders: {},
    });
  };

  test('on a 200 + PAYMENT-RESPONSE: writes a settled receipt with txHash', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'x402',
      url: 'https://api.example/article',
      origin: 'https://api.example',
      chainId: 8453,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '10000',
      txHash: TX,
      status: 'settled',
    }));
  });

  test('still reads a legacy `txHash` field', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {
        'PAYMENT-RESPONSE': [Buffer.from(JSON.stringify({ success: true, txHash: TX })).toString('base64')],
      },
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: TX,
      status: 'settled',
    }));
  });

  test('a failed settlement (`success: false`) on a 200 is listed as failed, not settled', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {
        'PAYMENT-RESPONSE': [encodePaymentResponseHeader(settleResponse({
          success: false,
          errorReason: 'insufficient_funds',
          transaction: '',
        }))],
      },
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: null,
      status: 'failed',
    }));
  });

  test('a `transaction` that is not a transaction hash is not stored as one', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {
        'PAYMENT-RESPONSE': [encodePaymentResponseHeader(settleResponse({ transaction: 'javascript:alert(1)' }))],
      },
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: null,
      status: 'no-receipt',
    }));
  });

  test('on a 200 with no PAYMENT-RESPONSE: writes a no-receipt entry (user signed, server confirmed nothing)', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {},
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: null,
      status: 'no-receipt',
    }));
  });

  test('on a non-2xx: writes a failed receipt so the user can see they signed but got nothing', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 500 Internal Server Error',
      responseHeaders: {},
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      txHash: null,
    }));
  });

  // Deliberate (#1585, follow-up #1595): a refused payment keeps its cap
  // spend, because the server holds a valid authorization until it expires
  // and a refusal does not prove it was never settled. See the handler.
  // Here the core charged the cap as it signed, and nothing on the response
  // side gives it back.
  test('a refused automatic payment is listed as failed and keeps what it took from the cap', async () => {
    await coverWithCap({ capAmount: '20000' });
    const reservation = await coreCharge();
    setPendingPayment(7, 'https://api.example/article', {
      header: X402_HEADERS.SIGNATURE_V2, value: 'sig',
      origin: 'https://api.example', chainId: 8453,
      asset: USDC, amount: '10000', authorizedBy: 'cap',
      reservation, charged: true,
      custodyVersion: userPageCustodyVersion(7),
    });
    await injectPaymentSignatureHandler({ webContentsId: 7, url: 'https://api.example/article', requestHeaders: {} });
    expect(spentOnCap()).toBe('10000');
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: {},
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      amount: '10000',
    }));
    await flushRetryMicrotasks();
    expect(spentOnCap()).toBe('10000');
  });

  test('one-shot: a second response to the same URL does not write a duplicate', () => {
    armInjection();
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
  });

  // The history is the identity core's (design 0013, PRF-6(c)): the
  // handler hands the record to payment-history's appendOnce, which keeps
  // it until it lands, in its own turn, and doesn't wait for it; a record
  // it can't hand over is logged.
  test.each([
    ['rejects', () => Promise.reject(new Error("The core can't take this request"))],
    ['throws', () => { throw new Error('not serializable'); }],
  ])('a record the history %s is logged, and the response passes', async (_name, failing) => {
    armInjection();
    mockAppendReceipt.mockImplementationOnce(failing);
    expect(paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    })).toBeNull();
    expect(mockAppendReceipt).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.error).toHaveBeenCalledWith(
      expect.stringMatching(/^\[x402:settled\] receipt append failed: /)
    );
  });

  // The record names its payment by the authorization's nonce, from the
  // signed header, so a record whose answer was lost is recognised when it
  // is read back, and never written twice.
  test.each([
    ['EIP-3009', { authorization: { from: '0xf', nonce: `0x${'ab'.repeat(32)}` } }, `0x${'ab'.repeat(32)}`],
    ['Permit2', { permit2Authorization: { from: '0xf', nonce: '12345' } }, '12345'],
    ['no nonce', { authorization: { from: '0xf' } }, null],
  ])("the record carries the %s authorization's nonce", (_name, inner, nonce) => {
    const value = Buffer.from(JSON.stringify({ x402Version: 2, payload: inner })).toString('base64');
    armInjection({ value });
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    const [record] = mockAppendReceipt.mock.calls[0];
    expect(record.metadata).toEqual(nonce ? { authorizationNonce: nonce } : undefined);
  });

  test('no injection awaiting: no receipt is written and headers are not touched', () => {
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).not.toHaveBeenCalled();
  });

  test('reads X-PAYMENT-RESPONSE (V1 canonical settlement header) when the pending payment was V1', () => {
    armInjection({ header: 'X-PAYMENT' });  // V1 signed-header marker
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'X-PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: TX,
      status: 'settled',
    }));
  });

  test('falls back to the other version-header when the canonical one is missing', () => {
    // V1 signed but server emitted V2 header (drift). Still logs.
    armInjection({ header: 'X-PAYMENT' });
    paymentResponseLoggingHandler({
      webContentsId: 7,
      url: 'https://api.example/article',
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'PAYMENT-RESPONSE': [responseB64] },
    });
    expect(mockAppendReceipt).toHaveBeenCalledWith(expect.objectContaining({
      txHash: TX,
      status: 'settled',
    }));
  });
});

test.each([false, true])(
  'a missing request capture or a request started under Agent custody cannot use a cap (captured=%s)',
  async (captured) => {
    const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
    const guest = webContents.fromId(7);
    const details = {
      id: 7001,
      webContentsId: 7,
      url: 'https://api.example/article',
      resourceType: 'mainFrame',
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
    };
    if (captured) {
      setAgentPageCustody(guest, true);
      captureRequestContextHandler(details);
      setAgentPageCustody(guest, false);
    }
    await coverWithCap();
    await detectPaymentRequiredHandler(details);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).toHaveBeenCalledWith(
      'x402:approval-needed',
      expect.objectContaining({ url: details.url })
    );
  }
);

test.each(['undecided', 'released'])(
  'a request begun while its tab awaited a custody decision cannot pay from a cap (402 arrives %s)',
  async (when) => {
    // An Agent-created tab's guest attaches (the runtime marks it undecided)
    // and its first request starts, then 402s, before creation resolves and
    // the Agent claims the tab. 'released': the guest turned out not to be the
    // created one, but its start stamp still fails closed.
    const { setPageCustodyUndecided } = require('../wallet/agent-tab-custody');
    const guest = webContents.fromId(7);
    const details = {
      id: 7002,
      webContentsId: 7,
      url: 'https://seller.example/paid',
      resourceType: 'mainFrame',
      method: 'GET',
      requestHeaders: {},
    };
    setPageCustodyUndecided(guest, true);
    try {
      captureRequestContextHandler(details);
      if (when === 'released') setPageCustodyUndecided(guest, false);
      await coverWithCap({ origin: 'https://seller.example' });
      await detectPaymentRequiredHandler({
        ...details,
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
      });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      setPageCustodyUndecided(guest, false);
    }
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).toHaveBeenCalledWith(
      'x402:approval-needed',
      expect.objectContaining({ url: details.url })
    );
  }
);

describe('request-start custody survives redirect hops', () => {
  const { setAgentPageCustody } = require('../wallet/agent-tab-custody');
  const capCovers = () => coverWithCap({ origin: 'https://seller.example' });
  const hop = (url, extra = {}) => ({
    id: 7101,
    webContentsId: 7,
    method: 'GET',
    url,
    resourceType: 'mainFrame',
    requestHeaders: {},
    ...extra,
  });
  const final402 = {
    ...hop('https://seller.example/paid'),
    statusLine: 'HTTP/1.1 402 Payment Required',
    responseHeaders: { 'PAYMENT-REQUIRED': [sampleRequirementsB64] },
  };

  test('a navigation begun under Agent custody cannot pay from a cap after the user takes control mid-redirect', async () => {
    const guest = webContents.fromId(7);
    setAgentPageCustody(guest, true);
    captureRequestContextHandler(hop('https://seller.example/start'));
    setAgentPageCustody(guest, false); // User takes control while the 302 is pending.
    captureRequestContextHandler(hop('https://seller.example/paid')); // Redirect hop, same id.
    await capCovers();
    await detectPaymentRequiredHandler(final402);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).toHaveBeenCalledWith(
      'x402:approval-needed',
      expect.objectContaining({ url: final402.url })
    );
  });

  test('a redirect hop under unbroken user custody keeps the cap and refreshes method/range', async () => {
    captureRequestContextHandler(hop('https://seller.example/start', { method: 'POST' }));
    captureRequestContextHandler(
      hop('https://seller.example/paid', { requestHeaders: { Range: 'bytes=0-9' } })
    );
    await capCovers();
    await detectPaymentRequiredHandler(final402);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSignAndQueueRetry).toHaveBeenCalled();
    expect(getDetectedPayment(7)?.requestShape).toEqual({ method: 'GET', range: 'bytes=0-9' });
  });

  test('a 402 arriving past the TTL on an idle session finds no capture, even though no sweep ran', async () => {
    captureRequestContextHandler(
      hop('https://seller.example/paid', { requestHeaders: { Range: 'bytes=0-9' } })
    );
    await capCovers();
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000; // No other capture runs, so the lazy sweep never fires.
    try {
      await detectPaymentRequiredHandler(final402);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      Date.now = realNow;
    }
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).toHaveBeenCalledWith(
      'x402:approval-needed',
      expect.objectContaining({ url: final402.url })
    );
    expect(getDetectedPayment(7)?.requestShape).toEqual({ method: 'GET', range: null });
  });

  test('a hop arriving after its start capture was swept re-captures with no custody (fails closed)', async () => {
    const guest = webContents.fromId(7);
    setAgentPageCustody(guest, true);
    captureRequestContextHandler(hop('https://seller.example/start'));
    setAgentPageCustody(guest, false);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      captureRequestContextHandler(hop('https://seller.example/paid'));
      await capCovers();
      await detectPaymentRequiredHandler(final402);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      Date.now = realNow;
    }
    expect(mockSignAndQueueRetry).not.toHaveBeenCalled();
    expect(mockHostSend).toHaveBeenCalledWith(
      'x402:approval-needed',
      expect.objectContaining({ url: final402.url })
    );
  });
});

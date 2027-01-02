jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// A tab's webContents, the same object for each look-up of its id, so the
// custody module's marks stick to it.
const mockLoadURL = jest.fn().mockResolvedValue();
const mockHostSend = jest.fn();
const mockTabs = new Map();
const { userPageCustodyVersion, setAgentPageCustody } = require('../wallet/agent-tab-custody');
// A wallet send's Ledger holding the tab's window (approvals-document.js
// `whenLedgerHoldEnds`, and `ledgerHeldNow` read in the turn of the
// authorization): none by default; a test holds it with `wait`, and says
// it is held now with `now`.
const mockLedgerHold = { wait: null, now: false };
jest.mock('../approvals/approvals-document', () => ({
  ...jest.requireActual('../approvals/approvals-document'),
  whenLedgerHoldEnds: (windowId) => (mockLedgerHold.wait ? mockLedgerHold.wait(windowId) : Promise.resolve()),
  ledgerHeldNow: () => mockLedgerHold.now === true,
}));

jest.mock('electron', () => ({
  webContents: {
    fromId: jest.fn((id) => {
      if (!mockTabs.has(id)) mockTabs.set(id, { id, loadURL: mockLoadURL, hostWebContents: { send: mockHostSend } });
      return mockTabs.get(id);
    }),
  },
  // Every tab's chrome is window 5's.
  BrowserWindow: {
    fromWebContents: (contents) =>
      contents && contents.send === mockHostSend ? { id: 5, webContents: contents, isDestroyed: () => false } : null,
  },
}));

// The identity core (cored 0.18.0: X402-1's `x402.authorize` and
// `x402.settle`, its `x402-payment` tokens and its x402 store), simulated
// (test/helpers/simulated-approvals.js); the real core's in
// x402.integration.test.js.
const mockCore = require('../../../test/helpers/simulated-approvals').simulatedApprovals();
// The payment history's core methods: only appendOnce's append is reached
// here (payment-history.js runs for real, its slots among it).
const mockPayments = { append: jest.fn() };
jest.mock('../core/vault-backend', () => ({
  vaultBackend: { approval: mockCore.approval, x402: mockCore.x402, payments: mockPayments },
}));

// Account 0 is the vault's; 100 a Ledger's, 101 a phone's, 102 a Safe's
// (the core reads an account's kind from its record, whatever its number),
// and 1000003 a device account since deleted (the core's device range,
// where an index with no record is `absent`).
const { Wallet: MockWallet } = require('ethers');
const mockDeviceKey = new MockWallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const mockOtherKey = new MockWallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const LEDGER_PATH = "44'/60'/0'/0/0";
const GONE = 1000003;
// The active account: the vault's (0) unless a test picks another.
const mockActiveIndex = { value: 0 };
const mockRecords = {
  100: { type: 'ledger', address: mockDeviceKey.address, path: LEDGER_PATH },
  101: { type: 'remote', address: mockDeviceKey.address },
  102: { type: 'safe', address: '0x' + '5a'.repeat(20) },
};
// A record a test puts at an index in place of the usual one (#1599).
const mockRecordOverrides = {};
const mockRecordAt = (index) =>
  mockRecordOverrides[index] ?? (mockRecords[index] ? { index, ...mockRecords[index] } : null);
// Main's own read of its list, which a test may make miss (a read that
// failed, or a list that isn't one): the core's answer is unaffected.
const mockLocal = { miss: false };
jest.mock('../identity-manager', () => ({
  getActiveWalletIndex: () => mockActiveIndex.value,
  getWalletRecord: (index) => {
    if (mockLocal.miss === 'throw') throw new TypeError('getWalletList(...).find is not a function');
    return mockLocal.miss ? null : mockRecordAt(index);
  },
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// Which account pays, as the identity core answers it (`accounts.resolve`,
// freedom-browser #1566) over the record getWalletRecord gives at the
// index; or, where a test sets `mockAccounts.meta` (or `fail`), over that
// whole file as the core reads it. The vault's lock is the one the test
// sets on the core (`lockVault`): the answer reads it as x402 signing does.
const mockAccounts = { meta: null, fail: null, locked: false };
jest.mock('../wallet/account-resolve', () => {
  const core = require('../../../test/helpers/accounts-resolve-core');
  const unlocked = () => !mockAccounts.locked;
  // The core's active account: the suite's, unless a test gives a file.
  const byIndex = core.accountResolveByIndex((index) => mockRecordAt(index), { unlocked, active: () => mockActiveIndex.value });
  // `mockAccounts.noFile`: no vault-meta.json beside the vault.
  const overFile = byIndex.createAccountResolve(
    (query, caller) =>
      core.fakeAccountsCore(() => (mockAccounts.noFile ? undefined : mockAccounts.meta), { unlocked, fail: mockAccounts.fail })(query, caller),
    { vaultExists: async () => true }
  );
  const pick = () => (mockAccounts.meta || mockAccounts.fail || mockAccounts.noFile ? overFile : byIndex);
  return {
    ...byIndex,
    // `mockAccounts.beforeIndex(n)`, when a test sets it, runs before the
    // core answers the n-th question by index (from 1).
    resolveIndex: async (...args) => {
      mockAccounts.asked = (mockAccounts.asked ?? 0) + 1;
      if (mockAccounts.beforeIndex) await mockAccounts.beforeIndex(mockAccounts.asked);
      return pick().resolveIndex(...args);
    },
    resolveActiveIndex: (...args) => pick().resolveActiveIndex(...args),
  };
});
// A phone's signature (wallet/signers.js: the phone's through its core
// job), faked by a key over the hash the core gave; the signer factory
// itself runs in x402.integration.test.js. A Ledger's payment never asks
// it: the core signs main's copy on its device lane
// (sign-flow-ledger.test.js).
const mockDevice = { asked: [], sign: null };
jest.mock('../wallet/signers', () => ({
  getSigner: (index, authorized = {}) => ({
    signTypedData: async (typedData, options) => {
      mockDevice.asked.push({ index, typedData, options, expect: authorized.expect ?? null });
      return mockDevice.sign(typedData, options);
    },
  }),
}));
jest.mock('../vault-timer', () => ({ resetVaultAutoLockTimer: jest.fn() }));
// The wallet's token list (#1590): every asset is in it unless a test says
// otherwise.
const mockGetToken = jest.fn();
// The list itself (`getTokens`), which a cap's payment sends the core as
// its `assets` (freedom-core #763): Base's USDC and Gnosis's USDC.e, and
// the two chains' native coins, unless a test says otherwise.
const mockGetTokens = jest.fn();
// Freedom pays on every chain but those a test names (freedom-browser #1665).
const mockUnsendable = new Set();
jest.mock('../networks/network-registry', () => ({
  ...jest.requireActual('../networks/network-registry'),
  chainSendable: (chainId) => !mockUnsendable.has(Number(chainId)),
}));
jest.mock('../token-registry', () => ({
  getToken: (key) => mockGetToken(key),
  getTokenKey: (chainId, address) => `${chainId}:${address.toLowerCase()}`,
  getTokens: () => mockGetTokens(),
}));

// Real intercept module: setPendingPayment stashes into the real Map,
// which the test reads back through the injector.
jest.mock('../webrequest-dispatcher', () => ({
  registerWebRequestHandler: jest.fn(),
}));

const intercept = require('./intercept');
const grants = require('../core/grants');
const { KINDS, NOT_CONFIRMED, issueConfirmation, confirmationFor, _reset } = require('../wallet/signing-confirmation');
const { isVaultLockedError } = require('../wallet/vault-errors');
const { signAndQueueRetry, CAP_NOT_COVERED, CUSTODY_CHANGED } = require('./sign-flow');
const { metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');

// Lowercase canonical — matches what `tupleFromAccept` emits.
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const GNOSIS_USDCE = '0x2a22f9c3b484c3629090feed35f17ff8f88f76f0';
// The registry's list, by `getTokenKey`: `assets` leaves the native coins out.
const listedTokens = (extra = {}) => ({
  [`8453:${BASE_USDC}`]: { symbol: 'USDC' },
  [`100:${GNOSIS_USDCE}`]: { symbol: 'USDC.e' },
  '8453:native': { symbol: 'ETH' },
  '100:native': { symbol: 'xDAI' },
  ...extra,
});
// What a cap's payment sends the core as `assets`: the list's ERC-20 keys.
const WALLET_ASSETS = [`8453:${BASE_USDC}`, `100:${GNOSIS_USDCE}`];
const ORIGIN = 'https://api.example';
const URL_ = `${ORIGIN}/article`;

const baseAccept = {
  scheme: 'exact', network: 'eip155:8453', amount: '10000',
  asset: BASE_USDC, payTo: '0xBaseBaseBaseBaseBaseBaseBaseBaseBaseBase',
};
const gnosisAccept = {
  scheme: 'exact', network: 'eip155:100', amount: '20000',
  asset: GNOSIS_USDCE, payTo: '0xGnosisGnosisGnosisGnosisGnosisGnosisGnos',
};

function requirementsWith(...accepts) {
  return { x402Version: 2, resource: { url: URL_ }, accepts };
}

function detectionFor(url = URL_, accepts = [baseAccept, gnosisAccept], extra = {}) {
  return {
    url,
    requirements: requirementsWith(...accepts),
    detectionId: 'req-7001',
    resourceType: 'xhr',
    custodyVersion: userPageCustodyVersion(7),
    ...extra,
  };
}

// The confirmation the card's Pay mints (`wallet:confirm-signing`) and
// x402:approve holds, for this detection, entry, account and grant.
async function approved(detection, { tab = 7, acceptIndex = 0, account = 0, grant = null } = {}) {
  const payment = {
    webContentsId: tab,
    detectionId: detection.detectionId,
    url: detection.url,
    acceptIndex,
    accept: detection.requirements.accepts[acceptIndex],
    grant,
  };
  const { token } = await issueConfirmation(KINDS.X402_PAYMENT, account, payment);
  return confirmationFor(token, KINDS.X402_PAYMENT, account, payment);
}

function corePayments() {
  return mockCore.calls.filter(({ method }) => method === 'x402.authorize');
}

function settles() {
  return mockCore.calls.filter(({ method }) => method === 'x402.settle').map(({ params }) => params);
}

// The mirror main reads caps from, loaded from the simulated core.
const loadCaps = () => grants._useBackendForTests(mockCore.approval);

// The vault locked: the core's x402 signing refuses, and its account
// answers say `locked`.
function lockVault() {
  mockCore.setX402Locked(true);
  mockAccounts.locked = true;
}

beforeEach(async () => {
  mockGetToken.mockReset().mockReturnValue({ symbol: 'USDC', decimals: 6 });
  mockGetTokens.mockReset().mockImplementation(() => listedTokens());
  intercept.clearAllPendingPayments();
  intercept.clearAllDetectedPayments();
  intercept.clearAllAwaitingResponse();
  mockCore.reset();
  Object.assign(mockAccounts, { meta: null, fail: null, locked: false, asked: 0, beforeIndex: null, noFile: false });
  mockActiveIndex.value = 0;
  _reset();
  mockTabs.clear();
  mockLoadURL.mockClear();
  mockHostSend.mockClear();
  mockDevice.asked.length = 0;
  mockDevice.sign = (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
  await loadCaps();
});

afterAll(() => grants._useBackendForTests(null));

// Inspect the pending-payment slot the way the injector does, to
// verify what would actually ride on the next request to a given URL.
async function consumePending(webContentsId, url) {
  return intercept.injectPaymentSignatureHandler({ webContentsId, url, requestHeaders: {} });
}

// A settle is fire-and-forget: its reply lands a few turns later.
const flushSettles = () => new Promise((resolve) => setImmediate(resolve));

function decodedHeader(result) {
  const value = result?.requestHeaders['PAYMENT-SIGNATURE'];
  return value ? JSON.parse(Buffer.from(value, 'base64').toString()) : null;
}

describe('signAndQueueRetry — the core picks and signs the entry', () => {
  test("an approval presents its token and the entry it binds; the core signs that entry, from the token's account", async () => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { acceptIndex: 1 });

    await signAndQueueRetry(7, { detection, confirmation });

    expect(corePayments().map(({ params, page }) => ({ params, page }))).toEqual([
      {
        params: {
          account: 0,
          detection: { tab: 7, id: 'req-7001', url: URL_ },
          requirements: detection.requirements,
          authorization: { token: confirmation.token },
          accept_index: 1,
        },
        page: null,
      },
    ]);
    const header = decodedHeader(await consumePending(7, URL_));
    expect(header.accepted).toEqual(gnosisAccept);
    expect(header.payload.authorization.from).toBe('0x' + '1'.padStart(40, '0'));
    // Nothing charged: no cap covers it.
    expect(settles()).toEqual([]);
  });

  test("a cap's auto-pay asks the core for the first entry a cap covers, in the seller's order, and stashes the one it signed", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 100, asset: GNOSIS_USDCE, capAmount: '50000' });
    await loadCaps();

    await signAndQueueRetry(7, { detection: detectionFor(), authorizedBy: 'cap' });

    const [{ params }] = corePayments();
    expect(params.authorization).toEqual({ cap: { agent: false, attributable: true, assets: WALLET_ASSETS } });
    expect(params).not.toHaveProperty('accept_index');
    expect(params).not.toHaveProperty('grant');
    expect(mockCore.cap(ORIGIN, 100, GNOSIS_USDCE).spentAmount).toBe('20000');
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: ORIGIN });
    const injected = await consumePending(7, URL_);
    expect(decodedHeader(injected).accepted).toEqual(gnosisAccept);
    // The header went out: its charge is kept.
    expect(settles()).toEqual([{ reservation: expect.stringMatching(/^[0-9a-f]{32}$/), outcome: 'sent' }]);
  });

  // freedom-core #763 (cored 0.51.0): a cap's payment sends the wallet's
  // token list as `assets`, read when the core is asked, and the core
  // picks only among entries in a listed asset, past any a hold has taken.
  test("a cap's payment sends the token list as it reads when the core is asked, its native coins left out", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    const detection = detectionFor(URL_, [baseAccept]);
    // A token added to the list after the 402 came.
    const ADDED = '1:0x6b175474e89094c44da98b954eedeac495271d0f';
    mockGetTokens.mockImplementation(() => listedTokens({ [ADDED]: { symbol: 'DAI' }, '1:native': { symbol: 'ETH' } }));

    await signAndQueueRetry(7, { detection, authorizedBy: 'cap' });

    expect(corePayments()[0].params.authorization).toEqual({
      cap: { agent: false, attributable: true, assets: [...WALLET_ASSETS, ADDED] },
    });
  });

  // freedom-browser #1665 (Codex on #1667, A1): nothing is paid on a
  // custom chain saved with currency decimals other than 18, as nothing is
  // sent on one. Main's own check of the entry refuses it, before the core
  // is asked, and a cap's assets leave that chain's tokens out.
  test('a chain Freedom sends nothing on: its entry is refused and its tokens are no cap asset', async () => {
    const { assertPayableAccept } = require('./sign-flow');
    mockUnsendable.add(8453);
    try {
      expect(() => assertPayableAccept(baseAccept, 2)).toThrow(
        "Freedom can't send on this chain: it supports only chains whose currency has 18 decimals. Nothing was sent."
      );
      expect(assertPayableAccept(gnosisAccept, 2)).toMatchObject({ chainId: 100 });
      mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
      mockCore.seedCap({ origin: ORIGIN, chainId: 100, asset: GNOSIS_USDCE, capAmount: '50000' });
      await loadCaps();
      await signAndQueueRetry(7, { detection: detectionFor(URL_, [gnosisAccept]), authorizedBy: 'cap' });
      expect(corePayments()[0].params.authorization).toEqual({
        cap: { agent: false, attributable: true, assets: [`100:${GNOSIS_USDCE}`] },
      });
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    } finally {
      mockUnsendable.clear();
    }
  });

  test('a delisted first choice, a held second and a payable third: the core pays the third', async () => {
    const DELISTED = '0x1111111111111111111111111111111111111111';
    const delistedAccept = { ...baseAccept, asset: DELISTED };
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: DELISTED, capAmount: '50000' });
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '10000' });
    mockCore.seedCap({ origin: ORIGIN, chainId: 100, asset: GNOSIS_USDCE, capAmount: '50000' });
    await loadCaps();
    // Another of the site's payments holds Base's cap: authorized, stashed
    // for its retry, not yet sent.
    const held = detectionFor(`${ORIGIN}/held`, [baseAccept], { detectionId: 'req-held' });
    await signAndQueueRetry(7, { detection: held, authorizedBy: 'cap' });
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('10000');

    await signAndQueueRetry(7, { detection: detectionFor(URL_, [delistedAccept, baseAccept, gnosisAccept]), authorizedBy: 'cap' });

    expect(decodedHeader(await consumePending(7, URL_)).accepted).toEqual(gnosisAccept);
    expect(mockCore.cap(ORIGIN, 8453, DELISTED).spentAmount).toBe('0');
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('10000');
    expect(mockCore.cap(ORIGIN, 100, GNOSIS_USDCE).spentAmount).toBe('20000');
  });

  test('an auto-pay no cap covers is refused by the core: nothing signed, stashed or charged', async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '9999' });
    await loadCaps();

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);

    expect(err.code).toBe(CAP_NOT_COVERED);
    expect(await consumePending(7, URL_)).toBeNull();
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  test("a cap's payment handed the card's token burns it: the core is never shown it", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    const detection = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(detection);

    await signAndQueueRetry(7, { detection, authorizedBy: 'cap', confirmation });

    expect(corePayments()[0].params.authorization).toEqual({ cap: { agent: false, attributable: true, assets: WALLET_ASSETS } });
    expect(mockCore.calls.filter(({ method }) => method === 'approval.discard').map(({ params }) => params))
      .toEqual([{ token: confirmation.token }]);
    expect(mockCore.outstanding()).toBe(0);
  });

  test('a manual payment without a token is not sent to the core', async () => {
    await expect(signAndQueueRetry(7, { detection: detectionFor() })).rejects.toThrow(/no confirmation token/);
    expect(corePayments()).toEqual([]);
  });

  test("another tab's token is refused by the core and burnt", async () => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { tab: 8 });

    const err = await signAndQueueRetry(7, { detection, confirmation }).catch((e) => e);

    expect(err.code).toBe(NOT_CONFIRMED);
    expect(err.reason).toBe('mismatch');
    expect(await consumePending(7, URL_)).toBeNull();
    const again = await signAndQueueRetry(8, { detection, confirmation }).catch((e) => e);
    expect(again.reason).toBe('unknown_token');
  });

  test('a grant the token binds rides to the core, which writes the cap and charges the payment to it', async () => {
    const detection = detectionFor(URL_, [baseAccept]);
    const grant = { capAmount: '100000', windowSeconds: 86400 };
    const confirmation = await approved(detection, { grant });

    await signAndQueueRetry(7, { detection, confirmation });

    expect(corePayments()[0].params.grant).toEqual({ cap_amount: '100000', window_seconds: 86400 });
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC)).toMatchObject({ capAmount: '100000', spentAmount: '10000' });
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: ORIGIN });
    expect((await consumePending(7, URL_))?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });

  test('normalizes dweb ENS origins before cap accounting and banner refresh', async () => {
    mockCore.seedCap({ origin: 'paywall.eth', chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();

    await signAndQueueRetry(7, {
      detection: detectionFor('bzz://Paywall.eth/segment', [baseAccept]),
      authorizedBy: 'cap',
    });

    expect(corePayments()[0].params.detection.url).toBe('bzz://Paywall.eth/segment');
    expect(mockCore.cap('paywall.eth', 8453, BASE_USDC).spentAmount).toBe('10000');
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: 'paywall.eth' });
    expect((await consumePending(7, 'bzz://Paywall.eth/segment'))?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
  });
});

// #1044: an allowance pays only for a live tab the user controls, read
// before the core is asked and again once it has signed.
// The payment history is the identity core's (design 0013, PRF-6(c)), and
// an x402 record waits in main until it lands. Each payment reserves a slot
// for its record, in one turn, before the core is asked to sign it: while
// 100 records and slots wait, nothing more is signed, so no money leaves
// without a place in the history. The slot becomes the record, or goes back
// wherever the payment ends without one.
describe('signAndQueueRetry — a slot in the payment history for each payment', () => {
  const history = require('../payment-history');
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  let unanswered;
  let authorize;

  beforeEach(async () => {
    unanswered = [];
    authorize = mockCore.x402.authorize;
    mockPayments.append = jest.fn(
      (entry) =>
        new Promise((resolve) =>
          unanswered.push(() => resolve({ id: unanswered.length, ...entry }))
        )
    );
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '100000000' });
    await loadCaps();
  });

  afterEach(async () => {
    mockCore.x402.authorize = authorize;
    intercept.clearAllPendingPayments();
    intercept.clearAllAwaitingResponse();
    // Every record lands: nothing waits into the next test.
    for (const answer of unanswered.splice(0)) answer();
    await flush();
    expect(history.historyBacklog()).toEqual({ unlanded: 0, reserved: 0, limit: 100 });
  });

  /** `n` records on their way to the core, none answered yet. */
  function waiting(n) {
    for (let i = 0; i < n; i += 1) {
      history.appendOnce({ kind: 'x402', chainId: 8453, amount: '1', status: 'settled' });
    }
  }

  const autoPay = (tab = 7) =>
    signAndQueueRetry(tab, {
      detection: detectionFor(URL_, [baseAccept], { custodyVersion: userPageCustodyVersion(tab) }),
      authorizedBy: 'cap',
    });

  // Codex round 3 on #1299: payments signed at once can't all find room.
  test('with 99 records waiting, payments signed at once: one reaches the core, the rest are refused', async () => {
    waiting(99);
    let open;
    const gate = new Promise((resolve) => {
      open = resolve;
    });
    const reached = [];
    mockCore.x402.authorize = (...args) => {
      reached.push(args);
      return gate.then(() => authorize.apply(mockCore.x402, args));
    };
    const flows = [1, 2, 3, 4, 5].map(() =>
      autoPay().then(
        () => 'signed',
        (err) => err.code
      )
    );
    await flush();
    expect(reached).toHaveLength(1);
    open();
    expect(await Promise.all(flows)).toEqual([
      'signed',
      'X402_PAYMENT_HISTORY_FULL',
      'X402_PAYMENT_HISTORY_FULL',
      'X402_PAYMENT_HISTORY_FULL',
      'X402_PAYMENT_HISTORY_FULL',
    ]);
    // The signed payment holds its slot until its record or its end.
    expect(history.historyBacklog()).toMatchObject({ unlanded: 99, reserved: 1 });
    await expect(autoPay()).rejects.toMatchObject({
      code: 'X402_PAYMENT_HISTORY_FULL',
      message: 'Payment history is unavailable; try again shortly',
    });
    expect(reached).toHaveLength(1);
  });

  test.each([
    ['an approval', true],
    ["a cap's auto-pay", false],
  ])(
    "%s isn't signed while 100 records wait: nothing charged, signed or stashed",
    async (_name, manual) => {
      waiting(100);
      const detection = detectionFor(URL_, [baseAccept]);
      const optsFor = async () =>
        manual
          ? { detection, confirmation: await approved(detection) }
          : { detection, authorizedBy: 'cap' };
      const spentBefore = mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount;
      const err = await signAndQueueRetry(7, await optsFor()).catch((e) => e);
      expect(err).toMatchObject({ code: 'X402_PAYMENT_HISTORY_FULL' });
      await flushSettles();
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe(spentBefore);
      expect(settles()).toEqual([]);
      expect(mockDevice.asked).toEqual([]);
      expect(await consumePending(7, URL_)).toBeNull();
      // Once one record lands, the next payment is signed.
      unanswered.shift()();
      await flush();
      await signAndQueueRetry(7, await optsFor());
      expect(corePayments()).toHaveLength(1);
    }
  );

  // Each path that ends a payment without a record gives its slot back.
  test.each([
    [
      'refused by the core (no cap covers it)',
      async () => {
        mockCore.reset();
        await loadCaps();
        await expect(autoPay()).rejects.toMatchObject({ code: CAP_NOT_COVERED });
      },
    ],
    [
      'a failure before the stash (the core unreachable)',
      async () => {
        mockCore.x402.authorize = async () => {
          throw Object.assign(new Error('The identity core is not running'), {
            code: 'core_unavailable',
          });
        };
        await expect(autoPay()).rejects.toMatchObject({ code: 'core_unavailable' });
      },
    ],
    [
      'withheld: the tab navigated away before its retry',
      async () => {
        await autoPay();
        expect(history.historyBacklog().reserved).toBe(1);
        intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/');
      },
    ],
    [
      'withheld: the cap revoked before its retry',
      async () => {
        await autoPay();
        mockCore.reset();
        await loadCaps();
        expect(await consumePending(7, URL_)).toBeNull();
      },
    ],
  ])('%s: its slot goes back', async (_name, run) => {
    await run();
    await flushSettles();
    expect(history.historyBacklog()).toMatchObject({ unlanded: 0, reserved: 0 });
  });

  // Codex round 4 on #1299: its header went out, so it is recorded.
  test('a request ended with no response after its header went out: its slot becomes a no-receipt record', async () => {
    await autoPay();
    const injected = await intercept.injectPaymentSignatureHandler({
      id: 41,
      webContentsId: 7,
      url: URL_,
      requestHeaders: {},
    });
    expect(injected?.requestHeaders?.['PAYMENT-SIGNATURE']).toBeDefined();
    intercept.clearRequestContextHandler({ id: 41, error: 'net::ERR_CONNECTION_RESET' });
    expect(history.historyBacklog()).toMatchObject({ unlanded: 1, reserved: 0 });
    expect(mockPayments.append).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'x402', status: 'no-receipt', metadata: expect.objectContaining({ cleanupReason: 'request failed', authorizationNonce: expect.any(String) }) })
    );
    unanswered.shift()();
    await flush();
    expect(history.historyBacklog()).toMatchObject({ unlanded: 0, reserved: 0 });
  });

  test('answered: its slot becomes its record, which lands', async () => {
    await autoPay();
    await intercept.injectPaymentSignatureHandler({
      id: 42,
      webContentsId: 7,
      url: URL_,
      requestHeaders: {},
    });
    intercept.paymentResponseLoggingHandler({
      id: 42,
      webContentsId: 7,
      url: URL_,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: {},
    });
    expect(history.historyBacklog()).toMatchObject({ unlanded: 1, reserved: 0 });
    expect(mockPayments.append).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'x402', status: 'no-receipt', amount: '10000' })
    );
    unanswered.shift()();
    await flush();
    expect(history.historyBacklog()).toMatchObject({ unlanded: 0, reserved: 0 });
  });

  test('a mix of outcomes leaves no slot behind', async () => {
    const outcomes = [];
    // Refused by the core, failed before the stash, withheld, aborted, answered.
    mockCore.x402.authorize = async () => {
      throw Object.assign(new Error('busy'), { code: 'busy' });
    };
    outcomes.push(await autoPay().catch((e) => e.code));
    mockCore.x402.authorize = authorize;
    await autoPay(7);
    intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/');
    await autoPay(7);
    await intercept.injectPaymentSignatureHandler({
      id: 51,
      webContentsId: 7,
      url: URL_,
      requestHeaders: {},
    });
    intercept.clearRequestContextHandler({ id: 51 });
    await autoPay(7);
    await intercept.injectPaymentSignatureHandler({
      id: 52,
      webContentsId: 7,
      url: URL_,
      requestHeaders: {},
    });
    intercept.paymentResponseLoggingHandler({
      id: 52,
      webContentsId: 7,
      url: URL_,
      statusLine: 'HTTP/1.1 500 Internal Server Error',
      responseHeaders: {},
    });
    await autoPay(8);
    intercept.cleanupWebContents(8);
    await flushSettles();
    expect(outcomes).toEqual(['busy']);
    // Two records wait (the aborted request's, `no-receipt`, and the
    // answered one's); no slot is left reserved.
    expect(history.historyBacklog()).toMatchObject({ unlanded: 2, reserved: 0 });
  });
});

describe('signAndQueueRetry — custody', () => {
  beforeEach(async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
  });

  test('a tab in Agent custody is not paid from a cap, and the core is not asked', async () => {
    setAgentPageCustody(require('electron').webContents.fromId(7), true);

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);

    expect(err.code).toBe(CUSTODY_CHANGED);
    expect(corePayments()).toEqual([]);
  });

  test("nor is one that was the Agent's since the request, though the user has it back", async () => {
    const detection = detectionFor(URL_, [baseAccept]);
    setAgentPageCustody(require('electron').webContents.fromId(7), true);
    setAgentPageCustody(require('electron').webContents.fromId(7), false);

    const err = await signAndQueueRetry(7, { detection, authorizedBy: 'cap' }).catch((e) => e);

    expect(err.code).toBe(CUSTODY_CHANGED);
    expect(corePayments()).toEqual([]);
  });

  test('nor one whose custody at the start of the request is not known', async () => {
    const detection = detectionFor(URL_, [baseAccept], { custodyVersion: undefined });

    const err = await signAndQueueRetry(7, { detection, authorizedBy: 'cap' }).catch((e) => e);

    expect(err.code).toBe(CUSTODY_CHANGED);
    expect(corePayments()).toEqual([]);
  });

  test('a tab that goes into Agent custody while the core signs: the signature is dropped and its charge given back', async () => {
    mockCore.setX402Signer((params, accept) => {
      setAgentPageCustody(require('electron').webContents.fromId(params.detection.tab), true);
      return { x402Version: 2, payload: { authorization: { validBefore: String(Math.floor(Date.now() / 1000) + 60) } }, accepted: accept };
    });

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);

    expect(err.code).toBe(CUSTODY_CHANGED);
    expect(await consumePending(7, URL_)).toBeNull();
    await new Promise(setImmediate);
    expect(settles()).toEqual([{ reservation: expect.any(String), outcome: 'withheld' }]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
  });

  test("the core's own custody refusal goes to the card", async () => {
    const realAuthorize = mockCore.x402.authorize;
    mockCore.x402.authorize = (params) => realAuthorize({ ...params, authorization: { cap: { agent: true, attributable: true } } });
    try {
      const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);
      expect(err.code).toBe(CUSTODY_CHANGED);
    } finally {
      mockCore.x402.authorize = realAuthorize;
    }
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
  });

  test('a locked vault signs nothing and charges nothing', async () => {
    lockVault();

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);

    expect(isVaultLockedError(err)).toBe(true);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(await consumePending(7, URL_)).toBeNull();
  });
});

// cored 0.19.0's device path (X402-2b): a phone's payment is authorized by
// the core with no key (`x402.authorize { device }`), signed on the phone
// over the core's typed data, and checked by the core (`x402.settle {
// reservation, signature }`). A Ledger's never takes that form (design
// 0016, D2 option A; LDG-3's PR 14 removed main's hw-app-eth backend, the
// only one that did).
describe('signAndQueueRetry — device accounts', () => {
  const deviceSettles = () => settles().filter((params) => params.signature !== undefined);

  test("a phone's approval: the core spends the token with no key, the phone signs the core's typed data, and the core's payment is stashed", async () => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: 101 });

    await signAndQueueRetry(7, { detection, confirmation, walletIndex: 101 });

    const [{ params }] = corePayments();
    expect(params).toMatchObject({
      account: 101,
      device: { kind: 'phone', address: mockDeviceKey.address },
      authorization: { token: confirmation.token },
      accept_index: 0,
    });
    // No clock goes with it: the core builds #392's authorization on its own.
    expect(params).not.toHaveProperty('now_s');
    // The phone was asked once, for the typed data the core gave, to sign
    // over the core's hash.
    expect(mockDevice.asked).toHaveLength(1);
    expect(mockDevice.asked[0].index).toBe(101);
    expect(mockDevice.asked[0].typedData.message).toMatchObject({ from: mockDeviceKey.address, value: baseAccept.amount });
    expect(mockDevice.asked[0].options.expectedHash).toMatch(/^0x[0-9a-f]{64}$/);
    // The phone the payment was authorized for goes with the job as
    // `expect`: the approved pair where the token has one, as with the
    // authorization, else the device the core answered for (Codex's review
    // of #1566 after the 0.48.0 merge).
    expect(mockDevice.asked[0].expect).toEqual(params.expect ?? { address: mockDeviceKey.address, kind: 'phone' });
    const [settled] = deviceSettles();
    expect(settled).toEqual({ reservation: expect.stringMatching(/^[0-9a-f]{32}$/), signature: expect.any(String) });
    // The header is the core's payment, with the device's signature in it.
    const header = decodedHeader(await consumePending(7, URL_));
    expect(header.payload.signature).toBe(settled.signature);
    expect(header.payload.authorization.from).toBe(mockDeviceKey.address);
    expect(settles().at(-1)).toEqual({ reservation: settled.reservation, outcome: 'sent' });
    expect(settles().filter((p) => Object.hasOwn(p, 'typed_data'))).toEqual([]);
  });

  test("a phone's auto-pay: the cap is charged before the phone signs, and a locked vault doesn't stop it", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    lockVault();
    let spentWhenAsked = null;
    mockDevice.sign = (_typedData, { expectedHash }) => {
      spentWhenAsked = mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount;
      return mockDeviceKey.signingKey.sign(expectedHash).serialized;
    };

    await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 });

    expect(corePayments()[0].params).toMatchObject({
      account: 101,
      device: { kind: 'phone', address: mockDeviceKey.address },
      authorization: { cap: { agent: false, attributable: true, assets: WALLET_ASSETS } },
    });
    expect(spentWhenAsked).toBe('10000');
    expect(mockHostSend).toHaveBeenCalledWith('x402:cap-consumed', { origin: ORIGIN });
    expect(decodedHeader(await consumePending(7, URL_)).payload.authorization.from).toBe(mockDeviceKey.address);
  });

  test("a phone's auto-pay that comes while a wallet send's Ledger signs in the window waits, unauthorized; after it, its 60 s start", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    let endHold;
    const heldWindows = [];
    mockLedgerHold.wait = (windowId) => {
      heldWindows.push(windowId);
      return new Promise((resolve) => (endHold = resolve));
    };
    mockDevice.sign = (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
    const realNow = Date.now;
    const start = realNow();
    try {
      const paying = signAndQueueRetry(7, {
        detection: detectionFor(URL_, [{ ...baseAccept, maxTimeoutSeconds: 60 }]),
        authorizedBy: 'cap',
        walletIndex: 101,
      });
      await new Promise(setImmediate);
      // Held, for the tab's own window: nothing authorized, nothing
      // charged, no deadline running.
      expect(heldWindows).toEqual([5]);
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      // The Ledger takes 50 s; then the payment is authorized, and its 60 s
      // start now, so the phone's signature leaves plenty of runway.
      Date.now = () => start + 50_000;
      endHold();
      await paying;
      expect(corePayments()).toHaveLength(1);
      const header = decodedHeader(await consumePending(7, URL_));
      expect(Number(header.payload.authorization.validBefore)).toBeGreaterThanOrEqual(Math.floor((start + 50_000) / 1000) + 59);
    } finally {
      Date.now = realNow;
      mockLedgerHold.wait = null;
    }
  });

  // Codex's eighth look at #1566: main's same-turn read of its list missing
  // the phone (it failed, or the list isn't one) doesn't skip the wait, nor
  // throw first: the core's answer names a device, and its auto-pay waits
  // out the Ledger then.
  test.each([
    ['a missed read', true],
    ['a list that throws', 'throw'],
  ])("%s of main's list: a phone's auto-pay still waits out a wallet send's Ledger", async (_label, miss) => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    let endHold;
    const heldWindows = [];
    mockLedgerHold.wait = (windowId) => {
      heldWindows.push(windowId);
      return new Promise((resolve) => (endHold = resolve));
    };
    mockDevice.sign = (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
    mockLocal.miss = miss;
    try {
      const paying = signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 });
      for (let i = 0; i < 10; i += 1) await new Promise(setImmediate);
      expect(heldWindows).toEqual([5]);
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      endHold();
      await paying;
      expect(corePayments()).toHaveLength(1);
    } finally {
      mockLocal.miss = false;
      mockLedgerHold.wait = null;
    }
  });

  // Codex's review of #1566 after the 0.48.0 merge (A3): a wallet send's
  // Ledger that takes the window's hold while the auto-pay reads its account
  // after the wait: nothing authorized until the hold is released, then the
  // payer read again and the payment authorized.
  test("a wallet send's Ledger taking the hold during the post-wait lookup: nothing authorized until it ends", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    mockDevice.sign = (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
    let endHold = null;
    // The lookup after the (free) wait: the send takes the hold then.
    mockAccounts.beforeIndex = (n) => {
      if (n !== 3) return;
      mockLedgerHold.now = true;
      mockLedgerHold.wait = () => new Promise((resolve) => (endHold = resolve));
    };
    try {
      const paying = signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 });
      for (let i = 0; i < 20 && !endHold; i += 1) await new Promise(setImmediate);
      expect(endHold).not.toBeNull();
      for (let i = 0; i < 5; i += 1) await new Promise(setImmediate);
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      mockLedgerHold.now = false;
      endHold();
      await paying;
      expect(corePayments()).toHaveLength(1);
    } finally {
      mockAccounts.beforeIndex = null;
      mockLedgerHold.now = false;
      mockLedgerHold.wait = null;
    }
  });

  // Codex's second look at #1566 after the 0.48.0 merge: the extra wait is
  // pinned only by the caller's own index. A late hold for an auto-pay that
  // names none (the detector's), and the active account switched while it
  // blocks: nothing authorized, charged, asked of the device or reloaded.
  // An unchanged payer still goes, after one hold or two.
  describe('a late hold for an auto-pay that names no account', () => {
    async function lateHold({ holds = 1, whileHeld = () => {} } = {}) {
      mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
      await loadCaps();
      mockActiveIndex.value = 101; // the phone, active as the 402 comes
      let release = null;
      let left = holds;
      const hold = () => {
        mockLedgerHold.now = true;
        mockLedgerHold.wait = () =>
          new Promise((resolve) => {
            release = () => {
              release = null;
              left -= 1;
              // A second send takes the hold as the first lets it go.
              if (left > 0) hold();
              else {
                mockLedgerHold.now = false;
                mockLedgerHold.wait = null;
              }
              resolve();
            };
          });
      };
      // The lookup after the (free) first wait: the send takes the hold then.
      mockAccounts.beforeIndex = (n) => {
        if (n === 3) hold();
      };
      try {
        const paying = signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);
        for (let round = 0; round < holds; round += 1) {
          for (let i = 0; i < 20 && !release; i += 1) await new Promise(setImmediate);
          expect(release).not.toBeNull();
          expect(corePayments()).toEqual([]);
          if (round === 0) whileHeld();
          release();
        }
        return await paying;
      } finally {
        mockAccounts.beforeIndex = null;
        mockLedgerHold.now = false;
        mockLedgerHold.wait = null;
      }
    }

    test('the active account switched while it blocks: nothing authorized, charged, asked or reloaded', async () => {
      const err = await lateHold({ whileHeld: () => (mockActiveIndex.value = 0) });
      expect(err).toMatchObject({ code: intercept.STALE_AUTO_PAY });
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      expect(mockDevice.asked).toEqual([]);
      expect(mockLoadURL).not.toHaveBeenCalled();
    });

    test.each([1, 2])('an unchanged payer goes after %i hold(s)', async (holds) => {
      await lateHold({ holds });
      expect(corePayments()).toHaveLength(1);
      expect(corePayments()[0].params).toMatchObject({ account: 101, device: { kind: 'phone' } });
      expect(mockDevice.asked).toHaveLength(1);
    });
  });

  // Codex's ninth look at #1566: after the hold the account is the core's
  // answer again, and the page is checked again in the very turn the core
  // is asked. A second record at the phone's index added while it waited,
  // or the tab leaving the page while the core answers after the hold:
  // nothing authorized.
  describe('after the hold the main list missed', () => {
    async function heldPayment(whileHeld, beforeIndex = null) {
      mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
      await loadCaps();
      let endHold;
      mockLedgerHold.wait = () => new Promise((resolve) => (endHold = resolve));
      mockDevice.sign = (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
      mockLocal.miss = true;
      mockAccounts.beforeIndex = beforeIndex;
      try {
        const paying = signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 }).catch((e) => e);
        for (let i = 0; i < 10 && !endHold; i += 1) await new Promise(setImmediate);
        whileHeld();
        endHold();
        return await paying;
      } finally {
        mockLocal.miss = false;
        mockLedgerHold.wait = null;
      }
    }

    test('a second record at its index added during the hold: nothing authorized', async () => {
      const err = await heldPayment(() => {
        mockAccounts.meta = metaOf([mockRecordAt(101), { index: 101, name: 'Another', type: 'remote', address: '0x' + '0e'.repeat(20) }]);
      });
      expect(err).toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    });

    test('the tab leaving the page while the core answers after the hold: nothing authorized', async () => {
      const err = await heldPayment(
        () => {},
        (n) => {
          if (n === 2) intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
        }
      );
      expect(err).toMatchObject({ code: intercept.STALE_AUTO_PAY });
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    });
  });

  // The production caller (intercept.js) names no account: the active one
  // pays. Pinned as the payment waits; changed after, or the page left,
  // nothing is paid, charged or reloaded.
  describe('a deferred auto-pay that is no longer the one to make', () => {
    let endHold = null;
    async function deferred({ resourceType = 'mainFrame', detectionId = 'req-1', hold = true } = {}) {
      mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
      await loadCaps();
      mockActiveIndex.value = 101; // a phone, active as the 402 comes
      if (hold && !mockLedgerHold.wait) {
        let ended;
        const held = new Promise((resolve) => (ended = resolve));
        mockLedgerHold.wait = () => held;
        endHold = () => ended();
      }
      mockDevice.sign ??= (_typedData, { expectedHash }) => mockDeviceKey.signingKey.sign(expectedHash).serialized;
      const detection = {
        ...detectionFor(URL_, [baseAccept], { resourceType }),
        detectionId,
        chargeId: detectionId,
        navigationMark: intercept.navigationMark(7),
      };
      const paying = signAndQueueRetry(7, { detection, authorizedBy: 'cap' });
      paying.catch(() => {});
      await new Promise(setImmediate);
      return { paying, endHold: () => endHold?.() };
    }

    beforeEach(() => {
      mockDevice.sign = null;
      endHold = null;
    });

    afterEach(() => {
      mockActiveIndex.value = 0;
      mockLedgerHold.wait = null;
    });

    test('with the same account and page after the wait, it pays from that account', async () => {
      const { paying, endHold } = await deferred();
      expect(corePayments()).toEqual([]);
      // Its own 402 page committing is no reason to drop it.
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402);
      endHold();
      await paying;
      expect(corePayments()).toHaveLength(1);
      expect(corePayments()[0].params.account).toBe(101);
    });

    test('the tab left the page meanwhile: nothing authorized, charged or loaded', async () => {
      const { paying, endHold } = await deferred();
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402);
      intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
      endHold();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      expect(await consumePending(7, URL_)).toBeNull();
      expect(mockLoadURL).not.toHaveBeenCalled();
    });

    test('another account is active after the wait: nothing paid from it, unasked', async () => {
      const { paying, endHold } = await deferred();
      mockActiveIndex.value = 0; // the vault, picked in another window
      endHold();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(corePayments()).toEqual([]);
      expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
      expect(mockLoadURL).not.toHaveBeenCalled();
    });

    // Codex's tenth review of #1599: the wait before the first authorization
    // checks the account as index and address, so another record at the
    // same index is another account.
    test('another account at the same index after the wait: nothing paid from it, unasked', async () => {
      const { paying, endHold } = await deferred();
      mockRecordOverrides[101] = { index: 101, type: 'remote', address: mockOtherKey.address };
      try {
        endHold();
        await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
        expect(corePayments()).toEqual([]);
        expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
        expect(mockLoadURL).not.toHaveBeenCalled();
      } finally {
        delete mockRecordOverrides[101];
      }
    });

    test("a subresource's page left by any commit: nothing paid", async () => {
      const { paying, endHold } = await deferred({ resourceType: 'xhr' });
      intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
      endHold();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(corePayments()).toEqual([]);
    });

    test('the paywall reloaded during the wait: only the newer navigation\'s payment reaches authorization', async () => {
      const first = await deferred({ detectionId: 'req-1' });
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402); // its document
      // The user reloads: a new request, a new 402, its own document.
      const second = await deferred({ detectionId: 'req-2' });
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402);
      first.endHold();
      await expect(first.paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      await second.paying;
      expect(corePayments()).toHaveLength(1);
      expect(corePayments()[0].params.detection.id).toBe('req-2');
    });

    test('the same URL committing again without a 402 (the page came, paid or free): nothing authorized', async () => {
      const { paying, endHold } = await deferred();
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402);
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 200);
      endHold();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(corePayments()).toEqual([]);
    });

    test('a signature that comes back after the tab moved on: no header, no reload, the charge settled withheld', async () => {
      let sign;
      mockDevice.sign = (_typedData, { expectedHash }) =>
        new Promise((resolve) => (sign = () => resolve(mockDeviceKey.signingKey.sign(expectedHash).serialized)));
      const { paying } = await deferred({ hold: false });
      intercept.settlePendingPaymentsOnNavigation(7, URL_, 402);
      for (let i = 0; i < 20 && typeof sign !== 'function'; i += 1) await new Promise(setImmediate);
      expect(typeof sign).toBe('function');
      expect(corePayments()).toHaveLength(1);
      // B commits while the phone signs.
      intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200);
      sign();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(await consumePending(7, URL_)).toBeNull();
      expect(mockLoadURL).not.toHaveBeenCalled();
      await new Promise(setImmediate);
      expect(settles().at(-1)).toEqual({ reservation: expect.any(String), outcome: 'withheld' });
    });
  });

  test("a vault account's auto-pay doesn't wait for a Ledger: it signs nothing on a device", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    const wait = jest.fn(() => new Promise(() => {}));
    mockLedgerHold.wait = wait;
    try {
      await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' });
      expect(wait).not.toHaveBeenCalled();
    } finally {
      mockLedgerHold.wait = null;
    }
  });

  test("a phone that refuses: nothing is stashed, the phone's error is the caller's, and the charge goes back (withheld)", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    const refusal = Object.assign(new Error('Rejected on the phone'), { code: 'REMOTE_USER_REJECTED' });
    mockDevice.sign = () => {
      throw refusal;
    };

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 }).catch((e) => e);

    expect(err).toBe(refusal);
    await flushSettles();
    expect(deviceSettles()).toEqual([]);
    expect(settles()).toEqual([{ reservation: expect.any(String), outcome: 'withheld' }]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(await consumePending(7, URL_)).toBeNull();
  });

  test('a signature from another key: the core refuses it and gives the charge back there; main settles nothing more', async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    mockDevice.sign = (_typedData, { expectedHash }) => mockOtherKey.signingKey.sign(expectedHash).serialized;

    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: 101 }).catch((e) => e);

    expect(err.message).toMatch(/another account/);
    expect(err.cause.data).toEqual({ reason: 'wrong_account', refunded: true });
    await flushSettles();
    expect(settles()).toEqual([{ reservation: expect.any(String), signature: expect.any(String) }]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(mockCore.openReservations()).toBe(0);
    expect(await consumePending(7, URL_)).toBeNull();
  });

  test("a malformed signature: refused (bad_response); a token's payment had charged nothing", async () => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: 101 });
    mockDevice.sign = () => '0x1234';

    const err = await signAndQueueRetry(7, { detection, confirmation, walletIndex: 101 }).catch((e) => e);

    expect(err.message).toMatch(/couldn't be read/);
    expect(err.cause.data).toEqual({ reason: 'bad_response', refunded: false });
    expect(mockHostSend).not.toHaveBeenCalledWith('x402:cap-consumed', expect.anything());
  });

  test("a Ledger's payment never takes #392's { signature } form: main's clock goes with the authorize, and no signer is asked", async () => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: 100 });

    // This core's typed data isn't main's rebuild (its clock isn't main's),
    // so main refuses it before any device: what matters here is the path
    // taken.
    await signAndQueueRetry(7, { detection, confirmation, walletIndex: 100 }).catch(() => {});

    const [{ params }] = corePayments();
    expect(params).toMatchObject({ account: 100, device: { kind: 'ledger', address: mockDeviceKey.address } });
    expect(Number.isSafeInteger(params.now_s)).toBe(true);
    expect(mockDevice.asked).toEqual([]);
    expect(deviceSettles()).toEqual([]);
    expect(await consumePending(7, URL_)).toBeNull();
  });

  test.each([
    [102, /A Safe account can't pay/],
    [GONE, /no longer exists/],
  ])('account %i is refused unasked, and its token burnt', async (walletIndex, message) => {
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: walletIndex });

    await expect(signAndQueueRetry(7, { detection, confirmation, walletIndex })).rejects.toThrow(message);

    expect(corePayments()).toEqual([]);
    expect(mockDevice.asked).toEqual([]);
    expect(mockCore.calls.filter(({ method }) => method === 'approval.discard').map(({ params }) => params))
      .toEqual([{ token: confirmation.token }]);
  });
});

// freedom-browser #1566, option B: the account a payment is from is the
// identity core's answer for its index (`accounts.resolve`,
// wallet/account-resolve.js), asked before anything else is. An account
// signing would refuse is refused here, before the core's `x402.authorize`
// is asked: nothing is charged, signed or stashed. A vault account only the
// lock stops goes on, and the core offers the unlock.
describe("signAndQueueRetry — the account is the core's answer (#1566)", () => {
  const SPARE = 3;

  beforeEach(async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
  });

  test.each([
    [
      'two records at the index',
      SPARE,
      () => (mockAccounts.meta = metaOf([{ index: SPARE, name: 'Spare' }, { index: SPARE, type: 'remote', address: mockDeviceKey.address }])),
      { code: 'ACCOUNT_AMBIGUOUS' },
    ],
    ['a device account gone', GONE, () => (mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }])), { code: 'ACCOUNT_ABSENT' }],
    [
      'a Safe',
      SPARE,
      () => (mockAccounts.meta = metaOf([{ index: SPARE, type: 'safe', address: '0x' + '5a'.repeat(20) }])),
      { message: expect.stringMatching(/A Safe account can't pay/) },
    ],
    [
      'a path the vault refuses',
      SPARE,
      () => (mockAccounts.meta = metaOf([{ index: SPARE, path: 7 }])),
      { code: 'ACCOUNT_REFUSED', message: expect.stringMatching(/derivation path/) },
    ],
    [
      'a Ledger record no Ledger signs with',
      100,
      () => (mockAccounts.meta = metaOf([{ index: 100, type: 'ledger', address: mockDeviceKey.address, path: 'nope' }])),
      { code: 'ACCOUNT_REFUSED', message: expect.stringMatching(/Ledger/) },
    ],
    ["accounts the core can't read (storage)", SPARE, () => (mockAccounts.fail = 'storage'), { code: 'ACCOUNTS_UNAVAILABLE' }],
    // What #1566 first found: a vault-meta.json the core can't read. It
    // sets the file aside and answers as if there were none, which is no
    // answer to pay on.
    ['a file the core set aside', SPARE, () => (mockAccounts.meta = SET_ASIDE), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['the metadata not handed over yet', SPARE, () => (mockAccounts.fail = 'not_moved'), { code: 'not_moved' }],
  ])("%s: a covered auto-pay is refused before x402.authorize, and nothing is charged", async (_case, walletIndex, given, refusal) => {
    given();

    const err = await signAndQueueRetry(7, {
      detection: detectionFor(URL_, [baseAccept]),
      authorizedBy: 'cap',
      walletIndex,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject(refusal);
    expect(corePayments()).toEqual([]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(settles()).toEqual([]);
    expect(mockDevice.asked).toEqual([]);
    expect(await consumePending(7, URL_)).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  // Codex's eighth look at #1566: an auto-pay with no account named pays
  // from the account the core has active, never from main's own reading of
  // the file (a failed read used to be account 0).
  test('the account the core has active pays, never the one main reads', async () => {
    mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }, { index: 2, name: 'Spare' }], { activeWalletIndex: 2 });
    mockActiveIndex.value = 0;
    await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' });
    expect(corePayments().map((payment) => payment.params.account)).toEqual([2]);
    // A core that can't read its accounts pays from none.
    mockAccounts.meta = SET_ASIDE;
    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(corePayments()).toHaveLength(1);
  });

  // Codex's ninth look at #1566: the card showed the locked account by the
  // address its record stores (A), and its token was approved for it. The
  // vault is unlocked before the payment, and the key at that index is
  // another (B): nothing is authorized or charged.
  test('a manual payment approved for A, the account unlocked to another key B: nothing authorized', async () => {
    const A = '0x' + '1a'.repeat(20);
    mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }, { index: SPARE, name: 'Spare', address: A }]);
    const d = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(d, { account: SPARE });
    require('../wallet/approved-accounts').bind(confirmation.token, { index: SPARE, address: A, type: 'mnemonic' });
    const err = await signAndQueueRetry(7, { detection: d, confirmation, walletIndex: SPARE }).catch((e) => e);
    expect(err).toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect(corePayments()).toEqual([]);
    expect(await consumePending(7, URL_)).toBeNull();
  });

  // freedom-core #702: a manual payment's request names the account the
  // user approved (`expect`), which the core takes once pinned at 0.48.0.
  test('a manual payment passes the approved account on as `expect`', async () => {
    const A = '0x' + '1a'.repeat(20);
    mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }, { index: SPARE, name: 'Spare', address: A }]);
    lockVault();
    const d = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(d, { account: SPARE });
    require('../wallet/approved-accounts').bind(confirmation.token, { index: SPARE, address: A, type: 'mnemonic' });
    await signAndQueueRetry(7, { detection: d, confirmation, walletIndex: SPARE }).catch(() => null);
    expect(corePayments()).toHaveLength(1);
    expect(corePayments()[0].params.expect).toEqual({ address: require('ethers').getAddress(A), kind: 'vault' });
  });

  // Codex's ninth look at #1566: a profile that last used account 2, its
  // vault-meta.json gone, the vault there: the core answers active 0, its
  // default. No active account is known, so a covered auto-pay pays from
  // none.
  test('no file beside the vault: a covered auto-pay pays from no account', async () => {
    mockActiveIndex.value = 2;
    mockAccounts.noFile = true;
    const err = await signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(corePayments()).toEqual([]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(await consumePending(7, URL_)).toBeNull();
  });

  // Codex's eighth look at #1566: the vault gate asks the core again before
  // the payment is authorized. The tab changing hands while it answers is
  // seen right before the core is asked: nothing is authorized or charged.
  test('custody changed while the vault gate asks the core: nothing authorized', async () => {
    mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }, { index: SPARE, name: 'Spare' }]);
    let answer;
    mockAccounts.beforeIndex = (n) =>
      n === 2
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : undefined;
    const paying = signAndQueueRetry(7, { detection: detectionFor(URL_, [baseAccept]), authorizedBy: 'cap', walletIndex: SPARE }).catch((e) => e);
    for (let i = 0; i < 10 && !answer; i += 1) await new Promise(setImmediate);
    expect(answer).toEqual(expect.any(Function));
    setAgentPageCustody(require('electron').webContents.fromId(7), true);
    answer();
    const err = await paying;
    expect(err).toBeInstanceOf(Error);
    expect(corePayments()).toEqual([]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(await consumePending(7, URL_)).toBeNull();
  });

  test('a vault account only the lock stops goes on to withVaultAccount: the core is asked, and refuses it locked', async () => {
    mockAccounts.meta = metaOf([{ index: 0, name: 'Main Wallet' }, { index: SPARE, name: 'Spare' }]);
    lockVault();
    const { resolveIndex } = require('../wallet/account-resolve');
    expect((await resolveIndex(SPARE)).account).toMatchObject({ kind: 'vault', can_sign: false, reason: 'locked' });

    const err = await signAndQueueRetry(7, {
      detection: detectionFor(URL_, [baseAccept]),
      authorizedBy: 'cap',
      walletIndex: SPARE,
    }).catch((e) => e);

    // The vault's own payment (no device), asked of the core, which refuses
    // it locked: the flow offers the unlock. Nothing charged.
    expect(isVaultLockedError(err)).toBe(true);
    expect(corePayments()).toHaveLength(1);
    expect(corePayments()[0].params.account).toBe(SPARE);
    expect(corePayments()[0].params).not.toHaveProperty('device');
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
    expect(await consumePending(7, URL_)).toBeNull();
  });

  test("a Ledger's device address is the core's recorded_address, not its record's own text", async () => {
    // The record holds the address lowercase, without 0x: the core reads
    // it as the checksummed address, and that is the one the core is given.
    mockAccounts.meta = metaOf([
      { index: 100, type: 'ledger', address: mockDeviceKey.address.slice(2).toLowerCase(), path: LEDGER_PATH },
    ]);
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: 100 });

    // Refused before any device (this core's clock isn't main's): what
    // matters here is what the core was asked.
    await signAndQueueRetry(7, { detection, confirmation, walletIndex: 100 }).catch(() => {});

    const [{ params }] = corePayments();
    expect(params).toMatchObject({ account: 100, device: { kind: 'ledger', address: mockDeviceKey.address } });
    expect(mockDevice.asked).toEqual([]);
  });
});

// #1590: with the library's spend controls off, main is the limit on what
// gets signed, whatever the renderer sends.
// #1590: the entry a token names is payable only on EIP-155 and in an
// asset from the wallet's token list, checked before the core is asked.
// The core builds the payment from that very entry (its amount, recipient
// and asset bound by construction) and re-reads a cap as it charges it.
describe('signAndQueueRetry — Freedom spending checks', () => {
  test('an asset outside the wallet token list is refused before the core is asked', async () => {
    mockGetToken.mockReturnValue(null);
    const detection = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(detection);
    await expect(signAndQueueRetry(7, { detection, confirmation })).rejects.toThrow(/does not recognise/);
    expect(mockGetToken).toHaveBeenCalledWith(`8453:${BASE_USDC}`);
    expect(corePayments()).toEqual([]);
    expect(await consumePending(7, URL_)).toBeNull();
  });

  // An x402 V1 payment as freedom-core's pinned vectors have the core make
  // it (`vectors/approvals.json`, x402 payload `v1-base`, at cored-v0.52.0):
  // the seller's V1 requirements (`maxAmountRequired`, network `base`, Base
  // USDC) and the core's payment for them, which carries `scheme` and
  // `network` at its top and no `accepted` (fc-approval x402.rs: only V2's
  // has one). Main refuses V1 now; here the core judges it by its V1 rules,
  // as before, so the token list isn't asked, and its payment goes out
  // under V1's header as the core made it. Held to the vectors below where
  // they are found.
  const V1_BASE = {
    requirements: {
      x402Version: 1,
      accepts: [
        {
          scheme: 'exact', network: 'base', maxAmountRequired: '10000', resource: 'https://paid.example/v1',
          description: '', payTo: '0x209693bc6afc0c5328ba36faf03c514ef312287c', maxTimeoutSeconds: 60,
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', extra: { name: 'USD Coin', version: '2' },
        },
      ],
    },
    now: 1762000000,
    payload: {
      x402Version: 1,
      scheme: 'exact',
      network: 'base',
      payload: {
        authorization: {
          from: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
          to: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
          value: '10000',
          validAfter: '1761999400',
          validBefore: '1762000060',
          nonce: '0x0b30557a9fc4e90e33587da2c7ec11365b80a5caef14395e83a8cdf2173c6186',
        },
        signature:
          '0x60b20baa51a37b15c98617b4a182b6055c30d6e7f055bd78a405349da2eca7d401ee76b39e9b09010ab6af536b987d17c135a2ad91e59f076c13a56e9e963ec41c',
      },
    },
  };
  const v1Detection = () => ({ ...detectionFor(URL_, V1_BASE.requirements.accepts), requirements: V1_BASE.requirements });

  test("a V1 entry is left to the core, not checked against the token list, and the core's payment goes out as it made it", async () => {
    // At the vector's clock, so its payment has the runway it was made with.
    jest.spyOn(Date, 'now').mockReturnValue(V1_BASE.now * 1000 + 1000);
    mockCore.setX402Signer(() => structuredClone(V1_BASE.payload));
    try {
      mockGetToken.mockReturnValue(null);
      const detection = v1Detection();
      const confirmation = await approved(detection);
      await expect(signAndQueueRetry(7, { detection, confirmation })).resolves.toBeUndefined();
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(corePayments().map(({ params }) => params)).toEqual([
        expect.objectContaining({ requirements: V1_BASE.requirements, accept_index: 0, authorization: { token: confirmation.token } }),
      ]);
      const injected = await consumePending(7, URL_);
      const header = JSON.parse(Buffer.from(injected.requestHeaders['X-PAYMENT'], 'base64').toString());
      expect(header).toEqual(V1_BASE.payload);
      expect(header).toMatchObject({ x402Version: 1, scheme: 'exact', network: 'base' });
      expect(header).not.toHaveProperty('accepted');
      expect(injected.requestHeaders).not.toHaveProperty('PAYMENT-SIGNATURE');
    } finally {
      mockCore.setX402Signer(null);
      jest.restoreAllMocks();
    }
  });

  // The copy above, held to the vectors where they are found (CI's Ledger
  // run names them: FREEDOM_CORE_LEDGER_VECTORS).
  const approvalsVectors = (() => {
    const dir = process.env.FREEDOM_CORE_LEDGER_VECTORS;
    const file = dir && require('path').join(dir, 'approvals.json');
    return file && require('fs').existsSync(file) ? JSON.parse(require('fs').readFileSync(file, 'utf8')) : null;
  })();
  (approvalsVectors ? test : test.skip)("the V1 payment above is the pinned vectors' v1-base", () => {
    const pinned = approvalsVectors.x402.payloads.find((one) => one.id === 'v1-base');
    expect({ requirements: pinned.requirements, now: pinned.now, payload: JSON.parse(pinned.js.payload) }).toEqual(V1_BASE);
  });

  test('a grant on a V1 entry is refused before the core is asked', async () => {
    const detection = v1Detection();
    const confirmation = await approved(detection, { grant: { capAmount: '20000', windowSeconds: 86400 } });
    await expect(signAndQueueRetry(7, { detection, confirmation })).rejects.toThrow(/auto-pay is not available/);
    expect(corePayments()).toEqual([]);
  });

  // Codex on #1648: a V2 entry with no EIP-155 tuple is no V1 entry.
  test.each([
    ['a string network', { ...baseAccept, network: 'base' }],
    ['another CAIP-2 network', { ...baseAccept, network: 'solana:5eykt4UsFv8P8NkJTREjXzBdLhKH' }],
    ['no amount', { ...baseAccept, amount: undefined, maxAmountRequired: '10000' }],
  ])('a V2 entry with %s is refused before the core is asked, with or without a grant', async (_label, accept) => {
    const detection = detectionFor(URL_, [accept]);
    await expect(signAndQueueRetry(7, { detection, confirmation: await approved(detection) })).rejects.toThrow(
      'Refusing to pay: unsupported payment network'
    );
    const granted = await approved(detection, { grant: { capAmount: '20000', windowSeconds: 86400 } });
    await expect(signAndQueueRetry(7, { detection, confirmation: granted })).rejects.toThrow(
      'Refusing to pay: unsupported payment network'
    );
    expect(corePayments()).toEqual([]);
    expect(await consumePending(7, URL_)).toBeNull();
  });
});

// #1589: the grant from the approval card is checked in main before the
// core is asked. A cap the user could not have typed for this charge stops
// the payment with a message, instead of the core signing it and adding no
// cap.
describe('signAndQueueRetry — auto-pay grant', () => {
  const DAY = 24 * 60 * 60;

  test('stores a cap below one token exactly as given', async () => {
    const detection = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(detection, { grant: { capAmount: '20000', windowSeconds: DAY } });
    await signAndQueueRetry(7, { detection, confirmation });
    expect(corePayments()[0].params.grant).toEqual({ cap_amount: '20000', window_seconds: DAY });
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC)).toMatchObject({ capAmount: '20000', spentAmount: '10000' });
  });

  test.each([
    [{ capAmount: '0', windowSeconds: DAY }, /more than 0/],
    [{ capAmount: '9999', windowSeconds: DAY }, /cover this payment/],
    [{ capAmount: '20000', windowSeconds: 0 }, /window/],
  ])('refuses grant %p before the core is asked', async (grant, message) => {
    const detection = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(detection, { grant });
    await expect(signAndQueueRetry(7, { detection, confirmation })).rejects.toThrow(message);
    expect(corePayments()).toEqual([]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC)).toBeNull();
    expect(await consumePending(7, URL_)).toBeNull();
  });
});

// The SDK stamps validBefore before it asks the signer to sign, so a slow
// on-device confirmation can outlive the authorization. Anything the
// facilitator would refuse (`validBefore < now + 6`) must not be dispatched.
describe('signAndQueueRetry — authorization freshness', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  function signsValidUntil(validBefore) {
    mockCore.setX402Signer((params, accept) => ({
      x402Version: 2,
      payload: { authorization: { validBefore: String(validBefore) }, signature: '0xsig' },
      accepted: accept,
    }));
  }

  function detection() {
    return detectionFor(URL_, [baseAccept], { resourceType: 'mainFrame' });
  }

  test('rejects — and stashes nothing — when the device confirmation outlived validBefore', async () => {
    signsValidUntil(nowSeconds() - 5);
    const d = detection();

    await expect(signAndQueueRetry(7, { detection: d, confirmation: await approved(d) }))
      .rejects.toThrow(/expired while it was being confirmed/i);

    // No signature armed for the injector, no re-navigation: the doomed
    // retry that would trip the loop guard never goes out.
    expect(await consumePending(7, URL_)).toBeNull();
    expect(mockLoadURL).not.toHaveBeenCalled();
  });

  test('rejects inside the facilitator skew window even though validBefore is future', async () => {
    signsValidUntil(nowSeconds() + 2);
    const d = detection();

    await expect(signAndQueueRetry(7, { detection: d, confirmation: await approved(d) }))
      .rejects.toThrow(/expired while it was being confirmed/i);
  });

  test("a cap's payment refused for its runway gives its charge back", async () => {
    mockCore.seedCap({ origin: ORIGIN, chainId: 8453, asset: BASE_USDC, capAmount: '50000' });
    await loadCaps();
    signsValidUntil(nowSeconds() + 2);

    await expect(signAndQueueRetry(7, { detection: detection(), authorizedBy: 'cap' }))
      .rejects.toThrow(/expired while it was being confirmed/i);

    await new Promise(setImmediate);
    expect(settles()).toEqual([{ reservation: expect.any(String), outcome: 'withheld' }]);
    expect(mockCore.cap(ORIGIN, 8453, BASE_USDC).spentAmount).toBe('0');
  });

  test('keeps the detection so the user can retry from the same card', async () => {
    // Seed through the real detector — there is no public setter for the
    // detected-payments map, and this is the entry point production uses.
    const requirements = {
      x402Version: 2,
      resource: { url: URL_ },
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        asset: BASE_USDC,
        payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      }],
    };
    intercept.detectPaymentRequiredHandler({
      webContentsId: 7,
      url: URL_,
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: {
        'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirements)).toString('base64')],
      },
    });
    const detected = intercept.getDetectedPayment(7);
    expect(detected).toBeTruthy();

    signsValidUntil(nowSeconds() - 1);

    await expect(signAndQueueRetry(7, { confirmation: await approved(detected) }))
      .rejects.toThrow(/expired while it was being confirmed/i);

    expect(intercept.getDetectedPayment(7)).toBeTruthy();
  });

  test('a manual approval reads its detection in the same turn: a newer 402 right after is not the one paid', async () => {
    const requirementsFor = (payTo) => ({
      x402Version: 2,
      resource: { url: URL_ },
      accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: BASE_USDC, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }],
    });
    const detect = (id, payTo) =>
      intercept.detectPaymentRequiredHandler({
        id,
        webContentsId: 7,
        url: URL_,
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirementsFor(payTo))).toString('base64')] },
      });
    detect(9001, '0x209693Bc6afc0C5328bA36FaF03C514EF312287C');
    const first = intercept.getDetectedPayment(7);
    signsValidUntil(nowSeconds() + 60);
    const confirmation = await approved(first);
    const paying = signAndQueueRetry(7, { confirmation });
    // The very next thing in this turn: x402/ipc.js relies on the read
    // having happened by now. An await before it would pay this one.
    detect(9002, '0x' + '33'.repeat(20));
    await paying;
    expect(corePayments()).toHaveLength(1);
    expect(corePayments()[0].params.detection.id).toBe(first.detectionId);
    expect(intercept.getDetectedPayment(7)?.detectionId).not.toBe(first.detectionId);
  });

  // Codex's fourth review of #1599: a manual page payment signed slowly,
  // the tab having moved on to a newer page (and its 402) meanwhile, loads
  // nothing over it, stashes nothing, and leaves the newer detection.
  test("a manual page payment whose tab moved on while it was signed: the old page isn't loaded over the new one, and the new 402 stays", async () => {
    const requirementsFor = (payTo) => ({
      x402Version: 2,
      resource: { url: URL_ },
      accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: BASE_USDC, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }],
    });
    const detect = (id, url, payTo) =>
      intercept.detectPaymentRequiredHandler({
        id,
        webContentsId: 7,
        url,
        resourceType: 'mainFrame',
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify({ ...requirementsFor(payTo), resource: { url } })).toString('base64')] },
      });
    detect(9101, URL_, '0x209693Bc6afc0C5328bA36FaF03C514EF312287C');
    const first = intercept.getDetectedPayment(7);
    expect(first.resourceType).toBe('mainFrame');
    signsValidUntil(nowSeconds() + 60);
    const confirmation = await approved(first);
    // The device takes its time.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const original = mockCore.x402.authorize;
    const spy = jest.spyOn(mockCore.x402, 'authorize').mockImplementation(async (...args) => {
      await held;
      return original.apply(mockCore.x402, args);
    });
    try {
      const paying = signAndQueueRetry(7, { confirmation });
      // Meanwhile the tab commits another page, which asks for its own payment.
      const NEWER = 'https://api.example/other';
      intercept.settlePendingPaymentsOnNavigation(7, NEWER, 402);
      detect(9102, NEWER, '0x' + '33'.repeat(20));
      const newer = intercept.getDetectedPayment(7);
      release();
      await expect(paying).rejects.toMatchObject({ code: 'X402_STALE_AUTO_PAY' });
      expect(mockLoadURL).not.toHaveBeenCalled();
      expect(await consumePending(7, URL_)).toBeNull();
      expect(intercept.getDetectedPayment(7)).toBe(newer);
    } finally {
      spy.mockRestore();
    }
  });

  // Codex's review of #1566 after the 0.48.0 merge (A2): the page is checked
  // again in the very turn the core is asked, for every payment. A manual
  // payment with a new auto-pay allowance, whose tab reloads, navigates or
  // gets another page's 402 while its account is read: nothing authorized
  // (so no allowance installed), its token burnt, a replacement 402 kept.
  describe('a manual payment whose page goes while its account is read', () => {
    const requirementsFor = (url) => ({
      x402Version: 2,
      resource: { url },
      accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: BASE_USDC, payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }],
    });
    const detect = (id, url) =>
      intercept.detectPaymentRequiredHandler({
        id,
        webContentsId: 7,
        url,
        resourceType: 'mainFrame',
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirementsFor(url))).toString('base64')] },
      });
    const discarded = (token) => mockCore.calls.some(({ method, params }) => method === 'approval.discard' && params.token === token);

    test.each([
      ['a reload', () => intercept.settlePendingPaymentsOnNavigation(7, URL_, 200)],
      ['a navigation', () => intercept.settlePendingPaymentsOnNavigation(7, 'https://elsewhere.example/', 200)],
      ["another page's 402", () => detect(9202, 'https://api.example/other')],
    ])('%s: nothing authorized, the token burnt', async (label, leave) => {
      detect(9201, URL_);
      const first = intercept.getDetectedPayment(7);
      signsValidUntil(nowSeconds() + 60);
      const grant = { capAmount: '50000', windowSeconds: 86400 };
      const confirmation = await approved(first, { grant });
      mockAccounts.beforeIndex = (n) => {
        if (n === 1) leave();
      };
      try {
        await expect(signAndQueueRetry(7, { confirmation })).rejects.toMatchObject({ code: intercept.STALE_AUTO_PAY });
        expect(corePayments()).toEqual([]);
        expect(discarded(confirmation.token)).toBe(true);
        if (label === "another page's 402") expect(intercept.getDetectedPayment(7)?.url).toBe('https://api.example/other');
      } finally {
        mockAccounts.beforeIndex = null;
      }
    });

    // Codex's second look at #1566 after the 0.48.0 merge (A2): a tab closed
    // while a subresource's payment, approved, reads its account (during
    // either lookup) is a page gone: one discard, no authorization, no
    // grant, no redirect.
    test.each([1, 2])('the tab closed during lookup %i of an approved fetch: nothing authorized, the token burnt', async (lookup) => {
      intercept.detectPaymentRequiredHandler({
        id: 9301,
        webContentsId: 7,
        url: URL_,
        resourceType: 'xhr',
        statusLine: 'HTTP/1.1 402 Payment Required',
        responseHeaders: { 'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirementsFor(URL_))).toString('base64')] },
      });
      const first = intercept.getDetectedPayment(7);
      expect(first.resourceType).toBe('xhr');
      signsValidUntil(nowSeconds() + 60);
      const confirmation = await approved(first, { grant: { capAmount: '10000000', windowSeconds: 30 * 86400 } });
      mockAccounts.beforeIndex = (n) => {
        if (n === lookup) mockTabs.set(7, null);
      };
      try {
        await expect(signAndQueueRetry(7, { confirmation })).rejects.toMatchObject({ code: intercept.STALE_AUTO_PAY });
        expect(corePayments()).toEqual([]);
        expect(mockCore.calls.filter(({ method, params }) => method === 'approval.discard' && params.token === confirmation.token)).toHaveLength(1);
        expect(mockLoadURL).not.toHaveBeenCalled();
      } finally {
        mockAccounts.beforeIndex = null;
      }
    });
  });

  test('dispatches normally when the authorization still has runway', async () => {
    signsValidUntil(nowSeconds() + 60);
    const d = detection();

    await signAndQueueRetry(7, { detection: d, confirmation: await approved(d) });

    expect((await consumePending(7, URL_))?.requestHeaders['PAYMENT-SIGNATURE']).toBeDefined();
    expect(mockLoadURL).toHaveBeenCalledWith(URL_);
  });
});

// freedom-core #701 (cored 0.48.0): a token's payment whose caps file the
// core can't read still pays, its cap uncharged (`caps_unread: true`,
// `charged: false`, `durable: false`). Main keeps the flag through a
// device's settle and says so, never as a failed flush of a charge.
describe("signAndQueueRetry — a caps file the core can't read", () => {
  const log = require('../logger');
  const UNCHARGED = "[x402:sign] the payment was authorized, but the site's auto-pay allowance could not be checked or saved: the identity core couldn't read the caps file";
  const FLUSH = '[x402:sign] the cap change may not survive a power loss yet (the flush after the rename failed)';
  const capConsumed = () => mockHostSend.mock.calls.filter(([channel]) => channel === 'x402:cap-consumed');
  const unread = (reply) => ({ ...reply, charged: false, durable: false, caps_unread: true });

  beforeEach(() => log.warn.mockClear());
  afterEach(() => jest.restoreAllMocks());

  test("a vault account's token payment answered caps_unread: stashed, no cap consumed, and said as an uncharged cap", async () => {
    const authorize = mockCore.x402.authorize;
    jest.spyOn(mockCore.x402, 'authorize').mockImplementation(async (...args) => unread(await authorize(...args)));
    const detection = detectionFor();
    const confirmation = await approved(detection);

    await signAndQueueRetry(7, { detection, confirmation });

    expect(decodedHeader(await consumePending(7, URL_))).not.toBeNull();
    expect(capConsumed()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(UNCHARGED);
    expect(log.warn).not.toHaveBeenCalledWith(FLUSH);
  });

  test("a phone's token payment whose settle answers caps_unread keeps the flag through the settle", async () => {
    const settle = mockCore.x402.settle;
    jest.spyOn(mockCore.x402, 'settle').mockImplementation(async (params, ...rest) => {
      const reply = await settle(params, ...rest);
      return params.signature === undefined ? reply : unread(reply);
    });
    const detection = detectionFor();
    const confirmation = await approved(detection, { account: 101 });

    await signAndQueueRetry(7, { detection, confirmation, walletIndex: 101 });

    expect(decodedHeader(await consumePending(7, URL_))).not.toBeNull();
    expect(capConsumed()).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(UNCHARGED);
    expect(log.warn).not.toHaveBeenCalledWith(FLUSH);
  });

  test('an allowance the core did not add: the payment is said authorized, and the allowance not saved', async () => {
    const authorize = mockCore.x402.authorize;
    jest
      .spyOn(mockCore.x402, 'authorize')
      .mockImplementation(async (...args) => ({ ...(await authorize(...args)), grant: { added: false, reason: 'caps_unread' } }));
    const detection = detectionFor(URL_, [baseAccept]);
    const confirmation = await approved(detection, { grant: { capAmount: '20000', windowSeconds: 86400 } });

    await signAndQueueRetry(7, { detection, confirmation });

    expect(decodedHeader(await consumePending(7, URL_))).not.toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      '[x402:sign] the payment was authorized, but its auto-pay allowance could not be saved (caps_unread)'
    );
  });

  test('a failed flush alone is still said as one', async () => {
    const authorize = mockCore.x402.authorize;
    jest.spyOn(mockCore.x402, 'authorize').mockImplementation(async (...args) => ({ ...(await authorize(...args)), durable: false }));
    const detection = detectionFor();
    const confirmation = await approved(detection);

    await signAndQueueRetry(7, { detection, confirmation });

    expect(log.warn).toHaveBeenCalledWith(FLUSH);
    expect(log.warn).not.toHaveBeenCalledWith(UNCHARGED);
  });
});

/**
 * x402 through the real freedom-cored (freedom-core design 0012, X402-2):
 * every payment is the core's `x402.authorize`, and every charge's end its
 * `x402.settle`; `x402-permissions.json` is the core's file (`x402` in the
 * hello's `grant_moved`), which main writes nowhere. Main's own detector,
 * sign flow, injector, IPC and confirmations run here, over the core; only
 * Electron, the tabs and the stores around them are faked.
 *
 * #1016's cases against the core: an `x402-payment` token pays exactly the
 * tab, detection, URL, entry, account and grant it binds. #1024's against
 * it: a cap is charged as the core signs, so two auto-pays never both sign
 * against headroom for one, and a payment withheld gets its charge back.
 *
 * X402-2b (cored 0.19.0, freedom-core #393): a phone's payments take the
 * core's device path (`x402.authorize { device }`, the phone's signature
 * over the core's typed data, `x402.settle { reservation, signature }`),
 * through main's real bridge and the core's phone job (a Ledger's take the
 * core's device lane instead, sign-flow-ledger.integration.test.js);
 * the activity pane lowers a cap through `x402.update` and can't raise one;
 * and a cap's payment whose cap was revoked and granted again since its
 * charge is withheld at its retry (`cap_changed`).
 *
 * Skipped unless FREEDOM_CORED_PATH points at a build, e.g.
 *   FREEDOM_CORED_PATH=…/freedom-cored-bin/linux-x64/freedom-cored npx jest src/main/x402/x402.integration
 * or FREEDOM_CORED_APPROVALS_TEST=1 asks for the binary `npm run core:download`
 * fetched, which must then be there (CI's e2e-desktop job, on each OS).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Wallet } = require('ethers');
const { seedAccountRecords } = require('../../../test/helpers/core-account-records');

const required = process.env.FREEDOM_CORED_APPROVALS_TEST === '1';
const binary =
  process.env.FREEDOM_CORED_PATH || (required ? require('../core/cored-binary').getCoredBinaryPath() : null);
if (required && !fs.existsSync(binary)) {
  throw new Error('FREEDOM_CORED_APPROVALS_TEST=1 needs freedom-cored: run npm run core:download');
}
const describeIfBinary = binary ? describe : describe.skip;
const quietLog = { info() {}, warn() {}, error() {} };
const ABANDON =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
// The abandon mnemonic's accounts 0 and 1, as the vault derives them
// (m/44'/60'/<index>'/0/0).
const ACCOUNTS = ['0x9858EfFD232B4033E47d90003D41EC34EcaEda94', '0x78839F6054d7ed13918bAe0473BA31b1Ca9D7265'];

const ORIGIN = 'https://api.example';
// Base USDC as sellers write it, checksummed: the core keys it in lowercase.
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
// The token a cap edit names, as the activity pane sends it
// (permission-manage.js; freedom-core #784).
const CAP_TOKEN = { chainId: 8453, address: USDC, decimals: 6, symbol: 'USDC' };
const CHAIN = 8453;
const PRICE = '10000';
const ENTRY = Object.freeze({
  scheme: 'exact',
  network: `eip155:${CHAIN}`,
  amount: PRICE,
  asset: USDC,
  payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
  maxTimeoutSeconds: 60,
  extra: { name: 'USD Coin', version: '2' },
});
const requirementsFor = (url, accepts = [ENTRY]) => ({ x402Version: 2, resource: { url }, accepts });
const GRANT = Object.freeze({ capAmount: '20000', windowSeconds: 3600 });

// A Ledger's and a phone's accounts (the core's records hold both): each
// device's key, faked.
const LEDGER_KEY = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const PHONE_KEY = new Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const LEDGER_INDEX = 1000000;
const PHONE_INDEX = 1000001;
const DEVICE_RECORDS = {
  [LEDGER_INDEX]: { index: LEDGER_INDEX, type: 'ledger', address: LEDGER_KEY.address, path: "44'/60'/0'/0/0" },
  [PHONE_INDEX]: { index: PHONE_INDEX, type: 'remote', address: PHONE_KEY.address },
};
// Main's accounts, which the core's own records hold too (G20: the kind and
// address x402.authorize's `device` and phone.job are checked against).
const WALLETS = [
  { index: 0, name: 'Main Wallet', address: ACCOUNTS[0], type: 'mnemonic' },
  { index: 1, name: 'Wallet 2', address: ACCOUNTS[1], type: 'mnemonic' },
  { ...DEVICE_RECORDS[LEDGER_INDEX], name: 'Ledger' },
  { ...DEVICE_RECORDS[PHONE_INDEX], name: 'Phone' },
];

describeIfBinary('x402 with the real freedom-cored (X402-2)', () => {
  jest.setTimeout(30000);
  let root;
  let core;
  let calls;
  let fsSpies;
  let intercept;
  let sc;
  let caps;
  let signFlow;
  let vaultBackend;
  const handlers = {};
  const tabs = new Map();
  const hostSend = jest.fn();
  const chrome = { id: 1, send: hostSend, isDestroyed: () => false };
  // The window's phone panel (freedom-core design 0012, PHN-3): where the
  // phone's job goes, never the chrome.
  const panelSend = jest.fn();
  const phonePanel = { id: 2, send: panelSend, isDestroyed: () => false };
  const mockFocusedWindow = { id: 1, isDestroyed: () => false, webContents: chrome, panelContents: phonePanel };
  let activeIndex = 0;
  let seq = 100;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'x402-core-'));
    const { CoreClient } = require('../core/core-client');
    core = new CoreClient({
      spawn,
      command: binary,
      args: ['serve', '--data-dir', path.join(root, 'identity'), '--lock-dir', path.join(root, 'locks')],
      log: quietLog,
      shellVersion: 'jest',
      grantRoot: root,
    });
    calls = [];
    const request = core.request.bind(core);
    core.request = (method, params, context, options) => {
      const call = { method, context, params };
      calls.push(call);
      const reply = request(method, params, context, options);
      reply.then(
        (value) => {
          call.reply = value;
        },
        () => {}
      );
      return reply;
    };
    jest.resetModules();
    jest.doMock('../core/core-process', () => ({ getCoreClient: () => core }));
    jest.doMock('electron', () => ({
      app: { getPath: () => root },
      ipcMain: {
        handle: (channel, handler) => {
          handlers[channel] = handler;
        },
        on: (channel, handler) => {
          handlers[channel] = handler;
        },
        removeHandler() {},
      },
      webContents: { fromId: (id) => tabs.get(id) ?? null },
      // The phone's job goes to the focused window's phone panel (main's
      // bridge, no approvals document): this window's.
      BrowserWindow: {
        getFocusedWindow: () => mockFocusedWindow,
        getAllWindows: () => [],
        fromWebContents: () => null,
      },
    }));
    // No approvals document: the hash-only warning, should one come, is the
    // notice over the tab.
    jest.doMock('../approvals/approvals-document', () => ({ getApprovalsDocuments: () => null }));
    jest.doMock('../wallet/rpc-manager', () => ({ getKeylessRpcUrls: () => [], cachedApiKeys: () => new Map(), retiredApiKeys: () => [] }));
    jest.doMock('../wallet/chains', () => ({ getChain: () => ({ name: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 } }) }));
    jest.doMock('../logger', () => ({ info() {}, warn() {}, error() {}, debug() {} }));
    jest.doMock('../vault-timer', () => ({ resetVaultAutoLockTimer: () => {} }));
    jest.doMock('../identity-manager', () => ({
      getActiveWalletIndex: () => activeIndex,
      getActiveWalletAddress: async () => ACCOUNTS[activeIndex],
      getWalletRecord: (index) => DEVICE_RECORDS[index] ?? null,
      recordLedgerAddressCheck: () => {},
      recordRemoteAddressCheck: () => {},
      WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
    }));
    jest.doMock('../wallet/balance-service', () => ({
      getBalancesWithCache: async () => ({ balances: {}, fromCache: true }),
      getAllBalances: async () => ({}),
      clearBalanceCache: () => {},
    }));
    jest.doMock('../webrequest-dispatcher', () => ({ registerWebRequestHandler() {} }));
    // Every asset is in the wallet's token list (#1590).
    jest.doMock('../token-registry', () => ({
      getToken: () => ({ symbol: 'USDC', decimals: 6 }),
      getTokenKey: (c, a) => `${c}:${a}`,
      // The wallet's token check (freedom-core #784), as token-registry.js
      // answers it for this list: Base's USDC, at 6 decimals.
      assetCurrent: (asset, { chainId, contract } = {}) =>
        Boolean(asset) &&
        asset.chainId === CHAIN &&
        (chainId === undefined || Number(chainId) === CHAIN) &&
        String(asset.address).toLowerCase() === USDC.toLowerCase() &&
        (contract === undefined || String(contract).toLowerCase() === USDC.toLowerCase()) &&
        asset.decimals === 6 &&
        (asset.symbol === undefined || asset.symbol === 'USDC'),
      assetChangedError: (message = "This token's details changed since it was reviewed, so nothing was approved. Review it again.") =>
        Object.assign(new Error(message), { code: 'ASSET_CHANGED' }),
      // The wallet's tokens a cap's `assets` names (freedom-core #763).
      getTokens: () => ({ '8453:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': { symbol: 'USDC' }, '8453:native': { symbol: 'ETH' } }),
    }));
    jest.doMock('../payment-history', () => ({
      getRecent: () => [],
      appendOnce: () => {},
      reserveHistorySlot: () => ({}),
      releaseHistorySlot: () => {},
      KINDS: { X402: 'x402' },
      STATUSES: { SETTLED: 'settled', NO_RECEIPT: 'no-receipt', FAILED: 'failed' },
    }));
    // The build before X402-2's store, for the rollback: it reads the file
    // where the core writes it (the grant root).
    jest.doMock('../freedom-root', () => ({ getFreedomDataPath: (name) => path.join(root, name) }));
    require('../core/grants').attachGrants(core);
    intercept = require('./intercept');
    sc = require('../wallet/signing-confirmation');
    caps = require('./caps');
    signFlow = require('./sign-flow');
    ({ vaultBackend } = require('../core/vault-backend'));
    require('./ipc').registerX402Ipc();
    require('../../../test/helpers/fake-phone-panels').installFakePhonePanels();
    require('../wallet/remote/bridge').registerRemoteSignerIpc();
    await core.start();
    expect(await require('../core/grants').grantStore('x402').whenLoaded()).toBe(true);
    await vaultBackend.importVault('testpass1', ABANDON);
    await seedAccountRecords(request, path.join(root, 'identity'), WALLETS);
  });

  afterAll(async () => {
    require('../core/grants').detachGrants();
    await core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The active account, as the core has it (the account a payment acts as,
  // Codex's eighth look at #1566) and as main's own read says it.
  async function activate(index) {
    activeIndex = index;
    await vaultBackend.accounts.setActive(index);
  }

  beforeEach(async () => {
    await activate(0);
    calls.length = 0;
    hostSend.mockReset();
    tabs.clear();
    for (const id of [41, 42, 43]) {
      tabs.set(id, { id, hostWebContents: chrome, isDestroyed: () => false, loadURL: jest.fn().mockResolvedValue() });
    }
    // Main writes nothing in the grant root: the core's file is the core's.
    fsSpies = ['writeFileSync', 'appendFileSync', 'truncateSync', 'copyFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'openSync'].map(
      (method) => jest.spyOn(fs, method)
    );
  });

  afterEach(async () => {
    for (const spy of fsSpies) {
      for (const [file] of spy.mock.calls) {
        expect(path.resolve(String(file)).startsWith(root)).toBe(false);
      }
      spy.mockRestore();
    }
    // Whatever a test left held open ends, its charges settled.
    for (const id of tabs.keys()) intercept.cleanupWebContents(id);
    await waitFor(() => true, 200);
    intercept.clearAllPendingPayments();
    intercept.clearAllDetectedPayments();
    intercept.clearAllPendingApprovals();
    intercept.clearAllApprovalClaims();
    await caps.revokeAllForOrigin(ORIGIN);
  });

  // Polls `done` until it holds (the core answers over a pipe), or `ms` pass.
  async function waitFor(done, ms = 5000) {
    const until = Date.now() + ms;
    while (!done() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const file = () => {
    const text = fs.readFileSync(path.join(root, 'x402-permissions.json'), 'utf8');
    // Today's format, byte for byte: JSON.stringify(…, null, 2).
    expect(JSON.stringify(JSON.parse(text), null, 2)).toBe(text);
    return JSON.parse(text);
  };
  const capInFile = () => file()[ORIGIN]?.[`${CHAIN}:${USDC.toLowerCase()}`] ?? null;
  const methods = () => calls.map(({ method }) => method);

  const detect = (tabId, { resourceType = 'mainFrame', url = `${ORIGIN}/article/${seq}`, accepts } = {}) => {
    seq += 1;
    // The request as it starts, under the user's custody, then its 402.
    const request = { id: seq, webContentsId: tabId, url, method: 'GET', resourceType };
    intercept.captureRequestContextHandler({ ...request, requestHeaders: {} });
    return intercept.detectPaymentRequiredHandler({
      ...request,
      statusLine: 'HTTP/1.1 402 Payment Required',
      responseHeaders: {
        'PAYMENT-REQUIRED': [Buffer.from(JSON.stringify(requirementsFor(url, accepts))).toString('base64')],
      },
    });
  };
  const retry = (tabId, url) =>
    intercept.injectPaymentSignatureHandler({ id: (seq += 1), webContentsId: tabId, url, requestHeaders: {} });
  const headerOf = (injected) =>
    JSON.parse(Buffer.from(injected.requestHeaders['PAYMENT-SIGNATURE'], 'base64').toString('utf8'));

  /** A mainFrame 402 on its card, as main records it: the payment the panel approves. */
  async function card(tabId, accepts) {
    await detect(tabId, { accepts });
    const stored = intercept.getDetectedPayment(tabId);
    expect(stored?.detectionId).toBeTruthy();
    return stored;
  }

  /** The panel's approval: an `x402-payment` token the core mints for exactly this payment. */
  async function approveToken(stored, { tabId, acceptIndex = 0, grant = null, account = activeIndex } = {}) {
    const { token } = await sc.issueConfirmation(sc.KINDS.X402_PAYMENT, account, {
      webContentsId: tabId,
      detectionId: stored.detectionId,
      url: stored.url,
      acceptIndex,
      accept: stored.requirements.accepts[acceptIndex],
      grant,
    });
    return token;
  }

  const approve = (tabId, stored, token, { acceptIndex = 0, grant } = {}) =>
    handlers['x402:approve'](
      { sender: chrome },
      { webContentsId: tabId, detectionId: stored.detectionId, selectedAcceptIndex: acceptIndex, grant, confirmation: token }
    );

  test('the hello moves the x402 file to the core', () => {
    expect([...core.service.helloParams(core).grant_moved].sort()).toEqual(['dapp', 'radicle', 'swarm', 'x402']);
  });

  test("a payment the panel approved is the core's: signed by it, and its cap written by it", async () => {
    const stored = await card(41);
    const token = await approveToken(stored, { tabId: 41, grant: GRANT });
    expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
    const authorize = calls.find(({ method }) => method === 'x402.authorize');
    expect(authorize.context).toEqual({ caller: 'shell' });
    expect(authorize.params).toMatchObject({
      account: 0,
      detection: { tab: 41, id: stored.detectionId, url: stored.url },
      authorization: { token },
      accept_index: 0,
      grant: { cap_amount: '20000', window_seconds: 3600 },
    });
    // The header the injector attaches is the core's payment, from account 0.
    const header = headerOf(retry(41, stored.url));
    expect(header.x402Version).toBe(2);
    expect(header.payload.authorization.from.toLowerCase()).toBe(ACCOUNTS[0].toLowerCase());
    expect(header.payload.authorization.value).toBe(PRICE);
    expect(header.accepted).toEqual(ENTRY);
    await waitFor(() => methods().includes('x402.settle'));
    expect(methods()).toContain('x402.settle');
    // The grant, as bound, then the payment charged to it.
    const cap = capInFile();
    expect(cap).toMatchObject({ capAmount: '20000', spentAmount: PRICE });
    expect(cap.expiresAt - cap.createdAt).toBe(3600);
    await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
    expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toMatchObject({ capAmount: '20000', spentAmount: PRICE });
  });

  describe("#1016: a token pays exactly what it binds, as the core checks it", () => {
    async function refusedAndBurnt(run, token) {
      const err = await run().then(
        () => null,
        (e) => e
      );
      expect(err).not.toBeNull();
      expect(err.code).toBe('SIGNING_NOT_CONFIRMED');
      // Nothing was signed or stashed, and the token is spent.
      expect(retry(41, `${ORIGIN}/none`)).toBeNull();
      const again = await caps
        .authorize({
          account: 0,
          detection: { tab: 41, id: 'req-1', url: `${ORIGIN}/a` },
          requirements: requirementsFor(`${ORIGIN}/a`),
          authorization: { token },
          accept_index: 0,
        })
        .catch((e) => e);
      expect(again.data?.reason).toBe('unknown_token');
      return err;
    }
    const held = (token, payload) => ({ token, kind: 'x402-payment', account: 0, payload });

    test("tab A's token is refused for tab B", async () => {
      const a = await card(41);
      const b = await card(42);
      const token = await approveToken(a, { tabId: 41 });
      const err = await refusedAndBurnt(
        () => signFlow.signAndQueueRetry(42, { walletIndex: 0, confirmation: held(token, { accept_index: 0 }) }),
        token
      );
      expect(err.reason).toBe('mismatch');
      expect(intercept.getDetectedPayment(42)).toEqual(b);
    });

    test("entry 0's token is refused for entry 1", async () => {
      const second = { ...ENTRY, amount: '20000' };
      const stored = await card(41, [ENTRY, second]);
      const token = await approveToken(stored, { tabId: 41, acceptIndex: 0 });
      const err = await refusedAndBurnt(
        () => signFlow.signAndQueueRetry(41, { walletIndex: 0, confirmation: held(token, { accept_index: 1 }) }),
        token
      );
      expect(err.reason).toBe('mismatch');
    });

    test('a token is refused after an account switch', async () => {
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, account: 0 });
      await activate(1);
      const result = await approve(41, stored, token);
      expect(result.success).toBe(false);
      expect(result.code).toBe('SIGNING_NOT_CONFIRMED');
      expect(retry(41, stored.url)).toBeNull();
    });

    test('a token is refused with another grant, and no cap is written', async () => {
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, grant: GRANT });
      const result = await approve(41, stored, token, { grant: { capAmount: '900000', windowSeconds: 3600 } });
      expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
      expect(retry(41, stored.url)).toBeNull();
      expect(file()[ORIGIN]).toBeUndefined();
    });
  });

  describe('#1024: a cap is charged as the core signs', () => {
    // A cap of 20000 with 10000 spent: headroom for one more payment.
    async function capWithHeadroomForOne() {
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, grant: GRANT });
      expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
      retry(41, stored.url);
      await waitFor(() => methods().includes('x402.settle'));
      expect(capInFile()).toMatchObject({ spentAmount: PRICE });
      await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
      expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toMatchObject({ spentAmount: PRICE });
      calls.length = 0;
      hostSend.mockReset();
    }

    test('of two concurrent auto-pays one signs, the other goes to the card; sent keeps the charge', async () => {
      await capWithHeadroomForOne();
      const urls = [`${ORIGIN}/seg/1`, `${ORIGIN}/seg/2`];
      const results = [undefined, undefined];
      detect(41, { resourceType: 'xhr', url: urls[0] }).then((r) => (results[0] = r));
      detect(42, { resourceType: 'xhr', url: urls[1] }).then((r) => (results[1] = r));
      const cardsRaised = () => hostSend.mock.calls.filter(([channel]) => channel === 'x402:approval-needed');
      // One is paid (its 307); the other is held open on its card.
      await waitFor(() => results.some((r) => /307/.test(r?.statusLine)) && cardsRaised().length === 1);
      const paid = results.filter((r) => /307/.test(r?.statusLine));
      expect(paid).toHaveLength(1);
      expect(methods().filter((m) => m === 'x402.authorize')).toHaveLength(2);
      expect(cardsRaised()).toHaveLength(1);
      expect(capInFile()).toMatchObject({ spentAmount: '20000' });
      const which = results.indexOf(paid[0]);
      expect(retry(which === 0 ? 41 : 42, urls[which])).not.toBeNull();
      await waitFor(() => methods().includes('x402.settle'));
      expect(calls.filter(({ method }) => method === 'x402.settle').map(({ params }) => params.outcome)).toEqual(['sent']);
      expect(capInFile()).toMatchObject({ spentAmount: '20000' });
    });

    test('a payment withheld gets its charge back', async () => {
      await capWithHeadroomForOne();
      const url = `${ORIGIN}/seg/3`;
      const result = await detect(41, { resourceType: 'xhr', url });
      expect(result.statusLine).toMatch(/307/);
      expect(capInFile()).toMatchObject({ spentAmount: '20000' });
      // The tab goes before the signature is attached: it never went out.
      intercept.cleanupWebContents(41);
      await waitFor(() => methods().includes('x402.settle') && capInFile()?.spentAmount === PRICE);
      expect(calls.filter(({ method }) => method === 'x402.settle').map(({ params }) => params.outcome)).toEqual([
        'withheld',
      ]);
      expect(capInFile()).toMatchObject({ spentAmount: PRICE });
    });

    test('no cap pays for a tab in Agent custody, and the core refuses one too', async () => {
      await capWithHeadroomForOne();
      require('../wallet/agent-tab-custody').setAgentPageCustody(tabs.get(43), true);
      detect(43, { resourceType: 'xhr', url: `${ORIGIN}/seg/4` });
      await waitFor(() => hostSend.mock.calls.some(([channel]) => channel === 'x402:approval-needed'));
      expect(methods()).not.toContain('x402.authorize');
      const refused = await caps
        .authorize({
          account: 0,
          detection: { tab: 43, id: 'req-2', url: `${ORIGIN}/seg/4` },
          requirements: requirementsFor(`${ORIGIN}/seg/4`),
          authorization: { cap: { agent: true, attributable: true } },
        })
        .catch((e) => e);
      expect(refused.data?.reason).toBe('custody');
      expect(capInFile()).toMatchObject({ spentAmount: PRICE });
    });

    test('a locked vault signs nothing and charges nothing', async () => {
      await capWithHeadroomForOne();
      await vaultBackend.lock();
      try {
        const err = await signFlow
          .signAndQueueRetry(41, {
            detection: {
              url: `${ORIGIN}/seg/5`,
              requirements: requirementsFor(`${ORIGIN}/seg/5`),
              resourceType: 'xhr',
              custodyVersion: require('../wallet/agent-tab-custody').userPageCustodyVersion(41),
            },
            authorizedBy: 'cap',
          })
          .catch((e) => e);
        expect(require('../wallet/vault-errors').isVaultLockedError(err)).toBe(true);
        expect(capInFile()).toMatchObject({ spentAmount: PRICE });
      } finally {
        await vaultBackend.unlock('testpass1');
      }
    });
  });

  test('the activity pane revokes a cap through the core, and can raise none', async () => {
    const stored = await card(41);
    const token = await approveToken(stored, { tabId: 41, grant: GRANT });
    expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
    await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC) !== null);
    calls.length = 0;
    // No raise: an amount or a window is widened only by a payment's token
    // that binds the new cap. Main refuses it unasked.
    const edit = await handlers['x402:update-permission'](
      { sender: chrome },
      { origin: ORIGIN, chainId: CHAIN, asset: USDC, capAmount: '900000', token: CAP_TOKEN }
    );
    expect(edit).toMatchObject({ success: false, code: 'forbidden' });
    expect(capInFile()).toMatchObject({ capAmount: '20000' });
    expect(methods()).toEqual([]);
    // A revoke is the core's, as the chrome's narrowing.
    expect(await handlers['x402:revoke-permission']({ sender: chrome }, { origin: ORIGIN, chainId: CHAIN, asset: USDC })).toEqual({
      success: true,
    });
    const revoke = calls.find(({ method }) => method === 'approval.revoke');
    expect(revoke.context).toEqual({ caller: 'chrome' });
    expect(revoke.params).toEqual({ store: 'x402', key: ORIGIN, what: { cap: { chain_id: CHAIN, asset: USDC } } });
    expect(file()[ORIGIN]).toBeUndefined();
    expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toBeNull();
  });

  describe('X402-2b: the activity pane lowers a cap through x402.update', () => {
    async function capOf20000() {
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, grant: GRANT });
      expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
      retry(41, stored.url);
      await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
      calls.length = 0;
    }
    // As the pane sends it: a new amount names the token its units were
    // computed with (freedom-core #784).
    const update = (change) =>
      handlers['x402:update-permission'](
        { sender: chrome },
        { origin: ORIGIN, chainId: CHAIN, asset: USDC, ...change, ...(change.capAmount !== undefined ? { token: CAP_TOKEN } : {}) }
      );

    test('a lower amount and a shorter window: written by the core, as the chrome, and the mirror follows', async () => {
      await capOf20000();
      const before = capInFile();
      expect(await update({ capAmount: '15000' })).toEqual({ success: true });
      const narrowing = calls.find(({ method }) => method === 'x402.update');
      expect(narrowing.context).toEqual({ caller: 'chrome' });
      expect(narrowing.params).toEqual({ key: ORIGIN, cap: { chain_id: CHAIN, asset: USDC }, cap_amount: '15000' });
      expect(capInFile()).toMatchObject({ capAmount: '15000', spentAmount: PRICE, createdAt: before.createdAt, expiresAt: before.expiresAt });
      expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toMatchObject({ capAmount: '15000' });

      expect(await update({ windowSeconds: 1800 })).toEqual({ success: true });
      expect(capInFile()).toMatchObject({ capAmount: '15000', expiresAt: before.createdAt + 1800 });
      expect(caps.getPermission(ORIGIN, CHAIN, USDC)).toMatchObject({ expiresAt: before.createdAt + 1800 });
    });

    test('an equal or larger amount or window is refused by main unasked, and by the core', async () => {
      await capOf20000();
      for (const change of [{ capAmount: '20000' }, { capAmount: '20001' }, { windowSeconds: 3600 }, { windowSeconds: 7200 }]) {
        expect(await update(change)).toMatchObject({ success: false, code: 'forbidden' });
      }
      expect(methods()).not.toContain('x402.update');
      // The core refuses each too, writing nothing: it decides, not main.
      for (const change of [{ cap_amount: '20000' }, { cap_amount: '90000' }, { window_seconds: 3600 }, { cap_amount: '10', window_seconds: 7200 }]) {
        const refused = await vaultBackend.x402
          .update({ key: ORIGIN, cap: { chain_id: CHAIN, asset: USDC }, ...change }, 'chrome')
          .catch((e) => e);
        expect(refused.code).toBe('forbidden');
      }
      expect(capInFile()).toMatchObject({ capAmount: '20000' });
      expect(capInFile().expiresAt - capInFile().createdAt).toBe(3600);
    });
  });

  describe('X402-2b: cap_changed', () => {
    test('a cap revoked and granted again between the signature and its retry: the core refuses sent, and the header is withheld', async () => {
      // A cap with headroom, paid once.
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, grant: GRANT });
      expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
      retry(41, stored.url);
      await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
      // An auto-pay is charged and signed, its signature waiting.
      const url = `${ORIGIN}/seg/cap-changed`;
      const result = await detect(41, { resourceType: 'xhr', url });
      expect(result.statusLine).toMatch(/307/);
      expect(capInFile()).toMatchObject({ spentAmount: '20000' });
      // The cap goes, and an equal one comes back, before the retry: the
      // mirror shows a cap again, but not the one charged.
      await caps.revoke(ORIGIN, CHAIN, USDC);
      const again = await card(42);
      const regrant = await approveToken(again, { tabId: 42, grant: GRANT });
      expect(await approve(42, again, regrant, { grant: GRANT })).toEqual({ success: true });
      retry(42, again.url);
      await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
      calls.length = 0;
      // The retry: no header goes out.
      expect(await retry(41, url)).toBeNull();
      const settles = calls.filter(({ method }) => method === 'x402.settle');
      expect(settles.map(({ params }) => params.outcome)).toEqual(['sent']);
      // The new cap keeps its own charge only; the old charge isn't moved onto it.
      expect(capInFile()).toMatchObject({ spentAmount: PRICE });
    });

    test('a cap that stands: the core accepts sent, and the header goes out', async () => {
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, grant: GRANT });
      expect(await approve(41, stored, token, { grant: GRANT })).toEqual({ success: true });
      retry(41, stored.url);
      await waitFor(() => caps.getPermission(ORIGIN, CHAIN, USDC)?.spentAmount === PRICE);
      const url = `${ORIGIN}/seg/stands`;
      expect((await detect(41, { resourceType: 'xhr', url })).statusLine).toMatch(/307/);
      calls.length = 0;
      const injected = await retry(41, url);
      expect(headerOf(injected).payload.authorization.value).toBe(PRICE);
      expect(calls.filter(({ method }) => method === 'x402.settle').map(({ params }) => params.outcome)).toEqual(['sent']);
      expect(capInFile()).toMatchObject({ spentAmount: '20000' });
    });
  });

  describe('X402-2b: a phone pays through the core\'s device path', () => {
    test("a phone's payment: the core's phone job relays the core's typed data to the phone panel, and the phone's signature pays", async () => {
      await activate(PHONE_INDEX);
      const stored = await card(41);
      const token = await approveToken(stored, { tabId: 41, account: PHONE_INDEX });
      const paying = approve(41, stored, token);
      // The bridge relays the core's job to this window's phone panel, and
      // nothing of it to the chrome.
      await waitFor(() => panelSend.mock.calls.some(([channel]) => channel === 'phone:job'));
      const [, job] = panelSend.mock.calls.find(([channel]) => channel === 'phone:job');
      expect(hostSend.mock.calls.some(([channel]) => String(channel).startsWith('phone:'))).toBe(false);
      expect(job.method).toBe('eth_signTypedData_v4');
      expect(job.params[0]).toBe(PHONE_KEY.address);
      const authorize = calls.find(({ method }) => method === 'x402.authorize');
      expect(authorize.params).toMatchObject({ account: PHONE_INDEX, device: { kind: 'phone', address: PHONE_KEY.address } });
      const phoneJob = calls.find(({ method }) => method === 'phone.job');
      expect(phoneJob.params).toMatchObject({ account: PHONE_INDEX, address: PHONE_KEY.address, method: 'typed_data' });
      // The phone the payment was authorized for goes with the job as
      // `expect` (freedom-cored 0.48.0, freedom-core #702), the pair the
      // authorization carried where it carried one.
      expect(phoneJob.params.expect).toEqual(authorize.params.expect ?? { address: PHONE_KEY.address, kind: 'phone' });
      // The phone signs what it was shown.
      const view = JSON.parse(job.params[1]);
      const types = { ...view.types };
      delete types.EIP712Domain;
      const signature = await PHONE_KEY.signTypedData(view.domain, types, view.message);
      handlers['phone:response']({ sender: { id: phonePanel.id } }, { jobId: job.jobId, result: signature });
      expect(await paying).toEqual({ success: true });
      const header = headerOf(retry(41, stored.url));
      expect(header.payload.signature).toBe(signature);
      expect(header.payload.authorization.from.toLowerCase()).toBe(PHONE_KEY.address.toLowerCase());
      expect(header.payload.authorization.value).toBe(PRICE);
    });
  });
});

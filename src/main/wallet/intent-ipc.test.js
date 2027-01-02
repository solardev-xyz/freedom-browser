// A renderer can't steer the intent path (review of #706, M1): an intent key
// in a send request's context is dropped at the IPC boundary, so a request
// sends only what it authorized. Real wallet send handler, confirmations,
// tx-recorder, transaction-service, intent store and Safe executor; mocked
// chain data and signers.

// `wallet:confirm-signing` mints on the approval in the window's approvals
// document (freedom-core design 0011, APS-3): main's own wallet-approvals.js,
// each prompt approved at once (test/helpers/approving-wallet-approvals.js).
// The wallet's token snapshot (token-registry.js, freedom-core #784): every
// token a send names is current, but where a test says otherwise
// (`mockAssets.current`). The check's own cases: wallet-ipc.test.js.
const mockAssets = { current: () => true };
jest.mock('../token-registry', () => ({
  ...jest.requireActual('../token-registry'),
  assetCurrent: (...args) => mockAssets.current(...args),
}));

jest.mock('./../approvals/wallet-approvals', () =>
  require('../../../test/helpers/approving-wallet-approvals').approvingWalletApprovalsModule()
);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Wallet, Transaction, keccak256 } = require('ethers');

let mockUserData;
let mockSigners;
let mockActiveIndex;
const mockRequest = jest.fn();
const mockBroadcast = jest.fn();
const mockFeeQuote = jest.fn();
// The fee check's evidence (design 0005, A): B's combined quote, as the
// fee quote's own, from two endpoints.
const mockFeeReference = jest.fn();
jest.mock('electron', () => ({
  app: { getPath: () => mockUserData },
  ipcMain: { handle: jest.fn() },
  webContents: {
    getAllWebContents: () => [],
    // The requesting tab (#764): guest 12, on the approved site.
    fromId: (id) =>
      id === 12
        ? {
            id,
            hostWebContents: { id: 1 },
            getURL: () => 'https://approved.test/app',
            isDestroyed: () => false,
          }
        : null,
  },
}));
jest.mock('qrcode', () => ({}));
jest.mock('./balance-service', () => ({}));
jest.mock('./rpc-manager', () => ({ getEffectiveRpcUrls: () => [], retiredApiKeys: () => [] }));
// No stored key; a redactor that can't list them fails closed (rpc-errors.js).
jest.mock('../networks/network-registry', () => ({
  withoutApiKeys: (text) => String(text),
  // Freedom sends on every chain in these tests (freedom-browser #1665).
  chainSendable: () => true,
  assertChainSendable: () => {},
}));
jest.mock('./chains', () => ({
  getChain: () => null,
  getAllChains: () => [],
  getTxExplorerUrl: (chainId, hash) => `https://explorer.test/${chainId}/${hash}`,
}));
jest.mock('../networks/chain-data', () => ({
  request: (...args) => mockRequest(...args),
  broadcastRawTransaction: (...args) => mockBroadcast(...args),
  getFeeQuote: (...args) => mockFeeQuote(...args),
  getFeeReference: (...args) => mockFeeReference(...args),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { fakeFinalityChain } = require('../../../test/helpers/fake-finality-chain');
// The finality tracker reads only while the core serves chain data.
jest.mock('../core/chain', () => ({ chainDriver: () => ({ client: { state: 'ready' } }) }));
// The identity core's approval tokens (design 0012, APB-1), simulated: the
// wallet's kinds are minted through it, and each signer presents its
// confirmation to it as it signs.
const mockApprovals = require('../../../test/helpers/simulated-approvals').simulatedApprovals();
// The core's intent journal (PRF-6(b2)) and payment history (PRF-6(c)),
// simulated on the reference modules over this run's userData: a fresh one
// for each fresh run of main.
jest.mock('../core/vault-backend', () => {
  const intents = require('../../../test/helpers/simulated-intents-core').simulatedIntents();
  return {
    vaultBackend: {
      get approval() {
        return mockApprovals.approval;
      },
      intents: intents.intents,
      payments: require('../../../test/helpers/simulated-payments-core').simulatedPayments().payments,
    },
    // The sim's controls and calls (test/helpers/simulated-intents-core.js).
    simulatedIntents: intents,
  };
});
jest.mock('./signers', () => ({
  getSigner: (index, authorized) =>
    mockSigners[index] &&
    require('../../../test/helpers/simulated-approvals').coreCheckedSigner(mockApprovals, mockSigners[index], index, authorized),
}));
// The Safe a held Safe execution calls, while it is in the wallet list.
let mockSafeRecord = null;
// The wallet's accounts as main's records list them (index -> record).
let mockRecords = {};
// Rows only the address lookup finds (a second row at an index another holds).
let mockAddressRows = [];
// The wallet list unreadable: the core set a torn vault-meta.json aside.
let mockListUnreadable = false;
// Only the core's answer for every record fails (`accounts.resolve {}`, which
// finds a held execution's Safe); its answer for one address still comes.
let mockSafeLookupFails = false;
// The vault-meta.json value the core reads in place of the suite's records
// (a malformed shape), or null.
let mockFileMeta = null;
// No vault-meta.json at all, and whether a vault is there (`vault.status`).
let mockNoFile = false;
let mockVaultExists = true;
// The code every request to the core fails with (`storage`, `not_moved`), or null.
let mockCoreFail = null;
// Runs once as the core is asked for every record (`resolveAll`), before it
// answers: another window's step begun while the accounts are read.
let mockBeforeResolveAll = null;
// Whether the vault is unlocked, as the core reads it.
let mockUnlocked = true;
// The file the identity core reads: the suite's records in the order main's
// list holds them (a row at an index another already holds after it), then
// the Safe; set aside when the list is torn.
function mockVaultMeta() {
  if (mockListUnreadable) return require('../../../test/helpers/accounts-resolve-core').SET_ASIDE;
  if (mockNoFile) return undefined;
  if (mockFileMeta) return mockFileMeta;
  return {
    derivedWallets: [...Object.values(mockRecords), ...mockAddressRows, ...(mockSafeRecord ? [mockSafeRecord] : [])],
    activeWalletIndex: mockActiveIndex,
  };
}
// Which account signs, sends, mints a token or is labelled, as the identity
// core answers it (`accounts.resolve`, freedom-browser #1566, option B): its
// fake (test/helpers/accounts-resolve-core.js) over `mockVaultMeta()`, read
// at each request.
jest.mock('./account-resolve', () => {
  const core = require('../../../test/helpers/accounts-resolve-core');
  const actual = jest.requireActual('./account-resolve');
  return {
    ...actual,
    ...actual.createAccountResolve((query, caller) => {
      const everyRecord = !('index' in query) && !('address' in query);
      if (everyRecord && mockBeforeResolveAll) {
        const before = mockBeforeResolveAll;
        mockBeforeResolveAll = null;
        before();
      }
      const fail = mockCoreFail ?? (mockSafeLookupFails && everyRecord ? 'storage' : null);
      // The vault's key at an index is the suite's signer there (`mockSigners`),
      // else one of the index's own: never what a record stores.
      const derive = (index, path) => (path ? null : mockSigners?.[index]?.address) ?? core.derivedAddress(index, path);
      return core.fakeAccountsCore(mockVaultMeta, { unlocked: mockUnlocked, fail, derive })(query, caller);
    }, { vaultExists: async () => mockVaultExists }),
  };
});
// Main's plain list, for display only: the replacement a held payment is
// offered (`signerIndexOf`) and the Safe a held deployment names.
jest.mock('../identity-manager', () => ({
  getWalletRecord: (index) => (mockListUnreadable ? null : (mockRecords[index] ?? null)),
  getActiveWalletIndex: () => mockActiveIndex,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
jest.mock('./provider-manager', () => ({
  testProvider: jest.fn(),
}));
jest.mock('better-sqlite3', () => require('../../../test/helpers/fake-better-sqlite3-payments'));

jest.setTimeout(20000);

// Deterministic test keys (not real wallets).
const ALICE = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const BOB = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const SITE = 'https://approved.test';
const CONTRACT = '0x' + '66'.repeat(20);

const signerFor = (wallet) => ({
  address: wallet.address,
  getAddress: jest.fn(async () => wallet.address),
  signTransaction: jest.fn((tx) => wallet.signTransaction(tx)),
});
const broadcasts = () => mockBroadcast.mock.calls.map(([, raw]) => Transaction.from(raw));

beforeEach(() => {
  mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-ipc-'));
  mockSigners = { 0: signerFor(ALICE), 1: signerFor(BOB) };
  mockRecords = {
    0: { index: 0, type: 'mnemonic', address: ALICE.address },
    1: { index: 1, type: 'mnemonic', address: BOB.address },
  };
  mockApprovals.reset();
  mockActiveIndex = 0;
  mockSafeRecord = null;
  mockListUnreadable = false;
  mockSafeLookupFails = false;
  mockFileMeta = null;
  mockNoFile = false;
  mockVaultExists = true;
  mockCoreFail = null;
  mockBeforeResolveAll = null;
  mockUnlocked = true;
  mockAddressRows = [];
  mockRequest.mockReset().mockImplementation(async (_chainId, method) => {
    if (method === 'eth_getTransactionReceipt') {
      return { result: { status: '0x1', blockNumber: '0x1', gasUsed: '0x5208' }, source: 'direct' };
    }
    if (method === 'eth_estimateGas') return { result: '0x5208', source: 'direct' };
    if (method === 'eth_getTransactionCount') return { result: '0x7', source: 'direct' };
    throw new Error(`unexpected read ${method}`);
  });
  mockFeeQuote.mockReset().mockResolvedValue({ type: 'legacy', gasPrice: '1000000000' });
  mockFeeReference.mockReset().mockImplementation(async (chainId) => {
    const quote = await mockFeeQuote(chainId).catch(() => null);
    return {
      header: null,
      lowest_priority: null,
      quote: quote && { ...quote, source: 'direct', verified: false, answered: 2 },
    };
  });
  require('./fee-check')._shared.clear();
  mockBroadcast.mockReset().mockImplementation(async (_chainId, raw) => ({
    result: keccak256(raw),
    source: 'direct',
  }));
});

afterEach(() => {
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

function start() {
  jest.resetModules();
  const { ipcMain } = require('electron');
  ipcMain.handle.mockClear();
  require('./wallet-ipc').registerWalletIpc();
  const handlers = Object.fromEntries(ipcMain.handle.mock.calls);
  return {
    walletSend: handlers['wallet:send-transaction'],
    store: require('./intent-store').getIntentStore(),
    confirmations: require('./signing-confirmation'),
    // A Safe's deployment, journaled under its key as the activation
    // journals one (safe/core-accounts.js: signAndRecord with the key),
    // signed by its executor, Alice.
    deploySafe: (safeAddress) =>
      require('./tx-recorder').signAndRecord(
        { chainId: 100, to: '0x' + '4e'.repeat(20), value: '0', data: '0x1688f0b9', gasLimit: '300000', gasPrice: '1000000000' },
        mockSigners[0],
        { kind: 'safe-deploy', toAddress: safeAddress, amount: '0', metadata: { safeAddress } },
        { intentKey: require('./safe/core-accounts').deployIntentKey(100, safeAddress) }
      ),
  };
}

// Alice's Safe deployment on chain 100, held after a send that never left
// main: the intent a request must not be able to send again.
async function heldDeployment(running, safeAddress = '0x' + '5a'.repeat(20)) {
  mockBroadcast.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Myotis is not ready'), { outcome: 'not_sent' });
  });
  await running.deploySafe(safeAddress).catch((error) => expect(error.outcome).toBe('not_sent'));
  const key = `safe-deploy:100:${safeAddress}`;
  const held = await running.store.byKey(key);
  expect(held).toBeTruthy();
  return { key, held };
}

// A wallet send's confirmation binds the account active when it was
// confirmed. A dApp's send is main's (freedom-core design 0011,
// page/page-core-sends.js), which builds its record context itself and names no
// intent key: the wallet's own send is the renderer's route left.
async function authorize(running, walletIndex, tx) {
  mockActiveIndex = walletIndex;
  return { confirmation: (await running.confirmations.issueConfirmation('wallet-send', walletIndex, tx)).token };
}

const call = (chainId) => ({
  chainId,
  to: CONTRACT,
  value: '0',
  data: '0xabcdef12',
  gasLimit: '21000',
  gasPrice: '1000000000',
});

describe('a wallet send whose context names an intent key', () => {
  test("another account's request sends its own transaction, not the held one", async () => {
    // The review's probe: Bob's call on chain 1, naming Alice's deployment.
    const running = start();
    const { key, held } = await heldDeployment(running);
    const tx = call(1);
    const reply = await running.walletSend({}, tx, { intentKey: key }, await authorize(running, 1, tx));

    expect(reply).toMatchObject({ success: true, chainId: 1, from: BOB.address });
    expect(reply.intentId).not.toBe(held.intentId);
    const sent = broadcasts().at(-1);
    expect({ from: sent.from, chainId: sent.chainId, to: sent.to }).toEqual({
      from: BOB.address,
      chainId: 1n,
      to: CONTRACT,
    });
    expect(mockSigners[1].signTransaction).toHaveBeenCalledTimes(1);
    // Alice's deployment was not sent again.
    expect((await running.store.get(held.intentId)).handoffs).toHaveLength(1);
    expect(mockBroadcast).toHaveBeenCalledTimes(2);
  });

  test('the same account on another chain sends its own transaction, not the held one', async () => {
    const running = start();
    const { key, held } = await heldDeployment(running);
    const tx = call(1);
    const reply = await running.walletSend({}, tx, { intentKey: key }, await authorize(running, 0, tx));

    expect(reply).toMatchObject({ success: true, chainId: 1, from: ALICE.address });
    expect(reply.intentId).not.toBe(held.intentId);
    expect(broadcasts().at(-1).chainId).toBe(1n);
    expect((await running.store.get(held.intentId)).handoffs).toHaveLength(1);
  });

  test("a request can't reserve another workflow's key", async () => {
    const running = start();
    const future = '0x' + '7b'.repeat(20);
    const futureKey = `safe-deploy:100:${future}`;
    const tx = call(100);
    for (const name of ['intentKey', 'intent_key', 'key', 'KEY']) {
      const reply = await running.walletSend({}, tx, { [name]: futureKey }, await authorize(running, 1, tx));
      expect(reply.success).toBe(true);
      expect((await running.store.get(reply.intentId)).context.key).toBeNull();
    }
    expect(await running.store.byKey(futureKey)).toBeNull();

    // The real deployment under that key later creates its own intent.
    const before = mockBroadcast.mock.calls.length;
    const deployed = await running.deploySafe(future);
    expect(deployed).toMatchObject({ outcome: 'sent', from: ALICE.address });
    expect(deployed.resent).toBeUndefined();
    expect(broadcasts()[before].from).toBe(ALICE.address);
  });
});

// freedom-core design 0011, PRQ-5b (Codex round 2 on #1191): a site's Safe
// execution that was committed under the site and not sent, and that the
// site then stops holding, is the wallet's own in every record: the held
// intent loses its site (signed bytes kept), so the held-payments list
// doesn't name it, the site's rules aren't paused by it, and sending it
// again records no site.
test("a site's Safe execution not sent, then withdrawn: its held intent is the wallet's, its bytes kept", async () => {
  const running = start();
  const recorder = require('./tx-recorder');
  const pause = require('./auto-approve-pause');
  const safeTxHash = '0x' + '5c'.repeat(32);
  const intentKey = `safe-exec:100:${safeTxHash}`;
  const params = { ...call(100), data: '0x6a761202' };
  mockBroadcast.mockImplementationOnce(async () => {
    throw Object.assign(new Error('Myotis is not ready'), { outcome: 'not_sent' });
  });
  await expect(
    recorder.signAndRecord(params, mockSigners[0], { kind: 'safe-send', origin: SITE }, { intentKey })
  ).rejects.toMatchObject({ outcome: 'not_sent' });
  const held = await running.store.byKey(intentKey);
  expect(held.context.origin).toBe(SITE);
  await expect(pause.sitePaymentWaiting(SITE)).resolves.toBe(true);

  // As core-sends.js withdraws it from its site.
  await expect(running.store.withdrawOrigin(held.intentId)).resolves.toBe(true);
  expect(await running.store.byKey(intentKey)).toMatchObject({ intentId: held.intentId, context: { origin: null } });
  expect((await running.store.get(held.intentId)).hashes).toEqual(held.hashes);
  await expect(pause.sitePaymentWaiting(SITE)).resolves.toBe(false);
  const waiting = await require('./intent-ipc').waitingIntents();
  expect(waiting.filter((intent) => intent.intentId === held.intentId).map((intent) => intent.origin)).toEqual([null]);

  // The user executes it as the wallet's: the same bytes again, no site.
  const before = mockBroadcast.mock.calls.length;
  const sent = await recorder.signAndRecord(params, mockSigners[0], { kind: 'safe-send' }, { intentKey });
  expect(sent).toMatchObject({ intentId: held.intentId, resent: true });
  expect(mockBroadcast).toHaveBeenCalledTimes(before + 1);
  const row = (await require('../payment-history').getRecent({})).find((entry) => entry.txHash === sent.hash);
  expect(row.origin).toBeNull();
  // Nothing more to withdraw.
  await expect(running.store.withdrawOrigin(held.intentId)).resolves.toBe(false);
});

test('the wallet send handler drops a renderer key too', async () => {
  const running = start();
  const { key, held } = await heldDeployment(running);
  const tx = {
    chainId: 100,
    to: BOB.address,
    value: '1',
    gasLimit: '21000',
    gasPrice: '1000000000',
  };
  const { token } = await running.confirmations.issueConfirmation('wallet-send', 0, {
    ...tx,
    data: undefined,
    maxFeePerGas: undefined,
    maxPriorityFeePerGas: undefined,
  });
  const reply = await running.walletSend({}, tx, { intentKey: key }, { confirmation: token });
  expect(reply).toMatchObject({ success: true, from: ALICE.address, to: BOB.address });
  expect(reply.intentId).not.toBe(held.intentId);
  expect((await running.store.get(held.intentId)).handoffs).toHaveLength(1);
});

describe('held payments over IPC (4b)', () => {
  // The wallet and intent IPC as main registers them, plus a chrome window
  // that collects what main sends it.
  function startIntents() {
    const running = start();
    const sent = [];
    const win = {
      isDestroyed: () => false,
      webContents: { send: (channel) => sent.push(channel) },
    };
    require('./intent-ipc').registerIntentIpc({ windows: () => [win] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    return {
      ...running,
      events: sent,
      confirm: (kind, index, payload) => handlers['wallet:confirm-signing']({}, kind, index, payload),
      resend: (...args) => handlers['wallet:intent-resend']({}, ...args),
      list: () => handlers['wallet:intents-list']({}),
    };
  }

  const PAYMENT = {
    chainId: 100,
    to: BOB.address,
    value: '1000',
    gasLimit: '21000',
    gasPrice: '1000000000',
  };
  const asConfirmed = (tx) => ({
    ...tx,
    data: undefined,
    maxFeePerGas: undefined,
    maxPriorityFeePerGas: undefined,
  });

  async function refusedSend(running) {
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('insufficient funds for gas * price + value'), {
        outcome: 'rejected',
      });
    });
    const { token } = await running.confirm('wallet-send', null, asConfirmed(PAYMENT));
    return running.walletSend({}, PAYMENT, {}, { confirmation: token });
  }

  const bindingOf = (intent) => ({
    intentId: intent.intentId,
    chainId: intent.chainId,
    sender: intent.sender,
    nonce: intent.nonce,
    hash: intent.hash,
  });

  async function resendConfirmed(running, intent) {
    const { token } = await running.confirm('intent-resend', null, bindingOf(intent));
    return running.resend(intent.intentId, { confirmation: token });
  }

  // Main's own resend of a held payment (a held Safe activation retried,
  // safe/core-accounts.js): the same `intent-resend` prompt and
  // confirmation the list asks for, in the asking chrome's window.
  test("main's own resend asks the intent-resend prompt first, and sends only on its approval", async () => {
    const running = startIntents();
    const { intent } = await refusedSend(running);
    const { approvalsState } = require('./../approvals/wallet-approvals');
    approvalsState.prompts.length = 0;
    const { resendWithApproval } = require('./intent-ipc');

    // Rejected: nothing goes, and the payment stays held.
    approvalsState.decide = async () => ({ approve: false });
    const broadcasts = mockBroadcast.mock.calls.length;
    await expect(resendWithApproval(intent.intentId, { sender: { id: 41 } })).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(mockBroadcast.mock.calls).toHaveLength(broadcasts);
    expect(approvalsState.prompts.map((prompt) => [prompt.kind, prompt.view.nonce, prompt.view.hash])).toEqual([
      ['wallet.intent_resend', 7, intent.hash],
    ]);

    // Approved: the same signed bytes again, at its nonce.
    approvalsState.decide = null;
    const sent = await resendWithApproval(intent.intentId, { sender: { id: 41 } });
    expect(sent).toMatchObject({ resent: true, nonce: 7, hash: intent.hash });
    expect(mockBroadcast.mock.calls).toHaveLength(broadcasts + 1);
    expect(approvalsState.prompts).toHaveLength(2);
  });

  test('refused for funds, topped up, sent again at its nonce, mined: the next send is not stuck', async () => {
    const running = startIntents();
    const refused = await refusedSend(running);

    // The refusal names its held payment (no bytes), its outcome and reason.
    expect(refused).toMatchObject({
      success: false,
      error: 'Insufficient funds for transaction',
      outcome: 'rejected',
      reasonClass: 'insufficient funds',
      intentId: expect.any(String),
      intent: {
        state: 'held',
        nonce: 7,
        chainId: 100,
        sender: ALICE.address.toLowerCase(),
        attention: 'refused',
        lastOutcome: { outcome: 'rejected', reasonClass: 'insufficient funds' },
        fields: expect.objectContaining({ to: BOB.address.toLowerCase(), value: '1000' }),
      },
    });
    expect(refused.intent.raw).toBeUndefined();
    const [firstRaw] = mockBroadcast.mock.calls.map(([, raw]) => raw);

    // Topped up: Send again sends the same signed bytes, at nonce 7.
    const again = await resendConfirmed(running, refused.intent);
    expect(again).toMatchObject({
      success: true,
      resent: true,
      nonce: 7,
      outcome: 'sent',
      intentId: refused.intentId,
      hash: refused.intent.hash,
      recorded: true,
    });
    expect(mockBroadcast.mock.calls[1][1]).toBe(firstRaw);
    expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(1);
    expect(mockRequest.mock.calls.filter(([, m]) => m === 'eth_getTransactionCount')).toHaveLength(
      1
    );

    // Mined: the account's pending count moves to 8, and the next payment
    // goes there, not behind a gap.
    mockRequest.mockImplementation(async (_chainId, method) => {
      if (method === 'eth_getTransactionCount') return { result: '0x8', source: 'direct' };
      if (method === 'eth_getTransactionReceipt') {
        return {
          result: { status: '0x1', blockNumber: '0x2', gasUsed: '0x5208' },
          source: 'direct',
        };
      }
      throw new Error(`unexpected read ${method}`);
    });
    const { token } = await running.confirm('wallet-send', null, asConfirmed(PAYMENT));
    const next = await running.walletSend({}, PAYMENT, {}, { confirmation: token });
    expect(next).toMatchObject({ success: true, nonce: 8, outcome: 'sent' });
    expect(next.intentId).not.toBe(refused.intentId);
  });

  test("a resend needs the intent's own confirmation, and nothing else will do", async () => {
    const running = startIntents();
    const refused = await refusedSend(running);
    const intent = refused.intent;
    const other = (await refusedSend(running)).intent;
    const attempts = [
      ['no authorization', null],
      ['an auto-approve claim', { autoApprove: SITE }],
      [
        'a confirmation of the transaction',
        async () => (await running.confirm('wallet-send', null, asConfirmed(PAYMENT))).token,
      ],
      [
        'a confirmation of another intent',
        async () => (await running.confirm('intent-resend', null, bindingOf(other))).token,
      ],
      [
        'another chain',
        async () =>
          (await running.confirm('intent-resend', null, { ...bindingOf(intent), chainId: 1 }))
            .token,
      ],
      [
        'another sender',
        async () =>
          (
            await running.confirm('intent-resend', null, {
              ...bindingOf(intent),
              sender: BOB.address,
            })
          ).token,
      ],
      [
        'another nonce',
        async () =>
          (await running.confirm('intent-resend', null, { ...bindingOf(intent), nonce: 8 })).token,
      ],
      [
        'another hash',
        async () =>
          (
            await running.confirm('intent-resend', null, {
              ...bindingOf(intent),
              hash: '0x' + '11'.repeat(32),
            })
          ).token,
      ],
    ];
    const broadcasts = mockBroadcast.mock.calls.length;
    for (const [name, authorization] of attempts) {
      const auth =
        typeof authorization === 'function'
          ? { confirmation: await authorization() }
          : authorization;
      const reply = await running.resend(intent.intentId, auth);
      expect({ name, reply }).toMatchObject({
        name,
        reply: { success: false, code: 'SIGNING_NOT_CONFIRMED' },
      });
    }
    expect(mockBroadcast.mock.calls.length).toBe(broadcasts);

    // The right confirmation works once.
    const { token } = await running.confirm('intent-resend', null, bindingOf(intent));
    await expect(running.resend(intent.intentId, { confirmation: token })).resolves.toMatchObject({
      success: true,
    });
    await expect(running.resend(intent.intentId, { confirmation: token })).resolves.toMatchObject({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
  });

  test('the resend handler takes no request fields: it sends the stored intent', async () => {
    const running = startIntents();
    const refused = await refusedSend(running);
    const { token } = await running.confirm('intent-resend', null, bindingOf(refused.intent));
    const reply = await running.resend(
      refused.intentId,
      { confirmation: token },
      { chainId: 1, to: CONTRACT }
    );
    expect(reply).toMatchObject({ success: true, chainId: 100, to: BOB.address });
    const sentAgain = broadcasts().at(-1);
    expect({ chainId: sentAgain.chainId, to: sentAgain.to }).toEqual({
      chainId: 100n,
      to: BOB.address,
    });
  });

  // freedom-core #697: the intent's view can be too large for one frame.
  // A failed send's summary is optional: the failure, its code and the
  // intent's id stand without it.
  test("a failed send whose intent can't be read keeps its code and id, with no summary", async () => {
    startIntents();
    const store = require('./intent-store').getIntentStore();
    jest
      .spyOn(store, 'get')
      .mockRejectedValueOnce(Object.assign(new Error('Too large'), { code: 'too_large' }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const err = Object.assign(new Error('replacement unknown'), {
      code: 'INTENT_REPLACEMENT_UNKNOWN',
      intentId: 'intent-unread',
    });
    await expect(require('./intent-ipc').intentFailure(err)).resolves.toEqual({
      code: 'INTENT_REPLACEMENT_UNKNOWN',
      intentId: 'intent-unread',
    });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("a dApp's held payment is sent again under the same rule", async () => {
    const running = startIntents();
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Myotis is not ready'), { outcome: 'not_sent' });
    });
    // A page's send, as main makes it once it has authorized it.
    const { sendDappPayment } = require('../page/page-core-sends');
    const failed = await sendDappPayment({ walletIndex: 1, tx: call(100), site: SITE }).then(
      (sent) => ({ success: true, ...sent }),
      async (err) => ({ success: false, error: err.message, ...(await require('./intent-ipc').intentFailure(err)) })
    );
    expect(failed).toMatchObject({
      success: false,
      outcome: 'not_sent',
      intent: { kind: 'dapp-send', origin: SITE, attention: 'not-sent' },
    });
    await expect(resendConfirmed(running, failed.intent)).resolves.toMatchObject({
      success: true,
      from: BOB.address,
    });
  });

  test('a resend sends the bytes the user confirmed, even if a replacement lands meanwhile', async () => {
    const running = startIntents();
    const refused = await refusedSend(running);
    const reservations = require('./nonce-reservations');
    const { token } = await running.confirm('intent-resend', null, bindingOf(refused.intent));

    // A replacement holds the account while the resend waits for it.
    let release;
    const replacing = reservations.withAccountLock(
      { chainId: 100, sender: ALICE.address },
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );
    const resending = running.resend(refused.intentId, { confirmation: token });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const bumped = await ALICE.signTransaction({
      type: 0,
      chainId: 100,
      nonce: 7,
      to: BOB.address,
      value: 1000n,
      gasLimit: 21000n,
      gasPrice: 2000000000n,
    });
    await running.store.commit({
      intentId: refused.intentId,
      chainId: 100,
      sender: ALICE.address,
      nonce: 7,
      hash: keccak256(bumped),
      raw: bumped,
      via: 'replacement',
    });
    release();
    await replacing;

    await expect(resending).resolves.toMatchObject({ success: true, hash: refused.intent.hash });
    expect(keccak256(mockBroadcast.mock.calls.at(-1)[1])).toBe(refused.intent.hash);
  });

  test('unknown, settled and voided intents are refused', async () => {
    const running = startIntents();
    const refused = await refusedSend(running);
    await expect(
      running.resend('00000000-0000-4000-8000-000000000000', null)
    ).resolves.toMatchObject({
      success: false,
      code: 'INTENT_UNKNOWN',
    });

    await running.store.settle({
      intentId: refused.intentId,
      label: 'taken',
      hash: null,
      block: 9,
    });
    await expect(resendConfirmed(running, refused.intent)).resolves.toMatchObject({
      success: false,
      code: 'INTENT_NOT_HELD',
    });
  });

  test('the list holds summaries of held payments, never their bytes', async () => {
    const running = startIntents();
    const refused = await refusedSend(running);
    const { intents } = await running.list();
    expect(intents).toEqual([
      expect.objectContaining({ intentId: refused.intentId, nonce: 7, attention: 'refused' }),
    ]);
    expect(JSON.stringify(intents)).not.toContain(mockBroadcast.mock.calls[0][1].slice(2));
  });

  test('every change to the records reaches the chrome windows', async () => {
    const running = startIntents();
    await refusedSend(running);
    // commit, handoff, outcome
    expect(running.events).toEqual([
      'wallet:intents-changed',
      'wallet:intents-changed',
      'wallet:intents-changed',
    ]);
  });

  test('a successful send reports its intent and outcome, as before plus these', async () => {
    const running = startIntents();
    const { token } = await running.confirm('wallet-send', null, asConfirmed(PAYMENT));
    await expect(
      running.walletSend({}, PAYMENT, {}, { confirmation: token })
    ).resolves.toMatchObject({
      success: true,
      intentId: expect.any(String),
      outcome: 'sent',
      nonce: 7,
      recorded: true,
    });
  });

  // 709-B1: a refused resend must still say where its payment stands, so
  // the chrome keeps offering that payment at its nonce and never composes
  // a new one (which would sign nonce 8 while 7 stays held).
  describe('a refused resend still names its held payment (709-B1)', () => {
    test('a lapsed confirmation: refused with the payment as main holds it; a fresh one sends it, nothing signed', async () => {
      const running = startIntents();
      const failed = await refusedSend(running);
      let clock = 1_000_000;
      mockApprovals.setNow(() => clock);
      const { token } = await running.confirm('intent-resend', null, bindingOf(failed.intent));
      clock += running.confirmations.CONFIRMATION_TTL_MS;

      const expired = await running.resend(failed.intentId, { confirmation: token });
      expect(expired).toMatchObject({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
        intentId: failed.intentId,
        intent: { intentId: failed.intentId, state: 'held', nonce: 7, hash: failed.intent.hash },
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(1);

      // Confirmed again as main reported it: the same bytes, at nonce 7.
      const again = await resendConfirmed(running, expired.intent);
      expect(again).toMatchObject({ success: true, nonce: 7, hash: failed.intent.hash });
      expect(mockBroadcast).toHaveBeenCalledTimes(2);
      expect(mockBroadcast.mock.calls[1][1]).toBe(mockBroadcast.mock.calls[0][1]);
      expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(1);
      expect(broadcasts().map((tx) => tx.nonce)).toEqual([7, 7]);
    });

    test("a replacement changed the payment's latest transaction: refused with its new hash, which a fresh confirmation sends", async () => {
      const running = startIntents();
      const failed = await refusedSend(running);
      const { token } = await running.confirm('intent-resend', null, bindingOf(failed.intent));
      const raw = await ALICE.signTransaction({
        type: 0,
        chainId: 100,
        nonce: 7,
        to: BOB.address,
        value: 1000n,
        gasLimit: 21000n,
        gasPrice: 2000000000n,
      });
      await running.store.commit({
        intentId: failed.intentId,
        chainId: 100,
        sender: ALICE.address,
        nonce: 7,
        hash: keccak256(raw),
        raw,
        via: 'replacement',
      });

      const stale = await running.resend(failed.intentId, { confirmation: token });
      expect(stale).toMatchObject({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
        intent: { intentId: failed.intentId, state: 'held', nonce: 7, hash: keccak256(raw) },
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(1);

      const again = await resendConfirmed(running, stale.intent);
      expect(again).toMatchObject({ success: true, nonce: 7, hash: keccak256(raw) });
      expect(mockBroadcast.mock.calls[1][1]).toBe(raw);
      expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(1);
    });

    test('every other refusal names the payment too: a refused broadcast, a failed write, no authorization', async () => {
      const running = startIntents();
      const failed = await refusedSend(running);
      const held = {
        intentId: failed.intentId,
        intent: { intentId: failed.intentId, state: 'held', nonce: 7 },
      };

      mockBroadcast.mockImplementationOnce(async () => {
        throw Object.assign(new Error('insufficient funds for gas * price + value'), {
          outcome: 'rejected',
        });
      });
      await expect(resendConfirmed(running, failed.intent)).resolves.toMatchObject({
        success: false,
        outcome: 'rejected',
        ...held,
      });

      // A failure with no intent on the error at all.
      const handoff = running.store.handoff;
      running.store.handoff = async () => {
        throw new Error('disk full');
      };
      await expect(resendConfirmed(running, failed.intent)).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('disk full'),
        ...held,
      });
      running.store.handoff = handoff;

      await expect(running.resend(failed.intentId, null)).resolves.toMatchObject({
        success: false,
        code: 'SIGNING_NOT_CONFIRMED',
        ...held,
      });
      expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(1);
    });

    test('only an intent main no longer holds, or never knew, comes back closed', async () => {
      const running = startIntents();
      const failed = await refusedSend(running);
      await running.store.settle({
        intentId: failed.intentId,
        label: 'taken',
        hash: null,
        block: 9,
      });
      await expect(resendConfirmed(running, failed.intent)).resolves.toMatchObject({
        success: false,
        code: 'INTENT_NOT_HELD',
        intent: { intentId: failed.intentId, state: 'settled' },
      });
      const unknown = await running.resend('7b0c6c1e-0c62-4a6e-9a49-0d6a3f6d1aff', null);
      expect(unknown).toMatchObject({ success: false, code: 'INTENT_UNKNOWN' });
      expect(unknown.intent).toBeUndefined();
    });

    test('a token is spent once: misuse and two presentations at once broadcast once', async () => {
      const running = startIntents();
      const first = await refusedSend(running);
      const second = await refusedSend(running);
      const { token } = await running.confirm('intent-resend', null, bindingOf(first.intent));
      expect((await running.resend(second.intentId, { confirmation: token })).code).toBe(
        'SIGNING_NOT_CONFIRMED'
      );
      expect((await running.resend(first.intentId, { confirmation: token })).code).toBe(
        'SIGNING_NOT_CONFIRMED'
      );
      const fresh = await running.confirm('intent-resend', null, bindingOf(first.intent));
      const replies = await Promise.all([
        running.resend(first.intentId, { confirmation: fresh.token }),
        running.resend(first.intentId, { confirmation: fresh.token }),
      ]);
      expect(replies.filter((reply) => reply.success)).toHaveLength(1);
      expect(replies.filter((reply) => reply.code === 'SIGNING_NOT_CONFIRMED')).toHaveLength(1);
      expect(mockBroadcast).toHaveBeenCalledTimes(3);
      expect(mockBroadcast.mock.calls[2][1]).toBe(mockBroadcast.mock.calls[0][1]);
      expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(2);
    });

    test('pages, internal pages and chrome sub-frames can neither mint, list nor resend', () => {
      const policy = require('../ipc-sender-policy');
      const event = (type, url, subframe = false) => {
        const mainFrame = { url };
        return {
          sender: { getType: () => type, mainFrame },
          senderFrame: subframe ? { url } : mainFrame,
        };
      };
      const chrome = new URL(`file://${policy.CHROME_INDEX}`).href;
      const settings = new URL(`file://${policy.PAGES_DIR}/settings.html`).href;
      for (const channel of [
        'wallet:confirm-signing',
        'wallet:intents-list',
        'wallet:intent-resend',
      ]) {
        expect(policy.isSenderAllowed(channel, event('webview', 'https://dapp.test/'))).toBe(false);
        expect(policy.isSenderAllowed(channel, event('webview', settings))).toBe(false);
        expect(policy.isSenderAllowed(channel, event('window', chrome, true))).toBe(false);
        expect(policy.isSenderAllowed(channel, event('window', chrome))).toBe(true);
      }
    });
  });
});

describe("a Safe's held deployment on the core's Safe backend (SAFE-3's PR 7)", () => {
  const SAFE_ADDRESS = '0x' + '5a'.repeat(20);
  // A deployment held after a send whose fate is unknown: one a speed-up is for.
  async function uncertainDeployment(running) {
    mockBroadcast.mockImplementationOnce(async () => {
      throw new Error('freedom-cored exited');
    });
    await running.deploySafe(SAFE_ADDRESS).catch(() => {});
  }

  test('its summary names its Safe (safeActivation 9), and offers speed-up', async () => {
    const safeIndex = 9;
    const offer = 'speed-up';
    mockSafeRecord = { index: 9, address: SAFE_ADDRESS, type: 'safe' };
    try {
      const running = start();
      require('./intent-ipc').registerIntentIpc({ windows: () => [] });
      const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
      await uncertainDeployment(running);
      const listed = await handlers['wallet:intents-list']({});
      const [intent] = listed.intents;
      expect(intent).toMatchObject({ walletIndex: null, attention: 'uncertain' });
      expect(intent.safeActivation).toBe(safeIndex);
      expect(intent.replacement).toBe(offer);
      // Its account isn't known to the journal: the intent-replace path
      // never signs it.
      const replaced = await handlers['wallet:intent-replace']({}, intent.intentId, { gasPrice: '1' }, {});
      expect(replaced).toMatchObject({ success: false, code: 'INTENT_SIGNER_UNKNOWN' });
    } finally {
      mockSafeRecord = null;
    }
  });

  // Codex's ninth look at #1566: the deployment's Safe is the core's one
  // Safe at its address, at an index no other record names. A Safe two
  // records claim is no Safe the activation would speed up: none named,
  // nothing offered.
  test('a deployment whose Safe two records claim: none named, no speed-up offered', async () => {
    mockSafeRecord = { index: 9, address: SAFE_ADDRESS, type: 'safe' };
    mockAddressRows = [{ index: 9, name: 'Another', type: 'mnemonic', address: '0x' + '0e'.repeat(20) }];
    try {
      const running = start();
      require('./intent-ipc').registerIntentIpc({ windows: () => [] });
      const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
      await uncertainDeployment(running);
      const [intent] = (await handlers['wallet:intents-list']({})).intents;
      expect(intent.safeActivation).toBeNull();
      expect(intent.replacement).toBeNull();
    } finally {
      mockSafeRecord = null;
      mockAddressRows = [];
    }
  });

  // Codex's ninth look at #1566: a held deployment's resend, once a second
  // record claims its Safe's index: refused, nothing sent (its resend would
  // be marked deployed at the first record).
  test('a deployment whose Safe two records claim: its resend is refused, nothing sent', async () => {
    mockSafeRecord = { index: 9, address: SAFE_ADDRESS, type: 'safe' };
    try {
      const running = start();
      require('./intent-ipc').registerIntentIpc({ windows: () => [] });
      const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
      await uncertainDeployment(running);
      const [intent] = (await handlers['wallet:intents-list']({})).intents;
      const minted = await handlers['wallet:confirm-signing']({}, 'intent-resend', null, {
        intentId: intent.intentId,
        chainId: intent.chainId,
        sender: intent.sender,
        nonce: intent.nonce,
        hash: intent.hash,
      });
      expect(minted.success).toBe(true);
      mockAddressRows = [{ index: 9, name: 'Another', type: 'mnemonic', address: '0x' + '0e'.repeat(20) }];
      const sent = mockBroadcast.mock.calls.length;
      await expect(handlers['wallet:intent-resend']({}, intent.intentId, { confirmation: minted.token })).resolves.toMatchObject({
        success: false,
        code: 'ACCOUNT_UNKNOWN',
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(sent);
    } finally {
      mockSafeRecord = null;
      mockAddressRows = [];
    }
  });

  // freedom-core #700 (cored 0.48.0): the list reads the held intents in
  // pages, as summaries, and a contract call's calldata after them, so a
  // held intent whose whole view is too large for one frame is listed too.
  test('the list comes from the bounded reads: its calldata read in pages, a view too large for a frame listed, intents.held never asked', async () => {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    await uncertainDeployment(running);
    const sim = require('../core/vault-backend').simulatedIntents;
    const [held] = await running.store.held();
    sim.tooLarge.add(held.intentId);
    sim.fieldsPage = 2;
    sim.calls.length = 0;
    const [intent] = (await handlers['wallet:intents-list']({})).intents;
    // The whole view's fields, as before: the calldata whole, no dataBytes.
    expect(intent.fields).toEqual({
      type: 0,
      to: ('0x' + '4e'.repeat(20)).toLowerCase(),
      value: '0',
      data: '0x1688f0b9',
      gasLimit: '300000',
      maxFeePerGas: null,
      maxPriorityFeePerGas: null,
      gasPrice: '1000000000',
    });
    const methods = sim.calls.map(([method]) => method);
    expect(methods).not.toContain('intents.held');
    expect(methods).not.toContain('intents.get');
    expect(methods.filter((method) => method === 'intents.fields')).toHaveLength(2);
  });

  // Codex's review: a held contract call closed between its summary and its
  // calldata read (the core clears a closed intent's fields), before the
  // first page or between pages, isn't listed, never with empty or partial
  // calldata.
  test.each([
    ['before the first page', 1],
    ['between pages', 2],
  ])('a contract call closed %s is not listed', async (_when, closeAt) => {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    await uncertainDeployment(running);
    const sim = require('../core/vault-backend').simulatedIntents;
    const [held] = await running.store.held();
    sim.fieldsPage = 2;
    const fields = sim.intents.fields;
    let pages = 0;
    sim.intents.fields = async (params) => {
      pages += 1;
      if (pages === closeAt) await running.store.settle({ intentId: held.intentId, label: 'paid', hash: held.hash, block: 1 });
      return fields(params);
    };
    try {
      expect((await handlers['wallet:intents-list']({})).intents).toEqual([]);
    } finally {
      sim.intents.fields = fields;
    }
  });

  test('a deployment key for no Safe in the wallet names none', async () => {
    mockSafeRecord = null;
    {
      const running = start();
      require('./intent-ipc').registerIntentIpc({ windows: () => [] });
      const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
      await uncertainDeployment(running);
      const [intent] = (await handlers['wallet:intents-list']({})).intents;
      expect(intent.safeActivation).toBeNull();
      expect(intent.replacement).toBeNull();
    }
  });
});

describe('replacement at the same nonce (9)', () => {
  function startReplacing() {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    return {
      ...running,
      confirm: (kind, index, payload) => handlers['wallet:confirm-signing']({}, kind, index, payload),
      list: () => handlers['wallet:intents-list']({}),
      fees: (intentId) => handlers['wallet:intent-replacement-fees']({}, intentId),
      replace: (...args) => handlers['wallet:intent-replace']({}, ...args),
    };
  }

  const PAYMENT = {
    chainId: 100,
    to: BOB.address,
    value: '1000',
    gasLimit: '21000',
    gasPrice: '1000000000',
  };

  async function heldBy(running, refusal) {
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error(refusal.message), { outcome: refusal.outcome });
    });
    const { token } = await running.confirm('wallet-send', null, {
      ...PAYMENT,
      data: undefined,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
    });
    const reply = await running.walletSend({}, PAYMENT, {}, { confirmation: token });
    return reply.intent;
  }

  const UNDERPRICED = { message: 'transaction underpriced', outcome: 'rejected' };

  const replacementOf = (intent, fees) => ({
    intentId: intent.intentId,
    chainId: intent.chainId,
    sender: intent.sender,
    nonce: intent.nonce,
    to: intent.fields.to,
    value: intent.fields.value,
    data: intent.fields.data,
    gasLimit: intent.fields.gasLimit,
    ...fees,
  });

  // Fees far above today's (design 0005, A) are confirmed again in the
  // approvals panel's second prompt, which the user approves.
  // A request the core can't confirm (one whose fees can't form a
  // transaction) gets no token: its refusal is the answer.
  async function replaceConfirmed(running, intent, fees) {
    const minted = await running.confirm('intent-replace', null, replacementOf(intent, fees));
    if (!minted.success) return minted;
    return running.replace(intent.intentId, fees, { confirmation: minted.token });
  }

  test('an underpriced refusal is offered a replacement: same payment, nonce and account, higher fee', async () => {
    const running = startReplacing();
    const intent = await heldBy(running, UNDERPRICED);
    expect(intent).toMatchObject({ replacement: 'replace', nonce: 7, walletIndex: 0 });

    const { fees } = await running.fees(intent.intentId);
    // At least 10% over 1 gwei, and at least today's quote (1 gwei).
    expect(fees).toEqual({ gasPrice: '1100000000' });

    const reply = await replaceConfirmed(running, intent, fees);
    expect(reply).toMatchObject({ success: true, replaced: true, nonce: 7, outcome: 'sent' });
    expect(reply.hash).not.toBe(intent.hash);
    const replacement = broadcasts().at(-1);
    expect({
      from: replacement.from,
      nonce: replacement.nonce,
      to: replacement.to,
      value: replacement.value,
      gasPrice: replacement.gasPrice,
    }).toEqual({
      from: ALICE.address,
      nonce: 7,
      to: BOB.address,
      value: 1000n,
      gasPrice: 1100000000n,
    });
    // The intent keeps both hashes at its one nonce; no pending read.
    expect((await running.store.get(intent.intentId)).hashes.map((entry) => entry.hash)).toEqual([
      intent.hash,
      reply.hash,
    ]);
    expect(mockRequest.mock.calls.filter(([, m]) => m === 'eth_getTransactionCount')).toHaveLength(
      1
    );
    // Its history row now names the replacement.
    const history = require('../payment-history');
    expect(await history.getRecent({})).toEqual([
      expect.objectContaining({
        txHash: reply.hash,
        metadata: expect.objectContaining({ intentId: intent.intentId }),
      }),
    ]);
  });

  test('a fee raised by less than 10% is refused, with nothing signed', async () => {
    const running = startReplacing();
    const intent = await heldBy(running, UNDERPRICED);
    mockSigners[0].signTransaction.mockClear();
    for (const fees of [
      { gasPrice: '1050000000' },
      { maxFeePerGas: '9000000000', maxPriorityFeePerGas: '2000000000' },
    ]) {
      // Fees far above today's, confirmed again in the panel past the fee
      // check: the replacement's own floor refuses them.
      await expect(replaceConfirmed(running, intent, fees)).resolves.toMatchObject({
        success: false,
        code: 'INTENT_FEE_TOO_LOW',
      });
    }
    expect(mockSigners[0].signTransaction).not.toHaveBeenCalled();
    expect((await running.store.get(intent.intentId)).hashes).toHaveLength(1);
  });

  test('a replacement needs a confirmation of exactly that payment and those fees', async () => {
    const running = startReplacing();
    const intent = await heldBy(running, UNDERPRICED);
    const fees = { gasPrice: '1100000000' };
    mockSigners[0].signTransaction.mockClear();
    const tokenFor = async (payload) =>
      (await running.confirm('intent-replace', null, payload)).token;
    const attempts = [
      ['no authorization', null],
      [
        'other fees',
        { confirmation: await tokenFor(replacementOf(intent, { gasPrice: '1200000000' })) },
      ],
      [
        'another recipient',
        { confirmation: await tokenFor({ ...replacementOf(intent, fees), to: CONTRACT }) },
      ],
      [
        'another value',
        { confirmation: await tokenFor({ ...replacementOf(intent, fees), value: '1' }) },
      ],
      [
        'another nonce',
        { confirmation: await tokenFor({ ...replacementOf(intent, fees), nonce: 8 }) },
      ],
      [
        'a resend confirmation',
        {
          confirmation: (
            await running.confirm('intent-resend', null, {
              intentId: intent.intentId,
              chainId: 100,
              sender: intent.sender,
              nonce: 7,
              hash: intent.hash,
            })
          ).token,
        },
      ],
    ];
    for (const [name, authorization] of attempts) {
      const reply = await running.replace(intent.intentId, fees, authorization);
      expect({ name, reply }).toMatchObject({
        name,
        reply: { success: false, code: 'SIGNING_NOT_CONFIRMED' },
      });
    }
    expect(mockSigners[0].signTransaction).not.toHaveBeenCalled();
  });

  test('a payment that may be stuck is offered a speed-up; other refusals are not', async () => {
    const running = startReplacing();
    mockBroadcast.mockImplementationOnce(async (_chainId, raw) => ({
      result: keccak256(raw),
      source: 'direct',
      outcome: 'uncertain',
    }));
    const { token } = await running.confirm('wallet-send', null, {
      ...PAYMENT,
      data: undefined,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
    });
    await running.walletSend({}, PAYMENT, {}, { confirmation: token });
    const funds = await heldBy(running, {
      message: 'insufficient funds for gas',
      outcome: 'rejected',
    });

    const { intents } = await running.list();
    expect(intents.map((intent) => [intent.attention, intent.replacement])).toEqual([
      ['uncertain', 'speed-up'],
      ['refused', null],
    ]);
    expect(funds.replacement).toBeNull();
  });

  // Codex round 4 on #1563: the account that signs a replacement is found
  // by the payment's sender address, so a payment with no recorded index,
  // or one whose account was removed and added again at another index, can
  // still be replaced; with no account of that address, it can't.
  test("an intent whose account isn't recorded is replaced by its sender's account; with none in the wallet, it can't be", async () => {
    const running = startReplacing();
    delete mockRecords[0];
    // Committed by a caller that records no wallet index (as #706's sends did).
    const raw = await ALICE.signTransaction({
      type: 0,
      chainId: 100,
      nonce: 7,
      to: BOB.address,
      value: 1n,
      gasLimit: 21000n,
      gasPrice: 1000000000n,
    });
    const view = await running.store.commit({
      chainId: 100,
      sender: ALICE.address,
      nonce: 7,
      hash: keccak256(raw),
      raw,
      via: 'original',
      context: { kind: 'wallet-send' },
    });
    const { intents } = await running.list();
    expect(intents[0]).toMatchObject({ walletIndex: null, replacement: null });
    const fees = { gasPrice: '1100000000' };
    const { token } = await running.confirm(
      'intent-replace',
      null,
      replacementOf(intents[0], fees)
    );
    await expect(
      running.replace(view.intentId, fees, { confirmation: token })
    ).resolves.toMatchObject({
      success: false,
      code: 'INTENT_SIGNER_UNKNOWN',
    });
    // Nothing signed by main's signer (the original was ALICE's own).
    expect(mockSigners[0].signTransaction).not.toHaveBeenCalled();

    // Added again, at another index: found by its address, and replaced.
    mockRecords[5] = { index: 5, type: 'mnemonic', address: ALICE.address };
    mockSigners[5] = mockSigners[0];
    const again = await running.confirm('intent-replace', null, replacementOf(intents[0], fees));
    await expect(running.replace(view.intentId, fees, { confirmation: again.token })).resolves.toMatchObject({
      success: true,
      replaced: true,
    });
  });
});

describe('the list knows which payments are mined (6)', () => {
  test('a mined payment carries its receipt; a refused one has none', async () => {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    const PAYMENT = {
      chainId: 100,
      to: BOB.address,
      value: '1000',
      gasLimit: '21000',
      gasPrice: '1000000000',
    };
    const send = async () => {
      const { token } = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, {
        ...PAYMENT,
        data: undefined,
        maxFeePerGas: undefined,
        maxPriorityFeePerGas: undefined,
      });
      return running.walletSend({}, PAYMENT, {}, { confirmation: token });
    };
    const mined = await send();
    expect(mined).toMatchObject({ success: true });
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('insufficient funds for gas'), { outcome: 'rejected' });
    });
    const refused = await send();

    const history = require('../payment-history');
    let rows = [];
    for (let i = 0; i < 50 && !rows.some((row) => row.status === 'confirmed'); i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      rows = await history.getRecent({});
    }
    const { intents } = await handlers['wallet:intents-list']({});
    expect(intents.map((intent) => [intent.intentId, intent.receipt])).toEqual([
      [mined.intentId, 'confirmed'],
      [refused.intentId, null],
    ]);
  });
});

describe('replacement fees (9)', () => {
  function startReplacing() {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    return {
      ...running,
      confirm: (kind, index, payload) => handlers['wallet:confirm-signing']({}, kind, index, payload),
      fees: (intentId) => handlers['wallet:intent-replacement-fees']({}, intentId),
      replace: (...args) => handlers['wallet:intent-replace']({}, ...args),
    };
  }

  const LEGACY = { gasPrice: '1000000000' };
  const EIP1559 = { maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' };

  // A send refused as underpriced, paying `fees`.
  async function underpriced(running, fees) {
    const params = { chainId: 100, to: BOB.address, value: '1000', gasLimit: '21000', ...fees };
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('transaction underpriced'), { outcome: 'rejected' });
    });
    const { token } = await running.confirm('wallet-send', null, {
      data: undefined,
      gasPrice: undefined,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
      ...params,
    });
    const reply = await running.walletSend({}, params, {}, { confirmation: token });
    expect(reply).toMatchObject({ success: false, outcome: 'rejected' });
    return await running.store.get(reply.intentId);
  }

  // A request the core can't confirm (one whose fees can't form a
  // transaction) gets no token: its refusal is the answer.
  async function replaceConfirmed(running, intent, fees) {
    const minted = await running.confirm('intent-replace', null, {
      intentId: intent.intentId,
      chainId: intent.chainId,
      sender: intent.sender,
      nonce: intent.nonce,
      to: intent.fields.to,
      value: intent.fields.value,
      data: intent.fields.data,
      gasLimit: intent.fields.gasLimit,
      ...fees,
    });
    if (!minted.success) return minted;
    return running.replace(intent.intentId, fees, { confirmation: minted.token });
  }

  // Codex's eighth look at #1566: the offer Payments waiting shows is the
  // same answer the token and the replacement take. A legacy account with
  // no stored address, which the core identifies by the key it derives, is
  // offered one and replaced; two records sharing the sender's index are
  // offered none; a phone, which never signs a replacement here, is
  // offered none and its token refused before anything is asked.
  describe('the offer is the replacement\'s own answer', () => {
    const listed = async (intent) =>
      (await require('./intent-ipc').waitingIntents()).find((held) => held.intentId === intent.intentId);

    test('a legacy account with no stored address: offered, and replaced', async () => {
      const running = startReplacing();
      const intent = await underpriced(running, LEGACY);
      // Alice's account, now a legacy row with no address at her index.
      mockRecords = { 0: { index: 0, name: 'Legacy', type: 'mnemonic' } };
      expect((await listed(intent)).replacement).toBe('replace');
      const reply = await replaceConfirmed(running, intent, { gasPrice: '1100000000' });
      expect(reply).toMatchObject({ success: true });
    });

    test('two records at the sender\'s index: neither offered, nothing minted or sent', async () => {
      const running = startReplacing();
      const intent = await underpriced(running, LEGACY);
      mockAddressRows = [{ index: 0, name: 'Other', type: 'mnemonic', address: BOB.address }];
      expect((await listed(intent)).replacement).toBeNull();
      const sent = mockBroadcast.mock.calls.length;
      const reply = await replaceConfirmed(running, intent, { gasPrice: '1100000000' });
      expect(reply).toMatchObject({ success: false, error: expect.stringMatching(/^Two accounts in your wallet|^More than one account/) });
      expect(mockBroadcast).toHaveBeenCalledTimes(sent);
    });

    test('a phone sender: not offered, and its token refused before anything is asked', async () => {
      const running = startReplacing();
      const intent = await underpriced(running, LEGACY);
      // Alice's address, re-added as a phone only.
      mockRecords = { 1000001: { index: 1000001, name: 'Phone', type: 'remote', address: ALICE.address } };
      expect((await listed(intent)).replacement).toBeNull();
      const { approvalsState } = require('./../approvals/wallet-approvals');
      approvalsState.prompts.length = 0;
      const sent = mockBroadcast.mock.calls.length;
      const reply = await replaceConfirmed(running, intent, { gasPrice: '1100000000' });
      expect(reply).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED', error: expect.stringMatching(/^This payment's account is a phone.*Nothing was asked\.$/) });
      expect(approvalsState.prompts).toEqual([]);
      expect(mockBroadcast).toHaveBeenCalledTimes(sent);
    });
  });

  test("the offer is today's quote when that is higher than the 10% bump", async () => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    mockFeeQuote.mockResolvedValue({ type: 'legacy', gasPrice: '5000000000' });
    await expect(running.fees(intent.intentId)).resolves.toEqual({
      success: true,
      fees: { gasPrice: '5000000000' },
    });
    // A quote that can't be read leaves the bump alone.
    mockFeeQuote.mockRejectedValue(new Error('rpc down'));
    await expect(running.fees(intent.intentId)).resolves.toEqual({
      success: true,
      fees: { gasPrice: '1100000000' },
    });
  });

  test('an EIP-1559 payment is replaced with both fees raised, and keeps its type', async () => {
    const running = startReplacing();
    const intent = await underpriced(running, EIP1559);
    mockFeeQuote.mockResolvedValue({
      type: 'eip1559',
      maxFeePerGas: '2000000000',
      maxPriorityFeePerGas: '500000000',
    });
    const { fees } = await running.fees(intent.intentId);
    expect(fees).toEqual({ maxFeePerGas: '2200000000', maxPriorityFeePerGas: '1100000000' });

    // Another fee type, one fee left behind, or a tip above the cap: refused.
    for (const [other, refusal] of [
      [{ gasPrice: '9000000000' }, { code: 'INTENT_FEE_TOO_LOW' }],
      [
        { maxFeePerGas: '2200000000', maxPriorityFeePerGas: '1100000000', gasPrice: '9000000000' },
        { code: 'INTENT_FEE_TOO_LOW' },
      ],
      [
        { maxFeePerGas: '9000000000', maxPriorityFeePerGas: '1000000000' },
        { code: 'INTENT_FEE_TOO_LOW' },
      ],
      [
        { maxFeePerGas: '2200000000', maxPriorityFeePerGas: '3000000000' },
        { error: expect.stringMatching(/priority fee/) },
      ],
    ]) {
      // Confirmed again in the panel past the fee check: the replacement's
      // own rules refuse them.
      await expect(replaceConfirmed(running, intent, other)).resolves.toMatchObject(
        {
          success: false,
          ...refusal,
        }
      );
    }
    expect((await running.store.get(intent.intentId)).hashes).toHaveLength(1);

    await expect(replaceConfirmed(running, intent, fees)).resolves.toMatchObject({ success: true });
    const replacement = broadcasts().at(-1);
    expect([
      replacement.type,
      replacement.nonce,
      replacement.maxFeePerGas,
      replacement.maxPriorityFeePerGas,
    ]).toEqual([2, 7, 2200000000n, 1100000000n]);
  });

  // #710 review probes: what the fee object carries beyond fees changes
  // nothing; a confirmation is spent once; two at once sign once.
  test('a fee object smuggling a payment changes nothing, and its confirmation is spent once', async () => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    const fees = {
      gasPrice: '0x4190ab00', // 1.1 gwei, in hex
      nonce: 999,
      chainId: 1,
      to: CONTRACT,
      value: '99999999999999999',
      data: '0xcafe',
      gasLimit: '1',
      walletIndex: 1,
      sender: BOB.address,
    };
    const { token } = await running.confirm('intent-replace', null, {
      intentId: intent.intentId,
      chainId: intent.chainId,
      sender: intent.sender,
      nonce: intent.nonce,
      to: intent.fields.to,
      value: intent.fields.value,
      data: intent.fields.data,
      gasLimit: intent.fields.gasLimit,
      gasPrice: fees.gasPrice,
    });
    await expect(
      running.replace(intent.intentId, fees, { confirmation: token })
    ).resolves.toMatchObject({
      success: true,
    });
    const tx = broadcasts().at(-1);
    expect({
      nonce: tx.nonce,
      chainId: tx.chainId,
      from: tx.from,
      to: tx.to,
      value: tx.value,
      data: tx.data,
      gasLimit: tx.gasLimit,
      gasPrice: tx.gasPrice,
    }).toEqual({
      nonce: 7,
      chainId: 100n,
      from: ALICE.address,
      to: BOB.address,
      value: 1000n,
      data: '0x',
      gasLimit: 21000n,
      gasPrice: 1100000000n,
    });
    // Spent: presented again, nothing more is signed. Main no longer holds
    // the kind it minted the token as, so it refuses it before the core is
    // asked (the core would refuse it too, at the signature).
    const sent = mockBroadcast.mock.calls.length;
    await expect(
      running.replace(intent.intentId, fees, { confirmation: token })
    ).resolves.toMatchObject({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    expect(mockBroadcast.mock.calls).toHaveLength(sent);
  });

  test('two replacements at once with the same fees sign once: the second meets the new floor', async () => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    mockSigners[0].signTransaction.mockClear();
    const fees = { gasPrice: '1100000000' };
    const replies = await Promise.all([
      replaceConfirmed(running, intent, fees),
      replaceConfirmed(running, intent, fees),
    ]);
    expect(replies.filter((reply) => reply.success)).toHaveLength(1);
    expect(replies.filter((reply) => reply.code === 'INTENT_FEE_TOO_LOW')).toHaveLength(1);
    expect(mockSigners[0].signTransaction).toHaveBeenCalledTimes(1);
    expect(
      mockRequest.mock.calls.filter(
        ([, method, params]) => method === 'eth_getTransactionCount' && params?.[1] === 'pending'
      )
    ).toHaveLength(1);
  });

  // #710 review: an offer the replacement handler refused.
  // #710 review (rounds 1 and 2): an offer the replacement handler
  // refused. Each original is sent at a zero fee through the send path,
  // with no quote to raise the offer: the offer is still one the handler
  // takes, confirmed and signed as offered.
  test.each([
    [
      'a zero tip',
      { maxFeePerGas: '100', maxPriorityFeePerGas: '0' },
      { maxFeePerGas: '110', maxPriorityFeePerGas: '0' },
      (tx) => [tx.type, tx.maxFeePerGas, tx.maxPriorityFeePerGas],
      [2, 110n, 0n],
    ],
    [
      'a zero cap and tip',
      { maxFeePerGas: '0', maxPriorityFeePerGas: '0' },
      { maxFeePerGas: '1', maxPriorityFeePerGas: '0' },
      (tx) => [tx.type, tx.maxFeePerGas, tx.maxPriorityFeePerGas],
      [2, 1n, 0n],
    ],
    [
      'a zero gas price',
      { gasPrice: '0' },
      { gasPrice: '1' },
      (tx) => [tx.type, tx.gasPrice],
      [0, 1n],
    ],
  ])(
    '%s is offered a replacement the handler accepts, with no quote',
    async (_name, original, offered, feesOf, signed) => {
      const running = startReplacing();
      const intent = await underpriced(running, original);
      expect(intent.fields).toMatchObject(original);
      mockFeeQuote.mockRejectedValue(new Error('quote unavailable'));
      const offer = await running.fees(intent.intentId);
      expect(offer).toEqual({ success: true, fees: offered });

      await expect(replaceConfirmed(running, intent, offer.fees)).resolves.toMatchObject({
        success: true,
        nonce: 7,
      });
      const replacement = broadcasts().at(-1);
      expect(replacement.nonce).toBe(7);
      expect(feesOf(replacement)).toEqual(signed);
    }
  );

  test('a zero or negative maximum fee, and a negative tip, are still refused', async () => {
    const running = startReplacing();
    const eip1559 = await underpriced(running, { maxFeePerGas: '100', maxPriorityFeePerGas: '0' });
    for (const fees of [
      { maxFeePerGas: '0', maxPriorityFeePerGas: '0' },
      { maxFeePerGas: '-110', maxPriorityFeePerGas: '0' },
      { maxFeePerGas: '110', maxPriorityFeePerGas: '-1' },
    ]) {
      await expect(replaceConfirmed(running, eip1559, fees)).resolves.toMatchObject({
        success: false,
      });
    }
    expect((await running.store.get(eip1559.intentId)).hashes).toHaveLength(1);
  });

  test('a second replacement raises the fee over the first, not over the original', async () => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    await expect(
      replaceConfirmed(running, intent, { gasPrice: '1100000000' })
    ).resolves.toMatchObject({
      success: true,
    });
    const after = await running.store.get(intent.intentId);
    expect(after.fields.gasPrice).toBe('1100000000');
    await expect(
      replaceConfirmed(running, after, { gasPrice: '1150000000' })
    ).resolves.toMatchObject({
      success: false,
      code: 'INTENT_FEE_TOO_LOW',
    });
    await expect(
      replaceConfirmed(running, after, { gasPrice: '1210000000' })
    ).resolves.toMatchObject({
      success: true,
      nonce: 7,
    });
    expect((await running.store.get(intent.intentId)).hashes).toHaveLength(3);
  });

  const replaceBindingOf = (intent, fees) => ({
    intentId: intent.intentId,
    chainId: intent.chainId,
    sender: intent.sender,
    nonce: intent.nonce,
    to: intent.fields.to,
    value: intent.fields.value,
    data: intent.fields.data,
    gasLimit: intent.fields.gasLimit,
    ...fees,
  });

  // Codex's second, third and fourth looks at #1566: Raise the fee over
  // every malformed vault-meta.json shape, minted while the list read, then
  // the shape. Which account signs is the identity core's answer (option
  // B), never main's reading of the file: a shape the core doesn't read it
  // sets aside, so the accounts can't be read; in the others but duplicate
  // indexes no record holds Bob's address as the core reads addresses, so
  // the replacement and a new token are refused as not in the wallet; with
  // two records at his index, as no one account. Nothing is sent. (Bob's
  // payment, from index 1: the shapes' rows at index 0 are none of his.)
  test.each(require('../../../test/helpers/malformed-vault-meta').malformedShapes(BOB.address))(
    'Raise the fee over %s: refused as the core answers, no token minted, nothing sent',
    async (_label, text, duplicate, setAside) => {
      const running = startReplacing();
      mockActiveIndex = 1;
      const intent = await underpriced(running, LEGACY);
      expect(intent.context.walletIndex).toBe(1);
      const fees = { gasPrice: '1100000000' };
      const minted = await running.confirm('intent-replace', null, replaceBindingOf(intent, fees));
      expect(minted.success).toBe(true);
      mockFileMeta = JSON.parse(text);
      const broadcasts = mockBroadcast.mock.calls.length;
      const refusal = setAside
        ? { code: 'ACCOUNT_UNKNOWN', error: expect.stringMatching(/^Freedom couldn't read the wallet's accounts right now/) }
        : duplicate
          ? { code: 'ACCOUNT_UNKNOWN', error: expect.stringMatching(/^(Two accounts in your wallet have this account's number|More than one account in your wallet has this address)/) }
          : { code: 'INTENT_SIGNER_UNKNOWN', error: "This payment's account isn't in your wallet: add it again to replace the payment." };
      await expect(running.replace(intent.intentId, fees, { confirmation: minted.token })).resolves.toMatchObject({
        success: false,
        ...refusal,
      });
      await expect(running.confirm('intent-replace', null, replaceBindingOf(intent, fees))).resolves.toMatchObject({
        success: false,
        error: refusal.error,
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(broadcasts);
    }
  );

  // Codex's fourth look at #1566: Alice's account removed and added again at
  // a new index, past a legacy row the core holds no address for. The core
  // finds her at the new index, the vault locked or not: the token, its
  // label and the replacement are that account's.
  test.each([
    ['unlocked', true],
    ['locked', false],
  ])('a re-added sender at a new index, past a row with no address (%s): replaced', async (_label, unlocked) => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    mockRecords = {
      2: { index: 2, name: 'No address' },
      5: { index: 5, name: 'Alice again', type: 'mnemonic', address: ALICE.address },
    };
    mockSigners[5] = mockSigners[0];
    mockUnlocked = unlocked;
    const { approvalsState } = require('./../approvals/wallet-approvals');
    approvalsState.prompts.length = 0;
    const fees = { gasPrice: '1100000000' };
    const minted = await running.confirm('intent-replace', null, replaceBindingOf(intent, fees));
    expect(minted.success).toBe(true);
    expect(approvalsState.prompts.at(-1).view.account).toMatchObject({ index: 5, address: ALICE.address });
    await expect(running.replace(intent.intentId, fees, { confirmation: minted.token })).resolves.toMatchObject({ success: true });
    const replacement = broadcasts().at(-1);
    expect({ from: replacement.from, nonce: replacement.nonce }).toEqual({ from: ALICE.address, nonce: 7 });
  });

  // Codex's sixth look at #1566: the same address at 0 and 1, the payment
  // recorded at 1. The core prefers the recorded index, so the token, the
  // panel's label (the account the replacement signs with) and the signer
  // are index 1's. With no index recorded, two accounts may sign for the
  // address: refused, nothing signed.
  test("the same address at two indexes: the payment's recorded index signs", async () => {
    const running = startReplacing();
    mockRecords = {
      0: { index: 0, type: 'mnemonic', address: ALICE.address },
      1: { index: 1, type: 'mnemonic', address: ALICE.address },
    };
    mockSigners[1] = signerFor(ALICE);
    mockActiveIndex = 1;
    const intent = await underpriced(running, LEGACY);
    expect(intent.context.walletIndex).toBe(1);
    mockSigners[0].signTransaction.mockClear();
    mockSigners[1].signTransaction.mockClear();
    const { approvalsState } = require('./../approvals/wallet-approvals');
    approvalsState.prompts.length = 0;
    await expect(replaceConfirmed(running, intent, { gasPrice: '1100000000' })).resolves.toMatchObject({ success: true });
    expect(approvalsState.prompts.at(-1).view.account).toMatchObject({ index: 1 });
    expect(mockSigners[1].signTransaction).toHaveBeenCalled();
    expect(mockSigners[0].signTransaction).not.toHaveBeenCalled();
    const unrecorded = { ...(await running.store.get(intent.intentId)), context: { kind: 'wallet-send' } };
    await expect(require('./intent-ipc').replacementSignerOf(unrecorded)).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: expect.stringMatching(/^More than one account in your wallet has this address/),
    });
  });

  test("the account at the payment's recorded index must be the one that signed it", async () => {
    const running = startReplacing();
    const intent = await underpriced(running, LEGACY);
    // The wallet at index 0 is now another account (a vault restored from
    // another phrase, say). The core derives Bob's key there, so no account
    // signs as the payment's sender any more: nothing is minted or signed.
    mockSigners[0] = signerFor(BOB);
    await expect(
      replaceConfirmed(running, intent, { gasPrice: '1100000000' })
    ).resolves.toMatchObject({
      success: false,
      error: "This payment's account isn't in your wallet: add it again to replace the payment.",
    });
    expect((await running.store.get(intent.intentId)).hashes).toHaveLength(1);
    expect(broadcasts()).toHaveLength(1);
  });

  test('a settled payment is not replaced', async () => {
    const running = startReplacing();
    const { token } = await running.confirm('wallet-send', null, {
      chainId: 100,
      to: BOB.address,
      value: '1000',
      gasLimit: '21000',
      gasPrice: '1000000000',
      data: undefined,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
    });
    const sent = await running.walletSend(
      {},
      { chainId: 100, to: BOB.address, value: '1000', gasLimit: '21000', gasPrice: '1000000000' },
      {},
      { confirmation: token }
    );
    const intent = await running.store.get(sent.intentId);
    await running.store.settle({
      intentId: intent.intentId,
      label: 'paid',
      hash: intent.hash,
      block: 9,
    });
    await expect(running.fees(intent.intentId)).resolves.toMatchObject({
      success: false,
      code: 'INTENT_NOT_HELD',
    });
    await expect(
      replaceConfirmed(running, intent, { gasPrice: '2000000000' })
    ).resolves.toMatchObject({
      success: false,
      code: 'INTENT_NOT_HELD',
    });
  });
});

// freedom-browser #1566, option B: the account a held payment's replacement
// signs with, and its token binds, is the identity core's answer for its
// sender, the payment's recorded index preferred (`replacementSignerOf`),
// never main's reading of vault-meta.json. The records Codex raised, each
// as the core reads it.
describe('the account a replacement signs with, as the core answers it (#1566)', () => {
  const PHONE = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
  const MAIN = { index: 0, name: 'Main Wallet', address: ALICE.address };
  const paymentOf = (sender, walletIndex) => ({ sender: sender.toLowerCase(), context: { kind: 'wallet-send', walletIndex } });
  const signerOf = (view) => require('./intent-ipc').replacementSignerOf(view);

  // Codex's fifth look: a phone row and a row with no address at one index,
  // in either order. Two records claim the index, so the phone's payment
  // has no one account to sign it, the vault locked or not.
  test.each([
    ['the phone row first', [{ index: 1, name: 'Phone', type: 'remote', address: PHONE }, { index: 1, name: 'Spare' }]],
    ['the row with no address first', [{ index: 1, name: 'Spare' }, { index: 1, name: 'Phone', type: 'remote', address: PHONE }]],
  ])('a phone row and a row with no address at one index (%s): refused, locked or not', async (_label, rows) => {
    mockFileMeta = { derivedWallets: [MAIN, ...rows] };
    for (const unlocked of [true, false]) {
      mockUnlocked = unlocked;
      await expect(signerOf(paymentOf(PHONE, 1))).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    }
  });

  // Codex's fifth look: an older phone row's address without `0x` is the
  // core's to read: the core finds the phone. One with a bad checksum holds
  // no address, so the payment's account isn't in the wallet. Codex's
  // eighth look: a phone sends its own payments and never gives the raw
  // signature a replacement is, so its replacement is refused.
  test('a phone address kept without 0x is the phone, which replaces nothing; one with a bad checksum holds none', async () => {
    mockFileMeta = { derivedWallets: [MAIN, { index: 1000001, name: 'Phone', type: 'remote', address: PHONE.slice(2).toLowerCase() }] };
    await expect(require('./account-resolve').resolveAddress(PHONE)).resolves.toMatchObject({ index: 1000001, kind: 'phone', address: PHONE });
    await expect(signerOf(paymentOf(PHONE, 1000001))).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: expect.stringMatching(/^This payment's account is a phone/),
    });
    mockFileMeta = { derivedWallets: [MAIN, { index: 1000001, name: 'Phone', type: 'remote', address: '8Ba1f109551bd432803012645ac136ddd64dba72' }] };
    await expect(signerOf(paymentOf(PHONE, 1000001))).resolves.toBeNull();
  });

  // Codex's sixth look: a legacy mnemonic row, before addresses were stored
  // ({ index, name }), at the payment's recorded index. Unlocked, it signs
  // as the key the vault derives there; locked, the core can't tell whether
  // that key is the sender's, so the wallet is unlocked first.
  test('a legacy row with no address at the recorded index: its derived key signs; locked, unlock first', async () => {
    const { derivedAddress } = require('../../../test/helpers/accounts-resolve-core');
    mockFileMeta = { derivedWallets: [MAIN, { index: 2, name: 'Third' }] };
    await expect(signerOf(paymentOf(derivedAddress(2), 2))).resolves.toBe(2);
    mockUnlocked = false;
    await expect(signerOf(paymentOf(derivedAddress(2), 2))).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: 'Unlock your wallet so Freedom can tell which account this is. Nothing was sent.',
    });
  });

  // A Safe has no key: never its replacement's signer.
  test("a Safe's address: no signer", async () => {
    const safe = '0x' + '5e'.repeat(20);
    mockFileMeta = { derivedWallets: [MAIN, { index: 9, name: 'Safe', type: 'safe', address: safe }] };
    await expect(signerOf(paymentOf(safe, 9))).resolves.toBeNull();
  });

  // Accounts the core can't read now, or a file it set aside, are no
  // answer: refused as unreadable, never "not in your wallet". Before the
  // metadata handoff the core's own refusal stands.
  test("accounts the core can't read, or a file it set aside: unreadable; before the handoff, the core's refusal", async () => {
    const unreadable = { code: 'ACCOUNT_UNKNOWN', message: "Freedom couldn't read the wallet's accounts right now, so nothing was sent. Try again." };
    mockCoreFail = 'storage';
    await expect(signerOf(paymentOf(ALICE.address, 0))).rejects.toMatchObject(unreadable);
    mockCoreFail = null;
    mockListUnreadable = true;
    await expect(signerOf(paymentOf(ALICE.address, 0))).rejects.toMatchObject(unreadable);
    mockListUnreadable = false;
    mockCoreFail = 'not_moved';
    await expect(signerOf(paymentOf(ALICE.address, 0))).rejects.toMatchObject({ code: 'not_moved' });
  });
});

describe('the finality tracker settles held payments (7)', () => {
  const PAYMENT = {
    chainId: 100,
    to: BOB.address,
    value: '1000',
    gasLimit: '21000',
    gasPrice: '1000000000',
  };

  function startTracking() {
    const running = start();
    const sent = [];
    const win = {
      isDestroyed: () => false,
      webContents: { send: (channel) => sent.push(channel) },
    };
    require('./intent-ipc').registerIntentIpc({ windows: () => [win] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    return {
      ...running,
      sent,
      list: async () => (await handlers['wallet:intents-list']({})).intents,
      tracker: require('./intent-tracker').getIntentTracker(),
      history: require('../payment-history'),
      send: async () => {
        const { token } = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, {
          ...PAYMENT,
          data: undefined,
          maxFeePerGas: undefined,
          maxPriorityFeePerGas: undefined,
        });
        return running.walletSend({}, PAYMENT, {}, { confirmation: token });
      },
    };
  }

  // The chain as verified reads (a quorum of 2) see it
  // (fake-finality-chain.js): finalized block 100; Alice's nonce 7 before
  // it; `mined` (hash → status), her own transactions, at block `at`;
  // `taken`, another transaction of hers using nonce 7 at block 90.
  function finality({ mined = {}, at = 90, taken = false }) {
    const plain = mockRequest.getMockImplementation();
    const txs = {};
    for (const [hash, status] of Object.entries(mined)) {
      (txs[at] ??= []).push({ hash, nonce: 7, status });
    }
    if (taken) (txs[90] ??= []).push({ hash: `0x${'ee'.repeat(32)}`, nonce: 7, status: 1 });
    const chain = fakeFinalityChain({ sender: ALICE.address.toLowerCase(), startNonce: 7, txs });
    mockRequest.mockImplementation(async (chainId, method, params, options) =>
      options?.includeTrust
        ? chain.request(chainId, method, params, options)
        : plain(chainId, method, params, options)
    );
    return chain;
  }

  test('a mined payment settles paid at finality; its history row and the chrome hear of it', async () => {
    const running = startTracking();
    const sent = await running.send();
    expect(sent).toMatchObject({ success: true, nonce: 7 });
    finality({ mined: { [sent.hash]: 1 } });
    running.sent.length = 0;

    await running.tracker.pass();

    expect(await running.store.get(sent.intentId)).toMatchObject({
      state: 'settled',
      settlement: { label: 'paid', hash: sent.hash, block: 100 },
    });
    // Its bytes are forgotten once settled.
    expect((await running.store.get(sent.intentId)).hashes.every((entry) => entry.raw === null)).toBe(true);
    expect(await running.history.getRecent({})).toEqual([
      expect.objectContaining({
        txHash: sent.hash,
        status: 'confirmed',
        metadata: expect.objectContaining({
          intentId: sent.intentId,
          finality: { label: 'paid', block: 100 },
        }),
      }),
    ]);
    expect(running.sent).toContain('wallet:intents-changed');
    await expect(running.list()).resolves.toEqual([]);
    // Nothing held: the tracker has nothing scheduled.
    expect(running.tracker.nextPassAt()).toBeNull();
  });

  // Codex's review of the bounded listing: the tracker lists summaries,
  // which carry no calldata. A token payment whose history row its send
  // never wrote is recorded from its calldata, read while it is held, never
  // as a native transfer to the token's contract; and it settles through
  // the core's conditional settle with no whole view, one too large for a
  // frame included.
  test.each([
    ['its whole view readable', false],
    ['its whole view too large for a frame', true],
  ])('a token payment with no history row settles and is recorded as the token, recipient and amount (%s)', async (_what, tooLarge) => {
    const running = startTracking();
    const TOKEN = '0x' + 'a1'.repeat(20);
    const RECIPIENT = '0x' + 'b2'.repeat(20);
    const data = '0xa9059cbb' + '00'.repeat(12) + RECIPIENT.slice(2) + (123456789n).toString(16).padStart(64, '0');
    const TRANSFER = { chainId: 100, to: TOKEN, value: '0', data, gasLimit: '60000', gasPrice: '1000000000' };
    // Refused at its broadcast: no history row was written for it.
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('insufficient funds for gas'), { outcome: 'rejected' });
    });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    const { token } = await handlers['wallet:confirm-signing']({}, 'wallet-send', null, {
      ...TRANSFER,
      maxFeePerGas: undefined,
      maxPriorityFeePerGas: undefined,
    });
    const refused = await running.walletSend({}, TRANSFER, {}, { confirmation: token });
    expect(refused).toMatchObject({ success: false, outcome: 'rejected' });
    expect(await running.history.getRecent({})).toEqual([]);
    const sim = require('../core/vault-backend').simulatedIntents;
    if (tooLarge) sim.tooLarge.add(refused.intentId);
    const [held] = await running.store.held();
    finality({ mined: { [held.hash]: 1 } });

    await running.tracker.pass();

    expect(await running.history.getRecent({})).toEqual([
      expect.objectContaining({
        txHash: held.hash,
        status: 'confirmed',
        asset: TOKEN.toLowerCase(),
        toAddress: RECIPIENT,
        amount: '123456789',
      }),
    ]);
    sim.tooLarge.clear();
    expect(await running.store.get(refused.intentId)).toMatchObject({ state: 'settled', settlement: { label: 'paid' } });
  });

  test('a payment included with status 0 settles failed', async () => {
    const running = startTracking();
    const sent = await running.send();
    finality({ mined: { [sent.hash]: 0 } });
    await running.tracker.pass();
    expect((await running.store.get(sent.intentId)).settlement).toMatchObject({ label: 'failed' });
    expect((await running.history.getRecent({}))[0]).toMatchObject({ status: 'failed' });
  });

  test('a refused payment whose nonce another transaction used is taken; the history gets its row', async () => {
    const running = startTracking();
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('insufficient funds for gas'), { outcome: 'rejected' });
    });
    const refused = await running.send();
    expect(refused).toMatchObject({ success: false, outcome: 'rejected' });
    expect(await running.history.getRecent({})).toEqual([]);
    finality({ taken: true });

    await running.tracker.pass();

    expect(await running.store.get(refused.intentId)).toMatchObject({
      state: 'settled',
      settlement: { label: 'taken', hash: null, block: 100 },
    });
    expect(await running.history.getRecent({})).toEqual([
      expect.objectContaining({
        kind: 'wallet-send',
        chainId: 100,
        status: 'taken',
        fromAddress: ALICE.address.toLowerCase(),
        toAddress: BOB.address.toLowerCase(),
        amount: '1000',
        metadata: { intentId: refused.intentId, finality: { label: 'taken', block: 100 } },
      }),
    ]);
  });

  test('on chain but not final yet: no longer waiting, and still held', async () => {
    const running = startTracking();
    // Refused as far as the broadcast could tell, with no history row:
    // only the tracker's reads know it is on chain.
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('nonce too low'), { outcome: 'rejected' });
    });
    const refused = await running.send();
    expect(refused).toMatchObject({ success: false, outcome: 'rejected' });
    finality({ mined: { [refused.intent.hash]: 1 }, at: 101 });
    running.sent.length = 0;
    await running.tracker.pass();
    expect((await running.store.get(refused.intentId)).state).toBe('held');
    expect(await running.list()).toEqual([
      expect.objectContaining({
        intentId: refused.intentId,
        observed: 'included',
        receipt: 'mined',
      }),
    ]);
    expect(running.sent).toContain('wallet:intents-changed');
  });

  test('after a restart, a payment the reads show is not on chain says so, instead of "pending"', async () => {
    const first = startTracking();
    mockBroadcast.mockImplementationOnce(async (_chainId, raw) => ({
      result: keccak256(raw),
      source: 'direct',
      outcome: 'uncertain',
    }));
    const sent = await first.send();
    expect(sent).toMatchObject({ success: true, outcome: 'uncertain' });

    // The app restarts: the records are read back, the outcomes summarized.
    const running = startTracking();
    await running.store.ready;
    expect(await running.list()).toEqual([
      expect.objectContaining({ intentId: sent.intentId, attention: 'pending', observed: null }),
    ]);
    finality({});
    await running.tracker.pass();
    expect(await running.list()).toEqual([
      expect.objectContaining({
        intentId: sent.intentId,
        attention: 'absent',
        observed: 'absent',
        replacement: 'speed-up',
        receipt: null,
      }),
    ]);
  });
});

// freedom-core design 0005, "State history" (#94): a held payment whose
// label couldn't be read for a day is shown as Couldn't confirm, and, once
// a verified read shows its nonce used at a finalized block, may be closed
// by hand. Real store, tracker, confirmations, locks and history; the
// chain is scripted, and so is the clock.
describe("Couldn't confirm, and closing by hand (#94)", () => {
  const DAY = require('./intent-tracker').COULDNT_CONFIRM_AFTER_MS;
  const OTHER = `0x${'ee'.repeat(32)}`;
  const PAYMENT = {
    chainId: 100,
    to: BOB.address,
    value: '1000',
    gasLimit: '21000',
    gasPrice: '1000000000',
  };
  let nowMs;
  let clock;
  beforeEach(() => {
    nowMs = Date.UTC(2026, 9, 23, 12);
    clock = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  });
  afterEach(() => clock.mockRestore());

  function startClosing() {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    const confirm = (kind, payload) => handlers['wallet:confirm-signing']({}, kind, null, payload);
    return {
      ...running,
      handlers,
      confirm,
      list: async () => (await handlers['wallet:intents-list']({})).intents,
      tracker: require('./intent-tracker').getIntentTracker(),
      history: require('../payment-history'),
      reservations: require('./nonce-reservations'),
      close: (intentId, authorization) =>
        handlers['wallet:intent-close']({}, intentId, authorization),
      send: async () => {
        const { token } = await confirm('wallet-send', {
          ...PAYMENT,
          data: undefined,
          maxFeePerGas: undefined,
          maxPriorityFeePerGas: undefined,
        });
        return running.walletSend({}, PAYMENT, {}, { confirmation: token });
      },
    };
  }

  // What the verified reads see: finalized block 3000, 100 below the
  // head, each endpoint serving state 128 blocks deep. Alice's nonce 7 is
  // used at `takenAt` by another transaction of hers (none: unused).
  function chainOf({ takenAt = 1000, countWrap = null, countFails = false } = {}) {
    const plain = mockRequest.getMockImplementation();
    const chain = fakeFinalityChain({
      sender: ALICE.address.toLowerCase(),
      startNonce: 7,
      txs: takenAt === null ? {} : { [takenAt]: [{ hash: OTHER, nonce: 7, status: 1 }] },
      head: 3100,
      finalized: 3000,
      stateWindow: 128,
    });
    if (countWrap) chain.wrap('eth_getTransactionCount', countWrap);
    if (countFails) {
      chain.reshape('eth_getTransactionCount', () => {
        throw new Error('missing trie node');
      });
    }
    mockRequest.mockImplementation(async (chainId, method, params, options) =>
      options?.includeTrust
        ? chain.request(chainId, method, params, options)
        : plain(chainId, method, params, options)
    );
    return chain;
  }

  const closeBindingOf = (payment, hashes = payment.couldntConfirm.hashes.map((h) => h.hash)) => ({
    intentId: payment.intentId,
    chainId: payment.chainId,
    sender: payment.sender,
    nonce: payment.nonce,
    hashes,
  });

  async function closeConfirmed(running, payment, hashes) {
    const { token } = await running.confirm('intent-close', closeBindingOf(payment, hashes));
    return running.close(payment.intentId, { confirmation: token });
  }

  // A day of passes that couldn't read its label.
  async function aDayLater(running) {
    await running.tracker.pass();
    nowMs += DAY;
    await running.tracker.pass();
  }

  test('after a day, shown with its nonce, its hashes and an explorer link each; closed by hand, it is retired durably and its history says it is unconfirmed', async () => {
    const running = startClosing();
    // Uncertain: a payment that may be stuck is offered a speed-up, until
    // its place in the queue is seen used.
    mockBroadcast.mockImplementationOnce(async (_chainId, raw) => ({
      result: keccak256(raw),
      source: 'direct',
      outcome: 'uncertain',
    }));
    const sent = await running.send();
    expect(sent).toMatchObject({ success: true, nonce: 7 });
    expect((await running.list())[0]).toMatchObject({ replacement: 'speed-up' });
    const chain = chainOf();

    // A receipt someone saw (its history row says confirmed): not waiting,
    // as long as it isn't shown as Couldn't confirm.
    const [row] = await running.history.getRecent({});
    await running.history.update(row.id, { status: 'confirmed' });
    const { waitingIntents } = require('./intent-ipc');
    await running.tracker.pass();
    expect(await running.list()).toEqual([
      expect.objectContaining({
        intentId: sent.intentId,
        couldntConfirm: null,
        receipt: 'confirmed',
      }),
    ]);
    await expect(waitingIntents()).resolves.toEqual([]);
    nowMs += DAY - 1;
    await running.tracker.pass();
    expect((await running.list())[0].couldntConfirm).toBeNull();
    nowMs += 1;
    await running.tracker.pass();
    const [payment] = await running.list();
    expect(payment).toMatchObject({
      intentId: sent.intentId,
      nonce: 7,
      receipt: null,
      replacement: null,
      couldntConfirm: {
        closable: true,
        hashes: [{ hash: sent.hash, explorerUrl: `https://explorer.test/100/${sent.hash}` }],
      },
    });

    // Nothing verified that receipt: it waits on the user again, so D12's
    // pause applies to its site while it is listed.
    await expect(waitingIntents()).resolves.toEqual([
      expect.objectContaining({ intentId: sent.intentId }),
    ]);

    const closed = await closeConfirmed(running, payment);
    expect(closed).toMatchObject({ success: true, intentId: sent.intentId });
    expect(closed.intent).toMatchObject({ state: 'retired' });
    expect(await running.store.get(sent.intentId)).toMatchObject({
      state: 'retired',
      raw: null,
      retirement: { block: 3000 },
      hashes: [expect.objectContaining({ hash: sent.hash, raw: null })],
    });
    expect(await running.history.getRecent({})).toEqual([
      expect.objectContaining({
        txHash: sent.hash,
        status: 'unconfirmed',
        metadata: expect.objectContaining({
          intentId: sent.intentId,
          finality: { label: 'closed', block: 3000 },
        }),
      }),
    ]);
    await expect(running.list()).resolves.toEqual([]);
    expect(chain.reads().length).toBeGreaterThan(0);

    // After a restart it stays closed, with its hashes, and can't be sent.
    const later = startClosing();
    await later.store.ready;
    expect(await later.store.get(sent.intentId)).toMatchObject({
      state: 'retired',
      hashes: [expect.objectContaining({ hash: sent.hash })],
    });
    const { token } = await later.confirm('intent-resend', {
      intentId: sent.intentId,
      chainId: 100,
      sender: ALICE.address.toLowerCase(),
      nonce: 7,
      hash: sent.hash,
    });
    await expect(
      later.handlers['wallet:intent-resend']({}, sent.intentId, { confirmation: token })
    ).resolves.toMatchObject({ success: false, code: 'INTENT_NOT_HELD' });
  });

  test('an unmined payment (its nonce N or below at F) is never shown, is offered sending again and a replacement, and closing is refused', async () => {
    const running = startClosing();
    mockBroadcast.mockImplementationOnce(async (_chainId, raw) => ({
      result: keccak256(raw),
      source: 'direct',
      outcome: 'uncertain',
    }));
    const sent = await running.send();
    const chain = chainOf({ takenAt: null });
    chain.reshape('eth_getTransactionReceipt', () => {
      throw new Error('timeout');
    });
    await aDayLater(running);
    const [payment] = await running.list();
    expect(payment).toMatchObject({
      intentId: sent.intentId,
      couldntConfirm: null,
      attention: 'uncertain',
      replacement: 'speed-up',
    });
    await expect(closeConfirmed(running, payment, [sent.hash])).resolves.toMatchObject({
      success: false,
      code: 'INTENT_CLOSE_REFUSED',
    });
    expect((await running.store.get(sent.intentId)).state).toBe('held');
  });

  test("not closable when the nonce at F came from Direct or a quorum of one, or couldn't be read", async () => {
    const unverified = [
      { countFails: true },
      {
        countWrap: (result) => ({
          result,
          source: 'direct',
          verified: false,
          trust: { level: 'unverified', method: 'direct', quorum: { k: 3, m: 2, achieved: false } },
        }),
      },
      {
        countWrap: (result) => ({
          result,
          source: 'quorum',
          verified: false,
          trust: { level: 'unverified', method: 'quorum', quorum: { k: 1, m: 1, achieved: true } },
        }),
      },
    ];
    for (const options of unverified) {
      // Each in a profile of its own.
      fs.rmSync(mockUserData, { recursive: true, force: true });
      mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-ipc-'));
      const running = startClosing();
      const sent = await running.send();
      chainOf(options);
      await aDayLater(running);
      const [payment] = await running.list();
      expect(payment.intentId).toBe(sent.intentId);
      expect(payment.couldntConfirm).toMatchObject({ closable: false });
      await expect(closeConfirmed(running, payment)).resolves.toMatchObject({
        success: false,
        code: 'INTENT_CLOSE_REFUSED',
        intent: expect.objectContaining({ intentId: sent.intentId, state: 'held' }),
      });
      expect((await running.store.get(sent.intentId)).state).toBe('held');
    }
  });

  test("it takes the account's lock, and a replacement committed meanwhile closes nothing", async () => {
    const running = startClosing();
    const sent = await running.send();
    chainOf();
    await aDayLater(running);
    const [payment] = await running.list();
    expect(payment.couldntConfirm.closable).toBe(true);
    const { token } = await running.confirm('intent-close', closeBindingOf(payment));

    // A replacement holds the account's lock, and commits under it while
    // the close waits for the lock.
    let closing;
    await running.reservations.withAccountLock(
      { chainId: 100, sender: ALICE.address },
      async () => {
        closing = running.close(payment.intentId, { confirmation: token });
        await new Promise((resolve) => setImmediate(resolve));
        expect((await running.store.get(sent.intentId)).state).toBe('held');
        const raw = await ALICE.signTransaction({
          type: 0,
          chainId: 100,
          nonce: 7,
          to: BOB.address,
          value: 1000n,
          gasLimit: 21000n,
          gasPrice: 2_000_000_000n,
        });
        await running.store.commit({
          intentId: sent.intentId,
          chainId: 100,
          sender: ALICE.address,
          nonce: 7,
          hash: keccak256(raw),
          raw,
          via: 'replacement',
        });
      }
    );
    await expect(closing).resolves.toMatchObject({
      success: false,
      code: 'INTENT_CHANGED',
      intent: expect.objectContaining({ state: 'held' }),
    });
    expect(await running.store.get(sent.intentId)).toMatchObject({ state: 'held' });
    expect((await running.store.get(sent.intentId)).hashes).toHaveLength(2);

    // A confirmation of the revision before the replacement is refused.
    await expect(closeConfirmed(running, payment)).resolves.toMatchObject({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    // One of what main has now closes it.
    const [now] = await running.list();
    await expect(closeConfirmed(running, now)).resolves.toMatchObject({ success: true });
    expect((await running.store.get(sent.intentId)).state).toBe('retired');
  });

  // Codex's review of #1637: the list reads a contract call's summary,
  // then its calldata and its hashes. A replacement committed between the
  // summary and those reads isn't mixed into the row: it is the summary's
  // revision whole (its hash, its fees, and as Couldn't confirm the hashes
  // up to its own), and the next list shows the replacement.
  test("a replacement committed between a contract call's summary and its detail reads: listed as the summary's revision, the replacement the next time", async () => {
    const running = startClosing();
    const CALL = { chainId: 100, to: CONTRACT, value: '0', data: '0xabcdef12', gasLimit: '60000', gasPrice: '1000000000' };
    const { token } = await running.confirm('wallet-send', { ...CALL, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined });
    const sent = await running.walletSend({}, CALL, {}, { confirmation: token });
    expect(sent).toMatchObject({ success: true, nonce: 7 });
    chainOf();
    await aDayLater(running);
    const raw = await ALICE.signTransaction({
      type: 0,
      chainId: 100,
      nonce: 7,
      to: CONTRACT,
      value: 0n,
      data: CALL.data,
      gasLimit: 60000n,
      gasPrice: 2_000_000_000n,
    });
    const replacement = keccak256(raw);
    const sim = require('../core/vault-backend').simulatedIntents;
    // Two pages of calldata: the replacement commits before the first.
    sim.fieldsPage = 2;
    const fields = sim.intents.fields;
    let committed = false;
    sim.intents.fields = async (params) => {
      if (!committed) {
        committed = true;
        await running.store.commit({
          intentId: sent.intentId,
          chainId: 100,
          sender: ALICE.address,
          nonce: 7,
          hash: replacement,
          raw,
          via: 'replacement',
        });
      }
      return fields(params);
    };
    let listed;
    try {
      listed = await running.list();
    } finally {
      sim.intents.fields = fields;
    }
    expect(committed).toBe(true);
    expect(listed).toEqual([
      expect.objectContaining({
        intentId: sent.intentId,
        hash: sent.hash,
        fields: expect.objectContaining({ to: CONTRACT, data: CALL.data, gasPrice: '1000000000' }),
        couldntConfirm: expect.objectContaining({
          hashes: [{ hash: sent.hash, explorerUrl: `https://explorer.test/100/${sent.hash}` }],
        }),
      }),
    ]);

    const [now] = await running.list();
    expect(now).toMatchObject({
      intentId: sent.intentId,
      hash: replacement,
      fields: { data: CALL.data, gasPrice: '2000000000' },
    });
    expect(now.couldntConfirm.hashes.map(({ hash }) => hash)).toEqual([sent.hash, replacement]);
  });

  // A history whose part up to the summary's `hashCount` doesn't end at the
  // summary's hash is not the summary's: the intent isn't listed with it,
  // and the next list reads it again.
  test("hashes that don't end at the summary's hash aren't listed with it", async () => {
    const running = startClosing();
    const sent = await running.send();
    chainOf();
    await aDayLater(running);
    const sim = require('../core/vault-backend').simulatedIntents;
    const hashes = sim.intents.hashes;
    sim.intents.hashes = async (params) => {
      const page = await hashes(params);
      return { ...page, hashes: page.hashes.map((entry) => ({ ...entry, hash: OTHER })) };
    };
    try {
      expect(await running.list()).toEqual([]);
    } finally {
      sim.intents.hashes = hashes;
    }
    expect(await running.list()).toEqual([
      expect.objectContaining({
        intentId: sent.intentId,
        couldntConfirm: expect.objectContaining({ hashes: [expect.objectContaining({ hash: sent.hash })] }),
      }),
    ]);
  });

  test('closing needs a confirmation of this payment', async () => {
    const running = startClosing();
    const sent = await running.send();
    chainOf();
    await aDayLater(running);
    const [payment] = await running.list();
    await expect(running.close(payment.intentId, {})).resolves.toMatchObject({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    // A confirmation of a resend is not one of a close.
    const { token } = await running.confirm('intent-resend', {
      intentId: sent.intentId,
      chainId: 100,
      sender: payment.sender,
      nonce: 7,
      hash: sent.hash,
    });
    await expect(running.close(payment.intentId, { confirmation: token })).resolves.toMatchObject({
      success: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    expect((await running.store.get(sent.intentId)).state).toBe('held');
  });
});

// Review of #1245, round 3, and Codex rounds 4 and 5 on #1563: a held Safe
// execution sent again or replaced takes its Safe's step through the
// broadcast, as the execution does, so its Safe's deletion can't run
// alongside it: nothing is sent while the Safe is being deleted (by its
// address, its record's removal included) or while the wallet list can't
// be read; once the Safe is removed, it goes again with no step.
describe("a held Safe execution, sent again or replaced, and its Safe's deletion", () => {
  const SAFE_INDEX = 9;
  const SAFE = '0x' + '5e'.repeat(20);
  const safeTxHash = '0x' + '5d'.repeat(32);
  const intentKey = `safe-exec:100:${safeTxHash}`;

  function startHeld() {
    const running = start();
    require('./intent-ipc').registerIntentIpc({ windows: () => [] });
    const handlers = Object.fromEntries(require('electron').ipcMain.handle.mock.calls);
    return {
      ...running,
      // The instance main's modules share since start() reset them.
      safeApprovals: require('./safe/safe-approvals'),
      confirm: (kind, index, payload) => handlers['wallet:confirm-signing']({}, kind, index, payload),
      resend: (...args) => handlers['wallet:intent-resend']({}, ...args),
      replace: (...args) => handlers['wallet:intent-replace']({}, ...args),
    };
  }

  // Alice executed the Safe's SafeTx; the node refused it over its fee, so
  // the execution is held at its nonce.
  async function heldExecution(running) {
    mockSafeRecord = { index: SAFE_INDEX, address: SAFE, type: 'safe' };
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('transaction underpriced'), { outcome: 'rejected' });
    });
    const params = { chainId: 100, to: SAFE, value: '0', data: '0x6a761202', gasLimit: '21000', gasPrice: '1000000000' };
    await expect(
      require('./tx-recorder').signAndRecord(params, mockSigners[0], { kind: 'safe-send' }, { intentKey, walletIndex: 0 })
    ).rejects.toMatchObject({ outcome: 'rejected' });
    const held = await running.store.byKey(intentKey);
    expect(held).toMatchObject({ state: 'held', context: { walletIndex: 0 } });
    return held;
  }

  const resendBindingOf = (view) => ({
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    hash: view.hash,
  });
  const FEES = { gasPrice: '1100000000' };
  const replaceBindingOf = (view) => ({
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    to: view.fields.to,
    value: view.fields.value,
    data: view.fields.data,
    gasLimit: view.fields.gasLimit,
    ...FEES,
  });

  // Codex round 6 on #1563: listed, then replaced in another window from 1
  // to 1.1 gwei before "Send again" on the first copy: one prompt, with the
  // current transaction, its fee and its Safe, and the resend sends the
  // replacement. An unrelated hash asks nothing.
  test('replaced in another window before Send again: one prompt with the current one; another hash, none', async () => {
    const running = startHeld();
    const listed = await heldExecution(running);
    const minted = await running.confirm('intent-replace', null, replaceBindingOf(listed));
    await expect(running.replace(listed.intentId, FEES, { confirmation: minted.token })).resolves.toMatchObject({ success: true });
    const current = await running.store.get(listed.intentId);
    expect(current.hash.toLowerCase()).not.toBe(listed.hash.toLowerCase());
    const { approvalsState } = require('./../approvals/wallet-approvals');
    approvalsState.prompts.length = 0;

    const asked = await running.confirm('intent-resend', null, resendBindingOf(listed));
    expect(asked.success).toBe(true);
    expect(approvalsState.prompts).toHaveLength(1);
    expect(approvalsState.prompts[0].view).toMatchObject({
      hash: current.hash,
      fee: expect.objectContaining({ gasPrice: '1100000000' }),
      safe: expect.stringMatching(new RegExp(`^${SAFE}$`, 'i')),
    });
    await expect(running.resend(listed.intentId, { confirmation: asked.token })).resolves.toMatchObject({
      success: true,
      hash: current.hash,
    });

    approvalsState.prompts.length = 0;
    const stranger = await running.confirm('intent-resend', null, { ...resendBindingOf(listed), hash: `0x${'11'.repeat(32)}` });
    expect(stranger.success).toBe(false);
    expect(approvalsState.prompts).toEqual([]);
  });

  // Codex round 6 on #1563: a Safe execution as production records it, no
  // wallet index: the list offers its replacement by the executor's address
  // (`signerIndexOf`), and the replacement goes. A torn wallet list says it
  // can't read the accounts, for both lookups, never "add it again".
  test('an execution with no recorded index: offered a replacement and replaced; a torn list refuses as unreadable', async () => {
    const running = startHeld();
    mockSafeRecord = { index: SAFE_INDEX, address: SAFE, type: 'safe' };
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('transaction underpriced'), { outcome: 'rejected' });
    });
    const params = { chainId: 100, to: SAFE, value: '0', data: '0x6a761202', gasLimit: '21000', gasPrice: '1000000000' };
    await expect(
      require('./tx-recorder').signAndRecord(params, mockSigners[0], { kind: 'safe-send' }, { intentKey })
    ).rejects.toMatchObject({ outcome: 'rejected' });
    const held = await running.store.byKey(intentKey);
    expect(held.context.walletIndex ?? null).toBeNull();
    const listed = (await require('./intent-ipc').waitingIntents()).find((intent) => intent.intentId === held.intentId);
    expect(listed.replacement).toBe('replace');

    mockListUnreadable = true;
    const blocked = await running.confirm('intent-replace', null, replaceBindingOf(held));
    await expect(running.replace(held.intentId, FEES, { confirmation: blocked.token })).resolves.toMatchObject({
      success: false,
      code: 'ACCOUNT_UNKNOWN',
    });
    mockListUnreadable = false;

    const minted = await running.confirm('intent-replace', null, replaceBindingOf(held));
    expect(minted.success).toBe(true);
    await expect(running.replace(held.intentId, FEES, { confirmation: minted.token })).resolves.toMatchObject({ success: true });
  });

  // Codex round 8 on #1563: the core sets a torn vault-meta.json aside as it
  // answers (`metadata: 'set_aside'`, freedom-browser #1566, option B), so
  // it can't say whose the payment is: both confirmations refuse with the
  // unreadable message, nothing asked, nothing sent.
  test('the core sets torn metadata aside as it answers: Send again and Raise the fee refuse, nothing asked', async () => {
    const running = startHeld();
    const view = await heldExecution(running);
    const broadcasts = mockBroadcast.mock.calls.length;
    const { approvalsState } = require('./../approvals/wallet-approvals');
    approvalsState.prompts.length = 0;
    mockListUnreadable = true;
    for (const [kind, payload] of [
      ['intent-resend', resendBindingOf(view)],
      ['intent-replace', replaceBindingOf(view)],
    ]) {
      await expect(running.confirm(kind, null, payload)).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining("Freedom couldn't read the wallet's accounts right now"),
      });
    }
    expect(approvalsState.prompts).toEqual([]);
    expect(mockBroadcast).toHaveBeenCalledTimes(broadcasts);
  });

  // Codex on #1564: Bob's row shares index 1 with Alice's. His payment is
  // labelled his (by address), but index 1 signs as Alice: no replacement is
  // offered for it on main's plain list. Whether one is signed is the core's
  // answer (Codex's fifth look at #1566, option B): two records claim index
  // 1, so neither payment's replacement has one account to sign with.
  test("a sender whose index another row holds: no replacement offered, and the core signs none", async () => {
    const { replacementOffer, replacementSignerOf } = require('./intent-ipc');
    mockRecords = { 1: { index: 1, type: 'mnemonic', address: ALICE.address } };
    mockAddressRows = [{ index: 1, type: 'mnemonic', address: BOB.address }];
    // The vault's key at 1 is Alice's.
    mockSigners[1] = signerFor(ALICE);
    const view = {
      sender: BOB.address.toLowerCase(),
      context: { kind: 'wallet-send' },
      handoffs: [{ outcome: { outcome: 'rejected', reasonClass: 'transaction underpriced' } }],
    };
    // Neither payment is offered one (Codex's eighth look: the offer is the
    // replacement's own answer).
    const alices = { ...view, sender: ALICE.address.toLowerCase() };
    for (const payment of [view, alices, { ...alices, context: { kind: 'wallet-send', walletIndex: 1 } }]) {
      await expect(replacementOffer(payment, 'refused')).resolves.toBeNull();
    }
    for (const payment of [view, alices, { ...alices, context: { kind: 'wallet-send', walletIndex: 1 } }]) {
      await expect(replacementSignerOf(payment)).rejects.toMatchObject({
        code: 'ACCOUNT_UNKNOWN',
        message: expect.stringMatching(/^(Two accounts in your wallet have this account's number|More than one account in your wallet has this address)/),
      });
    }
  });

  // Each action, confirmed by the user as it is asked.
  // The token the last action presented, to check it was burnt.
  let lastToken = null;
  const ACTIONS = {
    resend: async (running, view) => {
      const { token } = await running.confirm('intent-resend', null, resendBindingOf(view));
      lastToken = token;
      return running.resend(view.intentId, { confirmation: token });
    },
    replace: async (running, view) => {
      const minted = await running.confirm('intent-replace', null, replaceBindingOf(view));
      expect(minted.success).toBe(true);
      lastToken = minted.token;
      return running.replace(view.intentId, FEES, { confirmation: minted.token });
    },
  };
  // Whether the core was told to burn `token` (`approval.discard`).
  const discarded = (token) =>
    mockApprovals.calls.some((call) => call.method === 'approval.discard' && call.params.token === token);

  const waitForBroadcasts = async (count) => {
    for (let i = 0; i < 400 && mockBroadcast.mock.calls.length < count; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  describe.each(Object.keys(ACTIONS))('%s', (action) => {
    // Codex round 4 on #1563: once its Safe is removed, nothing of the Safe
    // runs to exclude, and its execution, whose bytes the journal holds,
    // still goes again: the removal doesn't strand it.
    // Codex rounds 6 and 7 on #1563: minted while the list read, then the
    // list torn and set aside by the core (the ordinary lookups find
    // nothing): refused as unreadable, never "add it again", nothing sent.
    // Then the core's answer for the Safe alone failing (`accounts.resolve
    // {}`), its answer for the signer's address still coming: refused the
    // same way.
    test("a list main can't read, or a deletion under way with the record already gone: refused, nothing sent", async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;
      const mint = async () =>
        action === 'resend'
          ? running.confirm('intent-resend', null, resendBindingOf(view))
          : running.confirm('intent-replace', null, replaceBindingOf(view));
      const act = (token) =>
        action === 'resend'
          ? running.resend(view.intentId, { confirmation: token })
          : running.replace(view.intentId, FEES, { confirmation: token });
      // No file beside the vault (Codex's eighth look at #1566) is no
      // answer either: never taken as the Safe removed.
      for (const fail of [() => (mockListUnreadable = true), () => (mockSafeLookupFails = true), () => (mockNoFile = true)]) {
        const minted = await mint();
        expect(minted.success).toBe(true);
        fail();
        await expect(act(minted.token)).resolves.toMatchObject({
          success: false,
          code: 'ACCOUNT_UNKNOWN',
          error: expect.stringContaining("Freedom couldn't read the wallet's accounts right now"),
        });
        mockListUnreadable = false;
        mockSafeLookupFails = false;
        mockNoFile = false;
      }
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      // Set aside by the core while the prompt is up: the approved token
      // sends nothing. A replacement's token, which signs as the account, is
      // not even minted: the panel asks the core again right before it is
      // (Codex's eighth look at #1566).
      const { approvalsState } = require('./../approvals/wallet-approvals');
      approvalsState.decide = async () => {
        mockListUnreadable = true;
        return null;
      };
      const during = await mint();
      approvalsState.decide = null;
      if (action === 'replace') {
        expect(during).toMatchObject({ success: false, error: expect.stringContaining("Freedom couldn't read the wallet's accounts right now") });
      } else {
        expect(during.success).toBe(true);
        await expect(act(during.token)).resolves.toMatchObject({
          success: false,
          error: expect.stringContaining("Freedom couldn't read the wallet's accounts right now"),
        });
      }
      mockListUnreadable = false;
      // Unavailable before the prompt: nothing is asked at all.
      approvalsState.prompts.length = 0;
      mockListUnreadable = true;
      expect((await mint()).success).toBe(false);
      expect(approvalsState.prompts).toEqual([]);
      mockListUnreadable = false;
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      // The deletion holds the Safe's address: its record gone first, the
      // exclusion still there.
      const deletion = running.safeApprovals.beginDeletion(SAFE_INDEX, SAFE);
      mockSafeRecord = null;
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({ success: false, code: 'SAFE_BUSY' });
      deletion.release();
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
    });

    test('while its Safe is being deleted: refused (SAFE_BUSY), and once removed it goes again with no step', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;

      // The deletion's exclusion first (deleteDerivedWallet takes it before
      // it ends the Safe's approvals and removes its record).
      const deletion = running.safeApprovals.beginDeletion(SAFE_INDEX);
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({
        success: false,
        code: 'SAFE_BUSY',
        intent: { intentId: view.intentId, state: 'held' },
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      // Its token is burnt, nothing of it left outstanding.
      expect(discarded(lastToken)).toBe(true);
      expect((await running.store.get(view.intentId)).hashes).toEqual(view.hashes);
      // The record goes, then the exclusion: it goes again.
      mockSafeRecord = null;
      deletion.release();
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({ success: true });
      expect(mockBroadcast.mock.calls.length).toBeGreaterThan(before);
      // Nothing of it holds the Safe's step.
      expect(running.safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
    });

    test('under way: its Safe can\'t be deleted until its broadcast has ended', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;
      let answer;
      mockBroadcast.mockImplementationOnce(
        (_chainId, raw) =>
          new Promise((resolve) => {
            answer = () => resolve({ result: keccak256(raw), source: 'direct' });
          })
      );
      const acting = ACTIONS[action](running, view);
      await waitForBroadcasts(before + 1);
      expect(mockBroadcast).toHaveBeenCalledTimes(before + 1);

      // The deletion is refused while the bytes are being handed off.
      expect(() => running.safeApprovals.beginDeletion(SAFE_INDEX)).toThrow(
        expect.objectContaining({ code: 'SAFE_BUSY' })
      );
      answer();
      await expect(acting).resolves.toMatchObject({ success: true, outcome: 'sent' });
      // Then the step is the Safe's again, and its deletion may begin.
      expect(running.safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
      expect(() => running.safeApprovals.beginDeletion(SAFE_INDEX).release()).not.toThrow();
    });

    test('a step of the Safe already running (an execution, a ceremony): refused, nothing sent', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;
      running.safeApprovals.beginStep(SAFE_INDEX);
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({ success: false, code: 'SAFE_BUSY' });
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      expect(discarded(lastToken)).toBe(true);
      running.safeApprovals.endStep(SAFE_INDEX);
    });

    // Codex's review of #1566 after the 0.48.0 merge (A1): another window's
    // step of the Safe begins while the accounts are read: refused
    // (SAFE_BUSY), nothing sent, its token burnt, and the other step's hold
    // left as it was.
    test('a step of the Safe begun while the accounts are read: refused, nothing sent, its token burnt', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;
      mockBeforeResolveAll = () => running.safeApprovals.beginStep(SAFE_INDEX);
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({ success: false, code: 'SAFE_BUSY' });
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      expect(discarded(lastToken)).toBe(true);
      expect(running.safeApprovals.stepRunning(SAFE_INDEX)).toBe(true);
      running.safeApprovals.endStep(SAFE_INDEX);
    });

    // freedom-browser #1566, option B: the Safe is found as the core reads
    // the records (`takeSafeStep`). A Safe at an index another record also
    // names is no one Safe: refused, nothing sent, no step left taken.
    test('its Safe at an index another record names: refused, nothing sent', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      const before = mockBroadcast.mock.calls.length;
      mockAddressRows = [{ index: SAFE_INDEX, type: 'mnemonic', address: '0x' + '9a'.repeat(20) }];
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({
        success: false,
        code: 'ACCOUNT_UNKNOWN',
        error: "Two accounts in your wallet have this Safe's number, so nothing was sent.",
        intent: { intentId: view.intentId, state: 'held' },
      });
      expect(mockBroadcast).toHaveBeenCalledTimes(before);
      expect(running.safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
    });

    test('a refused broadcast gives the step back', async () => {
      const running = startHeld();
      const view = await heldExecution(running);
      mockBroadcast.mockImplementationOnce(async () => {
        throw Object.assign(new Error('nonce too low'), { outcome: 'rejected' });
      });
      await expect(ACTIONS[action](running, view)).resolves.toMatchObject({ success: false });
      expect(running.safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
      expect(() => running.safeApprovals.beginDeletion(SAFE_INDEX).release()).not.toThrow();
    });
  });

  test("another account's intent takes no Safe's step", async () => {
    const running = startHeld();
    await heldExecution(running);
    // A wallet payment to the Safe's address is not its execution.
    mockBroadcast.mockImplementationOnce(async () => {
      throw Object.assign(new Error('transaction underpriced'), { outcome: 'rejected' });
    });
    const tx = { chainId: 100, to: SAFE, value: '1', gasLimit: '21000', gasPrice: '1000000000' };
    const sent = await running.walletSend({}, tx, {}, await authorize(running, 1, tx));
    expect(sent.success).toBe(false);
    const view = await running.store.get(sent.intentId);
    const deletion = running.safeApprovals.beginDeletion(SAFE_INDEX);
    await expect(ACTIONS.resend(running, view)).resolves.toMatchObject({ success: true });
    deletion.release();
  });
});

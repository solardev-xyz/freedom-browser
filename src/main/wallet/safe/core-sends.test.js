/**
 * The wallet's own Safe sends, the core's (core-sends.js,
 * routed from safe-transactions.js; freedom-core design 0016, SAFE-3's PR
 * 4a), against a scripted core that reads each `safe.*` request as
 * cored-v0.32.0 does (test/helpers/fake-safe-core.js), through the real
 * vault backend, CoreClient and signing confirmations:
 * - a send is prepared by the core, approved in the approvals document with
 *   main's view of the core's SafeTx ("Safe transaction #N"), minted in
 *   design 0016's form under `shell` and proposed with its token; the
 *   chrome's call must be the prepared one, and nothing mints the legacy
 *   form, spends a token through `approval.spend` or writes the store;
 * - the board is `safe.pending`'s; owners sign through `safe.sign_owner`
 *   (the sweep, or one vault owner; a Ledger owner's path is
 *   ledger-owners.test.js's);
 *   a discard is `safe.discard`;
 * - the execution (PR 4b) is `safe.execute` naming the board's SafeTx:
 *   the core's prepared send checked, signed by the executor with the
 *   core's `executor-send` token, journaled under `execIntentKey` (the real
 *   transaction service, over a simulated intent journal) and broadcast,
 *   then `safe.executed`; the executor's fee the core's check stops is
 *   shown in the approvals document with the core's verdict and confirmed
 *   by the single-use ask main holds for it, bound to the SafeTx and the
 *   window that asked (`fee_ack`), never minted; a superseded SafeTx is told,
 *   nothing signed; a failed signature or broadcast leaves it for "Try
 *   again", which sends the held execution's bytes again;
 * - the approval records (PR 6, approval-records.js): recorded at the
 *   decision only (the approvals document's), before the mint, and only when ethers' hash of the
 *   prepared fields is the core's `safe_tx_hash` (refused otherwise,
 *   nothing asked or minted); dropped on a failed mint or propose, before
 *   `safe.discard`, on a superseded SafeTx and before `safe.executed`;
 *   nothing written (an fs spy); none after a restart; a crash at each
 *   stage leaves none that binds another SafeTx; a downgraded core;
 * - main's own start of a SafeTx (`reserveSafeSend`, `startSafeSend`) is
 *   gone; a site's SafeTx with no guard of
 *   its request is withdrawn from its site, nothing executed (its sends are
 *   core-site-sends.test.js's, PR 7); and the hello declares `safe3`,
 *   under which every step above runs: the scripted core refuses, as cored
 *   0.32.0 does under it, `approval.issue` of `executor-send` or the legacy
 *   `safe-send`, and `approval.spend` of the legacy `safe-send`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Interface, Transaction, TypedDataEncoder, Wallet, getAddress, keccak256 } = require('ethers');
const { startSafeCore } = require('../../../../test/helpers/fake-safe-core');
const kinds = require('../../../renderer/approvals/approvals-kinds.js');
const core = require('../../../renderer/approvals/approvals-core.js');

jest.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => require('os').tmpdir() },
}));
const mockCore = { client: null };
jest.mock('../../core/core-process', () => ({
  getCoreClient: () => mockCore.client,
  getLedgerRelay: () => null,
}));

const SAFE = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
// The Safe as main expects it to sign (`expect`, freedom-core #702), sent
// with each step the pinned core takes it on.
const SAFE_EXPECT = Object.freeze({ address: SAFE, kind: 'safe' });
const OWNERS = ['0x' + '0a'.repeat(20), '0x' + '0b'.repeat(20), '0x' + '0c'.repeat(20)];
const TO = '0x2222222222222222222222222222222222222222';
const ZERO = '0x0000000000000000000000000000000000000000';
const OTHER_HASH = '0x' + 'ef'.repeat(32);

const mockRecords = {
  0: { index: 0, name: 'Main Wallet', address: OWNERS[0], type: 'mnemonic' },
  1: { index: 1, name: 'Second', address: OWNERS[1], type: 'mnemonic' },
  2: { index: 2, name: 'My Stax', address: OWNERS[2], type: 'ledger', path: "44'/60'/0'/0/0" },
  3: { index: 3, name: 'Phone', address: '0x' + '0d'.repeat(20), type: 'remote' },
  5: { index: 5, name: 'Joint', address: SAFE, type: 'safe', owners: [0, 1, 2], threshold: 2, deployed: { 100: { verified: true } } },
};
jest.mock('../../identity-manager', () => ({
  getWalletRecord: (index) => mockRecords[index] ?? null,
  getDerivedWallets: async () => Object.values(mockRecords),
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// The wallet's accounts, as the identity core answers `accounts.resolve`
// over these records (freedom-browser #1566): the executor that signs, the
// panel's labels and a board's owners. The vault's key at the executor's
// index is the one the scripted core signs with (EXECUTOR, below): the
// vault signer checks its signatures against that address.
jest.mock('../account-resolve', () => {
  const core = require('../../../../test/helpers/accounts-resolve-core');
  const { Wallet } = require('ethers');
  const executor = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80').address;
  return core.accountResolveFor(() => core.metaOf(Object.values(mockRecords)), {
    unlocked: true,
    derive: (index, path) => (index === 0 ? executor : core.derivedAddress(index, path)),
  });
});
// The executor's send goes through the real transaction service: its intent
// journal simulated in a temp dir, and the chain's two calls scripted (the
// executor's pending nonce, and the broadcast).
let mockIntentStore = null;
jest.mock('../intent-store', () => ({
  ...jest.requireActual('../intent-store'),
  getIntentStore: () => mockIntentStore,
}));
const mockChain = { request: jest.fn(), broadcastRawTransaction: jest.fn() };
jest.mock('../../networks/chain-data', () => ({
  request: (...args) => mockChain.request(...args),
  broadcastRawTransaction: (...args) => mockChain.broadcastRawTransaction(...args),
  getFeeQuote: jest.fn(),
  SOURCE_CAPABILITIES: {},
}));
jest.mock('../chains', () => ({
  ...jest.requireActual('../chains'),
  getTxExplorerUrl: (chainId, hash) => `https://explorer.test/${chainId}/tx/${hash}`,
}));
// The payment's record: what main would write, kept; its send the real one.
const mockRecorded = [];
jest.mock('../tx-recorder', () => ({
  ...jest.requireActual('../tx-recorder'),
  signAndRecord: (params, signer, context, options) => {
    mockRecorded.push({ params, context, options });
    return require('../transaction-service').signAndSendTransaction(params, signer, {
      intentKey: options.intentKey,
      context: { kind: context.kind },
    });
  },
}));
// Main's read-only copy of the core's store (the SAFE-3 plan's point 3):
// read again after each step.
jest.mock('./pending-store', () => {
  // Its descriptors, so that `ready` (a getter, which loads) isn't read here.
  const actual = jest.requireActual('./pending-store');
  const mocked = Object.defineProperties({}, Object.getOwnPropertyDescriptors(actual));
  mocked.refreshPending = jest.fn(async () => {});
  return mocked;
});
// Main's own provider pool: a Safe reads no chain outside the core.
jest.mock('../provider-manager', () => {
  const outside = () => {
    throw new Error('a Safe read outside the core');
  };
  return { getProvider: outside, getAllProviders: outside, testProvider: outside, withRetry: outside };
});

const transactions = require('./safe-transactions');
const coreSends = require('./core-sends');
const records = require('./approval-records');
const safeApprovals = require('./safe-approvals');
const pendingStore = require('./pending-store');
const phoneOwners = require('./phone-owners');
const signing = require('../signing-confirmation');
const { _internal } = require('../../core/vault-backend');
const { createWalletApprovals } = require('../../approvals/wallet-approvals');

const SAFE_TX = Object.freeze({
  to: TO,
  value: '1000',
  data: '0x',
  operation: 0,
  baseGas: '0',
  gasPrice: '0',
  gasToken: ZERO,
  refundReceiver: ZERO,
  nonce: 7,
  safeTxGas: '0',
});
// A SafeTx's hash as Safe hashes it (EIP-712, the Safe on Gnosis): main
// records an approval only for a SafeTx whose fields hash to the core's
// `safe_tx_hash` (PR 6), so the scripted core answers the real one.
const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
};
const hashOf = (safeTx, safe = SAFE) =>
  TypedDataEncoder.hash({ chainId: 100, verifyingContract: getAddress(safe.toLowerCase()) }, SAFE_TX_TYPES, safeTx);
const SAFE_TX_HASH = hashOf(SAFE_TX);
const DISPLAY = { asset: null, toAddress: TO, amount: '1000', symbol: 'xDAI', decimals: 18, formattedAmount: '0.000000000000001' };
const owner = (index, signed) => ({ index, address: OWNERS[index], type: mockRecords[index].type, signed });
const BOARD = Object.freeze({
  safeIndex: 5,
  chainId: 100,
  safeTxHash: SAFE_TX_HASH,
  threshold: 2,
  collected: 1,
  owners: [owner(0, true), owner(1, false), owner(2, false)],
  executorIndex: 0,
  display: DISPLAY,
  call: { to: TO, value: '1000', data: '0x' },
  createdAt: 1764300000000,
  status: 'awaiting',
});
const REQUEST = { tx: { to: TO, value: '1000', data: '0x' }, chainId: 100 };

// The execution (PR 4b). The executor's key, a well-known test key, signs
// in the scripted core as the vault would.
const EXECUTOR = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const SAFE_SUM = getAddress(SAFE.toLowerCase());
const EXEC_INTERFACE = new Interface([
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
]);
const execData = (call = SAFE_TX, operation = 0) =>
  EXEC_INTERFACE.encodeFunctionData('execTransaction', [
    call.to, call.value, call.data, operation, 0, 0, 0, ZERO, ZERO, '0x' + '11'.repeat(65) + '22'.repeat(65),
  ]);
// The core's prepared send, `sign.transaction`'s form without its nonce.
const SEND_TX = Object.freeze({
  type: 2,
  chain_id: '100',
  gas_limit: '150000',
  to: SAFE_SUM,
  value: '0',
  data: execData(),
  max_fee_per_gas: '2000000000',
  max_priority_fee_per_gas: '1000000000',
});
// The board at its threshold: two of three signatures.
const READY = Object.freeze({ ...BOARD, collected: 2, owners: [owner(0, true), owner(1, true), owner(2, false)] });
// The core's verdict on a fee its check stops: 150000 × 2 gwei, 20× today's.
const VERDICT = Object.freeze({
  maxCost: '300000000000000',
  comparable: true,
  ratio: '20',
  above: true,
  oneEndpoint: false,
  basis: 'header',
  autoApprove: false,
  askAgain: true,
});
const EXEC_KEY = `safe-exec:100:${SAFE_TX_HASH}`;

// The core's `executor-send` tokens outstanding (one per Safe in the core:
// a newer prepared send burns the older), as `sign.transaction` spends them.
const coreTokens = new Set();

/** `safe.execute`'s `{ send }`, its token minted by the core. */
let sends = 0;
function prepared(tx = SEND_TX) {
  coreTokens.clear();
  const token = `exec-${(sends += 1)}`;
  coreTokens.add(token);
  return { send: { kind: 'executor-send', account: 0, tx, token } };
}

/**
 * `sign.transaction` as the core answers it for the executor: its token
 * spent, and the transaction (but its nonce) the one prepared, or
 * `not_authorized` `mismatch` with the token burnt.
 */
function signed(message, tx = SEND_TX) {
  const { tx: given, authorization } = message.params;
  const known = coreTokens.delete(authorization?.token);
  const { nonce, ...rest } = given;
  const expected = { ...tx, to: getAddress(tx.to) };
  const same =
    Object.keys(rest).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => rest[key] === value);
  if (!known || authorization.kind !== 'executor-send' || !same) {
    return { error: { code: 'not_authorized', message: 'the request is not the one confirmed', data: { reason: 'mismatch' } } };
  }
  const unsigned = Transaction.from({
    type: 2,
    chainId: 100,
    nonce: Number(nonce),
    gasLimit: rest.gas_limit,
    to: rest.to,
    value: 0,
    data: rest.data,
    maxFeePerGas: rest.max_fee_per_gas,
    maxPriorityFeePerGas: rest.max_priority_fee_per_gas,
  });
  unsigned.signature = EXECUTOR.signingKey.sign(unsigned.unsignedHash);
  return { raw: unsigned.serialized, hash: keccak256(unsigned.serialized) };
}

/** A core that answers each method as `answers` says (a value or `(message) => value`), else as below. */
function scripted(answers = {}) {
  let minted = 0;
  const defaults = {
    'safe.prepare': { safe_tx: SAFE_TX, safe_tx_hash: SAFE_TX_HASH, view: { primaryType: 'SafeTx' } },
    'approval.issue': () => ({ token: `token-${(minted += 1)}`, expires_in_ms: 120000 }),
    'approval.discard': (message) => {
      coreTokens.delete(message.params.token);
      return {};
    },
    'safe.propose': BOARD,
    'safe.pending': { states: [BOARD] },
    'safe.sign_owner': { ...BOARD, collected: 2, owners: [owner(0, true), owner(1, true), owner(2, false)] },
    'safe.discard': {},
    'safe_pending.get': null,
    'safe.execute': () => prepared(),
    'safe.executed': {},
    'keys.addresses': { user_wallets: [{ address: EXECUTOR.address }] },
    'sign.transaction': (message) => signed(message),
    'vault.touch': {},
  };
  return (message) => {
    const answer = Object.hasOwn(answers, message.method) ? answers[message.method] : defaults[message.method];
    if (answer === undefined) return { error: { code: 'unknown_method', message: 'not scripted' } };
    return typeof answer === 'function' ? answer(message) : answer;
  };
}

// A burnt token's `approval.discard` goes unawaited: given time to arrive.
const arrived = () => new Promise((resolve) => setTimeout(resolve, 20));

const refusal = (safe, message = 'refused') => ({ error: { code: 'invalid_argument', message, data: { safe } } });

let made = null;
let fake = null;

async function setup(answers, options = {}) {
  made = await startSafeCore({ log: { info() {}, warn() {}, error() {} }, script: scripted(answers), ...options });
  mockCore.client = made.client;
  fake = made.cores[0];
  return fake;
}

/** The approvals document's panel, approving (or as `decisions` say: each a decision, or a function giving one). */
function panel(decisions = []) {
  const prompts = [];
  const approvals = createWalletApprovals({
    walletPrompt: jest.fn(async (windowId, spec) => {
      prompts.push({ windowId, ...spec });
      const next = decisions.length ? decisions.shift() : { approve: true, choices: {} };
      return typeof next === 'function' ? next(spec) : next;
    }),
    chromeWindowOf: (contents) => (contents?.id === 501 ? 1 : null),
    chainName: () => 'Gnosis Chain',
    nativeSymbol: () => 'xDAI',
    checkFees: jest.fn(async () => null),
    checkAtApproval: jest.fn(async () => ({ askAgain: false })),
  });
  return { approvals, prompts };
}

const CHROME = { id: 501 };
const confirm = (approvals, request = REQUEST) =>
  transactions.confirmSafeSend({ sender: CHROME, safeIndex: 5, request, approvals });
/** Prepared, approved in the window's panel, minted. */
const confirmInPanel = (request = REQUEST) => confirm(panel().approvals, request);
const propose = (token, overrides = {}) =>
  transactions.proposeSafeSend({ safeIndex: 5, tx: REQUEST.tx, chainId: 100, display: DISPLAY, authorization: { confirmation: token }, ...overrides });

/** Every request main sent the core, but the hello's and the store reads. */
const sent = () => fake.requests.map((m) => ({ method: m.method, caller: m.context?.caller, params: m.params }));
const methods = () => fake.methods().filter((m) => m !== 'safe_pending.get');

let intentDir = null;

beforeEach(() => {
  coreSends._reset();
  records._reset();
  signing._reset();
  safeApprovals._reset();
  _internal.reset();
  pendingStore.refreshPending.mockClear();
  coreTokens.clear();
  mockRecorded.length = 0;
  intentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-core-intents-'));
  const { createIntentStore } = jest.requireActual('../intent-store');
  const { simulatedIntents } = require('../../../../test/helpers/simulated-intents-core');
  mockIntentStore = createIntentStore({
    backend: simulatedIntents({ filePath: path.join(intentDir, 'wallet-intents.jsonl') }).intents,
  });
  mockChain.request.mockReset().mockResolvedValue({ result: '0x5', source: 'direct' });
  mockChain.broadcastRawTransaction.mockReset().mockImplementation(async (_chainId, raw) => ({
    result: Transaction.from(raw).hash,
    source: 'direct',
  }));
});

afterEach(async () => {
  await made?.client.stop();
  made = null;
  mockCore.client = null;
  fs.rmSync(intentDir, { recursive: true, force: true });
});

describe("the wallet's own send: prepared, approved, minted, proposed", () => {
  test("the core's SafeTx, approved with main's view of it, its design 0016 token proposed under shell", async () => {
    await setup();
    const { approvals, prompts } = panel();
    const confirmed = await confirm(approvals);
    expect(confirmed).toMatchObject({ approved: true, token: 'token-1' });

    // Prepared first, as main's own, with the call the chrome composed.
    expect(sent()[0]).toEqual({
      method: 'safe.prepare',
      caller: 'shell',
      params: { safe: 5, chain_id: 100, tx: { to: TO, value: '1000', data: '0x' } },
    });
    // The panel shows the core's SafeTx: its call and its nonce.
    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt.kind).toBe('wallet.safe_send');
    expect(prompt.view).toEqual({
      account: { index: 5, name: 'Joint', address: SAFE, type: 'safe' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI', decimals: 18 },
      tx: { to: TO, value: '1000', data: '0x' },
      transfer: null,
      safeTx: { nonce: 7 },
    });
    const message = { handle: 'c'.repeat(64), revision: 1, guest: null, kind: prompt.kind, site: { key: 'freedom:wallet', label: 'Your wallet' }, view: prompt.view };
    expect(kinds.checkMessage(message).valid).toBe(true);
    // Minted in design 0016's form (D6), under shell, on the approval.
    expect(sent()[1]).toEqual({
      method: 'approval.issue',
      caller: 'shell',
      params: {
        kind: 'safe-send',
        account: 5,
        payload: {
          safe: SAFE.toLowerCase(),
          chain_id: '100',
          safe_tx: { ...SAFE_TX, to: TO.toLowerCase() },
          safe_tx_hash: SAFE_TX_HASH,
        },
      },
    });

    const state = await propose(confirmed.token);
    expect(state).toEqual(BOARD);
    expect(sent()[2]).toEqual({
      method: 'safe.propose',
      caller: 'shell',
      params: { safe: 5, safe_tx_hash: SAFE_TX_HASH, authorization: { token: 'token-1' }, display: DISPLAY, expect: SAFE_EXPECT },
    });
    expect(methods()).toEqual(['safe.prepare', 'approval.issue', 'safe.propose']);
    expect(pendingStore.refreshPending).toHaveBeenCalledWith(5);
    // The board as the core answered it, kept for the document's board.
    expect(coreSends.cachedState(5)).toEqual(BOARD);
    // The reservation is given up: the next send can reserve.
    safeApprovals.reserveSend(5).release();
  });

  test('a rejection mints nothing, and holds no SafeTx', async () => {
    await setup();
    const { approvals } = panel([{ approve: false, choices: {} }]);
    expect(await confirm(approvals)).toEqual({ approved: false, error: 'User rejected the request', code: 'USER_REJECTED' });
    expect(methods()).toEqual(['safe.prepare']);
  });

  // freedom-core #784 (Codex on freedom-browser #1663, B1): the caller's
  // check of the amount's token runs against the SafeTx the core built:
  // once it is built, right before the prompt (and on each token change
  // while it is up: wallet-approvals.test.js), and last in the mint, after
  // the approval is recorded, with no await before `approval.issue`. A
  // change at any of them mints nothing, and the record goes.
  test("the amount's token, checked against the core's SafeTx up to the mint: a change at any step mints nothing", async () => {
    const changed = () => Object.assign(new Error("This token's details changed since it was reviewed, so nothing was approved. Review it again."), { code: 'ASSET_CHANGED' });
    // Changed while the approval is recorded: the mint's own check (the fourth).
    await setup();
    const seen = [];
    const lastStep = jest.fn((payload) => {
      seen.push(payload);
      if (seen.length === 4) throw changed();
    });
    const { approvals, prompts } = panel();
    await expect(transactions.confirmSafeSend({ sender: CHROME, safeIndex: 5, request: REQUEST, approvals, assetCheck: lastStep })).rejects.toMatchObject({
      code: 'ASSET_CHANGED',
    });
    // Each time the core's own SafeTx, the one the token would bind.
    expect(seen).toHaveLength(4);
    for (const payload of seen) {
      expect(payload).toMatchObject({ chainId: 100, safeTx: { to: TO, value: '1000', data: '0x', operation: 0 }, safeTxHash: SAFE_TX_HASH });
    }
    expect(prompts).toHaveLength(1);
    expect(methods()).toEqual(['safe.prepare']);
    expect(records.recordFor(5)).toBeNull();
    await made.client.stop();

    // Changed before the prompt: nothing is shown.
    await setup();
    const early = panel();
    const first = jest.fn(() => {
      throw changed();
    });
    await expect(transactions.confirmSafeSend({ sender: CHROME, safeIndex: 5, request: REQUEST, approvals: early.approvals, assetCheck: first })).rejects.toMatchObject({
      code: 'ASSET_CHANGED',
    });
    expect(early.prompts).toHaveLength(0);
    expect(methods()).toEqual(['safe.prepare']);
  });

  test.each([
    ['unverified', 'SAFE_UNVERIFIED'],
    ['changed', 'SAFE_CHANGED'],
    ['not_deployed', 'SAFE_NOT_DEPLOYED'],
    ['unsupported', 'SAFE_UNSUPPORTED'],
  ])("the core's refusal to prepare (%s) keeps its code: nothing asked or minted", async (safe, code) => {
    await setup({ 'safe.prepare': refusal(safe, "Freedom couldn't verify this Safe") });
    const { approvals, prompts } = panel();
    await expect(confirm(approvals)).rejects.toMatchObject({ code });
    expect(prompts).toHaveLength(0);
    expect(methods()).toEqual(['safe.prepare']);
  });

  test('a SafeTx for another call than the one composed, or not Freedom\'s, is refused: nothing asked or minted', async () => {
    await setup({ 'safe.prepare': { safe_tx: { ...SAFE_TX, value: '2000' }, safe_tx_hash: SAFE_TX_HASH, view: {} } });
    const { approvals, prompts } = panel();
    await expect(confirm(approvals)).rejects.toThrow('another transaction than the one composed');
    await made.client.stop();
    await setup({ 'safe.prepare': { safe_tx: { ...SAFE_TX, operation: 1 }, safe_tx_hash: SAFE_TX_HASH, view: {} } });
    await expect(confirm(approvals)).rejects.toThrow('Invalid operation');
    expect(prompts).toHaveLength(0);
    expect(methods()).toEqual(['safe.prepare']);
  });

  test("the chrome's call is checked before the core is asked", async () => {
    await setup();
    await expect(confirm(null, { tx: { to: 'nope', value: '1' }, chainId: 100 })).rejects.toThrow('Invalid to');
    await expect(confirm(null, { tx: { to: TO, value: '-1' }, chainId: 100 })).rejects.toThrow('Invalid value');
    expect(methods()).toEqual([]);
  });

  describe("a proposal main refuses: the token burnt, nothing proposed", () => {
    test.each([
      ['no token', () => propose(undefined), 'no confirmation token'],
      ['a token main minted no SafeTx for', () => propose('token-unknown'), 'unknown or already used confirmation'],
      ['another Safe', (t) => propose(t, { safeIndex: 6 }), 'unknown or already used confirmation'],
      ['another call', (t) => propose(t, { tx: { ...REQUEST.tx, value: '1001' } }), 'request differs from what was confirmed'],
      ['another chain', (t) => propose(t, { chainId: 1 }), 'request differs from what was confirmed'],
      ['the chrome\'s auto-approve claim', (t) => propose(t, { authorization: { confirmation: t, autoApprove: true } }), "main reads a page's rules itself"],
    ])('%s', async (name, run, reason) => {
      await setup();
      const { token } = await confirmInPanel();
      await expect(run(token)).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED', message: `Signing was not confirmed: ${reason}` });
      expect(methods()).not.toContain('safe.propose');
      if (reason === 'no confirmation token') return;
      await arrived();
      expect(fake.sent('approval.discard').length).toBeGreaterThan(0);
      if (reason === 'unknown or already used confirmation' && name.startsWith('a token')) return;
      // A token is presented once: the same one is refused afterwards.
      await expect(propose(token)).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
      expect(methods()).not.toContain('safe.propose');
    });
  });

  test("the core's refusal to propose keeps its code; PR 6's seam hears the drop; the reservation is given up", async () => {
    await setup({ 'safe.propose': refusal('SAFE_PENDING_EXISTS', 'A transaction is already waiting for signatures') });
    const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped');
    const decided = jest.spyOn(coreSends.approvalRecords, 'decided');
    const { token } = await confirmInPanel();
    expect(decided).toHaveBeenCalledWith(5, { chainId: 100, safeTx: SAFE_TX, safeTxHash: SAFE_TX_HASH });
    await expect(propose(token)).rejects.toMatchObject({ code: 'SAFE_PENDING_EXISTS' });
    expect(dropped).toHaveBeenCalledWith(5, SAFE_TX_HASH, 'propose_failed');
    expect(coreSends.cachedState(5)).toBeNull();
    safeApprovals.reserveSend(5).release();
    dropped.mockRestore();
    decided.mockRestore();
  });

  test("a Safe being deleted: refused before the core is asked, the token burnt", async () => {
    await setup();
    const { token } = await confirmInPanel();
    const deletion = safeApprovals.beginDeletion(5);
    await expect(propose(token)).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    deletion.release();
    await arrived();
    expect(methods()).not.toContain('safe.propose');
    expect(fake.sent('approval.discard').map((m) => m.params)).toEqual([{ token }]);
  });

  // Codex's eighth look at #1566: the core proposes by the first record at
  // each index, signing with the vault owners (unlocked here) and saving
  // the entry. A second record at a vault owner's index, the right one
  // first and the Safe's own index unique, is refused before the approval
  // is asked, and again right before safe.propose: nothing signed or saved.
  describe("an owner's index two records name (safe-accounts.js)", () => {
    const another = { index: 0, name: 'Another', address: '0x' + '0e'.repeat(20), type: 'mnemonic' };
    afterEach(() => {
      delete mockRecords.another;
    });

    test('before the approval: nothing asked, minted or proposed', async () => {
      await setup();
      mockRecords.another = another;
      const { approvals, prompts } = panel();
      await expect(confirm(approvals)).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN', message: expect.stringMatching(/^Two accounts/) });
      expect(prompts).toHaveLength(0);
      expect(methods()).toEqual(['safe.prepare']);
    });

    test("named twice while the approval waited: safe.propose never sent, the token burnt, the record dropped, the reservation given up", async () => {
      await setup();
      const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped');
      const { approvals } = panel([
        () => {
          mockRecords.another = another;
          return { approve: true, choices: {} };
        },
      ]);
      const { token } = await confirm(approvals);
      await expect(propose(token)).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
      await arrived();
      expect(methods()).toEqual(['safe.prepare', 'approval.issue', 'approval.discard']);
      expect(fake.sent('approval.discard').map((m) => m.params)).toEqual([{ token }]);
      expect(dropped).toHaveBeenCalledWith(5, SAFE_TX_HASH, 'propose_failed');
      expect(records.recordFor(5)).toBeNull();
      expect(coreSends.cachedState(5)).toBeNull();
      safeApprovals.reserveSend(5).release();
      dropped.mockRestore();
    });
  });

  test('nothing mints the legacy form, spends a token or writes the store', async () => {
    await setup();
    const { token } = await confirm(panel().approvals);
    await propose(token);
    await transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
    await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
    const all = sent();
    expect(all.some((m) => m.method === 'approval.spend')).toBe(false);
    expect(all.some((m) => m.method === 'safe_pending.set' || m.method === 'safe_pending.clear')).toBe(false);
    for (const issue of all.filter((m) => m.method === 'approval.issue')) {
      expect(issue.params.payload.tx).toBeUndefined();
      expect(issue.params.payload.safe_tx_hash).toBe(SAFE_TX_HASH);
    }
    // The legacy form can't be minted at all.
    await expect(
      signing.issueConfirmation('safe-send', 5, { tx: REQUEST.tx, chainId: 100 })
    ).rejects.toThrow('Transaction is required');
  });
});

describe("the board: the core's", () => {
  test('safe.pending under shell, each state as the core gave it, and the last one kept', async () => {
    await setup();
    expect(await transactions.getAllSafeSendStates()).toEqual([BOARD]);
    expect(await transactions.getSafeSendState(5)).toEqual(BOARD);
    expect(await transactions.getSafeSendState(6)).toBeNull();
    expect(fake.sent('safe.pending').map((m) => [m.context.caller, m.params])).toEqual([
      ['shell', {}],
      ['shell', {}],
      ['shell', {}],
    ]);
    expect(coreSends.cachedState(5)).toEqual(BOARD);
    // No owner is confirmed again with a token: nothing gives the call for one.
    expect(transactions.pendingCall).toBeUndefined();
  });

  test("a damaged file the core set aside is named in the board's own answer, and kept for the run (#1086)", async () => {
    let aside = 'safe-pending.json.unreadable';
    await setup({ 'safe.pending': () => ({ states: [BOARD], ...(aside ? { set_aside: aside } : {}) }) });
    await transactions.getAllSafeSendStates();
    expect(transactions.getPendingSetAside()).toBe('safe-pending.json.unreadable');
    // A later answer that doesn't say (a replacement process) keeps it; a
    // later set-aside's name replaces it.
    aside = null;
    await transactions.getAllSafeSendStates();
    expect(transactions.getPendingSetAside()).toBe('safe-pending.json.unreadable');
    aside = 'safe-pending.json.unreadable-2';
    await transactions.getAllSafeSendStates();
    expect(transactions.getPendingSetAside()).toBe('safe-pending.json.unreadable-2');
  });

  test('a board read the core fails rejects, as its code says', async () => {
    await setup({ 'safe.pending': { error: { code: 'not_moved', message: 'not moved', data: { store: 'vault_meta' } } } });
    await expect(transactions.getAllSafeSendStates()).rejects.toMatchObject({ code: 'not_moved' });
  });
});

describe("owners: safe.sign_owner", () => {
  test("the vault owners' sweep, and one owner, naming the board's SafeTx", async () => {
    await setup();
    const swept = await transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
    expect(swept.collected).toBe(2);
    await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
    // One that names no SafeTx is refused, unsent: the sweep and an owner alike.
    await expect(transactions.signSafePending(5, 1)).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await expect(transactions.signSafePending(5, undefined)).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(fake.sent('safe.sign_owner').map((m) => [m.context.caller, m.params])).toEqual([
      ['shell', { safe: 5, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT }],
      ['shell', { safe: 5, owner: 1, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT }],
    ]);
    expect(pendingStore.refreshPending).toHaveBeenCalledTimes(2);
    expect(coreSends.cachedState(5).collected).toBe(2);
  });

  // Codex r2 on #1403: a step names its SafeTx, so it takes only that
  // SafeTx's state; another (a faulty core's) is kept and shown nowhere.
  test.each([
    ['another SafeTx', { ...BOARD, safeTxHash: '0x' + 'ab'.repeat(32) }],
    ['no hash', { ...BOARD, safeTxHash: undefined }],
  ])("an owner's step answered with %s's state: refused, the board's cache unchanged", async (_, answer) => {
    let asked = 0;
    await setup({ 'safe.sign_owner': () => (asked++ === 0 ? BOARD : answer) });
    await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
    const before = coreSends.cachedState(5);
    expect(before).toMatchObject({ safeTxHash: SAFE_TX_HASH });
    await expect(transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH })).rejects.toThrow(
      "The identity core answered no state of this account's transaction"
    );
    expect(coreSends.cachedState(5)).toEqual(before);
  });

  // freedom-core #702: a Safe's steps name the Safe as `expect` (its
  // address, kind `safe`), which covers its owners in the core; sent once
  // the core is pinned at freedom-cored 0.48.0.
  test("a proposal and an owner's signature pass the Safe on as `expect`", async () => {
    await setup();
    const { vaultBackend } = require('../../core/vault-backend');
    const spies = ['propose', 'signOwner'].map((method) => jest.spyOn(vaultBackend.safe, method));
    try {
      const { approvals } = panel();
      const confirmed = await confirm(approvals);
      await propose(confirmed.token);
      await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
      for (const spy of spies) expect(spy.mock.calls.at(-1)[0]).toMatchObject({ expect: { address: SAFE, kind: 'safe' } });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("one step at a time: another of the Safe's meanwhile is SAFE_BUSY, unsent", async () => {
    await setup({ 'safe.sign_owner': () => undefined });
    const first = transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    await expect(transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    expect(fake.sent('safe.sign_owner')).toHaveLength(1);
    fake.answer(fake.sent('safe.sign_owner')[0].id, BOARD);
    await expect(first).resolves.toEqual(BOARD);
    // Ended with its answer: the next step runs.
    fake.script = scripted();
    await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
  });

  test.each([
    ['not_proposed', 'SAFE_NOT_PROPOSED'],
    ['SAFE_DISCARDED', 'SAFE_DISCARDED'],
    ['unverified', 'SAFE_UNVERIFIED'],
  ])("the core's refusal (%s) keeps its code, and the step ends", async (safe, code) => {
    await setup({ 'safe.sign_owner': refusal(safe) });
    await expect(transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({ code });
    expect(safeApprovals.stepRunning(5)).toBe(false);
    expect(pendingStore.refreshPending).toHaveBeenCalledWith(5);
  });

  test('a locked vault is the core\'s vault_locked', async () => {
    await setup({ 'safe.sign_owner': { error: { code: 'vault_locked', message: 'The vault is locked' } } });
    await expect(transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({ code: 'vault_locked' });
  });

  // The phone-owners plan's P1: a phone owner, by main's own record, signs
  // through its phone job (phone-owners.js; its binding and relay are
  // phone-owners.test.js's), with the Safe's step held through the wait.
  test("a phone owner signs through phone-owners.js, by main's record, the Safe's step held meanwhile", async () => {
    await setup();
    const signPending = jest.spyOn(phoneOwners, 'signPending').mockImplementation(async () => {
      expect(safeApprovals.stepRunning(5)).toBe(true);
      return BOARD;
    });
    try {
      await expect(transactions.signSafePending(5, 3, { safeTxHash: SAFE_TX_HASH })).resolves.toEqual(BOARD);
      expect(signPending.mock.calls).toEqual([[5, 3, SAFE_TX_HASH]]);
      expect(fake.sent('safe.sign_owner')).toEqual([]);
      // A vault owner and the sweep never take the phone's path.
      await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
      await transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
      expect(signPending).toHaveBeenCalledTimes(1);
    } finally {
      signPending.mockRestore();
    }
    expect(safeApprovals.stepRunning(5)).toBe(false);
  });

  test('a phone owner with no approval record: SAFE_APPROVAL_NEEDED, nothing sent, the step ended', async () => {
    // Main's copy loads (`ready`), then reads the entry again.
    await setup({ 'safe_pending.list': { indices: [] } });
    const getPending = jest.spyOn(pendingStore, 'getPending').mockImplementation((index) =>
      index === 5
        ? {
            chainId: 100,
            safeAddress: SAFE,
            safeTxData: { ...SAFE_TX },
            safeTxHash: SAFE_TX_HASH,
            coreProposal: { chainId: 100, safeAddress: SAFE, safeTxHash: SAFE_TX_HASH },
          }
        : null
    );
    try {
      await expect(transactions.signSafePending(5, 3, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({
        code: 'SAFE_APPROVAL_NEEDED',
      });
    } finally {
      getPending.mockRestore();
    }
    expect(fake.sent('safe.sign_owner')).toEqual([]);
    expect(safeApprovals.stepRunning(5)).toBe(false);
  });

  test('no owner takes a confirmation of its own on the core', async () => {
    await setup();
    await expect(transactions.signSafePending(5, 1, { approval: { id: 'a'.repeat(32), page: null } })).rejects.toThrow(
      'This transaction was not confirmed'
    );
    expect(methods()).toEqual([]);
  });
});

describe('a discard: safe.discard', () => {
  test("the board's SafeTx named, told as discarded, PR 6's seam hearing it first", async () => {
    await setup();
    const heard = [];
    const stop = transactions.onSafeSendSettled((event) => heard.push(event));
    const order = [];
    const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped').mockImplementation((...args) => {
      order.push(['dropped', ...args, fake.sent('safe.discard').length]);
    });
    await transactions.getSafeSendState(5);
    await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
    expect(fake.sent('safe.discard').map((m) => [m.context.caller, m.params])).toEqual([['shell', { safe: 5, safe_tx_hash: SAFE_TX_HASH }]]);
    expect(order).toEqual([['dropped', 5, SAFE_TX_HASH, 'discard', 0]]);
    expect(heard).toEqual([{ safeIndex: 5, safeTxHash: SAFE_TX_HASH, outcome: 'discarded' }]);
    expect(coreSends.cachedState(5)).toBeNull();
    expect(pendingStore.refreshPending).toHaveBeenCalledWith(5);
    stop();
    dropped.mockRestore();
  });

  test('one that names no SafeTx is refused, unsent', async () => {
    await setup();
    await expect(transactions.cancelSafeSend(5)).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(methods()).toEqual([]);
  });

  test("another SafeTx pending: the core's SAFE_DISCARDED, nothing told", async () => {
    await setup({ 'safe.discard': refusal('SAFE_DISCARDED', 'This transaction was discarded or replaced') });
    const heard = [];
    const stop = transactions.onSafeSendSettled((event) => heard.push(event));
    await expect(transactions.cancelSafeSend(5, { safeTxHash: OTHER_HASH })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(heard).toEqual([]);
    stop();
  });
});

describe('a SafeTx replaced between a board showing it and its step', () => {
  const H1 = SAFE_TX_HASH;
  const H2 = OTHER_HASH;
  // A core that holds one pending SafeTx, and refuses a step naming another
  // (SAFE_DISCARDED), as cored's sign_owner and discard do.
  function pendingCore() {
    const core = { current: H1 };
    const named = (message, answer) =>
      message.params.safe_tx_hash === core.current
        ? answer()
        : refusal('SAFE_DISCARDED', 'This transaction was discarded or replaced');
    core.answers = {
      'safe.pending': () => ({ states: core.current ? [{ ...BOARD, safeTxHash: core.current }] : [] }),
      'safe.sign_owner': (m) => named(m, () => ({ ...BOARD, safeTxHash: core.current, collected: 2 })),
      'safe.discard': (m) =>
        named(m, () => {
          core.current = null;
          return {};
        }),
      'safe.execute': (m) => named(m, () => prepared()),
    };
    return core;
  }

  test("window A shows H1; H1 is discarded and H2 proposed elsewhere: A's sign, sweep and discard are refused, H2 untouched", async () => {
    const core = pendingCore();
    await setup(core.answers);
    // Window A's board shows H1.
    const shown = (await transactions.getSafeSendState(5)).safeTxHash;
    expect(shown).toBe(H1);
    // Elsewhere (window B): H1 discarded, H2 proposed.
    await transactions.cancelSafeSend(5, { safeTxHash: H1 });
    core.current = H2;
    // A's steps name the SafeTx A shows: each refused, none acts on H2.
    await expect(transactions.signSafePending(5, 1, { safeTxHash: shown })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await expect(transactions.signSafePending(5, undefined, { safeTxHash: shown })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await expect(transactions.cancelSafeSend(5, { safeTxHash: shown })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(core.current).toBe(H2);
    const named = [...fake.sent('safe.sign_owner'), ...fake.sent('safe.discard')].map((m) => m.params.safe_tx_hash);
    expect(named).toEqual([H1, H1, H1, H1]);
    // A's execution (PR 4b) names H1 too: the core's board shows H2, so it
    // is refused before the core is asked to execute anything.
    await expect(transactions.executeSafePending(5, { safeTxHash: shown })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(fake.sent('safe.execute')).toEqual([]);
  });

  test("A's execution of H1 after H2 replaced it, A's board still showing H1: the core refuses it, nothing signed", async () => {
    const core = pendingCore();
    await setup(core.answers);
    // A's board read H1 (main keeps that state); H2 replaced it elsewhere.
    expect((await transactions.getSafeSendState(5)).safeTxHash).toBe(H1);
    core.current = H2;
    await expect(transactions.executeSafePending(5, { safeTxHash: H1 })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    expect(fake.sent('safe.execute').map((m) => m.params.safe_tx_hash)).toEqual([H1]);
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(core.current).toBe(H2);
  });
});

describe('the execution: safe.execute (PR 4b)', () => {
  const execute = (options = {}) => transactions.executeSafePending(5, { safeTxHash: SAFE_TX_HASH, ...options });
  // The core's requests of the execution: its Safe steps, signatures and tokens.
  const steps = () =>
    fake.requests
      .filter((m) => /^(safe\.(execute|executed|pending)|sign\.|approval\.)/.test(m.method))
      .map((m) => m.method);
  const failure = (run) => run().then(() => null, (err) => err);
  const SENT_HASH = () => keccak256(mockChain.broadcastRawTransaction.mock.calls.at(-1)[1]);

  test("at the threshold: the core's send signed with its token under shell, journaled before the broadcast, then safe.executed", async () => {
    await setup({ 'safe.pending': { states: [READY] } });
    const heard = [];
    const stop = transactions.onSafeSendSettled((event) => heard.push(event));
    const order = [];
    const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped').mockImplementation((...args) => {
      order.push(['dropped', ...args, fake.sent('safe.executed').length]);
    });
    // The journal holds the execution, under its key, when its bytes go out.
    mockChain.broadcastRawTransaction.mockImplementation(async (_chainId, raw) => {
      const held = await mockIntentStore.byKey(EXEC_KEY);
      order.push(['broadcast', held?.chainId, held?.sender, held?.nonce]);
      return { result: Transaction.from(raw).hash, source: 'direct' };
    });

    const state = await execute();

    expect(steps()).toEqual(['safe.pending', 'safe.execute', 'sign.transaction', 'safe.executed', 'approval.discard']);
    expect(fake.sent('safe.execute').map((m) => [m.context.caller, m.params])).toEqual([
      ['shell', { safe: 5, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT }],
    ]);
    // The executor signs the prepared send, its nonce main's, with the
    // core's own token: { token, kind: "executor-send" }, under shell.
    const [sign] = fake.sent('sign.transaction');
    expect(sign.context.caller).toBe('shell');
    expect(sign.params).toEqual({
      key: { kind: 'account', index: 0 },
      tx: { ...SEND_TX, nonce: '5' },
      authorization: { token: 'exec-1', kind: 'executor-send' },
    });
    expect(order).toEqual([
      ['broadcast', 100, EXECUTOR.address.toLowerCase(), 5],
      ['dropped', 5, SAFE_TX_HASH, 'executed', 0],
    ]);
    expect(fake.sent('safe.executed').map((m) => [m.context.caller, m.params])).toEqual([
      ['shell', { safe: 5, safe_tx_hash: SAFE_TX_HASH, hash: SENT_HASH() }],
    ]);
    expect(state).toEqual({
      ...READY,
      status: 'executed',
      executed: { hash: SENT_HASH(), explorerUrl: `https://explorer.test/100/tx/${SENT_HASH()}` },
    });
    expect(heard).toEqual([{ safeIndex: 5, safeTxHash: SAFE_TX_HASH, outcome: 'executed', hash: SENT_HASH() }]);
    // The payment's record: from the Safe, the executor stamped in, under the
    // execution's key.
    expect(mockRecorded).toEqual([
      {
        params: {
          to: SAFE_SUM,
          value: '0',
          data: SEND_TX.data,
          chainId: 100,
          gasLimit: '150000',
          maxFeePerGas: '2000000000',
          maxPriorityFeePerGas: '1000000000',
        },
        context: {
          kind: 'safe-send',
          fromAddress: SAFE,
          toAddress: TO,
          asset: null,
          amount: '1000',
          metadata: { safeAddress: SAFE, safeTxHash: SAFE_TX_HASH, executor: EXECUTOR.address },
        },
        options: { intentKey: EXEC_KEY },
      },
    ]);
    // Main minted nothing: no executor-send, no spend, no store write.
    expect(fake.sent('approval.issue')).toEqual([]);
    expect(fake.sent('approval.spend')).toEqual([]);
    expect(fake.methods()).not.toContain('safe_pending.set');
    expect(fake.methods()).not.toContain('safe_pending.clear');
    expect(safeApprovals.stepRunning(5)).toBe(false);
    expect(pendingStore.refreshPending).toHaveBeenCalledWith(5);
    stop();
    dropped.mockRestore();
  });


  // The board's execution (approvals/safe-boards.js `confirmExecutorFee`):
  // a fee ask confirmed in the board's window's panel (`panel`, approving
  // unless a test gives its own; window 1 unless a test names another), then
  // executed with that confirmation; with no ask, a fresh execution.
  const boardExecute = async (askId = null, approvals = panel().approvals, windowId = 1) => {
    if (askId === null) return execute();
    const outcome = await coreSends.confirmOfferedFee({ approvals, windowId, safeIndex: 5, askId });
    if (!outcome.approved) throw Object.assign(new Error(outcome.error), { code: outcome.code });
    return execute({ feeConfirmation: outcome.feeConfirmation });
  };
  // A fee the core's check stops without being above the threshold: one press.
  const ONE_SOURCE = Object.freeze({ ...VERDICT, ratio: '1', above: false, oneEndpoint: true, askAgain: false });
  const acked = () => fake.sent('safe.execute').filter((m) => m.params.fee_ack === true).length;

  test("the fee the core's check stops: asked in the approvals document with the core's verdict, its ask's ID taken by fee_ack, nothing minted", async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': (message) => (message.params.fee_ack === true ? prepared() : { fee_check: VERDICT }),
    });
    const error = await failure(execute);
    expect(error).toMatchObject({ code: 'FEE_CHECK_NEEDS_CONFIRMATION', feeCheck: VERDICT });
    expect(error.offer).toEqual({
      feeAskId: expect.any(String),
      safeIndex: 5,
      executorIndex: 0,
      chainId: 100,
      to: SAFE,
      value: '0',
    });
    expect(steps()).toEqual(['safe.pending', 'safe.execute']);

    // The panel: wallet.executor_send with the core's verdict, asked again
    // above the threshold, and nothing minted on the approval.
    const { approvals, prompts } = panel();
    const outcome = await coreSends.confirmOfferedFee({ approvals, windowId: 1, safeIndex: 5, askId: error.offer.feeAskId });
    expect(outcome).toEqual({ approved: true, feeConfirmation: { feeAskId: error.offer.feeAskId } });
    expect(prompts.map((p) => [p.kind, p.view.feeAskAgain])).toEqual([
      ['wallet.executor_send', false],
      ['wallet.executor_send', true],
    ]);
    const { askAgain: _askAgain, ...shownVerdict } = VERDICT;
    expect(prompts[0].view).toEqual({
      // The executor as the identity core names it: the vault key's address, which pays.
      account: { index: 0, name: 'Main Wallet', address: EXECUTOR.address, type: 'mnemonic' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI', decimals: 18 },
      tx: { to: SAFE, value: '0', data: '0x' },
      fee: null,
      feeCheck: shownVerdict,
      feeAskAgain: false,
    });
    for (const prompt of prompts) {
      const message = { handle: 'c'.repeat(64), revision: 1, guest: null, kind: prompt.kind, site: { key: 'freedom:wallet', label: 'Your wallet' }, view: prompt.view };
      expect(kinds.checkMessage(message).valid).toBe(true);
    }
    expect(fake.sent('approval.issue')).toEqual([]);

    const state = await execute({ feeConfirmation: outcome.feeConfirmation });
    expect(fake.sent('safe.execute').map((m) => m.params)).toEqual([
      { safe: 5, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT },
      { safe: 5, safe_tx_hash: SAFE_TX_HASH, fee_ack: true, expect: SAFE_EXPECT },
    ]);
    expect(state.status).toBe('executed');
    expect(fake.sent('sign.transaction')).toHaveLength(1);
    expect(fake.sent('approval.issue')).toEqual([]);
    // Taken once: the same confirmation again confirms nothing.
    await expect(execute({ feeConfirmation: outcome.feeConfirmation })).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(acked()).toBe(1);
  });

  // freedom-core #702: the execution names the Safe as `expect` (its
  // address, kind `safe`), on its first safe.execute and on the fee_ack's;
  // the core takes it since freedom-cored 0.48.0.
  test("each safe.execute, the fee_ack's too, passes the Safe on as `expect`", async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': (message) => (message.params.fee_ack === true ? prepared() : { fee_check: ONE_SOURCE }),
    });
    const spy = jest.spyOn(require('../../core/vault-backend').vaultBackend.safe, 'execute');
    try {
      const { offer } = await failure(execute);
      const state = await boardExecute(offer.feeAskId);
      expect(state.status).toBe('executed');
      const expected = { address: SAFE, kind: 'safe' };
      expect(spy.mock.calls.map(([params]) => params)).toEqual([
        { safe: 5, safe_tx_hash: SAFE_TX_HASH, expect: expected },
        { safe: 5, safe_tx_hash: SAFE_TX_HASH, fee_ack: true, expect: expected },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test('declined in the panel, nothing more is sent; a confirmation that is no ask main holds is refused unsent', async () => {
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': () => ({ fee_check: VERDICT }) });
    const { offer } = await failure(execute);
    const { approvals } = panel([{ approve: false, choices: {} }]);
    expect(await coreSends.confirmOfferedFee({ approvals, windowId: 1, safeIndex: 5, askId: offer.feeAskId })).toEqual({
      approved: false,
      error: 'User rejected the request',
      code: 'USER_REJECTED',
    });
    expect(steps()).toEqual(['safe.pending', 'safe.execute']);
    // The board's execution after the decline: nothing sent.
    const boardAsk = await failure(() => boardExecute());
    await expect(boardExecute(boardAsk.offer.feeAskId, panel([{ approve: false, choices: {} }]).approvals)).rejects.toMatchObject({
      code: 'USER_REJECTED',
    });
    expect(acked()).toBe(0);
    // A bare acknowledgement, an ID main doesn't hold, a token: refused unsent (the token burnt).
    const sentBefore = fake.sent('safe.execute').length;
    for (const feeConfirmation of [{ feeAck: true }, { feeAskId: 'not-an-ask' }, { confirmation: 'chrome-token', gasLimit: '1', fees: {} }]) {
      await expect(execute({ feeConfirmation })).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    }
    expect(fake.sent('safe.execute')).toHaveLength(sentBefore);
    await arrived();
    expect(fake.sent('approval.discard').map((m) => m.params)).toEqual([{ token: 'chrome-token' }]);
    expect(fake.sent('sign.transaction')).toEqual([]);
  });

  test('only a window\'s panel confirms the fee: none named is refused, nothing asked or sent', async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': (message) => (message.params.fee_ack === true ? prepared() : { fee_check: ONE_SOURCE }),
    });
    const { offer } = await failure(() => boardExecute());
    // No window: refused before the panel is asked; and a bare acknowledgement.
    const { approvals, prompts } = panel();
    expect(await coreSends.confirmOfferedFee({ approvals, windowId: null, safeIndex: 5, askId: offer.feeAskId })).toMatchObject({
      approved: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    expect(prompts).toEqual([]);
    await expect(execute({ feeConfirmation: { feeAck: true } })).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(acked()).toBe(0);
    expect(fake.sent('safe.execute')).toHaveLength(1);
    // The board's own confirmation of what it was shown: asked once in its
    // panel, fee_ack, executed.
    expect((await boardExecute(offer.feeAskId)).status).toBe('executed');
    expect(acked()).toBe(1);
  });

  // The window is the board's to route: each board's ask goes to the window
  // it names, and the ask itself binds none (Codex round 2 on #1563).
  test("each board's ask is asked in the window the board names: window 2's in window 2, then window 7's in window 7", async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': (message) => (message.params.fee_ack === true ? prepared() : { fee_check: ONE_SOURCE }),
    });
    const first = await failure(() => boardExecute());
    const inTwo = panel([{ approve: false, choices: {} }]);
    await expect(boardExecute(first.offer.feeAskId, inTwo.approvals, 2)).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(inTwo.prompts.map((prompt) => [prompt.windowId, prompt.kind])).toEqual([[2, 'wallet.executor_send']]);
    const second = await failure(() => boardExecute());
    const inSeven = panel();
    expect((await boardExecute(second.offer.feeAskId, inSeven.approvals, 7)).status).toBe('executed');
    expect(inSeven.prompts.map((prompt) => [prompt.windowId, prompt.kind])).toEqual([[7, 'wallet.executor_send']]);
    expect(acked()).toBe(1);
  });

  test("an ask another window's execution replaced confirms nothing: A approves O1, B's execution offers O2, A's confirmation is refused", async () => {
    const O2 = { ...VERDICT, maxCost: '450000000000000', ratio: '30' };
    let next = VERDICT;
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': (message) => (message.params.fee_ack === true ? prepared() : { fee_check: next }),
    });
    // A's board: O1 asked and approved in A's panel.
    const first = await failure(execute);
    const approvedO1 = await coreSends.confirmOfferedFee({ approvals: panel().approvals, windowId: 1, safeIndex: 5, askId: first.offer.feeAskId });
    expect(approvedO1.approved).toBe(true);
    // Before A's execution, B's (another window) replaces the core's offer with O2.
    next = O2;
    const second = await failure(() => boardExecute());
    expect(second.feeCheck).toEqual(O2);
    // A's approval of O1 confirms nothing now: refused, no fee_ack, nothing signed.
    await expect(execute({ feeConfirmation: approvedO1.feeConfirmation })).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(acked()).toBe(0);
    expect(fake.sent('sign.transaction')).toEqual([]);
    // The same while A's prompt is still open: B's execution meanwhile leaves A's approval confirming nothing.
    const third = await failure(execute);
    const racing = createWalletApprovals({
      walletPrompt: async () => {
        await failure(() => boardExecute());
        return { approve: true, choices: {} };
      },
      chromeWindowOf: () => 1,
      checkFees: jest.fn(),
      checkAtApproval: jest.fn(),
    });
    expect(await coreSends.confirmOfferedFee({ approvals: racing, windowId: 1, safeIndex: 5, askId: third.offer.feeAskId })).toMatchObject({
      approved: false,
      code: 'SIGNING_NOT_CONFIRMED',
    });
    expect(acked()).toBe(0);
  });

  test("the SafeTx's asks are counted across round trips: past three, the execution stops and the last ID is dead", async () => {
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': () => ({ fee_check: ONE_SOURCE }) });
    let ask = await failure(() => boardExecute());
    for (let n = 2; n <= 3; n += 1) {
      ask = await failure(() => boardExecute(ask.offer.feeAskId));
      expect(ask.code).toBe('FEE_CHECK_NEEDS_CONFIRMATION');
    }
    const stopped = await failure(() => boardExecute(ask.offer.feeAskId));
    expect(stopped.message).toMatch('kept changing');
    expect(acked()).toBe(3);
    await expect(boardExecute(ask.offer.feeAskId)).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(acked()).toBe(3);
  });

  test('a fee that changes between the quote and the confirmation: asked again, or a send at another fee refused before signing', async () => {
    const NEWER = { ...VERDICT, maxCost: '450000000000000', ratio: '30' };
    let answer = { fee_check: VERDICT };
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': () => (typeof answer === 'function' ? answer() : answer) });
    const first = await failure(execute);
    const confirmFirst = await coreSends.confirmOfferedFee({ approvals: panel().approvals, windowId: 1, safeIndex: 5, askId: first.offer.feeAskId });

    // The core's offer replaced meanwhile: quoted again, its new fee asked under a new ask.
    answer = { fee_check: NEWER };
    const again = await failure(() => execute({ feeConfirmation: confirmFirst.feeConfirmation }));
    expect(again).toMatchObject({ code: 'FEE_CHECK_NEEDS_CONFIRMATION', feeCheck: NEWER });
    expect(fake.sent('safe.execute').at(-1).params.fee_ack).toBe(true);
    const { prompts, approvals } = panel();
    const confirmNewer = await coreSends.confirmOfferedFee({ approvals, windowId: 1, safeIndex: 5, askId: again.offer.feeAskId });
    expect(prompts[0].view.feeCheck.maxCost).toBe(NEWER.maxCost);

    // A send costing another fee than the one that ask showed: nothing signed, its token burnt.
    answer = () => prepared({ ...SEND_TX, gas_limit: '160000' });
    await expect(execute({ feeConfirmation: confirmNewer.feeConfirmation })).rejects.toMatchObject({ code: 'FEE_NOT_SHOWN' });
    await arrived();
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(fake.sent('approval.discard').map((m) => m.params.token)).toEqual([`exec-${sends}`]);
    expect(mockChain.broadcastRawTransaction).not.toHaveBeenCalled();
    // The ask is gone: its confirmation again is refused, nothing sent.
    const sentBefore = fake.sent('safe.execute').length;
    await expect(execute({ feeConfirmation: confirmNewer.feeConfirmation })).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(fake.sent('safe.execute')).toHaveLength(sentBefore);
  });

  test("a failed signature: the core's refusal keeps its code; nothing journaled, broadcast or told", async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'sign.transaction': { error: { code: 'not_authorized', message: 'the request is not the one confirmed', data: { reason: 'mismatch' } } },
    });
    const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped');
    await expect(execute()).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    await arrived();
    expect(steps()).toEqual(['safe.pending', 'safe.execute', 'sign.transaction', 'approval.discard']);
    expect(await mockIntentStore.byKey(EXEC_KEY)).toBeNull();
    expect(mockChain.broadcastRawTransaction).not.toHaveBeenCalled();
    expect(dropped).not.toHaveBeenCalled();
    expect(safeApprovals.stepRunning(5)).toBe(false);
    dropped.mockRestore();
  });

  test('a failed broadcast leaves the execution held: "Try again" sends its bytes again, signs nothing new, then safe.executed', async () => {
    let fees = false;
    await setup({
      'safe.pending': { states: [READY] },
      'safe.execute': () => (fees ? { fee_check: VERDICT } : prepared()),
    });
    mockChain.broadcastRawTransaction.mockRejectedValueOnce(Object.assign(new Error('rejected by the node'), { outcome: 'rejected' }));
    await expect(execute()).rejects.toMatchObject({ outcome: 'rejected' });
    // Journaled before its broadcast: held under the execution's key.
    const held = await mockIntentStore.byKey(EXEC_KEY);
    expect(held).toMatchObject({ chainId: 100, nonce: 5 });
    expect(fake.sent('safe.executed')).toEqual([]);
    const first = mockChain.broadcastRawTransaction.mock.calls[0][1];

    // Again: the core prepares the send anew, but the held bytes go out,
    // unsigned anew; its new token is burnt unused.
    const state = await execute();
    expect(fake.sent('sign.transaction')).toHaveLength(1);
    expect(mockChain.broadcastRawTransaction.mock.calls[1][1]).toBe(first);
    expect(fake.sent('safe.executed').map((m) => m.params.hash)).toEqual([keccak256(first)]);
    expect(state.status).toBe('executed');
    await arrived();
    expect(fake.sent('approval.discard').map((m) => m.params.token)).toContain(`exec-${sends}`);

    // Held, and the core's check stops the fee: the bytes go again, nothing asked.
    await made.client.stop();
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': () => ({ fee_check: VERDICT }) });
    fees = true;
    const resent = await execute();
    expect(resent.status).toBe('executed');
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(mockChain.broadcastRawTransaction.mock.calls.at(-1)[1]).toBe(first);
  });

  test('safe.executed not answered: the error, and the next attempt tells it again, executing nothing', async () => {
    let fail = true;
    await setup({
      'safe.pending': { states: [READY] },
      'safe.executed': () => (fail ? { error: { code: 'core_unavailable', message: 'The identity core is restarting' } } : {}),
    });
    await expect(execute()).rejects.toThrow('restarting');
    fail = false;
    const heard = [];
    const stop = transactions.onSafeSendSettled((event) => heard.push(event));
    const state = await execute();
    expect(state).toMatchObject({ status: 'executed', executed: { hash: SENT_HASH() } });
    expect(fake.sent('safe.execute')).toHaveLength(1);
    expect(fake.sent('sign.transaction')).toHaveLength(1);
    expect(mockChain.broadcastRawTransaction).toHaveBeenCalledTimes(1);
    expect(fake.sent('safe.executed').map((m) => m.params.hash)).toEqual([SENT_HASH(), SENT_HASH()]);
    expect(heard).toEqual([{ safeIndex: 5, safeTxHash: SAFE_TX_HASH, outcome: 'executed', hash: SENT_HASH() }]);
    stop();
  });

  test("a superseded SafeTx: the core's state returned, PR 6's record dropped, nothing signed", async () => {
    const SUPERSEDED = { ...READY, status: 'superseded' };
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': { superseded: { ...SUPERSEDED, durable: false } } });
    const dropped = jest.spyOn(coreSends.approvalRecords, 'dropped');
    expect(await execute()).toEqual(SUPERSEDED);
    expect(dropped).toHaveBeenCalledWith(5, SAFE_TX_HASH, 'superseded');
    expect(steps()).toEqual(['safe.pending', 'safe.execute']);
    expect(coreSends.cachedState(5)).toEqual(SUPERSEDED);
    dropped.mockRestore();
  });

  test("the core's send checked before the executor signs: another call, executor, Safe or calldata is refused, its token burnt", async () => {
    const wrong = [
      { ...SEND_TX, data: execData({ ...SAFE_TX, value: '2000' }) },
      { ...SEND_TX, data: execData(SAFE_TX, 1) },
      { ...SEND_TX, to: getAddress(TO) },
      { ...SEND_TX, value: '1' },
      { ...SEND_TX, chain_id: '1' },
      { ...SEND_TX, data: '0x' },
    ];
    let next = null;
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': () => next() });
    for (const tx of wrong) {
      next = () => prepared(tx);
      await expect(execute()).rejects.toThrow('another execution than the pending transaction');
    }
    next = () => ({ send: { ...prepared().send, account: 1 } });
    await expect(execute()).rejects.toThrow('another execution than the pending transaction');
    await arrived();
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(fake.sent('approval.discard')).toHaveLength(wrong.length + 1);
    expect(coreTokens.size).toBe(0);
  });

  test('refused before the core is asked: no SafeTx named, another on the board, a site\'s with no guard, a step running', async () => {
    await setup({ 'safe.pending': { states: [READY] } });
    await expect(transactions.executeSafePending(5)).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await expect(execute({ safeTxHash: 'nope' })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await expect(execute({ safeTxHash: OTHER_HASH })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    await made.client.stop();
    coreSends._reset();
    await setup({ 'safe.pending': { states: [{ ...READY, display: { ...DISPLAY, site: 'https://app.example' } }] } });
    // A site's SafeTx no request guards (PR 7): withdrawn from its site,
    // nothing executed.
    await expect(execute()).rejects.toMatchObject({ code: 'SAFE_SITE_WITHDRAWN' });
    expect(fake.sent('safe.execute')).toEqual([]);
    coreSends._reset();
    safeApprovals.beginStep(5);
    await expect(execute()).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    safeApprovals.endStep(5);
    expect(fake.sent('safe.execute')).toEqual([]);
  });

  test("the core's refusal keeps its code: nothing signed, the step ended", async () => {
    await setup({ 'safe.pending': { states: [READY] }, 'safe.execute': refusal('nonce_behind') });
    await expect(execute()).rejects.toMatchObject({ code: 'SAFE_NONCE_BEHIND' });
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(safeApprovals.stepRunning(5)).toBe(false);
  });
});

// SAFE-3's PR 9 (the plan's point 14, option (a)): an entry from before the
// update carries no proposal mark of the core's, so no owner signs it; it
// still discards, and executes at its threshold. A changed setup offers only
// the discard. A core refusal with a code errors.js gives a text says it in
// the wallet's words.
describe('an entry from an older version, and a changed setup (PR 9)', () => {
  const { PLAIN_TEXTS } = require('./errors');
  // As the core's board gives it under the hello's safe3: no mark.
  const OLD = Object.freeze({ ...BOARD, proposed: false });
  const OLD_READY = Object.freeze({ ...READY, proposed: false });
  const sign = (owner) => transactions.signSafePending(5, owner, { safeTxHash: SAFE_TX_HASH });
  const execute = () => transactions.executeSafePending(5, { safeTxHash: SAFE_TX_HASH });
  // Main's read-only copy of the core's entry (pending-store.js), with or
  // without the core's mark.
  const ENTRY = Object.freeze({
    chainId: 100,
    safeAddress: SAFE,
    safeTxData: SAFE_TX,
    safeTxHash: SAFE_TX_HASH,
    threshold: 2,
    signatures: [],
    createdAt: 1764300000000,
  });
  const MARK = Object.freeze({ chainId: 100, safeAddress: SAFE, safeTxHash: SAFE_TX_HASH });
  let copy = null;
  let getPending = null;
  const copyHolds = (entry) => {
    copy = entry;
  };

  beforeEach(() => {
    copy = null;
    getPending = jest.spyOn(pendingStore, 'getPending').mockImplementation((index) => (index === 5 ? copy : null));
  });
  afterEach(() => getPending.mockRestore());

  test("the board says it was started in an older version; signing is refused before anything is sent", async () => {
    await setup({ 'safe.pending': { states: [OLD] } });
    const [state] = await transactions.getAllSafeSendStates();
    expect(state).toEqual({ ...OLD, older: true });
    expect(await transactions.getSafeSendState(5)).toEqual({ ...OLD, older: true });
    expect(coreSends.cachedState(5).older).toBe(true);
    // The sweep, a vault owner, and a Ledger owner alike: the core would
    // answer not_proposed, so nothing is sent.
    for (const owner of [undefined, 1, 2]) {
      await expect(sign(owner)).rejects.toMatchObject({ code: 'SAFE_NOT_PROPOSED', message: PLAIN_TEXTS.SAFE_NOT_PROPOSED });
    }
    expect(fake.sent('safe.sign_owner')).toEqual([]);
    expect(safeApprovals.stepRunning(5)).toBe(false);
  });

  test("without the core's proposed (no safe3 yet), main's copy of the entry decides: no mark is older, the core's mark isn't", async () => {
    await setup();
    copyHolds({ ...ENTRY });
    expect((await transactions.getSafeSendState(5)).older).toBe(true);
    await expect(sign(undefined)).rejects.toMatchObject({ code: 'SAFE_NOT_PROPOSED' });
    expect(fake.sent('safe.sign_owner')).toEqual([]);

    // The core's mark for this Safe and SafeTx: proposed, its owners sign.
    copyHolds({ ...ENTRY, coreProposal: MARK });
    const state = await transactions.getSafeSendState(5);
    expect(state).toEqual(BOARD);
    expect(state).not.toHaveProperty('older');
    await sign(undefined);
    expect(fake.sent('safe.sign_owner')).toHaveLength(1);

    // A mark for another SafeTx, or a copy of another entry, isn't this one's.
    copyHolds({ ...ENTRY, coreProposal: { ...MARK, safeTxHash: OTHER_HASH } });
    expect((await transactions.getSafeSendState(5)).older).toBe(true);
    copyHolds({ ...ENTRY, safeTxHash: OTHER_HASH });
    expect(await transactions.getSafeSendState(5)).not.toHaveProperty('older');
  });

  test("the core's own proposed decides over main's copy where it gives it", async () => {
    await setup({ 'safe.pending': { states: [{ ...BOARD, proposed: true }] } });
    copyHolds({ ...ENTRY });
    expect(await transactions.getSafeSendState(5)).not.toHaveProperty('older');
  });

  test("the core's not_proposed where main didn't know: the wallet's text, and the board then says older", async () => {
    await setup({ 'safe.sign_owner': refusal('not_proposed', "This transaction wasn't confirmed in Freedom") });
    await transactions.getSafeSendState(5);
    await expect(sign(1)).rejects.toMatchObject({
      code: 'SAFE_NOT_PROPOSED',
      message: PLAIN_TEXTS.SAFE_NOT_PROPOSED,
      data: { safe: 'not_proposed' },
    });
    expect(coreSends.cachedState(5).older).toBe(true);
    expect((await transactions.getSafeSendState(5)).older).toBe(true);
    // The next is refused unsent.
    await expect(sign(undefined)).rejects.toMatchObject({ code: 'SAFE_NOT_PROPOSED' });
    expect(fake.sent('safe.sign_owner')).toHaveLength(1);
    // Discarded, it's forgotten: another entry at that index is the core's to say.
    await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
    expect((await transactions.getSafeSendState(5)).older).toBeUndefined();
  });

  test('its discard works: safe.discard naming the SafeTx the board showed', async () => {
    await setup({ 'safe.pending': { states: [OLD] } });
    await transactions.getSafeSendState(5);
    const heard = [];
    const stop = transactions.onSafeSendSettled((event) => heard.push(event));
    await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
    stop();
    expect(fake.sent('safe.discard').map((m) => m.params)).toEqual([{ safe: 5, safe_tx_hash: SAFE_TX_HASH }]);
    expect(heard).toEqual([{ safeIndex: 5, safeTxHash: SAFE_TX_HASH, outcome: 'discarded' }]);
  });

  test("it executes at its threshold through safe.execute, the core's send signed with its token", async () => {
    await setup({ 'safe.pending': { states: [OLD_READY] } });
    const state = await execute();
    expect(state).toMatchObject({ safeTxHash: SAFE_TX_HASH, status: 'executed', executed: { hash: expect.any(String) } });
    expect(fake.sent('safe.execute').map((m) => m.params)).toEqual([{ safe: 5, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT }]);
    expect(fake.sent('sign.transaction')[0].params.authorization).toEqual({ token: expect.stringMatching(/^exec-/), kind: 'executor-send' });
    expect(fake.sent('safe.executed')).toHaveLength(1);
    expect(fake.sent('safe.sign_owner')).toEqual([]);
  });

  test('below its threshold its execution is refused before anything is sent', async () => {
    await setup({ 'safe.pending': { states: [OLD] } });
    await expect(execute()).rejects.toMatchObject({
      code: 'SAFE_NOT_PROPOSED',
      message: expect.stringContaining('has 1 of 2 signatures'),
    });
    expect(fake.sent('safe.execute')).toEqual([]);
    expect(fake.sent('sign.transaction')).toEqual([]);
    expect(safeApprovals.stepRunning(5)).toBe(false);
  });

  test("a changed setup: safe.status's names, or a step's changed refusal, go on the board's state until the Safe reads unchanged", async () => {
    await setup({
      'safe.sign_owner': refusal('changed', 'This Safe was changed outside Freedom'),
      'safe.pending': { states: [READY] },
    });
    // safe.status (core-accounts.js) read the Safe's owners and threshold changed.
    coreSends.noteSetup(5, { state: 'changed', changed: ['owners', 'threshold', 'nonsense'] });
    expect((await transactions.getSafeSendState(5)).setupChanged).toEqual(['owners', 'threshold']);
    // An unverified status says nothing of it.
    coreSends.noteSetup(5, { state: 'unverified', read: 'owners', why: 'unverified' });
    expect(coreSends.cachedState(5).setupChanged).toEqual(['owners', 'threshold']);
    coreSends.noteSetup(5, { state: 'unchanged' });
    expect(coreSends.cachedState(5)).not.toHaveProperty('setupChanged');

    // A step the core refused `changed`: the wallet's text, the Safe changed.
    await expect(sign(1)).rejects.toMatchObject({ code: 'SAFE_CHANGED', message: PLAIN_TEXTS.SAFE_CHANGED });
    expect(coreSends.cachedState(5).setupChanged).toEqual([]);
    // A later refusal replaces what an earlier status named: the owners
    // restored and only the threshold changed, the board no longer says owners.
    coreSends.noteSetup(5, { state: 'changed', changed: ['owners'] });
    expect(coreSends.cachedState(5).setupChanged).toEqual(['owners']);
    await expect(sign(1)).rejects.toMatchObject({ code: 'SAFE_CHANGED' });
    expect(coreSends.cachedState(5).setupChanged).toEqual([]);
    expect((await transactions.getAllSafeSendStates())[0].setupChanged).toEqual([]);
    // A step that read the Safe and went on (the core's execution): unchanged again.
    await execute();
    expect(await transactions.getSafeSendState(5)).not.toHaveProperty('setupChanged');
  });

  test.each([
    ['unverified', 'SAFE_UNVERIFIED'],
    ['nonce_behind', 'SAFE_NONCE_BEHIND'],
    ['store_full', 'SAFE_STORE_FULL'],
    ['self_call', 'SAFE_SELF_CALL'],
  ])("the core's %s: the wallet's text at every step, its code and data kept", async (named, code) => {
    const core = refusal(named, "the core's own text");
    await setup({ 'safe.prepare': core, 'safe.sign_owner': core, 'safe.execute': core, 'safe.pending': { states: [READY] } });
    const expected = { code, message: PLAIN_TEXTS[code], data: { safe: named } };
    // The send screen's confirmation, prepared first; an owner; the execution.
    await expect(confirm(null)).rejects.toMatchObject(expected);
    await transactions.getSafeSendState(5);
    await expect(sign(1)).rejects.toMatchObject(expected);
    await expect(execute()).rejects.toMatchObject(expected);
    expect(PLAIN_TEXTS[code]).not.toMatch(/Safe|nonce/);
  });

  test.each([
    ['store_full', 'SAFE_STORE_FULL'],
    ['nonce_behind', 'SAFE_NONCE_BEHIND'],
  ])("a proposal the core refuses %s: the wallet's text", async (named, code) => {
    await setup({ 'safe.propose': refusal(named, "the core's own text") });
    const { token } = await confirmInPanel();
    await expect(propose(token)).rejects.toMatchObject({ code, message: PLAIN_TEXTS[code] });
  });
});

describe('the approval records (PR 6): recorded at the decision, dropped at each end, in memory only', () => {
  const RECORD = { address: SAFE, chainId: 100, hash: SAFE_TX_HASH };
  // SafeTxs no record of SAFE_TX's may bind: another call at its nonce, and
  // its call at the next nonce.
  const OTHERS = [
    { ...SAFE_TX, value: '1001' },
    { ...SAFE_TX, nonce: 8 },
  ];
  const binds = (safeTx) => records.binds(5, { address: SAFE, chainId: 100, safeTx });
  /** The Safe's record is SAFE_TX's, and binds it and no other SafeTx. */
  function boundToItsSafeTxOnly() {
    expect(records.recordFor(5)).toEqual(RECORD);
    expect(binds(SAFE_TX)).toBe(true);
    for (const other of OTHERS) expect(binds(other)).toBe(false);
  }
  const decided = async () => (await confirm(panel().approvals)).token;
  const proposed = async () => {
    await propose(await decided());
    expect(records.recordFor(5)).toEqual(RECORD);
  };
  const execute = () => transactions.executeSafePending(5, { safeTxHash: SAFE_TX_HASH });

  test("the approvals document's decision records the SafeTx before its token is minted; a rejection records nothing", async () => {
    await setup();
    const order = [];
    const record = records.record;
    const spy = jest.spyOn(records, 'record').mockImplementation((...args) => {
      order.push(['record', fake.sent('approval.issue').length]);
      return record(...args);
    });
    const { approvals } = panel([
      () => {
        order.push(['prompt', records.recordFor(5)]);
        return { approve: true, choices: {} };
      },
    ]);
    expect(await confirm(approvals)).toMatchObject({ approved: true, token: 'token-1' });
    expect(order).toEqual([
      ['prompt', null],
      ['record', 0],
    ]);
    expect(fake.sent('approval.issue')).toHaveLength(1);
    boundToItsSafeTxOnly();
    spy.mockRestore();

    records._reset();
    const rejecting = panel([{ approve: false, choices: {} }]);
    expect(await confirm(rejecting.approvals)).toMatchObject({ approved: false, code: 'USER_REJECTED' });
    expect(records.recordFor(5)).toBeNull();
  });

  test.each([
    ['another hash', OTHER_HASH],
    ["the SafeTx's at another nonce", hashOf({ ...SAFE_TX, nonce: 8 })],
    ["the SafeTx's for another Safe", hashOf(SAFE_TX, OWNERS[0])],
    [
      "the SafeTx's on another chain",
      TypedDataEncoder.hash({ chainId: 1, verifyingContract: SAFE }, SAFE_TX_TYPES, SAFE_TX),
    ],
  ])("a safe_tx_hash that isn't ethers' hash of the prepared fields (%s): refused, nothing asked, minted or recorded", async (_name, hash) => {
    await setup({ 'safe.prepare': { safe_tx: SAFE_TX, safe_tx_hash: hash, view: {} } });
    const { approvals, prompts } = panel();
    await expect(confirm(approvals)).rejects.toThrow("doesn't match its hash");
    await expect(confirm(null)).rejects.toThrow("doesn't match its hash");
    expect(prompts).toHaveLength(0);
    expect(methods()).toEqual(['safe.prepare', 'safe.prepare']);
    expect(records.recordFor(5)).toBeNull();
  });

  test("at the decision the hash is checked again, for the Safe as main's record holds it then: another address (the index reused while the prompt waited) mints and records nothing", async () => {
    await setup();
    const saved = mockRecords[5];
    const { approvals } = panel([
      () => {
        mockRecords[5] = { ...saved, address: '0x' + '5e'.repeat(20) };
        return { approve: true, choices: {} };
      },
    ]);
    try {
      await expect(confirm(approvals)).rejects.toThrow("doesn't match its hash");
    } finally {
      mockRecords[5] = saved;
    }
    expect(methods()).toEqual(['safe.prepare']);
    expect(records.recordFor(5)).toBeNull();
  });

  test('a mint that fails drops the record: nothing minted, nothing recorded', async () => {
    await setup({ 'approval.issue': { error: { code: 'storage', message: 'Storage error' } } });
    const record = jest.spyOn(records, 'record');
    await expect(confirm(panel().approvals)).rejects.toThrow();
    expect(record).toHaveBeenCalledTimes(1);
    expect(records.recordFor(5)).toBeNull();
    record.mockRestore();
  });

  test("dropped on a failed propose: the core's refusal, and main's own of the token presented; a token main holds no SafeTx for drops nothing", async () => {
    let refuse = true;
    await setup({
      'safe.propose': () => (refuse ? refusal('SAFE_PENDING_EXISTS', 'A transaction is already waiting for signatures') : BOARD),
    });
    const first = await confirmInPanel();
    expect(records.recordFor(5)).toEqual(RECORD);
    await expect(propose(first.token)).rejects.toMatchObject({ code: 'SAFE_PENDING_EXISTS' });
    expect(records.recordFor(5)).toBeNull();
    refuse = false;

    // Main's own refusals, before the core is asked: another call, the Safe
    // being deleted.
    const second = await confirmInPanel();
    await expect(propose(second.token, { tx: { ...REQUEST.tx, value: '1001' } })).rejects.toMatchObject({
      code: 'SIGNING_NOT_CONFIRMED',
    });
    expect(records.recordFor(5)).toBeNull();
    const third = await confirmInPanel();
    const deletion = safeApprovals.beginDeletion(5);
    await expect(propose(third.token)).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    deletion.release();
    expect(records.recordFor(5)).toBeNull();

    // A token main holds no SafeTx for names none: the decided one's record stays.
    const fourth = await confirmInPanel();
    await expect(propose('token-unknown')).rejects.toMatchObject({ code: 'SIGNING_NOT_CONFIRMED' });
    expect(records.recordFor(5)).toEqual(RECORD);
    await propose(fourth.token);
    boundToItsSafeTxOnly();
    expect(fake.sent('safe.propose')).toHaveLength(2);
  });

  test("kept through the proposal and the owners' signatures; dropped before safe.discard, and not by a discard naming another SafeTx", async () => {
    const atDiscard = [];
    await setup({
      'safe.discard': (message) => {
        atDiscard.push(records.recordFor(5));
        return message.params.safe_tx_hash === SAFE_TX_HASH ? {} : refusal('SAFE_DISCARDED', 'This transaction was discarded or replaced');
      },
    });
    await proposed();
    await transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
    await transactions.signSafePending(5, 1, { safeTxHash: SAFE_TX_HASH });
    boundToItsSafeTxOnly();
    await expect(transactions.cancelSafeSend(5, { safeTxHash: OTHER_HASH })).rejects.toMatchObject({ code: 'SAFE_DISCARDED' });
    boundToItsSafeTxOnly();
    await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
    expect(atDiscard).toEqual([RECORD, null]);
    expect(records.recordFor(5)).toBeNull();
  });

  test('dropped when safe.execute answers the SafeTx superseded, nothing signed', async () => {
    await setup({ 'safe.propose': READY, 'safe.execute': { superseded: { ...READY, status: 'superseded' } } });
    await proposed();
    expect(await execute()).toMatchObject({ status: 'superseded' });
    expect(records.recordFor(5)).toBeNull();
    expect(fake.sent('sign.transaction')).toEqual([]);
  });

  test('dropped before safe.executed', async () => {
    const atExecuted = [];
    await setup({
      'safe.propose': READY,
      'safe.executed': () => {
        atExecuted.push(records.recordFor(5));
        return {};
      },
    });
    await proposed();
    expect(await execute()).toMatchObject({ status: 'executed' });
    expect(atExecuted).toEqual([null]);
    expect(records.recordFor(5)).toBeNull();
  });

  test("a Safe's deletion forgets it", async () => {
    await setup();
    await proposed();
    records.forget(5);
    expect(records.recordFor(5)).toBeNull();
    expect(binds(SAFE_TX)).toBe(false);
  });

  /** Spies on every fs call that writes; `writes()` lists them as [call, target]. */
  function watchWrites() {
    const calls = ['writeFileSync', 'appendFileSync', 'renameSync', 'copyFileSync', 'openSync', 'mkdirSync', 'writeSync',
      'createWriteStream', 'writeFile', 'appendFile', 'rename', 'copyFile', 'open', 'mkdir', 'write'];
    const promised = ['writeFile', 'appendFile', 'rename', 'copyFile', 'open', 'mkdir'];
    const spies = [
      ...calls.map((name) => [name, jest.spyOn(fs, name)]),
      ...promised.map((name) => [`promises.${name}`, jest.spyOn(fs.promises, name)]),
    ];
    const reading = (name, flags) => /open/i.test(name) && (flags === undefined || flags === 'r' || typeof flags === 'function');
    return {
      writes: () =>
        spies.flatMap(([name, spy]) =>
          spy.mock.calls.filter(([, flags]) => !reading(name, flags)).map(([target]) => [name, String(target)])
        ),
      restore: () => spies.forEach(([, spy]) => spy.mockRestore()),
    };
  }

  test('nothing is written to disk: no write through a decision, its proposal, the signatures and the discard; through an execution, only the simulated journal', async () => {
    await setup({ 'safe.propose': READY });
    const watch = watchWrites();
    try {
      await proposed();
      await transactions.signSafePending(5, undefined, { safeTxHash: SAFE_TX_HASH });
      await transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
      await confirmInPanel();
      expect(watch.writes()).toEqual([]);

      await proposed();
      await execute();
      // The executor's intent goes to the journal (the core's, simulated here
      // in the suite's temp dir); nothing else is written.
      const writes = watch.writes();
      expect(writes.length).toBeGreaterThan(0);
      for (const [name, target] of writes) {
        if (name === 'write' || name === 'writeSync') continue;
        expect(target.startsWith(intentDir)).toBe(true);
      }
    } finally {
      watch.restore();
    }
  });

  test("a restart (or a downgrade to js, a new process): a fresh module holds no record, while the core's board still shows the SafeTx", async () => {
    await setup();
    await proposed();
    let fresh = null;
    jest.isolateModules(() => {
      fresh = require('./approval-records');
    });
    expect(fresh).not.toBe(records);
    expect(fresh.recordFor(5)).toBeNull();
    expect(fresh.binds(5, { address: SAFE, chainId: 100, safeTx: SAFE_TX })).toBe(false);
    expect((await transactions.getSafeSendState(5)).safeTxHash).toBe(SAFE_TX_HASH);
  });

  describe('a crash at each stage leaves no record that could bind another SafeTx', () => {
    async function until(check) {
      for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    }
    /** `running` until the core receives `method`, which it holds; then the core killed. Resolves the failure. */
    async function killedAt(method, running) {
      const failed = running.then(
        () => null,
        (err) => err
      );
      await until(() => fake.sent(method).length > 0);
      fake.kill('SIGKILL');
      return failed;
    }

    test.each([
      ['safe.prepare', () => confirm(panel().approvals), 'none'],
      ['approval.issue', () => confirm(panel().approvals), 'none'],
      ['safe.propose', async () => propose(await decided()), 'none'],
      [
        'safe.discard',
        async () => {
          await proposed();
          return transactions.cancelSafeSend(5, { safeTxHash: SAFE_TX_HASH });
        },
        'none',
      ],
      [
        'safe.execute',
        async () => {
          await proposed();
          return execute();
        },
        'its SafeTx only',
      ],
      [
        'sign.transaction',
        async () => {
          await proposed();
          return execute();
        },
        'its SafeTx only',
      ],
      [
        'safe.executed',
        async () => {
          await proposed();
          return execute();
        },
        'none',
      ],
    ])('the core killed at %s: %s', async (method, run, left) => {
      await setup({ 'safe.propose': READY, [method]: () => undefined });
      const failure = await killedAt(method, run());
      expect(failure).toBeInstanceOf(Error);
      expect(fake.killed).toBe('SIGKILL');
      if (left === 'none') {
        expect(records.recordFor(5)).toBeNull();
        expect(binds(SAFE_TX)).toBe(false);
      } else {
        // The SafeTx is still pending (or its execution held): its record
        // stands, and binds it alone.
        boundToItsSafeTxOnly();
      }
      for (const other of OTHERS) expect(binds(other)).toBe(false);
    });

  });

  describe('a downgrade (the scripted core)', () => {
    test('a core that took no safe_pending (an older cored): the decision recorded, the propose refused, the record dropped, nothing written', async () => {
      await setup({}, { storeMoved: ['vault_meta'] });
      expect(fake.moved).toEqual(['vault_meta']);
      const watch = watchWrites();
      try {
        const token = await decided();
        expect(records.recordFor(5)).toEqual(RECORD);
        await expect(propose(token)).rejects.toThrow();
        expect(records.recordFor(5)).toBeNull();
        expect(watch.writes()).toEqual([]);
      } finally {
        watch.restore();
      }
      expect(fake.methods()).not.toContain('safe_pending.set');
    });

    test("a core before safe.prepare (unknown_method): nothing asked, minted or recorded", async () => {
      await setup({ 'safe.prepare': { error: { code: 'unknown_method', message: 'Unknown method' } } });
      const { approvals, prompts } = panel();
      await expect(confirm(approvals)).rejects.toThrow();
      await expect(confirm(null)).rejects.toThrow();
      expect(prompts).toHaveLength(0);
      expect(methods()).toEqual(['safe.prepare', 'safe.prepare']);
      expect(records.recordFor(5)).toBeNull();
    });
  });
});

describe("main's own path is gone; the hello declares safe3", () => {
  test("main's own start of a SafeTx is gone, and the execution's intent key is the core path's", () => {
    expect(transactions.reserveSafeSend).toBeUndefined();
    expect(transactions.startSafeSend).toBeUndefined();
    expect(coreSends.execIntentKey(100, SAFE_TX_HASH.toUpperCase().replace('0X', '0x'))).toBe(EXEC_KEY);
  });

  test('the hello declares safe3 (PR 7), and the core took it', async () => {
    await setup();
    expect(fake.hello.safe3).toBe(true);
    expect(made.client.hello.safe3).toBe(true);
    expect(fake.safe3).toBe(true);
  });

  test('under it nothing here mints executor-send or the legacy safe-send, or spends one: the core would refuse each', async () => {
    await setup({
      'safe.pending': { states: [READY] },
      'approval.issue': () => ({ token: 'token-x', expires_in_ms: 120000 }),
      'approval.spend': () => ({}),
    });
    // The wallet's send (PR 4a), its execution (PR 4b): the core's own
    // tokens, design 0016's form.
    const { approvals } = panel();
    await confirm(approvals);
    await transactions.executeSafePending(5, { safeTxHash: SAFE_TX_HASH });
    const issued = fake.sent('approval.issue').map((m) => m.params.kind);
    expect(issued.every((kind) => kind === 'safe-send')).toBe(true);
    for (const m of fake.sent('approval.issue')) expect(m.params.payload).toHaveProperty('safe_tx');
    expect(fake.sent('approval.spend')).toEqual([]);
    expect(fake.refused).toEqual([]);
    // What the core refuses under the field, as it answers it.
    const signing = require('../signing-confirmation');
    await expect(
      signing.issueConfirmation(signing.KINDS.EXECUTOR_SEND, 0, {
        chainId: 100,
        to: SAFE,
        value: '0',
        data: '0x',
        gasLimit: '1',
        gasPrice: '1',
      })
    ).rejects.toMatchObject({ code: signing.NOT_CONFIRMED });
    expect(fake.refused.map(({ error }) => error.code)).toEqual(['forbidden']);
    // The legacy form isn't even built: refused in main, unsent.
    const asked = fake.sent('approval.issue').length;
    await expect(signing.issueConfirmation(signing.KINDS.SAFE_SEND, 5, REQUEST)).rejects.toThrow();
    expect(fake.sent('approval.issue')).toHaveLength(asked);
  });
});

describe("the wallet's Safe-send approval of the core's SafeTx", () => {
  // The builders' DOM, as approvals-kinds.test.js's.
  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.children = [];
      this.text = '';
      this.listeners = {};
    }
    set textContent(value) {
      this.text = String(value);
      this.children = [];
    }
    get textContent() {
      return this.text + this.children.map((child) => child.textContent).join(' ');
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
  }
  const render = (view) => {
    const doc = { createElement: (tag) => new Node(tag) };
    const body = new Node('div');
    kinds.KINDS['wallet.safe_send'].render(view, core.createBuilders(doc), body);
    return body.textContent;
  };

  test('shows "Safe transaction #N" beside the recipient, the amount and the data; today\'s view has none', () => {
    const view = {
      account: { index: 5, name: 'Joint', address: SAFE, type: 'safe' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      tx: { to: TO, value: '1000', data: '0x' },
      transfer: null,
    };
    const shown = render({ ...view, safeTx: { nonce: 7 } });
    expect(shown).toMatch(/Safe transaction\s*#7/);
    expect(shown.indexOf('Safe transaction')).toBeLessThan(shown.indexOf(TO));
    expect(render(view)).not.toContain('Safe transaction');
  });
});

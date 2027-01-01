/**
 * A Safe's phone owner signing through the core (phone-owners.js, routed
 * from core-sends.js and core-messages.js; freedom-core design 0016, "Phone
 * owners"; cored 0.35.0; the phone-owners plan's P1), against a scripted
 * core that reads each `safe.*` request as cored does (fake-safe-core.js)
 * through the real CoreClient, vault backend, pending-store copy, approval
 * records and main's bridge, with a fake chrome in place of the openlv
 * session. The core's job request is the one freedom-core fbc2f36d's
 * `safe.json` `phoneOwners` records for the phone owner E of Safe S4 (the
 * flow `two-of-three-phone-owner` and the message `S4-phone-owner`): ethers'
 * getPayload of fc-safe's typed data, as JSON text.
 * - **The step:** `safe.sign_owner` / `safe.message_sign` with `target`, the
 *   chrome's webContents id; the core's request relayed to that chrome as
 *   given, with Gnosis's chain descriptor; `phone.sent` and `phone.result`
 *   with the chrome's id; the core's `{ state }` is the step's answer, and
 *   the phone record's address check is kept (#1078).
 * - **Main's binding, before any chrome message:** a SafeTx's request with
 *   any of the ten fields, the Safe, the chain, the primary type, a type or
 *   field, the method, the owner's address (params[0]) or the params' count
 *   changed is refused: nothing reaches the chrome, the core's job ends as
 *   main's own (REMOTE_USER_CANCELLED); the same for a SafeMessage's, and
 *   its digest; a session whose hash isn't main's SafeMessage for the
 *   page's request is refused before `safe.message_sign`.
 * - **The approval record:** none, SAFE_APPROVAL_NEEDED, unsent; confirmed
 *   again in the approvals document, the owner then signs.
 * - **The phone's refusals:** a refused chain switch ends the job (REMOTE_*),
 *   another account's signature is reported (#1078), the core's Safe
 *   refusals of the answer keep their codes; main's step is held during the
 *   wait and released after; a page's cancel during the wait ends main's
 *   relay first.
 */

jest.mock(
  'electron',
  () => ({
    app: { isPackaged: false, getPath: () => require('os').tmpdir() },
    ipcMain: {
      on: (channel, fn) => (mockMain.handlers[channel] = fn),
      handle: (channel, fn) => (mockMain.handlers[channel] = fn),
    },
    BrowserWindow: {
      fromId: () => null,
      getFocusedWindow: () => mockMain.window,
      getAllWindows: () => [],
    },
    webContents: { fromId: () => null },
  }),
  { virtual: true }
);
jest.mock('../../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockCore = { made: null };
jest.mock('../../core/core-process', () => ({
  getCoreClient: () => mockCore.made?.client ?? null,
  getLedgerRelay: () => null,
}));
// The chrome of the window main relays to: what it was sent, and its IPC.
const mockMain = { handlers: {}, sent: [], toChrome: [], window: null };
const mockChecks = [];
// freedom-core fbc2f36d's vectors/safe.json: S4 (owners D, A, E; 2 of 3),
// the vault owner A and the phone owner E.
const mockRecords = {
  0: { index: 0, name: 'Main Wallet', address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', type: 'mnemonic' },
  6: { index: 6, name: 'Phone', address: '0x44f649fc8Dc77694E6ABEF1aA966983Dd6ED7C64', type: 'remote' },
  5: {
    index: 5,
    name: 'Joint',
    address: '0x2E2dDB1Ada1CF7145ca4157Cf9ca67B4596153FC',
    type: 'safe',
    owners: [0, 6],
    threshold: 2,
    deployed: { 100: { verified: true } },
  },
};
jest.mock('../../identity-manager', () => ({
  getWalletRecord: (index) => mockRecords[index] ?? null,
  getDerivedWallets: async () => Object.values(mockRecords),
  recordLedgerAddressCheck: () => {},
  recordRemoteAddressCheck: (index, matched) => mockChecks.push([index, matched]),
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// The wallet's accounts, as the identity core answers `accounts.resolve`
// over these records (freedom-browser #1566): the panel's labels.
jest.mock('../account-resolve', () => {
  const core = require('../../../../test/helpers/accounts-resolve-core');
  return core.accountResolveFor(() => core.metaOf(Object.values(mockRecords)), { unlocked: true });
});
const mockPanel = { approvals: null };
jest.mock('../../approvals/wallet-approvals', () => ({
  ...jest.requireActual('../../approvals/wallet-approvals'),
  getWalletApprovals: () => mockPanel.approvals,
}));
jest.mock('../rpc-manager', () => ({
  getKeylessRpcUrls: () => ['https://rpc.gnosischain.com'],
  cachedApiKeys: () => new Map(),
  retiredApiKeys: () => [],
}));
jest.mock('../../vault-timer', () => ({ resetVaultAutoLockTimer: () => {} }));

const { getIcapAddress } = require('ethers');
const { SESSION_ID, phoneJob, startSafeCore } = require('../../../../test/helpers/fake-safe-core');
const { ledgerVectors, ledgerVectorsRequired } = require('../../../../test/helpers/ledger-vectors');
const { safeMessageDigest, safeMessageTypedData, safeTxTypedData } = require('../ledger/apdu-binding');
const { _internal } = require('../../core/vault-backend');
const { createWalletApprovals } = require('../../approvals/wallet-approvals');
require('../../../../test/helpers/fake-phone-panels').installFakePhonePanels();
const bridge = require('../remote/bridge');
const coreSends = require('./core-sends');
const coreMessages = require('./core-messages');
const records = require('./approval-records');
const safeApprovals = require('./safe-approvals');
const pendingStore = require('./pending-store');
const signing = require('../signing-confirmation');
const { bindsRequest } = require('./phone-owners');
// Main holds the core's built-in chains (networks/core-builtins.js), as once
// the core has started: Gnosis's RPCs go with a phone's job.
require('../../../../test/helpers/core-builtins').useCoreBuiltins();

bridge.registerRemoteSignerIpc();

const SAFE_INDEX = 5;
const PHONE_INDEX = 6;
const VAULT_INDEX = 0;
const PANEL = 42;
const SAFE = mockRecords[SAFE_INDEX].address;
// The Safe as main expects it to sign (`expect`, freedom-core #702), sent
// with each step the pinned core takes it on.
const SAFE_EXPECT = Object.freeze({ address: SAFE, kind: 'safe' });
const PHONE = mockRecords[PHONE_INDEX].address;
const ZERO = '0x' + '00'.repeat(20);
const PAGE = { origin: 'https://dapp.example', top_origin: 'https://dapp.example', frame: 0, navigation: 1 };

// safe.json `phoneOwners.flows[0]` (two-of-three-phone-owner): the pending
// entry's fields and hash, and the job's request (`phone.payload`).
const SAFE_TX = Object.freeze({
  to: '0x58A57ed9d8d624cBD12e2C467D34787555bB1b25',
  value: '250000000000000000',
  data: '0x',
  operation: 0,
  baseGas: '0',
  gasPrice: '0',
  gasToken: ZERO,
  refundReceiver: ZERO,
  nonce: 2,
  safeTxGas: '0',
});
const SAFE_TX_HASH = '0xb24fcce1e092d3651001609b7eda52eefe48209f54a5bf1ecd6019dd5f7a3780';
const DOMAIN_TYPE = [
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];
const TX_PAYLOAD = Object.freeze({
  types: {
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
    EIP712Domain: DOMAIN_TYPE,
  },
  domain: { chainId: '0x64', verifyingContract: SAFE.toLowerCase() },
  primaryType: 'SafeTx',
  message: {
    to: '0x58a57ed9d8d624cbd12e2c467d34787555bb1b25',
    value: '250000000000000000',
    data: '0x',
    operation: '0',
    safeTxGas: '0',
    baseGas: '0',
    gasPrice: '0',
    gasToken: ZERO,
    refundReceiver: ZERO,
    nonce: '2',
  },
});
// safe.json `phoneOwners.messages[0]` (S4-phone-owner): the page's request,
// the session's hash, and the job's request.
const MESSAGE_REQUEST = Object.freeze({ method: 'personal_sign', params: ['From a phone', SAFE] });
const MESSAGE_HASH = '0xa868e4c0db33ae70a83ffe9833bfe35359bb13f4d17798ec5a9f4f014b85cece';
const DIGEST = '0x585d23e3164aa13bcc0206c4f2b7752e41567d4885ce2447c4dccc7e9b438972';
const MESSAGE_PAYLOAD = Object.freeze({
  types: { SafeMessage: [{ name: 'message', type: 'bytes' }], EIP712Domain: DOMAIN_TYPE },
  domain: { chainId: '0x64', verifyingContract: SAFE.toLowerCase() },
  primaryType: 'SafeMessage',
  message: { message: DIGEST },
});

const copy = (value) => JSON.parse(JSON.stringify(value));
/** The core's job request: `eth_signTypedData_v4 [owner, payload as JSON text]`, `edit` applied. */
function jobRequest(payload, edit = () => {}) {
  const request = { method: 'eth_signTypedData_v4', params: [PHONE, copy(payload)] };
  edit(request, request.params[1]);
  if (request.params.length > 1 && typeof request.params[1] === 'object') {
    request.params[1] = JSON.stringify(request.params[1]);
  }
  return request;
}

const owner = (index, signed) => ({ index, address: mockRecords[index].address, type: mockRecords[index].type, signed });
const board = (phoneSigned = false) => ({
  safeIndex: SAFE_INDEX,
  chainId: 100,
  safeTxHash: SAFE_TX_HASH,
  threshold: 2,
  collected: phoneSigned ? 2 : 1,
  owners: [owner(VAULT_INDEX, true), owner(PHONE_INDEX, phoneSigned)],
  executorIndex: 0,
  display: null,
  call: { to: SAFE_TX.to, value: SAFE_TX.value, data: SAFE_TX.data },
  createdAt: 1764300000000,
  status: 'awaiting',
});
const entryOf = (overrides = {}) => ({
  chainId: 100,
  safeAddress: SAFE,
  safeTxData: { ...SAFE_TX },
  safeTxHash: SAFE_TX_HASH,
  threshold: 2,
  signatures: [],
  createdAt: 1764300000000,
  coreProposal: { chainId: 100, safeAddress: SAFE, safeTxHash: SAFE_TX_HASH },
  ...overrides,
});
const recordApproval = () =>
  records.record(SAFE_INDEX, { address: SAFE, chainId: 100, safeTx: { ...SAFE_TX }, safeTxHash: SAFE_TX_HASH });

// The scripted core's world.
const world = {};
function resetWorld() {
  Object.assign(world, {
    entry: entryOf(),
    board: board(false),
    phoneSigned: false,
    txRequest: jobRequest(TX_PAYLOAD),
    messageRequest: jobRequest(MESSAGE_PAYLOAD),
    messageHash: MESSAGE_HASH,
    messageCollected: 1,
    // phone.result for a signature: the core's answer (`{ state }`), or a refusal.
    result: null,
    // What the phone signs: the SafeTx, or the session's message.
    signing: null,
    // A step's own answer, in place of the scripted core's (a faulty core's).
    stepAnswer: undefined,
  });
}

function messageState() {
  return {
    safeIndex: SAFE_INDEX,
    kind: 'message',
    chainId: 100,
    hash: world.messageHash,
    threshold: 2,
    collected: world.messageCollected,
    owners: [owner(VAULT_INDEX, true), owner(PHONE_INDEX, world.messageCollected > 1)],
    display: { method: 'personal_sign' },
    createdAt: 1764300000000,
    complete: world.messageCollected >= 2,
  };
}

function script(message) {
  const phone = message.params?.owner === PHONE_INDEX;
  switch (message.method) {
    case 'safe_pending.list':
      return { indices: world.entry ? [SAFE_INDEX] : [] };
    case 'safe_pending.get':
      return { entry: message.params.index === SAFE_INDEX ? world.entry : null };
    case 'safe.pending':
      return { states: world.entry ? [world.board] : [] };
    case 'safe.sign_owner':
      if (world.stepAnswer !== undefined) return world.stepAnswer;
      return phone && !world.phoneSigned ? phoneJob(world.txRequest) : world.board;
    case 'safe.message_start':
      return { session: SESSION_ID, state: messageState() };
    case 'safe.message_sign':
      if (world.stepAnswer !== undefined) return world.stepAnswer;
      return phone ? phoneJob(world.messageRequest) : messageState();
    case 'safe.message_cancel':
      return {};
    case 'phone.sent':
      return {};
    case 'phone.result': {
      const { error } = message.params;
      // The phone's refusals as fc-approval's `map_error` reads them.
      if (error) return { outcome: 'failed', code: RPC_CODES[error.rpc_code] ?? error.code ?? 'REMOTE_UNKNOWN' };
      if (world.result) return world.result;
      if (world.signing === 'message') {
        world.messageCollected = 2;
        return { state: messageState() };
      }
      world.phoneSigned = true;
      world.board = board(true);
      return { state: world.board };
    }
    default:
      return { error: { code: 'unknown_method', message: 'not scripted' } };
  }
}

const RPC_CODES = { 4001: 'REMOTE_USER_REJECTED', 4100: 'REMOTE_WRONG_ACCOUNT', 4200: 'REMOTE_UNSUPPORTED' };

let made = null;
async function setup() {
  made = await startSafeCore({ log: { info() {}, warn() {}, error() {} }, script });
  mockCore.made = made;
  return made.cores[0];
}
const core = () => made.cores[made.cores.length - 1];
const coreMethods = () => core().methods();

const tick = () => new Promise(setImmediate);
async function until(check, what) {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}
const requestsToPanel = () => mockMain.sent.filter((m) => m.channel === 'phone:job');
const from = (id = PANEL) => ({ sender: { id } });
const markSent = (jobId, id = PANEL) => mockMain.handlers['phone:request-sent'](from(id), { jobId });
const respond = (jobId, answer, id = PANEL) => mockMain.handlers['phone:response'](from(id), { jobId, ...answer });
/** The job the bridge relayed to the chrome, once it has. */
async function relayedJob() {
  await until(() => requestsToPanel().length > 0, 'the relay to the chrome');
  return requestsToPanel().at(-1).payload;
}
/**
 * A step main refuses before the chrome: it settles with nothing relayed.
 * One whose request reached the chrome fails at once (its job answered, so
 * the step ends) rather than waiting out the phone. Resolves its error.
 */
async function refusedUnrelayed(step) {
  let settled = false;
  const outcome = step.then(
    () => null,
    (err) => err
  );
  outcome.then(() => (settled = true));
  await until(() => settled || requestsToPanel().length > 0, 'the step to end or relay');
  const relayed = requestsToPanel();
  if (relayed.length) respond(relayed[0].payload.jobId, { error: { code: 'REMOTE_USER_CANCELLED' } });
  expect(relayed).toEqual([]);
  return outcome;
}

/** The phone answers the relayed job with a signature (the core checks it). */
async function phoneSigns() {
  const job = await relayedJob();
  await expect(markSent(job.jobId)).resolves.toEqual({ allowed: true });
  respond(job.jobId, { result: '0x' + '11'.repeat(65) });
  return job;
}

/** The approvals document's panel for `wallet.safe_send`, approving. */
function panel() {
  const prompts = [];
  mockPanel.approvals = createWalletApprovals({
    walletPrompt: jest.fn(async (windowId, spec) => {
      prompts.push({ windowId, ...spec });
      return { approve: true, choices: {} };
    }),
    chromeWindowOf: () => null,
    chainName: () => 'Gnosis Chain',
    nativeSymbol: () => 'xDAI',
    checkFees: jest.fn(async () => null),
    checkAtApproval: jest.fn(async () => ({ askAgain: false })),
  });
  return { approvals: mockPanel.approvals, prompts };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  resetWorld();
  coreSends._reset();
  records._reset();
  signing._reset();
  safeApprovals._reset();
  pendingStore._reset();
  _internal.reset();
  mockChecks.length = 0;
  mockMain.sent = [];
  // The window main relays to: its chrome (41), which gets nothing, and its
  // phone panel (PANEL), which gets the job (freedom-core design 0012, PHN-3).
  mockMain.window = {
    id: 1,
    isDestroyed: () => false,
    webContents: { id: 41, isDestroyed: () => false, send: () => mockMain.toChrome.push(true) },
    panelContents: { id: PANEL, isDestroyed: () => false, send: (channel, payload) => mockMain.sent.push({ channel, payload }) },
  };
  mockMain.toChrome = [];
  mockPanel.approvals = null;
});

afterEach(async () => {
  console.warn.mockRestore();
  if (!made) return;
  await made.client.stop();
  made = null;
  mockCore.made = null;
});

describe("a phone owner's SafeTx", () => {
  test("safe.sign_owner names the chrome; the core's request goes to it as given, with Gnosis's chain; { state } is the board's", async () => {
    await setup();
    recordApproval();
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    const job = await phoneSigns();
    const state = await signed;
    expect(core().sent('safe.sign_owner').map((m) => m.params)).toEqual([
      { safe: SAFE_INDEX, owner: PHONE_INDEX, safe_tx_hash: SAFE_TX_HASH, target: PANEL, expect: SAFE_EXPECT },
    ]);
    // The core's own request, never main's rebuilt one, under the core's job id.
    const [{ params: opened }] = core().sent('phone.sent');
    expect(job).toEqual({
      jobId: opened.job,
      walletIndex: PHONE_INDEX,
      address: PHONE,
      method: 'eth_signTypedData_v4',
      params: world.txRequest.params,
      chain: expect.objectContaining({ chainId: '0x64', rpcUrls: ['https://rpc.gnosischain.com'] }),
      kind: 'signing',
      relays: expect.any(Array),
    });
    expect(core().sent('phone.sent').map((m) => [m.params, m.context.caller])).toEqual([
      [{ job: job.jobId, sender: PANEL }, 'chrome'],
    ]);
    expect(core().sent('phone.result').map((m) => [m.params, m.context.caller])).toEqual([
      [{ job: job.jobId, sender: PANEL, result: '0x' + '11'.repeat(65) }, 'chrome'],
    ]);
    expect(state).toMatchObject({ safeIndex: SAFE_INDEX, collected: 2, safeTxHash: SAFE_TX_HASH });
    expect(state.owners.find((o) => o.index === PHONE_INDEX).signed).toBe(true);
    expect(mockChecks).toEqual([[PHONE_INDEX, true]]);
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  // freedom-core #702: a phone owner's signature names the Safe as `expect`
  // (its address, kind `safe`), which covers its owners; sent once the core
  // is pinned at freedom-cored 0.48.0.
  test("the phone owner's safe.sign_owner passes the Safe on as `expect`, naming the chrome", async () => {
    await setup();
    recordApproval();
    const signOwner = jest.spyOn(require('../../core/vault-backend').vaultBackend.safe, 'signOwner');
    try {
      const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
      await phoneSigns();
      await signed;
      expect(signOwner).toHaveBeenCalledTimes(1);
      const [params] = signOwner.mock.calls[0];
      expect(params).toMatchObject({ owner: PHONE_INDEX, target: PANEL });
      expect(params.expect).toEqual({ address: SAFE, kind: 'safe' });
    } finally {
      signOwner.mockRestore();
    }
  });

  test("main holds the Safe's step through the phone's wait: a discard is SAFE_BUSY until the job settles", async () => {
    await setup();
    recordApproval();
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    const job = await relayedJob();
    await expect(coreSends.discard(SAFE_INDEX, { safeTxHash: SAFE_TX_HASH })).rejects.toMatchObject({ code: 'SAFE_BUSY' });
    expect(coreMethods()).not.toContain('safe.discard');
    // The user closes the QR: the job ends, quietly, and the Safe is free.
    respond(job.jobId, { error: { code: 'REMOTE_USER_CANCELLED' } });
    await expect(signed).rejects.toMatchObject({ code: 'REMOTE_USER_CANCELLED' });
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  test('an owner that signed already: the state as the core answers it, nothing relayed', async () => {
    await setup();
    recordApproval();
    world.phoneSigned = true;
    world.board = board(true);
    const state = await coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    expect(state.collected).toBe(2);
    expect(requestsToPanel()).toEqual([]);
    expect(coreMethods()).not.toContain('phone.result');
  });

  test('a vault owner names no target and takes no phone path', async () => {
    await setup();
    await coreSends.signOwner(SAFE_INDEX, VAULT_INDEX, { safeTxHash: SAFE_TX_HASH });
    expect(core().sent('safe.sign_owner').map((m) => m.params)).toEqual([
      { safe: SAFE_INDEX, owner: VAULT_INDEX, safe_tx_hash: SAFE_TX_HASH, expect: SAFE_EXPECT },
    ]);
    expect(requestsToPanel()).toEqual([]);
  });

  // Codex's eighth look at #1566: the core takes a phone owner's address
  // stored without `0x`, or as ICAP, and gives it in its board's state as
  // stored. Main's own form of it is the checksummed one: the phone is
  // asked under it, and the core's request binds it.
  test.each([
    ['without 0x', PHONE.slice(2)],
    ['as ICAP', getIcapAddress(PHONE)],
  ])("a phone owner's address stored %s: the job relayed under its checksummed form, the phone's signature kept", async (_label, stored) => {
    const saved = mockRecords[PHONE_INDEX];
    mockRecords[PHONE_INDEX] = { ...saved, address: stored };
    try {
      await setup();
      recordApproval();
      const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
      const job = await phoneSigns();
      expect(job).toMatchObject({ walletIndex: PHONE_INDEX, address: PHONE, params: world.txRequest.params });
      const state = await signed;
      expect(state.owners.find((o) => o.index === PHONE_INDEX)).toMatchObject({ address: stored, signed: true });
      expect(mockChecks).toEqual([[PHONE_INDEX, true]]);
    } finally {
      mockRecords[PHONE_INDEX] = saved;
    }
  });

  // The phone-owners plan's P1: each change of the core's request is
  // refused before any chrome message, and the core's job ends as main's own.
  const FIELD_CHANGES = [
    ['to', (p) => (p.message.to = '0x' + '77'.repeat(20))],
    ['value', (p) => (p.message.value = '250000000000000001')],
    ['data', (p) => (p.message.data = '0x00')],
    ['operation', (p) => (p.message.operation = '1')],
    ['safeTxGas', (p) => (p.message.safeTxGas = '1')],
    ['baseGas', (p) => (p.message.baseGas = '1')],
    ['gasPrice', (p) => (p.message.gasPrice = '1')],
    ['gasToken', (p) => (p.message.gasToken = '0x' + '01'.repeat(20))],
    ['refundReceiver', (p) => (p.message.refundReceiver = '0x' + '01'.repeat(20))],
    ['nonce', (p) => (p.message.nonce = '3')],
  ];
  const TX_CHANGES = [
    ...FIELD_CHANGES.map(([field, edit]) => [`the field ${field}`, (_r, p) => edit(p)]),
    ['the Safe', (_r, p) => (p.domain.verifyingContract = '0x' + '12'.repeat(20))],
    ['the chain', (_r, p) => (p.domain.chainId = '0x1')],
    ['the primary type', (_r, p) => (p.primaryType = 'EIP712Domain')],
    ['an extra type', (_r, p) => (p.types.Extra = [{ name: 'x', type: 'uint256' }])],
    ['an extra field', (_r, p) => {
      p.types.SafeTx.push({ name: 'extra', type: 'uint256' });
      p.message.extra = '0';
    }],
    ['a field missing', (_r, p) => {
      p.types.SafeTx.pop();
      delete p.message.nonce;
    }],
    ["a field's type", (_r, p) => (p.types.SafeTx[1].type = 'uint128')],
    ['the fields in another order', (_r, p) => p.types.SafeTx.reverse()],
    ["the domain's type", (_r, p) => p.types.EIP712Domain.unshift({ name: 'name', type: 'string' })],
    ['a domain field more', (_r, p) => (p.domain.name = 'Safe')],
    ['a member more', (_r, p) => (p.extra = 1)],
    ['the method (v3)', (r) => (r.method = 'eth_signTypedData_v3')],
    ['the method (personal_sign)', (r) => (r.method = 'personal_sign')],
    ["the owner's address (params[0]): the vault owner's", (r) => (r.params[0] = mockRecords[VAULT_INDEX].address)],
    ['a third param', (r) => r.params.push('extra')],
    ['one param', (r) => r.params.splice(0, 1)],
    ['typed data that is no JSON', (r) => (r.params[1] = '{not json')],
    // The same 20 bytes, but a checksum ethers refuses: no hash to compare.
    ['an address with a wrong checksum', (_r, p) => (p.message.to = '0x58A57ed9d8d624cBD12e2C467D34787555bB1B25')],
  ];

  test.each(TX_CHANGES)('the core\'s request with %s: refused before the chrome, the job ended as main\'s own', async (_name, edit) => {
    await setup();
    recordApproval();
    world.txRequest = jobRequest(TX_PAYLOAD, edit);
    const err = await refusedUnrelayed(coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH }));
    expect(err?.message).toBe("The identity core's request isn't the one approved, so the phone wasn't asked");
    const [{ params: ended, context }] = core().sent('phone.result');
    expect(ended).toMatchObject({ sender: PANEL, error: { code: 'REMOTE_USER_CANCELLED' } });
    expect(context.caller).toBe('shell');
    expect(coreMethods()).not.toContain('phone.sent');
    expect(mockChecks).toEqual([]);
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  test("integers, addresses and the chain compared as values: main's own form of the same SafeTx passes", async () => {
    await setup();
    recordApproval();
    // Checksummed addresses, JSON integers, a decimal chain: as the reference's typed data has them.
    world.txRequest = jobRequest(TX_PAYLOAD, (_r, p) => {
      p.domain = { chainId: 100, verifyingContract: SAFE };
      p.message = { ...SAFE_TX };
    });
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    await expect(signed).resolves.toMatchObject({ collected: 2 });
  });

  test('no approval record: SAFE_APPROVAL_NEEDED, nothing sent', async () => {
    await setup();
    const err = await refusedUnrelayed(coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH }));
    expect(err).toMatchObject({
      code: 'SAFE_APPROVAL_NEEDED',
      message: 'Confirm this transaction again before this phone signs it',
    });
    expect(coreMethods()).not.toContain('safe.sign_owner');
  });

  test('confirmed again in the approvals document, nothing minted: the phone owner then signs', async () => {
    await setup();
    const { approvals, prompts } = panel();
    await expect(coreSends.confirmAgain({ approvals, windowId: 1, safeIndex: SAFE_INDEX, safeTxHash: SAFE_TX_HASH })).resolves.toBe(true);
    expect(prompts).toHaveLength(1);
    expect(coreMethods()).not.toContain('approval.issue');
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    await expect(signed).resolves.toMatchObject({ collected: 2 });
    expect(core().sent('safe.sign_owner')).toHaveLength(1);
  });

  test("an entry for another Safe: refused before safe.sign_owner, in the phone's words", async () => {
    await setup();
    recordApproval();
    world.entry = entryOf({ safeAddress: '0x' + '12'.repeat(20) });
    await expect(coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH })).rejects.toThrow(
      "The identity core's request isn't the one approved, so the phone wasn't asked"
    );
    expect(coreMethods()).not.toContain('safe.sign_owner');
  });

  test('a refused switch to Gnosis ends the job: the phone\'s refusal, nothing signed, the Safe free', async () => {
    await setup();
    recordApproval();
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    const job = await relayedJob();
    respond(job.jobId, { attempt: 1, error: { rpcCode: 4001, message: 'User rejected the request.' } });
    await expect(signed).rejects.toMatchObject({ code: 'REMOTE_USER_REJECTED' });
    expect(core().sent('phone.result').map((m) => m.params.error)).toEqual([
      { rpc_code: 4001, message: 'User rejected the request.' },
    ]);
    expect(coreMethods()).not.toContain('phone.sent');
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  test("another account's signature: the core's wrong_account, reported on the phone's record (#1078)", async () => {
    await setup();
    recordApproval();
    world.result = { error: { code: 'not_authorized', message: 'wrong account', data: { reason: 'wrong_account' } } };
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    await expect(signed).rejects.toMatchObject({ code: 'REMOTE_WRONG_ACCOUNT' });
    expect(mockChecks).toEqual([[PHONE_INDEX, false]]);
  });

  test("the phone's wallet answering 4100 (another account selected): reported on the phone's record too", async () => {
    await setup();
    recordApproval();
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    const job = await relayedJob();
    await markSent(job.jobId);
    respond(job.jobId, { error: { rpcCode: 4100, message: 'Unauthorized' } });
    await expect(signed).rejects.toMatchObject({ code: 'REMOTE_WRONG_ACCOUNT' });
    expect(mockChecks).toEqual([[PHONE_INDEX, false]]);
  });

  test.each([
    ['SAFE_DISCARDED', 'The request was discarded while the signature was being made', 'SAFE_DISCARDED'],
    ['not_proposed', 'not proposed', 'SAFE_NOT_PROPOSED'],
    ['store_full', 'full', 'SAFE_STORE_FULL'],
  ])("the core's refusal of the answer (%s) keeps the Safe's code", async (safe, message, code) => {
    await setup();
    recordApproval();
    world.result = { error: { code: 'invalid_argument', message, data: { safe } } };
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    await expect(signed).rejects.toMatchObject({ code });
    expect(mockChecks).toEqual([]);
  });

  // Codex r1 on #1403: a faulty core relays the right request, takes the
  // phone's signature, and answers another transaction's state. Refused:
  // nothing of it is kept or shown, and the address check isn't reported.
  test.each([
    ['another SafeTx', () => ({ ...board(true), safeTxHash: '0x' + 'ab'.repeat(32) })],
    ['another Safe', () => ({ ...board(true), safeIndex: SAFE_INDEX + 1 })],
    ['no hash', () => ({ ...board(true), safeTxHash: undefined })],
  ])("a faulty core's state after the phone's signature (%s): refused, nothing kept, no address check", async (_, state) => {
    await setup();
    recordApproval();
    const before = coreSends.cachedState(SAFE_INDEX);
    world.result = { state: state() };
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    await expect(signed).rejects.toThrow("The identity core answered no state for the phone's signature");
    expect(mockChecks).toEqual([]);
    expect(coreSends.cachedState(SAFE_INDEX)).toEqual(before);
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  // Codex r2 on #1403: the same with safe.sign_owner's own answer, the
  // owner-signed-already path (no job), and one that is neither.
  test.each([
    ['another SafeTx', () => ({ ...board(true), safeTxHash: '0x' + 'ab'.repeat(32) })],
    ['another Safe', () => ({ ...board(true), safeIndex: SAFE_INDEX + 1 })],
    ['no hash', () => ({ ...board(true), safeTxHash: undefined })],
    ['neither a job nor a state', () => ({ ok: true })],
    ['nothing', () => null],
  ])("a faulty core's answer to safe.sign_owner itself (%s): refused, nothing relayed or kept, no address check", async (_, answer) => {
    await setup();
    recordApproval();
    const before = coreSends.cachedState(SAFE_INDEX);
    world.stepAnswer = answer();
    await expect(coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH })).rejects.toThrow(
      "The identity core answered no state for the phone's signature"
    );
    expect(requestsToPanel()).toEqual([]);
    expect(mockChecks).toEqual([]);
    expect(coreSends.cachedState(SAFE_INDEX)).toEqual(before);
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  test("a failed flush: the board's state with durable: false, as the core answered it", async () => {
    await setup();
    recordApproval();
    world.result = { state: { ...board(true), durable: false } };
    const signed = coreSends.signOwner(SAFE_INDEX, PHONE_INDEX, { safeTxHash: SAFE_TX_HASH });
    await phoneSigns();
    const state = await signed;
    expect(state.collected).toBe(2);
    expect(state).not.toHaveProperty('durable');
  });
});

describe("a phone owner's SafeMessage", () => {
  async function startSession() {
    return coreMessages.start({
      safeIndex: SAFE_INDEX,
      request: MESSAGE_REQUEST,
      display: { method: 'personal_sign' },
      requester: null,
      authorization: { token: 'tok', handle: 'hdl' },
      page: PAGE,
    });
  }

  test("safe.message_sign names the chrome; the core's request goes to it as given; { state } is the session's", async () => {
    await setup();
    const session = await startSession();
    world.signing = 'message';
    const signed = coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token);
    const job = await phoneSigns();
    const state = await signed;
    expect(core().sent('safe.message_sign').map((m) => m.params)).toEqual([
      { safe: SAFE_INDEX, session: SESSION_ID, owner: PHONE_INDEX, target: PANEL, expect: SAFE_EXPECT },
    ]);
    expect(job.params).toEqual(world.messageRequest.params);
    expect(job.chain).toMatchObject({ chainId: '0x64' });
    expect(state).toMatchObject({ kind: 'message', collected: 2, complete: true, token: session.token });
    expect(mockChecks).toEqual([[PHONE_INDEX, true]]);
  });

  // freedom-core #702, as for its SafeTx above.
  test("the phone owner's safe.message_sign passes the Safe on as `expect`, naming the chrome", async () => {
    await setup();
    const session = await startSession();
    world.signing = 'message';
    const messageSign = jest.spyOn(require('../../core/vault-backend').vaultBackend.safe, 'messageSign');
    try {
      const signed = coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token);
      await phoneSigns();
      await signed;
      expect(messageSign).toHaveBeenCalledTimes(1);
      const [params] = messageSign.mock.calls[0];
      expect(params).toMatchObject({ owner: PHONE_INDEX, target: PANEL });
      expect(params.expect).toEqual({ address: SAFE, kind: 'safe' });
    } finally {
      messageSign.mockRestore();
    }
  });

  test.each([
    ['another hash', () => ({ ...messageState(), collected: 2, hash: '0x' + 'cd'.repeat(32) })],
    ['another Safe', () => ({ ...messageState(), collected: 2, safeIndex: SAFE_INDEX + 1 })],
    ['not a message', () => ({ ...messageState(), collected: 2, kind: 'tx' })],
  ])("a faulty core's state after the phone's signature (%s): refused, no address check", async (_, state) => {
    await setup();
    const session = await startSession();
    world.signing = 'message';
    world.result = { state: state() };
    const signed = coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token);
    await phoneSigns();
    await expect(signed).rejects.toThrow("The identity core answered no state for the phone's signature");
    expect(mockChecks).toEqual([]);
  });

  test.each([
    ['another hash', () => ({ ...messageState(), hash: '0x' + 'cd'.repeat(32) })],
    ['another Safe', () => ({ ...messageState(), safeIndex: SAFE_INDEX + 1 })],
    ['not a message', () => ({ ...messageState(), kind: 'tx' })],
    ['neither a job nor a state', () => ({ ok: true })],
  ])("a faulty core's answer to safe.message_sign itself (%s): refused in the module's words, nothing relayed", async (_, answer) => {
    await setup();
    const session = await startSession();
    world.stepAnswer = answer();
    await expect(coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token)).rejects.toThrow(
      "The identity core answered no state for the phone's signature"
    );
    expect(requestsToPanel()).toEqual([]);
    expect(mockChecks).toEqual([]);
  });

  const MESSAGE_CHANGES = [
    ['the method', (r) => (r.method = 'eth_signTypedData')],
    ["the owner's address (params[0])", (r) => (r.params[0] = mockRecords[VAULT_INDEX].address)],
    ['a third param', (r) => r.params.push(PHONE)],
    ['the Safe', (_r, p) => (p.domain.verifyingContract = '0x' + '12'.repeat(20))],
    ['the chain', (_r, p) => (p.domain.chainId = 1)],
    ['the primary type', (_r, p) => (p.primaryType = 'SafeTx')],
    ['a type more', (_r, p) => (p.types.Extra = [{ name: 'x', type: 'bytes' }])],
    ['a field more', (_r, p) => {
      p.types.SafeMessage.push({ name: 'extra', type: 'bytes' });
      p.message.extra = '0x';
    }],
    ["the field's type", (_r, p) => (p.types.SafeMessage[0].type = 'bytes32')],
    ['the digest', (_r, p) => (p.message.message = '0x' + '00'.repeat(32))],
  ];

  test.each(MESSAGE_CHANGES)("the core's request with %s: refused before the chrome, the job ended", async (_name, edit) => {
    await setup();
    const session = await startSession();
    world.messageRequest = jobRequest(MESSAGE_PAYLOAD, edit);
    const err = await refusedUnrelayed(coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token));
    expect(err?.message).toBe("The identity core's signature request isn't the page's, so the phone wasn't asked");
    expect(core().sent('phone.result').map((m) => [m.params.error, m.context.caller])).toEqual([
      [{ code: 'REMOTE_USER_CANCELLED' }, 'shell'],
    ]);
    expect(safeApprovals.stepRunning(SAFE_INDEX)).toBe(false);
  });

  test("a session whose hash isn't main's SafeMessage for the page's request: refused before safe.message_sign", async () => {
    await setup();
    world.messageHash = safeMessageTypedData({ safeAddress: SAFE, digest: '0x' + 'ab'.repeat(32) }).hash;
    const session = await startSession();
    const err = await refusedUnrelayed(coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token));
    expect(err?.message).toBe("The identity core's signature request isn't the page's, so the phone wasn't asked");
    expect(coreMethods()).not.toContain('safe.message_sign');
  });

  test("a cancel while the phone waits ends main's relay first (the QR closed, the job ended), then goes to the core", async () => {
    await setup();
    const session = await startSession();
    const signed = coreMessages.sign(SAFE_INDEX, PHONE_INDEX, session.token);
    const job = await relayedJob();
    await coreMessages.cancel(SAFE_INDEX, session.token);
    await expect(signed).rejects.toMatchObject({ code: 'REMOTE_USER_CANCELLED' });
    expect(mockMain.sent.map((m) => m.channel).filter((channel) => channel !== 'phone:show')).toEqual(['phone:job', 'phone:abort']);
    // The chrome got nothing of the job (PHN-3).
    expect(mockMain.toChrome).toEqual([]);
    const methods = coreMethods();
    expect(methods.indexOf('phone.result')).toBeLessThan(methods.indexOf('safe.message_cancel'));
    expect(core().sent('phone.result').map((m) => [m.params, m.context.caller])).toEqual([
      [{ job: job.jobId, sender: PANEL, error: { code: 'REMOTE_USER_CANCELLED' } }, 'shell'],
    ]);
    // A late answer from the chrome reaches nothing.
    respond(job.jobId, { result: '0x' + '11'.repeat(65) });
    await tick();
    expect(core().sent('phone.result')).toHaveLength(1);
  });
});

// The core's own requests (freedom-core's vectors at CI's pin): every phone
// owner's job in safe.json `phoneOwners` passes main's binding of what it
// holds, and one byte of each changed doesn't.
const safeVectors = ledgerVectors('safe.json');
const describeVectors = safeVectors?.phoneOwners || ledgerVectorsRequired ? describe : describe.skip;
describeVectors("the core's phone-owner requests (safe.json phoneOwners)", () => {
  const vectors = () => {
    if (!safeVectors?.phoneOwners) throw new Error('safe.json has no phoneOwners: freedom-core before 0.35.0?');
    return safeVectors.phoneOwners;
  };
  const E = mockRecords[PHONE_INDEX].address;
  const request = (payload) => ({ method: 'eth_signTypedData_v4', params: [E, JSON.stringify(payload)] });

  test("each SafeTx flow's request binds main's typed data for the pending entry's fields", () => {
    const flows = vectors().flows;
    expect(flows.length).toBeGreaterThan(0);
    for (const flow of flows) {
      const { pending } = flow.steps.find((step) => step.step === 'start');
      const own = safeTxTypedData({ safeAddress: pending.safeAddress, safeTx: pending.safeTxData });
      for (const { phone } of flow.steps.filter((step) => step.phone)) {
        expect(own.hash).toBe(phone.hash);
        expect(bindsRequest(request(phone.payload), { address: E, ...own })).toBe(true);
        const changed = copy(phone.payload);
        changed.message.nonce = String(Number(changed.message.nonce) + 1);
        expect(bindsRequest(request(changed), { address: E, ...own })).toBe(false);
      }
    }
  });

  test("each SafeMessage's request binds main's SafeMessage for the page's request", () => {
    for (const message of vectors().messages) {
      const own = safeMessageTypedData({ safeAddress: message.safe.address, digest: safeMessageDigest(message.request) });
      expect(own.hash).toBe(message.hash);
      expect(bindsRequest(request(message.phone.payload), { address: E, ...own })).toBe(true);
      const changed = copy(message.phone.payload);
      changed.domain.verifyingContract = '0x' + '12'.repeat(20);
      expect(bindsRequest(request(changed), { address: E, ...own })).toBe(false);
    }
  });
});

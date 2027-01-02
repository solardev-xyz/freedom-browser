/**
 * A Safe account's record, status and activation, the core's
 * (core-accounts.js; freedom-core design 0016, SAFE-3's PR 3), against a
 * scripted core that reads each
 * `safe.*` request as cored-v0.32.0 does (test/helpers/fake-safe-core.js),
 * through the real CoreClient, vault-backend, signers and
 * signing-confirmation:
 * - create is `safe.create`, and status `safe.status` with its `setup`,
 *   passed on as the core gives it: deployed or not, a setup changed or
 *   unverified reported, never thrown;
 * - activation is `safe.deploy`, then `sign.transaction` presenting `{
 *   token, kind: "executor-send" }` for exactly the core's transaction and
 *   a nonce, then the journal under `deployIntentKey`, then the broadcast,
 *   then the receipt and `safe.deployed`, always after the approvals
 *   panel's `wallet.safe_activate` prompt: with the transaction's own fee
 *   when the core's check passed it, or with the core's verdict (twice
 *   above the threshold) before `safe.deploy { fee_ack: true }` when it
 *   stopped it; a held deployment sent again only on the `intent-resend`
 *   prompt; a failed broadcast, a failed receipt and an unverified
 *   deployment;
 * - main reads no chain, computes no address and sends no
 *   `accounts.add_safe` or `accounts.mark_safe_deployed` (main's JS path is
 *   gone), and the hello always declares `safe3` (SAFE-3's PR 7: the
 *   activation above passes under it, a deployment signed only with its
 *   `executor-send` token).
 * The journal and the broadcast are transaction-service's (scripted here
 * at tx-recorder's `signAndRecord`, which signs through the real signer).
 */

const { Transaction, keccak256, getAddress } = require('ethers');
const { ownerWallet } = require('./__tests__/helpers/test-owners');
const { startSafeCore } = require('../../../../test/helpers/fake-safe-core');

const SAFE_ADDRESS = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
// The Safe as main expects it to sign (`expect`, freedom-core #702), sent
// with each step the pinned core takes it on.
const SAFE_EXPECT = Object.freeze({ address: SAFE_ADDRESS, kind: 'safe' });
const FACTORY = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
const EXECUTOR = ownerWallet(0).address;
const TOKEN = 'executor-token-' + '5e'.repeat(16);
const TOKEN_B = 'executor-token-' + '6f'.repeat(16);
const INTENT_KEY = `safe-deploy:100:${SAFE_ADDRESS.toLowerCase()}`;

// Main's records: 0 a vault account, 2 a Ledger's, 4 a phone's; 5 a Safe of
// 0 and 2, 6 one with no vault owner.
const mockRecords = {
  0: { index: 0, name: 'Main Wallet', address: EXECUTOR, type: 'mnemonic' },
  1: { index: 1, name: 'Spare', address: ownerWallet(2).address, type: 'mnemonic' },
  2: { index: 2, name: 'My Stax', address: ownerWallet(2).address, type: 'ledger' },
  4: { index: 4, name: 'My Phone', address: ownerWallet(4).address, type: 'remote' },
  5: {
    index: 5,
    name: 'Joint',
    address: SAFE_ADDRESS,
    type: 'safe',
    owners: [0, 2],
    threshold: 1,
    saltNonce: '7508',
    deployed: {},
  },
  6: {
    index: 6,
    name: 'Devices',
    address: SAFE_ADDRESS,
    type: 'safe',
    owners: [2, 4],
    threshold: 1,
    saltNonce: '9',
    deployed: {},
  },
};

const mockCore = { client: null };
jest.mock('../../core/core-process', () => ({
  getCoreClient: () => mockCore.client,
  getLedgerRelay: () => null,
}));

jest.mock('../../identity-manager', () => ({
  getWalletRecord: (index) => mockRecords[index] ?? null,
  recordLedgerAddressCheck: () => {},
  recordRemoteAddressCheck: () => {},
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
// Which account signs and how the panel names it, as the identity core
// answers `accounts.resolve` over these records (freedom-browser #1566). The
// vault's key at the executor's index is the one the scripted core signs
// with (`ownerWallet(0)`): the vault signer checks its signatures against it.
jest.mock('../account-resolve', () => {
  const core = require('../../../../test/helpers/accounts-resolve-core');
  const { ownerWallet } = require('./__tests__/helpers/test-owners');
  return core.accountResolveFor(() => core.metaOf(Object.values(mockRecords)), {
    unlocked: true,
    derive: (index, path) => (index === 0 ? ownerWallet(0).address : core.derivedAddress(index, path)),
  });
});
jest.mock('../../vault-timer', () => ({ resetVaultAutoLockTimer: () => {} }));
jest.mock('../remote/signer', () => ({ createRemoteBackend: () => ({}) }));

// Main's own chain reads: none for a Safe.
const mockChainRequest = jest.fn();
jest.mock('../../networks/chain-data', () => ({ request: (...args) => mockChainRequest(...args) }));
const mockRpcRequest = jest.fn();
jest.mock('../provider-manager', () => ({
  getProvider: (...args) => mockRpcRequest(...args),
  withRetry: (...args) => mockRpcRequest(...args),
}));

// The journal and the broadcast (transaction-service's `sendUnderKey`), as
// tx-recorder's `signAndRecord` runs them: a held intent's bytes again, or
// the signature through the real signer at main's nonce, its commit under
// the key, then the broadcast.
const events = [];
const journal = [];
const mockBroadcast = jest.fn(async () => {});
const mockSignAndRecord = jest.fn(async (params, signer, context, { intentKey, freshOnly = false }) => {
  const held = journal.find((entry) => entry.key === intentKey);
  if (held && freshOnly) {
    // transaction-service.js `sendUnderKey`: a new transaction refused under
    // the key's lock when one is held, nothing signed.
    events.push('held');
    throw Object.assign(new Error('Another send of this payment is waiting.'), { code: 'INTENT_HELD', intentId: held.intentId });
  }
  if (held) {
    events.push('resend');
    return { hash: held.hash, resent: true, intentId: held.intentId };
  }
  const { buildTransaction } = require('../signing-utils');
  const raw = await signer.signTransaction(buildTransaction({ ...params, nonce: 7 }));
  const hash = keccak256(raw);
  const intentId = `intent-${journal.length + 1}`;
  journal.push({ key: intentKey, raw, hash, intentId, context });
  events.push('journal');
  await mockBroadcast(raw);
  events.push('broadcast');
  return { hash, intentId, nonce: 7, outcome: 'sent' };
});
const mockResendAndRecord = jest.fn(async (intentId) => {
  events.push('resend');
  return {
    hash: journal.find((entry) => entry.intentId === intentId).hash,
    resent: true,
    intentId,
  };
});
// A held deployment's speed-up (SAFE-3's PR 7), as tx-recorder's
// `replaceWithAndRecord` runs it: the given transaction signed through the
// real signer at the held intent's nonce, committed as its replacement, then
// broadcast (transaction-service.js `replaceIntentWith`, whose fee and
// payment checks intent-sends.test.js covers).
const mockReplaceWithAndRecord = jest.fn(async (intentId, params, signer) => {
  const held = journal.find((entry) => entry.intentId === intentId);
  const { buildTransaction } = require('../signing-utils');
  const raw = await signer.signTransaction(buildTransaction({ ...params, nonce: held.nonce ?? 7 }));
  const hash = keccak256(raw);
  held.replacements = [...(held.replacements ?? []), { raw, hash }];
  events.push('replace');
  await mockBroadcast(raw);
  events.push('broadcast');
  return { hash, intentId, nonce: held.nonce ?? 7, replaced: true, outcome: 'sent' };
});
// A held deployment's resend (intent-ipc.js `resendWithApproval`): the same
// `intent-resend` prompt a held payment's resend asks, in the asking
// chrome's panel, then the held bytes sent again.
const mockResendWithApproval = jest.fn(async (intentId, { sender } = {}) => {
  const held = journal.find((entry) => entry.intentId === intentId);
  const payload = { intentId, chainId: 100, sender: EXECUTOR, nonce: held.nonce ?? 7, hash: held.hash };
  const outcome = await require('../../approvals/wallet-approvals')
    .getWalletApprovals()
    .confirm({ sender, kind: 'intent-resend', index: null, payload, feeChecked: false }, () => ({}));
  if (!outcome.approved) throw Object.assign(new Error(outcome.error), { code: outcome.code });
  return mockResendAndRecord(intentId);
});
jest.mock('../intent-ipc', () => ({ resendWithApproval: (...args) => mockResendWithApproval(...args) }));
jest.mock('../tx-recorder', () => ({
  signAndRecord: (...args) => mockSignAndRecord(...args),
  resendAndRecord: (...args) => mockResendAndRecord(...args),
  replaceWithAndRecord: (...args) => mockReplaceWithAndRecord(...args),
  KINDS: { SAFE_DEPLOY: 'safe-deploy' },
}));
const mockWaitForTransaction = jest.fn(async () => {
  events.push('receipt');
  return { status: 'confirmed', verified: true };
});
jest.mock('../transaction-service', () => ({
  estimateGas: jest.fn(async () => ({ gasLimit: '300000' })),
  getGasPrices: jest.fn(async () => ({
    type: 'eip1559',
    maxFeePerGas: '2000000000',
    maxPriorityFeePerGas: '1000000000',
  })),
  toFeeFields: jest.requireActual('../transaction-service').toFeeFields,
  waitForTransaction: (...args) => mockWaitForTransaction(...args),
  heldIntentFor: async (key) => journal.find((entry) => entry.key === key) ?? null,
}));

// The approvals document's panel (wallet-approvals.js), its prompts scripted.
const prompts = [];
const decisions = [];
// Run while a prompt waits, before its decision (once): another window's step.
const whilePrompted = { run: null };
jest.mock('../../approvals/wallet-approvals', () => {
  const actual = jest.requireActual('../../approvals/wallet-approvals');
  let shared = null;
  return {
    ...actual,
    getWalletApprovals: () => {
      shared ??= actual.createWalletApprovals({
        walletPrompt: async (windowId, spec) => {
          prompts.push({ windowId, ...spec });
          events.push('prompt');
          const meanwhile = whilePrompted.run;
          whilePrompted.run = null;
          if (meanwhile) await meanwhile();
          return decisions.length ? decisions.shift() : { approve: true, choices: {} };
        },
        chromeWindowOf: (contents) => contents?.windowId ?? null,
        getDerivedWallets: async () => Object.values(mockRecords),
        chainName: () => 'Gnosis Chain',
        nativeSymbol: () => 'xDAI',
        checkFees: async () => {
          throw new Error('main judges no fee of the core’s');
        },
        checkAtApproval: async () => {
          throw new Error('main judges no fee of the core’s');
        },
        // The journal's entry, as intent-store.js gives it, for a resend's view.
        heldIntent: async (intentId) => {
          const entry = journal.find((held) => held.intentId === intentId);
          if (!entry) return null;
          const tx = require('ethers').Transaction.from(entry.raw);
          const decimal = (value) => (value === null || value === undefined ? undefined : value.toString());
          return {
            intentId,
            hash: entry.hash,
            sender: tx.from,
            context: { ...entry.context, key: entry.key },
            fields: {
              to: tx.to,
              gasLimit: decimal(tx.gasLimit),
              maxFeePerGas: decimal(tx.maxFeePerGas),
              maxPriorityFeePerGas: decimal(tx.maxPriorityFeePerGas),
              gasPrice: decimal(tx.gasPrice),
            },
          };
        },
      });
      return shared;
    },
  };
});

const service = require('./core-accounts');
const kinds = require('../../../renderer/approvals/approvals-kinds.js');

// A chrome window's webContents: its window's panel asks.
const CHROME = { id: 41, windowId: 3 };
const DEPLOY_TX = Object.freeze({
  type: 2,
  chain_id: '100',
  gas_limit: '300000',
  to: FACTORY,
  value: '0',
  data: '0x1688f0b9' + '00'.repeat(36),
  max_fee_per_gas: '2000000000',
  max_priority_fee_per_gas: '1000000000',
});
const SEND = Object.freeze({
  send: { kind: 'executor-send', account: 0, tx: DEPLOY_TX, token: TOKEN },
});
const VERDICT = Object.freeze({
  maxCost: '600000000000000',
  comparable: false,
  ratio: null,
  above: false,
  oneEndpoint: false,
  basis: null,
  autoApprove: false,
  askAgain: false,
});
const NOT_DEPLOYED = Object.freeze({
  deployed: false,
  chainId: 100,
  executorIndex: 0,
  executorAddress: EXECUTOR,
  executorBalance: '1200000000000000',
  estimatedCost: '720000000000000',
  needsFunds: false,
  setup: { state: 'not_deployed' },
});
const DEPLOYED = Object.freeze({
  ...NOT_DEPLOYED,
  deployed: true,
  executorBalance: null,
  estimatedCost: null,
  setup: { state: 'unchanged' },
});

/** The core's refusal of a Safe step: `invalid_argument` with `data.safe`. */
const refused = (safe, message) => ({
  error: { code: 'invalid_argument', message, data: { safe } },
});

/** A vault key's signature, as the core makes it. */
function signAsCore({ key, tx }) {
  const fields = {
    type: tx.type,
    chainId: BigInt(tx.chain_id),
    nonce: Number(tx.nonce),
    gasLimit: BigInt(tx.gas_limit),
    to: tx.to,
    value: BigInt(tx.value),
    data: tx.data,
  };
  if (tx.type === 2) {
    fields.maxFeePerGas = BigInt(tx.max_fee_per_gas);
    fields.maxPriorityFeePerGas = BigInt(tx.max_priority_fee_per_gas);
  } else {
    fields.gasPrice = BigInt(tx.gas_price);
  }
  const signed = Transaction.from(fields);
  signed.signature = ownerWallet(key.index).signingKey.sign(signed.unsignedHash);
  return { raw: signed.serialized, hash: signed.hash };
}

// The test's answers by method (each `(message, core) => answer`), and the
// key store's own: addresses and signatures for the vault's accounts.
let answers = {};
function script(message, core) {
  if (message.method.startsWith('safe.') || message.method.startsWith('sign.')) {
    events.push(message.method);
  }
  const answer = answers[message.method];
  if (answer) return typeof answer === 'function' ? answer(message, core) : answer;
  switch (message.method) {
    case 'keys.addresses':
      return {
        user_wallets: message.params.accounts.map((index) => ({
          index,
          address: ownerWallet(index).address,
        })),
        publishers: [],
      };
    case 'sign.transaction':
      return signAsCore(message.params);
    case 'vault.status':
      return { exists: true, unlocked: true, epoch: 1 };
    case 'approval.discard':
      return {};
    default:
      return { error: { code: 'unknown_method', message: `unscripted ${message.method}` } };
  }
}

/** Answers one call after another, then the last again. */
const inTurn =
  (...list) =>
  () =>
    list.length > 1 ? list.shift() : list[0];

let made;
let core;

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  answers = {};
  events.length = 0;
  journal.length = 0;
  prompts.length = 0;
  decisions.length = 0;
  whilePrompted.run = null;
  jest.clearAllMocks();
  mockChainRequest.mockReset();
  mockRpcRequest.mockReset();
  made = await startSafeCore({ script, log: { info: () => {}, warn: () => {}, error: () => {} } });
  core = made.cores[0];
  mockCore.client = made.client;
  require('../../core/vault-backend')._internal.reset();
  require('../signing-confirmation')._reset();
});

afterEach(async () => {
  await made?.client.stop();
  mockCore.client = null;
  jest.restoreAllMocks();
});

/** A prompt as the panel receives it, checked against its kind's schema. */
const fits = (prompt) =>
  kinds.checkMessage({
    handle: 'c'.repeat(64),
    revision: 1,
    guest: null,
    kind: prompt.kind,
    site: { key: 'freedom:wallet', label: 'Your wallet' },
    view: prompt.view,
  }).valid;

/** What main sent of `method`: `{ context, params }` each. */
const sent = (method) => core.sent(method).map(({ context, params }) => ({ context, params }));
const SHELL = { caller: 'shell' };

/** Main's own chain reads, and its own record writes: none. */
function expectNothingOfTodays() {
  expect(mockChainRequest).not.toHaveBeenCalled();
  expect(mockRpcRequest).not.toHaveBeenCalled();
  expect(core.sent('accounts.add_safe')).toEqual([]);
  expect(core.sent('accounts.mark_safe_deployed')).toEqual([]);
}

describe('create, on the core', () => {
  test("is safe.create as main's own: the core's record, nothing computed or read by main", async () => {
    const wallet = {
      index: 9,
      name: 'Team',
      type: 'safe',
      address: SAFE_ADDRESS,
      owners: [0, 2],
      threshold: 1,
    };
    answers['safe.create'] = { wallet };
    await expect(
      service.createSafeAccount({ name: 'Team', ownerIndexes: [0, 2], threshold: 1 })
    ).resolves.toEqual(wallet);
    expect(sent('safe.create')).toEqual([
      { context: SHELL, params: { name: 'Team', owners: [0, 2], threshold: 1 } },
    ]);
    expect(core.refused).toEqual([]);
    expectNothingOfTodays();
  });

  test("a refusal keeps the core's code", async () => {
    answers['safe.create'] = {
      error: {
        code: 'invalid_argument',
        message: 'Check this Ledger account on the device first',
        data: { code: 'LEDGER_ACCOUNT_UNCHECKED' },
      },
    };
    await expect(
      service.createSafeAccount({ name: '', ownerIndexes: [0, 2], threshold: 1 })
    ).rejects.toMatchObject({
      code: 'LEDGER_ACCOUNT_UNCHECKED',
      message: 'Check this Ledger account on the device first',
    });
    expect(sent('safe.create')[0].params).toEqual({ name: '', owners: [0, 2], threshold: 1 });
    expectNothingOfTodays();
  });
});

describe('status, on the core', () => {
  test('a Safe not deployed: the activation priced by the core, its setup not_deployed', async () => {
    answers['safe.status'] = NOT_DEPLOYED;
    await expect(service.getSafeStatus(5)).resolves.toEqual(NOT_DEPLOYED);
    expect(sent('safe.status')).toEqual([{ context: SHELL, params: { safe: 5 } }]);
    expectNothingOfTodays();
  });

  test('a deployed Safe: its setup as the core read it; a changed one is reported, not thrown', async () => {
    answers['safe.status'] = DEPLOYED;
    await expect(service.getSafeStatus(5)).resolves.toEqual(DEPLOYED);
    const changed = { ...DEPLOYED, setup: { state: 'changed', changed: ['owners', 'threshold'] } };
    answers['safe.status'] = changed;
    await expect(service.getSafeStatus(5)).resolves.toEqual(changed);
    // Reported deployed from an unverified answer: passed on as the core says.
    const session = {
      ...DEPLOYED,
      setup: { state: 'unverified', read: 'code', why: 'unverified' },
    };
    answers['safe.status'] = session;
    await expect(service.getSafeStatus(5)).resolves.toEqual(session);
    expect(sent('safe.status')).toHaveLength(3);
    expectNothingOfTodays();
  });

  // SAFE-3's PR 9: the board of the Safe's pending transaction hears it.
  test("what it read of the setup goes on the pending transaction's board: changed, until it reads unchanged", async () => {
    const coreSends = require('./core-sends');
    const noted = jest.spyOn(coreSends, 'noteSetup');
    answers['safe.status'] = { ...DEPLOYED, setup: { state: 'changed', changed: ['owners'] } };
    await service.getSafeStatus(5);
    answers['safe.status'] = DEPLOYED;
    await service.getSafeStatus(5);
    expect(noted.mock.calls).toEqual([
      [5, { state: 'changed', changed: ['owners'] }],
      [5, { state: 'unchanged' }],
    ]);
    noted.mockRestore();
  });

  test("a code read nothing answered is the core's refusal, SAFE_UNVERIFIED; a non-Safe asks nothing", async () => {
    answers['safe.status'] = refused(
      'unverified',
      "Freedom couldn't verify on Gnosis whether this account is activated. Try again, or add an RPC provider in Settings."
    );
    await expect(service.getSafeStatus(5)).rejects.toMatchObject({
      code: 'SAFE_UNVERIFIED',
      message: /couldn't verify/,
    });
    await expect(service.getSafeStatus(0)).rejects.toThrow(/not a Safe/);
    expect(sent('safe.status')).toHaveLength(1);
    expectNothingOfTodays();
  });
});

describe("a held activation's speed-up, on the core (SAFE-3's PR 7)", () => {
  // The deployment held under its key: signed at nonce 7 at the old fee,
  // its broadcast's fate unknown.
  const OLD_RAW = '0x02';
  function holdDeployment() {
    journal.push({ key: INTENT_KEY, raw: OLD_RAW, hash: '0x' + 'cd'.repeat(32), intentId: 'intent-held', nonce: 7, context: {} });
  }
  // The core's deployment now: its own estimate and quote, its token.
  const FASTER = Object.freeze({
    send: {
      kind: 'executor-send',
      account: 0,
      tx: { ...DEPLOY_TX, gas_limit: '310000', max_fee_per_gas: '3000000000', max_priority_fee_per_gas: '1500000000' },
      token: TOKEN,
    },
  });
  // The core's verdict on that offer: its most, 310000 × 3 gwei.
  const FASTER_VERDICT = Object.freeze({ ...VERDICT, maxCost: '930000000000000' });

  test("safe.deploy's send at the core's quote, signed with its executor-send token at the held nonce as the intent's replacement; the receipt; safe.deployed", async () => {
    holdDeployment();
    answers['safe.deploy'] = FASTER;
    answers['safe.deployed'] = { deployed: true };
    const result = await service.activateSafe(5, { speedUp: true, sender: CHROME });

    // The speed-up is asked in the panel, with the core's fee, before
    // anything is signed.
    expect(events).toEqual(['safe.deploy', 'prompt', 'sign.transaction', 'replace', 'broadcast', 'receipt', 'safe.deployed']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      windowId: 3,
      kind: 'wallet.safe_activate',
      view: {
        safe: SAFE_ADDRESS,
        fee: { gasLimit: '310000', maxFeePerGas: '3000000000', maxPriorityFeePerGas: '1500000000' },
        feeCheck: null,
        speedUp: true,
      },
    });
    expect(fits(prompts[0])).toBe(true);
    // Exactly the core's transaction, at the held deployment's nonce, under
    // its token: never the journal's intent-replace, which the core refuses
    // for a deployment under `safe3`.
    expect(core.hello.safe3).toBe(true);
    expect(sent('sign.transaction')).toEqual([
      {
        context: SHELL,
        params: {
          key: { kind: 'account', index: 0 },
          tx: { ...FASTER.send.tx, nonce: '7' },
          authorization: { token: TOKEN, kind: 'executor-send' },
        },
      },
    ]);
    expect(mockReplaceWithAndRecord.mock.calls[0][0]).toBe('intent-held');
    expect(mockReplaceWithAndRecord.mock.calls[0][1]).toEqual({
      to: FACTORY,
      value: '0',
      data: DEPLOY_TX.data,
      chainId: 100,
      gasLimit: '310000',
      maxFeePerGas: '3000000000',
      maxPriorityFeePerGas: '1500000000',
    });
    const [replacement] = journal[0].replacements;
    expect(Transaction.from(replacement.raw).nonce).toBe(7);
    // Not sent again as it was, nor signed as a new intent.
    expect(mockResendAndRecord).not.toHaveBeenCalled();
    expect(mockSignAndRecord).not.toHaveBeenCalled();
    expect(sent('safe.deployed')).toEqual([{ context: SHELL, params: { safe: 5, hash: replacement.hash } }]);
    expect(result).toEqual({ safeAddress: SAFE_ADDRESS, hash: replacement.hash });
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
    expect(core.refused).toEqual([]);
    expect(core.sent('approval.issue')).toEqual([]);
  });

  test('its fee asked in the panel when the core\'s check stops it, once, then fee_ack; the held bytes are not what goes', async () => {
    holdDeployment();
    answers['safe.deploy'] = inTurn({ fee_check: FASTER_VERDICT }, FASTER);
    answers['safe.deployed'] = { deployed: true };
    await service.activateSafe(5, { speedUp: true, sender: CHROME });
    expect(sent('safe.deploy').map(({ params }) => params)).toEqual([
      { safe: 5, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
    ]);
    expect(prompts.map((p) => [p.kind, p.view.speedUp, p.view.feeCheck?.maxCost])).toEqual([
      ['wallet.safe_activate', true, FASTER_VERDICT.maxCost],
    ]);
    expect(events).toContain('replace');
    expect(mockResendAndRecord).not.toHaveBeenCalled();
  });

  test('rejected in the panel: nothing signed or replaced, the core\'s token burnt', async () => {
    holdDeployment();
    answers['safe.deploy'] = FASTER;
    decisions.push({ approve: false, choices: {} });
    await expect(service.activateSafe(5, { speedUp: true, sender: CHROME })).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(events).toEqual(['safe.deploy', 'prompt']);
    expect(mockReplaceWithAndRecord).not.toHaveBeenCalled();
    await new Promise(setImmediate);
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });

  test('with nothing held, nothing to speed up: refused before anything is asked', async () => {
    await expect(service.activateSafe(5, { speedUp: true, sender: CHROME })).rejects.toThrow(
      'This account has no activation waiting to speed up'
    );
    expect(events).toEqual([]);
    expect(core.requests.filter((m) => m.method.startsWith('safe.'))).toEqual([]);
  });

  test('a speed-up the replacement refuses (its fee not high enough yet): its code passes, the token burnt', async () => {
    holdDeployment();
    answers['safe.deploy'] = FASTER;
    mockReplaceWithAndRecord.mockRejectedValueOnce(
      Object.assign(new Error('A replacement must raise the fee by at least 10%.'), { code: 'INTENT_FEE_TOO_LOW' })
    );
    await expect(service.activateSafe(5, { speedUp: true, sender: CHROME })).rejects.toMatchObject({
      code: 'INTENT_FEE_TOO_LOW',
    });
    expect(sent('safe.deployed')).toEqual([]);
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });
});

describe('activate, on the core', () => {
  test('safe.deploy, sign.transaction with its executor-send token, the journal, the broadcast, the receipt, safe.deployed', async () => {
    answers['safe.deploy'] = SEND;
    answers['safe.deployed'] = { deployed: true };

    const result = await service.activateSafe(5, { sender: CHROME });

    // The core's check passed the fee on its own: the activation is still
    // asked in the panel, with that fee, before main signs.
    expect(events).toEqual([
      'safe.deploy',
      'prompt',
      'sign.transaction',
      'journal',
      'broadcast',
      'receipt',
      'safe.deployed',
    ]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ windowId: 3, kind: 'wallet.safe_activate' });
    expect(prompts[0].view).toEqual({
      account: { index: 0, name: 'Main Wallet', address: EXECUTOR, type: 'mnemonic' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI', decimals: 18 },
      safe: SAFE_ADDRESS,
      fee: { gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' },
      feeCheck: null,
      feeAskAgain: false,
      speedUp: false,
    });
    expect(fits(prompts[0])).toBe(true);
    expect(sent('safe.deploy')).toEqual([{ context: SHELL, params: { safe: 5, expect: SAFE_EXPECT } }]);
    // Exactly the core's transaction, the nonce the one field main added,
    // under its token, as main's own.
    expect(sent('sign.transaction')).toEqual([
      {
        context: SHELL,
        params: {
          key: { kind: 'account', index: 0 },
          tx: { ...DEPLOY_TX, nonce: '7' },
          authorization: { token: TOKEN, kind: 'executor-send' },
        },
      },
    ]);
    // Journaled under the deployment's key, as today's activation is, and
    // recorded as the executor's payment for the Safe.
    expect(journal).toHaveLength(1);
    expect(journal[0].key).toBe(INTENT_KEY);
    expect(mockSignAndRecord.mock.calls[0][2]).toEqual({
      kind: 'safe-deploy',
      toAddress: SAFE_ADDRESS,
      amount: '0',
      metadata: { safeAddress: SAFE_ADDRESS, executor: EXECUTOR },
    });
    const signed = Transaction.from(journal[0].raw);
    expect(signed.from).toBe(EXECUTOR);
    expect(getAddress(signed.to)).toBe(FACTORY);
    expect(mockBroadcast).toHaveBeenCalledWith(journal[0].raw);
    expect(mockWaitForTransaction).toHaveBeenCalledWith(journal[0].hash, 100);
    expect(sent('safe.deployed')).toEqual([
      { context: SHELL, params: { safe: 5, hash: journal[0].hash } },
    ]);
    expect(result).toEqual({ safeAddress: SAFE_ADDRESS, hash: journal[0].hash });
    // The token burnt once the send ended; main marks nothing.
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
    expect(core.refused).toEqual([]);
    expectNothingOfTodays();
  });

  // Codex round 3 on #1563, finding 4: the activation holds the Safe from
  // its prompt through its broadcast, so a deletion can't drop the record
  // under it; and none begins while the Safe is being deleted.
  test("the Safe's deletion is refused from the activation's prompt to its end, and an activation while one runs is refused", async () => {
    const safeApprovals = require('./safe-approvals');
    safeApprovals._reset();
    answers['safe.deploy'] = SEND;
    answers['safe.deployed'] = { deployed: true };
    let refusedMidway = null;
    whilePrompted.run = async () => {
      try {
        safeApprovals.beginDeletion(5).release();
        refusedMidway = false;
      } catch (err) {
        refusedMidway = err.code;
      }
    };
    await service.activateSafe(5, { sender: CHROME });
    expect(refusedMidway).toBe('SAFE_BUSY');
    // Ended: the deletion may begin, and then no activation does.
    const deletion = safeApprovals.beginDeletion(5);
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow(/being deleted/);
    deletion.release();
  });

  test('already deployed: nothing signed or sent', async () => {
    answers['safe.deploy'] = { deployed: true };
    await expect(service.activateSafe(5, { sender: CHROME })).resolves.toEqual({
      safeAddress: SAFE_ADDRESS,
      alreadyDeployed: true,
    });
    expect(events).toEqual(['safe.deploy']);
    expect(journal).toEqual([]);
    expectNothingOfTodays();
  });

  test("nothing can pay: the core's SAFE_NEEDS_FUNDS, nothing signed", async () => {
    answers['safe.deploy'] = refused(
      'SAFE_NEEDS_FUNDS',
      `Fund ${EXECUTOR} with at least 0.00072 xDAI to activate`
    );
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({ code: 'SAFE_NEEDS_FUNDS' });
    expect(events).toEqual(['safe.deploy']);
    expect(mockSignAndRecord).not.toHaveBeenCalled();
  });

  test('rejected in the panel: nothing signed, the core\'s token burnt; with no window to ask, the same', async () => {
    answers['safe.deploy'] = SEND;
    decisions.push({ approve: false, choices: {} });
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
      code: 'USER_REJECTED',
      message: 'User rejected the request',
    });
    expect(events).toEqual(['safe.deploy', 'prompt']);
    // A chrome that isn't a window's: nothing asked, nothing signed.
    await expect(service.activateSafe(5, { sender: {} })).rejects.toMatchObject({ code: 'NO_WINDOW' });
    await new Promise(setImmediate);
    expect(core.sent('sign.transaction')).toEqual([]);
    expect(journal).toEqual([]);
    expect(sent('approval.discard')).toEqual([
      { context: SHELL, params: { token: TOKEN } },
      { context: SHELL, params: { token: TOKEN } },
    ]);
  });

  test("the fee check: the core's verdict asked in the panel, then safe.deploy { fee_ack: true }, then the send, with no second prompt", async () => {
    answers['safe.deploy'] = inTurn({ fee_check: VERDICT }, SEND);
    answers['safe.deployed'] = { deployed: true };

    const result = await service.activateSafe(5, { sender: CHROME });

    expect(sent('safe.deploy').map(({ params }) => params)).toEqual([
      { safe: 5, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
    ]);
    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt.windowId).toBe(3);
    expect(prompt.kind).toBe('wallet.safe_activate');
    expect(prompt.view).toMatchObject({
      account: { index: 0, name: 'Main Wallet', address: EXECUTOR, type: 'mnemonic' },
      chain: { id: 100, name: 'Gnosis Chain', symbol: 'xDAI' },
      safe: SAFE_ADDRESS,
      fee: null,
      feeCheck: { maxCost: VERDICT.maxCost, comparable: false, above: false },
      feeAskAgain: false,
      speedUp: false,
    });
    expect(fits(prompt)).toBe(true);
    expect(events).toEqual([
      'safe.deploy',
      'prompt',
      'safe.deploy',
      'sign.transaction',
      'journal',
      'broadcast',
      'receipt',
      'safe.deployed',
    ]);
    expect(sent('sign.transaction')[0].params.authorization).toEqual({
      token: TOKEN,
      kind: 'executor-send',
    });
    expect(result).toEqual({ safeAddress: SAFE_ADDRESS, hash: journal[0].hash });
    // Main minted nothing: the only token is the core's, burnt after.
    expect(core.sent('approval.issue')).toEqual([]);
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });

  // freedom-core #702: the activation names the Safe as `expect` (its
  // address, kind `safe`), on its first safe.deploy and on the fee_ack's;
  // the core takes it since freedom-cored 0.48.0.
  test("each safe.deploy, the fee_ack's too, passes the Safe on as `expect`", async () => {
    answers['safe.deploy'] = inTurn({ fee_check: VERDICT }, SEND);
    answers['safe.deployed'] = { deployed: true };
    const deploy = jest.spyOn(require('../../core/vault-backend').vaultBackend.safe, 'deploy');
    try {
      await service.activateSafe(5, { sender: CHROME });
      const expected = { address: SAFE_ADDRESS, kind: 'safe' };
      expect(deploy.mock.calls.map(([params]) => params)).toEqual([
        { safe: 5, expect: expected },
        { safe: 5, fee_ack: true, expect: expected },
      ]);
    } finally {
      deploy.mockRestore();
    }
  });

  test('a fee above the threshold is asked twice; a rejection sends no fee_ack and signs nothing', async () => {
    const above = {
      ...VERDICT,
      comparable: true,
      ratio: '5',
      above: true,
      basis: 'quote',
      askAgain: true,
    };
    answers['safe.deploy'] = inTurn({ fee_check: above }, SEND);
    answers['safe.deployed'] = { deployed: true };
    await service.activateSafe(5, { sender: CHROME });
    expect(prompts.map((prompt) => prompt.view.feeAskAgain)).toEqual([false, true]);
    expect(sent('safe.deploy').map(({ params }) => params)).toEqual([
      { safe: 5, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
    ]);

    events.length = 0;
    prompts.length = 0;
    journal.length = 0;
    core.requests.length = 0;
    answers['safe.deploy'] = { fee_check: VERDICT };
    decisions.push({ approve: false, choices: {} });
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
      code: 'USER_REJECTED',
      message: 'User rejected the request',
    });
    expect(sent('safe.deploy').map(({ params }) => params)).toEqual([{ safe: 5, expect: SAFE_EXPECT }]);
    expect(events).toEqual(['safe.deploy', 'prompt']);
    expect(journal).toEqual([]);
  });

  // Codex round 3 on #1563: the lock state is the vault's own, read without
  // a key's use, so it neither extends the auto-lock nor depends on the
  // executor's kind (a default path's address needs the vault; an explicit
  // path's stored address doesn't).
  test('a locked vault is refused before anything is asked or minted, for either kind of executor, and the timer is left alone', async () => {
    answers['vault.status'] = { exists: true, unlocked: false, epoch: 1 };
    // The default path's owner, and one with an explicit derivation path
    // whose stored address reads while locked.
    const saved = mockRecords[0];
    for (const executor of [saved, { ...saved, path: "m/44'/60'/0'/0/7" }]) {
      mockRecords[0] = executor;
      for (const answer of [{ fee_check: VERDICT }, SEND]) {
        answers['safe.deploy'] = answer;
        await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
          code: 'vault_locked',
          message: 'Vault is locked',
        });
      }
    }
    mockRecords[0] = saved;
    expect(prompts).toEqual([]);
    expect(sent('safe.deploy')).toEqual([]);
    expect(core.sent('keys.addresses')).toEqual([]);
    expect(core.sent('accounts.list')).toEqual([]);
    expect(core.sent('vault.touch')).toEqual([]);
  });

  test('an already deployed Safe asks nothing and leaves the auto-lock timer alone', async () => {
    answers['safe.deploy'] = { deployed: true };
    for (let i = 0; i < 3; i += 1) {
      await expect(service.activateSafe(5, { sender: CHROME })).resolves.toMatchObject({ alreadyDeployed: true });
    }
    expect(core.sent('vault.touch')).toEqual([]);
    expect(core.sent('keys.addresses')).toEqual([]);
    expect(prompts).toEqual([]);
  });

  test('a fee that keeps changing is asked at most three times in the panel', async () => {
    answers['safe.deploy'] = { fee_check: VERDICT };
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow(/kept changing/);
    expect(prompts).toHaveLength(3);
    expect(sent('safe.deploy').map(({ params }) => params)).toEqual([
      { safe: 5, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
      { safe: 5, fee_ack: true, expect: SAFE_EXPECT },
    ]);
    expect(core.sent('sign.transaction')).toEqual([]);
  });

  test("the send after the fee_ack must be the offer the panel showed: another price is refused, its token burnt", async () => {
    const pricier = { ...VERDICT, maxCost: '900000000000000' };
    answers['safe.deploy'] = inTurn({ fee_check: pricier }, SEND);
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
      code: 'SIGNING_NOT_CONFIRMED',
      message: /isn't the one shown/,
    });
    expect(prompts).toHaveLength(1);
    expect(core.sent('sign.transaction')).toEqual([]);
    await new Promise(setImmediate);
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });

  // Codex round 3 on #1563: window A shows its deployment at one fee; while
  // A's prompt waits, window B approves the same Safe at another and B's
  // broadcast fails after its commit. A's approval then signs nothing: B's
  // held deployment goes again only on its own resend prompt, by its hash.
  test("another window's deployment committed while this one's prompt waits: nothing signed here, B's goes again only on its resend prompt", async () => {
    const B_TX = { ...DEPLOY_TX, max_fee_per_gas: '3000000000', max_priority_fee_per_gas: '1500000000' };
    answers['safe.deploy'] = inTurn(SEND, { send: { ...SEND.send, tx: B_TX, token: TOKEN_B } });
    answers['safe.deployed'] = { deployed: true };
    const OTHER = { id: 42, windowId: 4 };
    let other;
    whilePrompted.run = async () => {
      // B's activation, asked and approved in window 4; its broadcast fails.
      mockBroadcast.mockRejectedValueOnce(Object.assign(new Error('Transaction not sent'), { code: 'NOT_SENT' }));
      other = await service.activateSafe(5, { sender: OTHER }).catch((err) => err);
    };
    const result = await service.activateSafe(5, { sender: CHROME });
    expect(other).toMatchObject({ code: 'NOT_SENT' });
    // A's prompt (window 3) at its fee, B's (window 4) at B's, then the
    // resend prompt in A's window for B's held deployment, by its hash.
    expect(prompts.map((prompt) => [prompt.windowId, prompt.kind])).toEqual([
      [3, 'wallet.safe_activate'],
      [4, 'wallet.safe_activate'],
      [3, 'wallet.intent_resend'],
    ]);
    expect(prompts[0].view.fee).toMatchObject({ maxFeePerGas: '2000000000' });
    expect(prompts[1].view.fee).toMatchObject({ maxFeePerGas: '3000000000' });
    expect(prompts[2].view.hash).toBe(journal[0].hash);
    // Only B's deployment was ever signed; A's token was burnt unused.
    expect(core.sent('sign.transaction')).toHaveLength(1);
    expect(sent('sign.transaction')[0].params.authorization.token).toBe(TOKEN_B);
    expect(events.filter((event) => ['held', 'resend'].includes(event))).toEqual(['held', 'resend']);
    expect(result).toEqual({ safeAddress: SAFE_ADDRESS, hash: journal[0].hash });
    await new Promise(setImmediate);
    expect(sent('approval.discard').map(({ params }) => params.token).sort()).toEqual([TOKEN, TOKEN_B].sort());
  });

  test('a deployment journaled before goes again only on the resend prompt: nothing signed, no safe.deploy, no fee asked', async () => {
    answers['safe.deploy'] = SEND;
    answers['safe.deployed'] = { deployed: true };
    mockWaitForTransaction.mockResolvedValueOnce({ status: 'dropped' });
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow(/failed on chain/);
    const [{ hash, intentId }] = journal;

    // Try again: the held bytes go again once the panel approves the resend.
    events.length = 0;
    prompts.length = 0;
    core.requests.length = 0;
    await expect(service.activateSafe(5, { sender: CHROME })).resolves.toEqual({ safeAddress: SAFE_ADDRESS, hash });
    expect(events).toEqual(['prompt', 'resend', 'receipt', 'safe.deployed']);
    expect(prompts.map((prompt) => [prompt.windowId, prompt.kind, prompt.view.hash])).toEqual([[3, 'wallet.intent_resend', hash]]);
    expect(fits(prompts[0])).toBe(true);
    expect(mockResendAndRecord).toHaveBeenCalledWith(intentId);
    expect(core.sent('safe.deploy')).toEqual([]);
    expect(core.sent('sign.transaction')).toEqual([]);

    // Rejected: nothing sent again.
    events.length = 0;
    mockResendAndRecord.mockClear();
    decisions.push({ approve: false, choices: {} });
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({ code: 'USER_REJECTED' });
    expect(events).toEqual(['prompt']);
    expect(mockResendAndRecord).not.toHaveBeenCalled();
  });

  test('a failed broadcast: the error, no safe.deployed, the token burnt', async () => {
    answers['safe.deploy'] = SEND;
    mockBroadcast.mockRejectedValueOnce(
      Object.assign(new Error('Transaction not sent'), { code: 'NOT_SENT' })
    );
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({ code: 'NOT_SENT' });
    expect(events).toEqual(['safe.deploy', 'prompt', 'sign.transaction', 'journal']);
    expect(core.sent('safe.deployed')).toEqual([]);
    expect(mockWaitForTransaction).not.toHaveBeenCalled();
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });

  test('a failed receipt: no safe.deployed, nothing marked', async () => {
    answers['safe.deploy'] = SEND;
    mockWaitForTransaction.mockResolvedValueOnce({ status: 'failed' });
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow(
      'Safe deployment transaction failed on chain'
    );
    expect(core.sent('safe.deployed')).toEqual([]);
    expectNothingOfTodays();
  });

  test('safe.deployed unverified, or not deployed: SAFE_UNVERIFIED, nothing marked by main', async () => {
    const text = /sent the activation, but couldn't verify/;
    for (const deployed of [
      { deployed: true, verified: false },
      { deployed: false },
      refused(
        'unverified',
        "Freedom sent the activation, but couldn't verify on Gnosis that it went through."
      ),
    ]) {
      journal.length = 0;
      answers['safe.deploy'] = SEND;
      answers['safe.deployed'] = deployed;
      await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
        code: 'SAFE_UNVERIFIED',
        message: text,
        // Sent: the card offers no second activation (#1077).
        hash: expect.stringMatching(/^0x/),
      });
    }
    expect(core.sent('safe.deployed')).toHaveLength(3);
    expectNothingOfTodays();
  });

  test("a send that isn't the executor's deployment is refused before a key is touched, its token burnt", async () => {
    for (const send of [
      { ...SEND.send, kind: 'dapp-send' },
      { ...SEND.send, account: 2 },
      { ...SEND.send, account: 1 },
      { ...SEND.send, tx: { ...DEPLOY_TX, chain_id: '1' } },
      { ...SEND.send, token: '' },
    ]) {
      answers['safe.deploy'] = { send };
      await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow("isn't one Freedom signs");
    }
    answers['safe.deploy'] = {};
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toThrow("isn't one Freedom signs");
    await new Promise(setImmediate);
    expect(core.sent('sign.transaction')).toEqual([]);
    expect(core.sent('approval.discard')).toHaveLength(4);
    expect(mockSignAndRecord).not.toHaveBeenCalled();
  });
});

// Codex's eighth look at #1566: the core deploys the first record at the
// Safe's index, and the panel and the signer resolve only the executor. A
// second record at the Safe's index (the Safe's first, its executor's
// index unique) asks, deploys and sends nothing.
describe("the Safe's index two records name (safe-accounts.js)", () => {
  const twin = { index: 5, name: 'Other Safe', address: '0x' + '77'.repeat(20), type: 'safe', owners: [0], threshold: 1 };
  afterEach(() => {
    delete mockRecords.twin;
  });

  const held = () => journal.push({ key: INTENT_KEY, raw: '0x02', hash: '0x' + 'cd'.repeat(32), intentId: 'intent-held', nonce: 7, context: {} });
  test.each([
    ['an activation', {}, () => {}],
    ["a held activation's speed-up", { speedUp: true }, held],
    // Codex's ninth look at #1566 (Round 8's #14): a deployment journaled
    // before, which an activation sends again on its resend prompt.
    ["a held activation's resend", {}, held],
  ])('%s: no deploy, no prompt, no send', async (_label, options, before) => {
    before();
    answers['safe.deploy'] = SEND;
    mockRecords.twin = twin;
    await expect(service.activateSafe(5, { sender: CHROME, ...options })).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: expect.stringMatching(/^Two accounts in your wallet have this Safe's number/),
    });
    expect(events).toEqual([]);
    expect(prompts).toEqual([]);
    expect(core.sent('safe.deploy')).toEqual([]);
    expect(core.sent('sign.transaction')).toEqual([]);
    expect(mockSignAndRecord).not.toHaveBeenCalled();
    expect(mockReplaceWithAndRecord).not.toHaveBeenCalled();
    expect(mockResendWithApproval).not.toHaveBeenCalled();
    expect(mockResendAndRecord).not.toHaveBeenCalled();
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  // Codex's ninth look at #1566: while the fee's prompt waits, another
  // window's activation commits its deployment and a second record takes
  // the Safe's index. The next fee asked finds that deployment held: its
  // resend is asked only once the Safe's index is checked again.
  test("named twice while the fee's prompt waited, a deployment journaled meanwhile: no resend asked, nothing sent", async () => {
    answers['safe.deploy'] = { fee_check: VERDICT };
    whilePrompted.run = async () => {
      const { raw, hash } = signAsCore({ key: { index: 0 }, tx: { ...DEPLOY_TX, nonce: 7 } });
      journal.push({ key: INTENT_KEY, raw, hash, intentId: 'intent-other', nonce: 7, context: { kind: 'safe-deploy' } });
      mockRecords.twin = twin;
    };
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({
      code: 'ACCOUNT_UNKNOWN',
      message: expect.stringMatching(/^Two accounts in your wallet have this Safe's number/),
    });
    expect(prompts.map((prompt) => prompt.kind)).toEqual(['wallet.safe_activate']);
    expect(events).toEqual(['safe.deploy', 'prompt', 'safe.deploy']);
    expect(mockResendWithApproval).not.toHaveBeenCalled();
    expect(mockResendAndRecord).not.toHaveBeenCalled();
    expect(core.sent('sign.transaction')).toEqual([]);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  test("named twice while the panel's prompt waited: nothing signed or sent, the core's token burnt", async () => {
    answers['safe.deploy'] = SEND;
    whilePrompted.run = async () => {
      mockRecords.twin = twin;
    };
    await expect(service.activateSafe(5, { sender: CHROME })).rejects.toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
    await new Promise(setImmediate);
    expect(events).toEqual(['safe.deploy', 'prompt']);
    expect(core.sent('sign.transaction')).toEqual([]);
    expect(mockSignAndRecord).not.toHaveBeenCalled();
    expect(sent('approval.discard')).toEqual([{ context: SHELL, params: { token: TOKEN } }]);
  });
});

describe('every build', () => {
  test('the hello always declares safe3, and the core took it', () => {
    expect(core.hello.safe3).toBe(true);
    expect(made.client.hello.safe3).toBe(true);
  });
});

// The send path over the intent records (freedom-core design 0005,
// "Retrying an intent"): one nonce per intent, committed before its bytes go
// anywhere. Real intent store, reservations, tx-recorder and payment
// history (its sqlite fake); mocked chain data and signers. A Safe's
// execution and deployment are journaled as the core path journals them
// (safe/core-sends.js, safe/core-accounts.js: signAndRecord under the
// intent key). Each start() is a fresh run of main over the same userData.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Wallet, Transaction, keccak256 } = require('ethers');
const { readJournal } = require('../../../test/helpers/reference-durable-journal');

const mockChainRequest = jest.fn();
const mockGetFeeQuote = jest.fn();
const mockBroadcast = jest.fn();
// The fee check's reference (design 0005, A): today's quote, which two
// endpoints gave, so a Safe executor's fee at that quote goes ahead.
const mockGetFeeReference = jest.fn(async (chainId) => {
  const quote = await mockGetFeeQuote(chainId).catch(() => null);
  return {
    header: null,
    lowest_priority: null,
    quote: quote && { ...quote, verified: false, answered: 2 },
  };
});
jest.mock('../networks/chain-data', () => ({
  request: (...args) => mockChainRequest(...args),
  getFeeQuote: (...args) => mockGetFeeQuote(...args),
  getFeeReference: (...args) => mockGetFeeReference(...args),
  broadcastRawTransaction: (...args) => mockBroadcast(...args),
}));
jest.mock('./chains', () => ({
  getTxExplorerUrl: (chainId, hash) => `https://explorer.test/${chainId}/${hash}`,
}));
let mockUserData;
jest.mock('electron', () => ({
  app: { getPath: () => mockUserData },
  ipcMain: { handle: () => {} },
  webContents: { getAllWebContents: () => [] },
}));
jest.mock('better-sqlite3', () => require('../../../test/helpers/fake-better-sqlite3-payments'));
// The core's intent journal (PRF-6(b2)) and payment history (PRF-6(c)),
// simulated on the reference modules over this run's userData: a fresh one
// for each fresh run of main.
jest.mock('../core/vault-backend', () =>
  require('../../../test/helpers/simulated-payments-core').withSimulatedPayments(
    require('../../../test/helpers/simulated-intents-core').mockVaultBackend()
  )
);
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// Every signature a Safe executor makes, by wallet index and nonce.
const mockSignatures = [];
jest.mock('./signers', () => ({
  getSigner: async (index) => {
    const signer = require('./safe/__tests__/helpers/test-owners').createTestSigner(index);
    return {
      ...signer,
      signTransaction: (tx) => {
        mockSignatures.push({ index, nonce: tx.nonce });
        return signer.signTransaction(tx);
      },
    };
  },
}));
jest.mock('../identity-manager', () => ({
  getWalletRecord: () => null,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
jest.mock('./provider-manager', () => ({}));

jest.setTimeout(20000);

// Deterministic test key (not a real wallet); wallet index 0 of test-owners.
const ALICE = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const RECIPIENT = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const CHAIN = 100;
const PARAMS = {
  to: RECIPIENT,
  value: '1000',
  gasLimit: '21000',
  maxFeePerGas: '2000000000',
  maxPriorityFeePerGas: '1000000000',
  chainId: CHAIN,
};

let pending;
let signer;

const sent = async (_chainId, raw) => ({ result: keccak256(raw), source: 'direct' });
const tagged = (message, outcome) => Object.assign(new Error(message), { outcome });
const pendingReads = () =>
  mockChainRequest.mock.calls.filter(([, method]) => method === 'eth_getTransactionCount');
const broadcastRaws = () => mockBroadcast.mock.calls.map(([, raw]) => raw);
const intentFile = () => path.join(mockUserData, 'wallet-intents.jsonl');

beforeEach(() => {
  mockSignatures.length = 0;
  mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'intent-sends-'));
  pending = 7;
  mockChainRequest.mockReset().mockImplementation(async (_chainId, method) => {
    if (method === 'eth_getTransactionCount') {
      return { result: `0x${pending.toString(16)}`, source: 'direct' };
    }
    if (method === 'eth_estimateGas') return { result: '0x5208', source: 'direct' };
    // tx-recorder's receipt poll: confirmed at once, so it ends with the test.
    if (method === 'eth_getTransactionReceipt') {
      return { result: { status: '0x1', blockNumber: '0x1', gasUsed: '0x5208' }, source: 'direct' };
    }
    throw new Error(`unexpected read ${method}`);
  });
  mockGetFeeQuote.mockReset().mockResolvedValue({
    type: 'eip1559',
    maxFeePerGas: '2000000000',
    maxPriorityFeePerGas: '1000000000',
    source: 'direct',
  });
  mockBroadcast.mockReset().mockImplementation(sent);
  signer = {
    getAddress: async () => ALICE.address,
    signTransaction: jest.fn((tx) => ALICE.signTransaction(tx)),
  };
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

// A fresh run of main: new modules, so a new run id, over the same userData.
function start() {
  jest.resetModules();
  return {
    tx: require('./transaction-service'),
    store: require('./intent-store').getIntentStore(),
    reservations: require('./nonce-reservations'),
  };
}

async function until(condition) {
  for (let i = 0; i < 1000; i += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('condition never met');
}

describe('a new intent', () => {
  test('is committed, and handed off, before the broadcaster sees its bytes', async () => {
    const { tx, store } = start();
    const events = [];
    const commit = store.commit;
    jest.spyOn(store, 'commit').mockImplementation(async (...args) => {
      const committed = await commit(...args);
      events.push('commit resolved');
      return committed;
    });
    let onDisk;
    mockBroadcast.mockImplementation(async (chainId, raw) => {
      events.push('broadcast');
      onDisk = (await readJournal(intentFile())).records;
      return sent(chainId, raw);
    });

    const result = await tx.signAndSendTransaction(PARAMS, signer);

    expect(events).toEqual(['commit resolved', 'broadcast']);
    // The store names the intent; its id is on disk before the bytes go out.
    expect(store.commit).toHaveBeenCalledWith(
      expect.not.objectContaining({ intentId: expect.anything() })
    );
    const [raw] = broadcastRaws();
    expect(onDisk.map((record) => record.type)).toEqual(['commit', 'handoff']);
    expect(onDisk[0]).toMatchObject({ raw, nonce: 7, hash: keccak256(raw) });
    expect(result).toMatchObject({
      hash: keccak256(raw),
      nonce: 7,
      from: ALICE.address,
      outcome: 'sent',
      intentId: onDisk[0].intent_id,
      broadcastSource: 'direct',
    });
    expect((await store.get(result.intentId)).handoffs).toEqual([
      expect.objectContaining({ outcome: expect.objectContaining({ outcome: 'sent' }) }),
    ]);
  });

  test('a failed commit sends nothing, and releases the nonce', async () => {
    const { tx, store } = start();
    await store.ready;
    const fsp = require('fs/promises');
    jest
      .spyOn(fsp, 'open')
      .mockRejectedValueOnce(
        Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      );

    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toMatchObject({
      code: 'INTENT_WRITE_FAILED',
    });
    expect(mockBroadcast).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);

    // The reservation is free again, at the same nonce.
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  // design 0013's coordinator call G9 (PRF-6(b2)): the core's answer to
  // `intents.commit` is lost (it died or hung after writing the line), or
  // comes back too large for one frame, its state unknown (freedom-core
  // #697). The commit is never sent again and nothing is broadcast; once
  // the core answers, the held intent floors the next nonce, and its bytes
  // go out only when the user sends it again.
  test.each(['core_unavailable', 'state_unknown'])(
    'a commit whose answer is lost (%s) sends nothing, and the next send goes above it',
    async (code) => {
      const { tx, store } = start();
      await store.ready;
      const sim = require('../core/vault-backend').simulatedIntents;
      const changes = [];
      store.onChange((id) => changes.push(id));
      sim.loseReply('intents.commit', code);

      await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toMatchObject({
        code: 'INTENT_COMMIT_UNKNOWN',
        message: expect.stringContaining('sent nothing'),
      });
      expect(mockBroadcast).not.toHaveBeenCalled();
      expect(sim.calls.filter(([method]) => method === 'intents.commit')).toHaveLength(1);
      expect(sim.calls.some(([method]) => method === 'intents.handoff')).toBe(false);
      // It landed: held, never handed off, and announced once the core answered.
      const [held] = await store.held();
      expect(held).toMatchObject({ nonce: 7, handoffCount: 0, possiblySent: false });
      await until(() => changes.includes(held.intentId));

      const next = await tx.signAndSendTransaction(PARAMS, signer);
      expect(next).toMatchObject({ nonce: 8, outcome: 'sent' });
      expect(broadcastRaws().map((raw) => Transaction.from(raw).nonce)).toEqual([8]);
      expect(sim.foreignRuns).toEqual([]);
    }
  );

  test('a commit the core never got sends nothing, and records nothing', async () => {
    const { tx, store } = start();
    await store.ready;
    const sim = require('../core/vault-backend').simulatedIntents;
    sim.failBefore('intents.commit');
    // Main can't tell it from a lost answer.
    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toMatchObject({
      code: 'INTENT_COMMIT_UNKNOWN',
    });
    expect(mockBroadcast).not.toHaveBeenCalled();
    expect(await store.list()).toEqual([]);
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  test('a handoff whose answer is lost broadcasts nothing; the intent stays possibly sent', async () => {
    const { tx, store } = start();
    await store.ready;
    const sim = require('../core/vault-backend').simulatedIntents;
    sim.loseReply('intents.handoff');
    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toMatchObject({
      outcome: 'not_sent',
    });
    expect(mockBroadcast).not.toHaveBeenCalled();
    const [held] = await store.held();
    expect(held).toMatchObject({ nonce: 7, possiblySent: true });
    expect(await store.voidRefusal(held.intentId)).toMatch(/no recorded outcome/);
    // The user sends it again: the same bytes, at its one nonce. (The
    // listing's summaries carry no bytes, freedom-core #700: its view does.)
    const { raw } = await store.get(held.intentId);
    const resent = await tx.resendIntent(held.intentId);
    expect(resent).toMatchObject({ nonce: 7, resent: true });
    expect(broadcastRaws()).toEqual([raw]);
  });

  // design 0013, `intents-core-restart` (coordinator call G10): the core
  // restarting within one run of main reloads the file, so a held intent
  // is recovered: it can't be voided, though no byte of it left main.
  test('a core restart makes a held intent recovered, so it is not voided', async () => {
    const { tx, store, reservations } = start();
    await store.ready;
    const sim = require('../core/vault-backend').simulatedIntents;
    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('refused before sending', 'not_sent');
    });
    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toMatchObject({
      outcome: 'not_sent',
    });
    const [held] = await store.held();
    expect(held.recovered).toBe(false);
    expect(await store.voidRefusal(held.intentId)).toBeNull();

    sim.restart();
    expect(await store.get(held.intentId)).toMatchObject({ state: 'held', recovered: true });
    expect(await store.voidRefusal(held.intentId)).toMatch(/recovered from disk/);
    await expect(
      reservations.withAccountLock({ chainId: CHAIN, sender: ALICE.address }, (lock) =>
        store.void(held.intentId, lock)
      )
    ).rejects.toMatchObject({ code: 'INTENT_VOID_REFUSED' });
    // Its nonce stays reserved: the next send goes above it.
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 8 });
  });

  test('a crash after the commit: on restart the intent is held, and sent again as signed', async () => {
    let main = start();
    await main.store.ready;
    // Main dies between the commit and the handoff.
    jest.spyOn(main.store, 'handoff').mockImplementationOnce(() => new Promise(() => {}));
    main.tx.signAndSendTransaction(PARAMS, signer);
    await until(async () => (await main.store.held()).length === 1);
    const [listed] = await main.store.held();
    const committed = await main.store.get(listed.intentId);
    expect(mockBroadcast).not.toHaveBeenCalled();

    main = start();
    await main.store.ready;
    expect(await main.store.get(committed.intentId)).toMatchObject({
      state: 'held',
      recovered: true,
      nonce: 7,
      hash: committed.hash,
      raw: committed.raw,
      handoffs: [],
    });
    mockChainRequest.mockClear();
    signer.signTransaction.mockClear();

    const result = await main.tx.resendIntent(committed.intentId);

    expect(broadcastRaws()).toEqual([committed.raw]);
    expect(pendingReads()).toEqual([]);
    expect(signer.signTransaction).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      intentId: committed.intentId,
      hash: committed.hash,
      nonce: 7,
      outcome: 'sent',
      resent: true,
    });
  });

  const OUTCOMES = [
    ['sent', sent, { returns: 'sent' }],
    [
      'uncertain',
      async (_chainId, raw) => ({ result: keccak256(raw), source: 'myotis', outcome: 'uncertain' }),
      { returns: 'uncertain' },
    ],
    [
      'uncertain, with no hash',
      async () => ({ result: null, source: 'myotis', outcome: 'uncertain' }),
      { returns: 'uncertain' },
    ],
    [
      'rejected',
      async () => {
        throw tagged('insufficient funds for gas * price + value', 'rejected');
      },
      { throws: 'rejected', message: 'Insufficient funds for transaction' },
    ],
    [
      'not_sent',
      async () => {
        throw tagged('Myotis is not ready', 'not_sent');
      },
      { throws: 'not_sent' },
    ],
    [
      "main's record: uncertain (the core died after an attempt started)",
      async (_chainId, raw) => ({
        result: keccak256(raw),
        source: undefined,
        outcome: 'uncertain',
      }),
      { returns: 'uncertain' },
    ],
    [
      "main's record: not_sent (the core never got it)",
      async () => {
        throw tagged('freedom-cored is not running', 'not_sent');
      },
      { throws: 'not_sent' },
    ],
    [
      'a throw with no outcome',
      async () => {
        throw new Error('socket hang up');
      },
      { returns: 'uncertain' },
    ],
  ];

  test.each(OUTCOMES)(
    '%s: a retry keeps the one nonce, and pending is read once',
    async (_name, first, expected) => {
      const { tx, store } = start();
      mockBroadcast.mockImplementationOnce(first);

      let intentId;
      if (expected.returns) {
        const result = await tx.signAndSendTransaction(PARAMS, signer);
        expect(result).toMatchObject({ outcome: expected.returns, nonce: 7 });
        expect(result.hash).toBe(keccak256(broadcastRaws()[0]));
        intentId = result.intentId;
      } else {
        const failure = await tx.signAndSendTransaction(PARAMS, signer).catch((err) => err);
        expect(failure).toBeInstanceOf(Error);
        expect(failure).toMatchObject({
          outcome: expected.throws,
          intentId: expect.any(String),
          ...(expected.message ? { message: expected.message } : {}),
        });
        intentId = failure.intentId;
      }

      // The retry: the same bytes, at the same nonce, with no new signature.
      const retried = await tx.resendIntent(intentId);
      const [firstRaw, secondRaw] = broadcastRaws();
      expect(secondRaw).toBe(firstRaw);
      expect(retried).toMatchObject({ intentId, nonce: 7, outcome: 'sent' });
      expect(pendingReads()).toHaveLength(1);
      expect(signer.signTransaction).toHaveBeenCalledTimes(1);
      expect((await store.get(intentId)).handoffs.map((handoff) => handoff.outcome.outcome)).toEqual([
        expected.returns ?? expected.throws,
        'sent',
      ]);
    }
  );

  test('a broadcaster naming another hash makes the send uncertain, never an error', async () => {
    const { tx, store } = start();
    mockBroadcast.mockResolvedValueOnce({ result: `0x${'11'.repeat(32)}`, source: 'direct' });
    const result = await tx.signAndSendTransaction(PARAMS, signer);
    const [raw] = broadcastRaws();
    expect(result).toMatchObject({ hash: keccak256(raw), outcome: 'uncertain' });
    expect((await store.get(result.intentId)).handoffs[0].outcome.outcome).toBe('uncertain');
  });

  test('a rejection on the Ledger leaves no record, and the nonce free', async () => {
    const { tx, store } = start();
    const { createLedgerError, LEDGER_ERROR_CODES } = require('./ledger/errors');
    const rejection = createLedgerError(LEDGER_ERROR_CODES.USER_REJECTED);
    signer.signTransaction.mockRejectedValueOnce(rejection);

    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toBe(rejection);
    expect(await store.list()).toEqual([]);
    expect(fs.existsSync(intentFile())).toBe(false);
    expect(mockBroadcast).not.toHaveBeenCalled();
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  test('a Ledger signature that is not the account\'s leaves no record, and the nonce free (#1063)', async () => {
    const { tx, store } = start();
    // A Ledger's signer refuses a signature that isn't the account's as
    // LEDGER_BAD_SIGNATURE (signers.js `createCoreLedgerBackend`, against a
    // device that signs with another key in ledger/signer.core.test.js).
    const { createLedgerError, LEDGER_ERROR_CODES } = require('./ledger/errors');
    const ledger = {
      getAddress: async () => ALICE.address,
      signTransaction: jest.fn(async () => {
        throw createLedgerError(LEDGER_ERROR_CODES.BAD_SIGNATURE);
      }),
    };

    await expect(tx.signAndSendTransaction(PARAMS, ledger)).rejects.toMatchObject({
      code: 'LEDGER_BAD_SIGNATURE',
    });
    expect(ledger.signTransaction).toHaveBeenCalledTimes(1);
    expect(await store.list()).toEqual([]);
    expect(fs.existsSync(intentFile())).toBe(false);
    expect(mockBroadcast).not.toHaveBeenCalled();
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  test('a locked vault leaves no record, and the nonce free', async () => {
    const { tx, store } = start();
    const { VAULT_LOCKED_MESSAGE } = require('./vault-errors');
    signer.signTransaction.mockRejectedValueOnce(new Error(VAULT_LOCKED_MESSAGE));

    await expect(tx.signAndSendTransaction(PARAMS, signer)).rejects.toThrow(VAULT_LOCKED_MESSAGE);
    expect(await store.list()).toEqual([]);
    expect(mockBroadcast).not.toHaveBeenCalled();
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  test('two sends from one account, the first waiting on the device, get N and N+1', async () => {
    const { tx } = start();
    let approve;
    const approved = new Promise((resolve) => {
      approve = resolve;
    });
    const slowSigner = {
      ...signer,
      signTransaction: jest.fn(async (transaction) => {
        await approved;
        return ALICE.signTransaction(transaction);
      }),
    };
    const first = tx.signAndSendTransaction(PARAMS, slowSigner);
    const second = tx.signAndSendTransaction(PARAMS, signer);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second waits for the first's commit, not for the chain.
    expect(signer.signTransaction).not.toHaveBeenCalled();
    approve();
    const [a, b] = await Promise.all([first, second]);
    expect([a.nonce, b.nonce]).toEqual([7, 8]);
  });

  // PRF-6(b1): the store's reads answer promises. A slow held-nonce read
  // (a round trip to the identity core, later) still runs under the
  // account's lock, so the second send reads only after the first commit.
  test('two sends at once, with a slow read of the held nonces, get N and N+1', async () => {
    const { tx, store } = start();
    const heldNonces = store.heldNonces.bind(store);
    const reads = [];
    jest.spyOn(store, 'heldNonces').mockImplementation(async (chainId, sender) => {
      const answer = heldNonces(chainId, sender);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reads.push(await answer);
      return answer;
    });
    const [a, b] = await Promise.all([
      tx.signAndSendTransaction(PARAMS, signer),
      tx.signAndSendTransaction(PARAMS, signer),
    ]);
    expect([a.nonce, b.nonce]).toEqual([7, 8]);
    expect(reads).toEqual([[], [7]]);
    expect((await store.held()).map((intent) => intent.nonce)).toEqual([7, 8]);
  });
});

// "Always allow"'s per-site turn (auto-approve-pause.js) is left when
// nothing more of a send can enter the records.
describe('onCommitted', () => {
  test('a new intent: after its commit, before its broadcast', async () => {
    const { tx, store } = start();
    let heldThen;
    const onCommitted = jest.fn(() => {
      // A read answers the state as it stood when called.
      heldThen = store.held();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });
    const sent = await tx.signAndSendTransaction(PARAMS, signer, { onCommitted });
    expect(sent).toMatchObject({ nonce: 7 });
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(await heldThen).toHaveLength(1);
  });

  test('not when the send fails before its commit', async () => {
    const { tx } = start();
    const onCommitted = jest.fn();
    const failing = {
      getAddress: async () => ALICE.address,
      signTransaction: jest.fn(async () => {
        throw new Error('The vault is locked');
      }),
    };
    await expect(tx.signAndSendTransaction(PARAMS, failing, { onCommitted })).rejects.toThrow();
    expect(onCommitted).not.toHaveBeenCalled();
  });

  test('under an intent key: after the first commit, and before a resend', async () => {
    const { tx, store } = start();
    const key = 'safe-exec:100:0xabc';
    const seen = [];
    // Each read answers the state as it stood when called.
    const onCommitted = () =>
      seen.push({ held: store.held(), broadcasts: mockBroadcast.mock.calls.length });
    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('insufficient funds for gas * price + value', 'rejected');
    });
    await expect(
      tx.signAndSendTransaction(PARAMS, signer, { intentKey: key, onCommitted })
    ).rejects.toMatchObject({ outcome: 'rejected' });
    await tx.signAndSendTransaction(PARAMS, signer, { intentKey: key, onCommitted });
    for (const entry of seen) entry.held = (await entry.held).length;
    expect(seen).toEqual([
      { held: 1, broadcasts: 0 },
      { held: 1, broadcasts: 1 },
    ]);
  });

  test('a phone keeps no record: at once, before the phone is asked', async () => {
    const { tx } = start();
    const order = [];
    const onCommitted = jest.fn(() => order.push('committed'));
    const phone = {
      getAddress: async () => ALICE.address,
      sendTransaction: jest.fn(async () => {
        order.push('phone');
        throw Object.assign(new Error('Request rejected on your phone.'), {
          code: 'REMOTE_USER_REJECTED',
        });
      }),
    };
    await expect(tx.signAndSendTransaction(PARAMS, phone, { onCommitted })).rejects.toThrow();
    expect(order).toEqual(['committed', 'phone']);
  });
});

describe('the phone path', () => {
  test('signs and broadcasts on the phone, with no record and no reservation', async () => {
    const { tx, store } = start();
    const hash = `0x${'cd'.repeat(32)}`;
    // The identity core checked the reported transaction (design 0012,
    // PHN-2): its verdict comes back with the hash.
    const phone = {
      getAddress: async () => ALICE.address,
      sendTransaction: jest.fn(async () => ({ hash, outcome: 'verified', job: 'core-job-1' })),
    };
    // Main reads nothing of the phone's transaction itself.
    mockChainRequest.mockImplementation(async (_chainId, method) => {
      throw new Error(`unexpected read ${method}`);
    });

    await expect(tx.signAndSendTransaction(PARAMS, phone)).resolves.toMatchObject({ hash, phoneCheck: 'verified' });
    await store.ready;
    expect(await store.list()).toEqual([]);
    expect(fs.existsSync(intentFile())).toBe(false);
    expect(pendingReads()).toEqual([]);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  test('a lost answer stays unknown: its code passes through, and nothing is sent again', async () => {
    const { tx, store } = start();
    const lost = Object.assign(new Error('No answer came back from your phone'), {
      code: 'REMOTE_OUTCOME_UNKNOWN',
    });
    const phone = {
      getAddress: async () => ALICE.address,
      sendTransaction: jest.fn(async () => {
        throw lost;
      }),
    };

    await expect(tx.signAndSendTransaction(PARAMS, phone)).rejects.toBe(lost);
    expect(phone.sendTransaction).toHaveBeenCalledTimes(1);
    await store.ready;
    expect(await store.list()).toEqual([]);
    expect(pendingReads()).toEqual([]);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });
});

describe('sending again', () => {
  test('after a restore without records: pending N+1 gives a new intent there, and an unknown id is refused', async () => {
    const { tx } = start();
    pending = 8;
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 8 });
    await expect(tx.resendIntent('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
      code: 'INTENT_UNKNOWN',
    });
    expect(mockBroadcast).toHaveBeenCalledTimes(1);
  });

  test('a voided intent is refused, and nothing is sent', async () => {
    const { tx, store, reservations } = start();
    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('Myotis is not ready', 'not_sent');
    });
    const failure = await tx.signAndSendTransaction(PARAMS, signer).catch((err) => err);
    const intent = await store.get(failure.intentId);
    await reservations.withAccountLock({ chainId: CHAIN, sender: intent.sender }, (lock) =>
      store.void(intent.intentId, lock)
    );

    await expect(tx.resendIntent(intent.intentId)).rejects.toMatchObject({
      code: 'INTENT_NOT_HELD',
      message: 'This payment was voided.',
      outcome: 'not_sent',
    });
    expect(mockBroadcast).toHaveBeenCalledTimes(1);
    // Its nonce is free: the next new intent takes it.
    await expect(tx.signAndSendTransaction(PARAMS, signer)).resolves.toMatchObject({ nonce: 7 });
  });

  test('a resend waits for the account lock: a void holding it wins, and the resend is refused', async () => {
    const { tx, store, reservations } = start();
    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('Myotis is not ready', 'not_sent');
    });
    const failure = await tx.signAndSendTransaction(PARAMS, signer).catch((err) => err);
    const intent = await store.get(failure.intentId);

    let releaseVoid;
    const voiding = reservations.withAccountLock(
      { chainId: CHAIN, sender: intent.sender },
      async (lock) => {
        await new Promise((resolve) => {
          releaseVoid = resolve;
        });
        return store.void(intent.intentId, lock);
      }
    );
    await until(() => releaseVoid);
    const resend = tx.resendIntent(intent.intentId).catch((err) => err);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Waiting for the lock: no handoff yet, so the void is still allowed.
    expect((await store.get(intent.intentId)).handoffs).toHaveLength(1);
    releaseVoid();

    await expect(voiding).resolves.toMatchObject({ state: 'voided' });
    expect(await resend).toMatchObject({ code: 'INTENT_NOT_HELD', outcome: 'not_sent' });
    expect(mockBroadcast).toHaveBeenCalledTimes(1);
  });

  test('an intent key names a held intent: sending under it again sends the held bytes', async () => {
    const { tx } = start();
    const key = 'safe-exec:100:0xabc';
    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('insufficient funds for gas * price + value', 'rejected');
    });
    await expect(
      tx.signAndSendTransaction(PARAMS, signer, { intentKey: key })
    ).rejects.toMatchObject({
      outcome: 'rejected',
    });
    // Different params under the same key change nothing: it is the same intent.
    const again = await tx.signAndSendTransaction({ ...PARAMS, value: '5' }, signer, {
      intentKey: key,
    });
    expect(again).toMatchObject({ resent: true, nonce: 7, value: '1000' });
    const [firstRaw, secondRaw] = broadcastRaws();
    expect(secondRaw).toBe(firstRaw);
    expect(pendingReads()).toHaveLength(1);
  });
});

describe('payment history', () => {
  test('a wallet send writes one row, carrying its intent and outcome', async () => {
    const { store } = start();
    const { signAndRecord } = require('./tx-recorder');
    const history = require('../payment-history');
    mockBroadcast.mockImplementationOnce(async (_chainId, raw) => ({
      result: keccak256(raw),
      source: 'myotis',
      outcome: 'uncertain',
    }));

    const result = await signAndRecord(PARAMS, signer, { kind: 'wallet-send' });
    expect(result).toMatchObject({ outcome: 'uncertain', recorded: true });
    const rows = await history.getRecent({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      txHash: result.hash,
      metadata: { intentId: result.intentId, outcome: 'uncertain' },
    });
    expect((await store.get(result.intentId)).context).toMatchObject({ kind: 'wallet-send' });
  });
});

describe('Safe', () => {
  const SAFE_ADDRESS = '0x' + '5a'.repeat(20);
  const SAFE_TX_HASH = '0x' + '5c'.repeat(32);
  // The executor's send of an execTransaction (its call, as the core
  // prepared it), and of a deployment through the canonical factory.
  const EXEC = { to: SAFE_ADDRESS, value: '0', data: '0x6a761202', gasLimit: '150000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', chainId: CHAIN };
  const DEPLOY = { to: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67', value: '0', data: '0x1688f0b9', gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000', chainId: CHAIN };

  /** One execution attempt, as core-sends.js makes one: signAndRecord under execIntentKey. */
  async function execute(executorIndex = 0) {
    const { signAndRecord } = require('./tx-recorder');
    const { execIntentKey } = require('./safe/core-sends');
    const { getSigner } = require('./signers');
    return signAndRecord(
      EXEC,
      await getSigner(executorIndex),
      {
        kind: 'safe-send',
        fromAddress: SAFE_ADDRESS,
        toAddress: RECIPIENT,
        amount: '1000',
        metadata: { safeAddress: SAFE_ADDRESS, safeTxHash: SAFE_TX_HASH },
      },
      { intentKey: execIntentKey(CHAIN, SAFE_TX_HASH) }
    );
  }

  /** One activation attempt, as core-accounts.js makes one: signAndRecord under deployIntentKey. */
  async function deploy(executorIndex = 0, { freshOnly = false } = {}) {
    const { signAndRecord } = require('./tx-recorder');
    const { deployIntentKey } = require('./safe/core-accounts');
    const { getSigner } = require('./signers');
    return signAndRecord(
      DEPLOY,
      await getSigner(executorIndex),
      { kind: 'safe-deploy', toAddress: SAFE_ADDRESS, amount: '0', metadata: { safeAddress: SAFE_ADDRESS } },
      { intentKey: deployIntentKey(CHAIN, SAFE_ADDRESS), freshOnly }
    );
  }

  test('an execution refused for funds, then "Try again": the same raw, one history row', async () => {
    start();
    const history = require('../payment-history');

    mockBroadcast.mockImplementationOnce(async () => {
      throw tagged('insufficient funds for gas * price + value', 'rejected');
    });
    await expect(execute()).rejects.toMatchObject({
      message: 'Insufficient funds for transaction',
      outcome: 'rejected',
    });
    expect(await history.getCount()).toBe(0);

    // The executor is funded; the user presses "Try again".
    const result = await execute();
    const [firstRaw, secondRaw] = broadcastRaws();
    expect(secondRaw).toBe(firstRaw);
    expect(result).toMatchObject({ resent: true, outcome: 'sent', nonce: 7 });
    expect(pendingReads()).toHaveLength(1);
    const rows = await history.getRecent({});
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      safeTxHash: SAFE_TX_HASH,
      intentId: result.intentId,
      outcome: 'sent',
    });
  });

  test('a deployment whose reply was lost, then an activation retry: the same nonce, one row', async () => {
    const { store } = start();
    const history = require('../payment-history');

    // The broadcast's reply is lost: the core died with an attempt open.
    mockBroadcast.mockImplementationOnce(async () => {
      throw new Error('freedom-cored exited');
    });
    const first = await deploy();
    expect(first).toMatchObject({ outcome: 'uncertain', nonce: 7 });

    const second = await deploy();
    expect(second).toMatchObject({ outcome: 'sent', nonce: 7, resent: true });
    const [firstRaw, secondRaw] = broadcastRaws();
    expect(secondRaw).toBe(firstRaw);
    expect(pendingReads()).toHaveLength(1);
    expect(await store.byKey(`safe-deploy:100:${SAFE_ADDRESS}`)).toMatchObject({
      intentId: first.intentId,
    });
    const rows = await history.getRecent({});
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ intentId: first.intentId, outcome: 'sent' });
  });

  // Review fixes (#706), M2: one operation, one signature, however many first sends.
  test('two simultaneous first deployments sign once; the second sends the same bytes', async () => {
    const { store } = start();
    const [first, second] = await Promise.all([deploy(), deploy()]);

    expect(mockSignatures).toEqual([{ index: 0, nonce: 7 }]);
    expect(pendingReads()).toHaveLength(1);
    expect(second).toMatchObject({ intentId: first.intentId, nonce: 7, resent: true });
    expect(first.resent).toBeUndefined();
    const [a, b] = broadcastRaws();
    expect(b).toBe(a);
    expect(await store.held()).toHaveLength(1);
  });

  // Codex round 3 on #1563: a new deployment its user approved at its own
  // fee refuses, under the key's lock, a held one committed meanwhile: its
  // bytes go again only on their own resend decision.
  test('a fresh deployment while another is held: refused under the lock (INTENT_HELD, naming it), nothing signed or sent', async () => {
    const { store } = start();
    const [first, second] = await Promise.allSettled([deploy(), deploy(0, { freshOnly: true })]);
    expect(first).toMatchObject({ status: 'fulfilled' });
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'INTENT_HELD', intentId: first.value.intentId } });
    expect(mockSignatures).toEqual([{ index: 0, nonce: 7 }]);
    expect(broadcastRaws()).toHaveLength(1);
    expect(await store.held()).toHaveLength(1);
  });

  test('a first deployment through another executor waits, then is refused, unsigned', async () => {
    const { store } = start();
    const [first, second] = await Promise.allSettled([deploy(0), deploy(2)]);

    expect(first).toMatchObject({ status: 'fulfilled' });
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'INTENT_KEY_MISMATCH' } });
    expect(mockSignatures).toEqual([{ index: 0, nonce: 7 }]);
    expect(await store.held()).toHaveLength(1);
  });
});

describe("a Safe deployment's speed-up (replaceIntentWith, SAFE-3's PR 7)", () => {
  const FACTORY = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
  const SAFE = '0x' + '5a'.repeat(20);
  const KEY = `safe-deploy:100:${SAFE}`;
  const DEPLOY = { to: FACTORY, value: '0', data: '0x1688f0b9' + '00'.repeat(32), chainId: CHAIN };
  // The held deployment, at 2 gwei, its broadcast's reply lost.
  async function held(tx) {
    mockBroadcast.mockImplementationOnce(async () => {
      throw new Error('freedom-cored exited');
    });
    const first = await tx.signAndSendTransaction(
      { ...DEPLOY, gasLimit: '300000', maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' },
      signer,
      { intentKey: KEY, context: { kind: 'safe-deploy' } }
    );
    expect(first).toMatchObject({ outcome: 'uncertain', nonce: 7 });
    return first;
  }
  // The core's deployment now (`safe.deploy`'s send, main's form): its own
  // estimate and quote.
  const quoted = (fees = {}) => ({
    ...DEPLOY,
    gasLimit: '310000',
    maxFeePerGas: '3000000000',
    maxPriorityFeePerGas: '1500000000',
    ...fees,
  });

  test("signed exactly as given at the held nonce, committed as the intent's replacement, then broadcast", async () => {
    const { tx, store } = start();
    const first = await held(tx);
    const result = await tx.replaceIntentWith(first.intentId, quoted(), signer);
    expect(result).toMatchObject({ replaced: true, nonce: 7, intentId: first.intentId, outcome: 'sent' });
    const raw = broadcastRaws().at(-1);
    const parsed = Transaction.from(raw);
    expect(parsed.nonce).toBe(7);
    expect(parsed.gasLimit).toBe(310000n);
    expect(parsed.maxFeePerGas).toBe(3000000000n);
    expect(parsed.maxPriorityFeePerGas).toBe(1500000000n);
    expect(parsed.to).toBe(FACTORY);
    expect(parsed.data).toBe(DEPLOY.data);
    const view = await store.get(first.intentId);
    expect(view.hashes.map((entry) => entry.hash)).toEqual([first.hash, keccak256(raw)]);
    expect(await store.byKey(KEY)).toMatchObject({ intentId: first.intentId });
    // No new nonce was read: the intent keeps its one.
    expect(pendingReads()).toHaveLength(1);
  });

  // freedom-core #697: a replacement's commit answered too large for one
  // frame (or lost) may be recorded. Nothing of this attempt is sent, the
  // intent keeps its id, and the error says the replacement may be recorded.
  test.each(['state_unknown', 'core_unavailable'])(
    "a replacement whose commit answer is lost (%s): nothing sent, the intent's id kept",
    async (code) => {
      const { tx, store } = start();
      const first = await held(tx);
      const sim = require('../core/vault-backend').simulatedIntents;
      const sends = broadcastRaws().length;
      sim.loseReply('intents.commit', code);
      await expect(tx.replaceIntentWith(first.intentId, quoted(), signer)).rejects.toMatchObject({
        code: 'INTENT_REPLACEMENT_UNKNOWN',
        intentId: first.intentId,
        message: expect.stringContaining('sent nothing for it'),
      });
      expect(broadcastRaws()).toHaveLength(sends);
      expect(sim.calls.filter(([method]) => method === 'intents.handoff')).toHaveLength(1);
      // The commit landed: the replacement is recorded, never handed off.
      expect((await store.get(first.intentId)).hashes).toHaveLength(2);
    }
  );

  test('a fee not 10% above the held one, another payment, another account: refused, nothing signed or sent', async () => {
    const { tx } = start();
    const first = await held(tx);
    const signed = signer.signTransaction.mock.calls.length;
    const sends = broadcastRaws().length;
    await expect(
      tx.replaceIntentWith(first.intentId, quoted({ maxFeePerGas: '2100000000' }), signer)
    ).rejects.toMatchObject({ code: 'INTENT_FEE_TOO_LOW' });
    await expect(
      tx.replaceIntentWith(first.intentId, quoted({ maxPriorityFeePerGas: '1050000000' }), signer)
    ).rejects.toMatchObject({ code: 'INTENT_FEE_TOO_LOW' });
    await expect(
      tx.replaceIntentWith(first.intentId, { ...quoted(), data: '0x1688f0b9' + '11'.repeat(32) }, signer)
    ).rejects.toMatchObject({ code: 'INTENT_REPLACEMENT_MISMATCH' });
    await expect(tx.replaceIntentWith(first.intentId, { ...quoted(), value: '1' }, signer)).rejects.toMatchObject({
      code: 'INTENT_REPLACEMENT_MISMATCH',
    });
    await expect(tx.replaceIntentWith(first.intentId, { ...quoted(), chainId: 1 }, signer)).rejects.toMatchObject({
      code: 'INTENT_REPLACEMENT_MISMATCH',
    });
    const bob = new Wallet('0x' + '59'.repeat(32));
    await expect(
      tx.replaceIntentWith(first.intentId, quoted(), {
        getAddress: async () => bob.address,
        signTransaction: (t) => bob.signTransaction(t),
      })
    ).rejects.toMatchObject({ code: 'INTENT_KEY_MISMATCH' });
    expect(signer.signTransaction.mock.calls).toHaveLength(signed);
    expect(broadcastRaws()).toHaveLength(sends);
  });
});

describe('review fixes (#706)', () => {
  describe('M1: a key names only an intent of the same chain, sender and kind', () => {
    test.each([
      ['another sender', { signer: 'bob' }],
      ['another chain', { chainId: 1 }],
      ['another kind', { kind: 'dapp-send' }],
    ])('a held intent of %s is refused, with nothing signed or sent', async (_name, change) => {
      const { tx, store } = start();
      const key = 'safe-exec:100:0xabc';
      mockBroadcast.mockImplementationOnce(async () => {
        throw tagged('Myotis is not ready', 'not_sent');
      });
      const failure = await tx
        .signAndSendTransaction(PARAMS, signer, { intentKey: key, context: { kind: 'safe-send' } })
        .catch((error) => error);
      const held = await store.get(failure.intentId);
      const bob = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
      const caller =
        change.signer === 'bob'
          ? { getAddress: async () => bob.address, signTransaction: jest.fn() }
          : signer;
      signer.signTransaction.mockClear();

      await expect(
        tx.signAndSendTransaction({ ...PARAMS, chainId: change.chainId ?? CHAIN }, caller, {
          intentKey: key,
          context: { kind: change.kind ?? 'safe-send' },
        })
      ).rejects.toMatchObject({ code: 'INTENT_KEY_MISMATCH' });
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
      expect(caller.signTransaction).not.toHaveBeenCalled();
      expect((await store.get(held.intentId)).handoffs).toHaveLength(1);
    });
  });

  // M2 (one operation, one signature, however many first sends) is in
  // describe('Safe') above, through the core path's journaling.

  describe('N1: one history row, whichever reply comes last', () => {
    test("the original's reply after its resend's updates the row", async () => {
      // The review's probe.
      start();
      const { signAndRecord } = require('./tx-recorder');
      const history = require('../payment-history');
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      mockBroadcast.mockImplementationOnce(async (chainId, raw) => {
        await held;
        return sent(chainId, raw);
      });
      const options = { intentKey: 'safe-exec:100:0xdef' };
      const original = signAndRecord(PARAMS, signer, { kind: 'safe-send' }, options);
      await until(() => mockBroadcast.mock.calls.length === 1);

      const resent = await signAndRecord(PARAMS, signer, { kind: 'safe-send' }, options);
      expect(resent).toMatchObject({ resent: true, recorded: true });
      release();
      const first = await original;

      expect(first).toMatchObject({ intentId: resent.intentId, paymentId: resent.paymentId });
      const rows = await history.getRecent({});
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ intentId: resent.intentId });
    });
  });

  describe('N2: the pending read and the signing wait for the account', () => {
    test.each([
      ['a new intent', {}],
      ['a keyed first send', { intentKey: 'safe-deploy:100:0x' + '7c'.repeat(20) }],
    ])(
      '%s reads pending and signs only once another approval releases the account',
      async (_name, options) => {
        const { tx, reservations } = start();
        let releaseOther;
        const otherApproval = reservations.withAccountLock(
          { chainId: CHAIN, sender: ALICE.address },
          () =>
            new Promise((resolve) => {
              releaseOther = resolve;
            })
        );
        await until(() => releaseOther);

        const sending = tx.signAndSendTransaction(PARAMS, signer, options);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(pendingReads()).toHaveLength(0);
        expect(signer.signTransaction).not.toHaveBeenCalled();

        releaseOther();
        await otherApproval;
        await expect(sending).resolves.toMatchObject({ nonce: 7, outcome: 'sent' });
        expect(pendingReads()).toHaveLength(1);
        expect(signer.signTransaction).toHaveBeenCalledTimes(1);
      }
    );
  });
});

describe('the only way to sign, and to read pending', () => {
  // A tripwire, not a proof: it flags code that signs, or reads the pending
  // count, outside the intent path's reservation. The behavioural tests
  // above are what show both wait for the account's lock. It parses each
  // file (with espree, ESLint's parser), so spacing, computed properties,
  // destructuring and string aliases don't hide a site.
  const espree = require('espree');
  const MAIN = path.join(__dirname, '..');
  const SERVICE = 'wallet/transaction-service.js';
  const FUNCTIONS = new Set([
    'FunctionDeclaration',
    'FunctionExpression',
    'ArrowFunctionExpression',
  ]);

  function sources(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
      return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [full] : [];
    });
  }

  const parse = (source) =>
    espree.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      ecmaFeatures: { globalReturn: true },
    });

  // Every node, with its parent.
  function walk(node, visit, parent = null) {
    visit(node, parent);
    for (const [name, value] of Object.entries(node)) {
      if (name === 'parent') continue;
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') walk(child, visit, node);
      }
    }
  }

  function index(ast) {
    const parents = new Map();
    const nodes = [];
    walk(ast, (node, parent) => {
      parents.set(node, parent);
      nodes.push(node);
    });
    const functionOf = (node) => {
      for (let at = parents.get(node); at; at = parents.get(at)) {
        if (FUNCTIONS.has(at.type)) return at;
      }
      return null;
    };
    return { parents, nodes, functionOf };
  }

  const isString = (node, value) =>
    (node.type === 'Literal' && node.value === value) ||
    (node.type === 'TemplateLiteral' &&
      node.expressions.length === 0 &&
      node.quasis[0].value.cooked === value);
  const isName = (node, value) =>
    Boolean(node) && ((node.type === 'Identifier' && node.name === value) || isString(node, value));

  function contains(root, predicate) {
    let found = false;
    walk(root, (node) => {
      if (predicate(node)) found = true;
    });
    return found;
  }

  // Identifiers that read `name` inside `scope` (not declarations, keys or
  // member properties).
  function readsOf(name, scope, parents) {
    const reads = [];
    walk(scope, (node, parent) => {
      if (node.type !== 'Identifier' || node.name !== name || !parent) return;
      if (parent.type === 'VariableDeclarator' && parent.id === node) return;
      if (parent.type === 'Property' && parent.key === node && !parent.computed) return;
      if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
        return;
      reads.push({ node, parent: parents.get(node) ?? parent });
    });
    return reads;
  }

  // Every read of `signTransaction` off an object, and the functions in
  // which the pending count is asked for.
  function sitesIn(ast) {
    const { parents, nodes, functionOf } = index(ast);
    const signing = [];
    const pending = new Set();
    for (const node of nodes) {
      if (
        node.type === 'MemberExpression' &&
        (node.computed
          ? isString(node.property, 'signTransaction')
          : isName(node.property, 'signTransaction'))
      ) {
        signing.push(node);
      }
      if (node.type === 'ObjectPattern') {
        for (const property of node.properties) {
          if (property.type === 'Property' && isName(property.key, 'signTransaction')) {
            signing.push(node);
          }
        }
      }
      if (isString(node, 'eth_getTransactionCount')) {
        // The literal's function, or, for a name bound to it, every function
        // that reads the name.
        const parent = parents.get(node);
        const uses =
          parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier'
            ? readsOf(parent.id.name, functionOf(parent) ?? ast, parents).map((read) => read.node)
            : [node];
        for (const use of uses) {
          const fn = functionOf(use);
          if (fn && contains(fn, (other) => isString(other, 'pending'))) pending.add(fn);
        }
      }
    }
    return { signing, pending: [...pending], parents, functionOf };
  }

  // The signing site is in the callback of an account-lock call: a new
  // intent's `reserve(...)` in `commitNewIntent`, or a replacement's
  // `withAccountLock(...)` (no pending read) in `replaceIntent` or
  // `replaceIntentWith` (a Safe deployment's speed-up, SAFE-3's PR 7).
  const LOCKED_SIGNING = { reserve: ['commitNewIntent'], withAccountLock: ['replaceIntent', 'replaceIntentWith'] };

  function inAccountLock(site, { parents, functionOf }) {
    const callback = functionOf(site);
    const call = parents.get(callback);
    if (call?.type !== 'CallExpression' || call.arguments[1] !== callback) return false;
    const lock = Object.keys(LOCKED_SIGNING).find((name) => isName(call.callee, name));
    return Boolean(lock) && LOCKED_SIGNING[lock].includes(functionOf(call)?.id?.name);
  }

  // The pending read is `readPending`, read once: as the reservation's
  // `readPending` option.
  function readOnlyByReservation(fn, { parents, functionOf }) {
    const declarator = parents.get(fn);
    if (declarator?.type !== 'VariableDeclarator' || !isName(declarator.id, 'readPending')) {
      return false;
    }
    const reads = readsOf('readPending', functionOf(declarator), parents);
    if (reads.length !== 1) return false;
    const option = reads[0].parent;
    const call = parents.get(parents.get(option));
    return (
      option.type === 'Property' &&
      isName(option.key, 'readPending') &&
      call?.type === 'CallExpression' &&
      isName(call.callee, 'reserve')
    );
  }

  test('signTransaction and the pending count appear only inside the reservation', () => {
    const signing = {};
    const pending = {};
    let service;
    for (const file of sources(MAIN)) {
      const name = path.relative(MAIN, file).split(path.sep).join('/');
      const sites = sitesIn(parse(fs.readFileSync(file, 'utf8')));
      if (sites.signing.length) signing[name] = sites.signing;
      if (sites.pending.length) pending[name] = sites.pending;
      if (name === SERVICE) service = sites;
    }
    // The signer layer itself (signers.js delegates to a backend, a
    // Ledger's included: the core signs on its device lane) and the intent
    // path: nothing else.
    expect(Object.keys(signing).sort()).toEqual(['wallet/signers.js', SERVICE]);
    // The domains flow (main's agent work) reads the pending count too, but
    // only as a floor that refuses a recovery hash (domains/service.js,
    // beforeSend): it signs nothing (it is not in `signing` above), and no
    // nonce comes from it.
    expect(Object.keys(pending).sort()).toEqual(['domains/service.js', SERVICE]);

    // A new intent's signature, a replacement's, and a Safe deployment's
    // speed-up's (`replaceIntentWith`, SAFE-3's PR 7).
    expect(service.signing).toHaveLength(3);
    for (const site of service.signing) expect(inAccountLock(site, service)).toBe(true);
    expect(service.pending).toHaveLength(1);
    expect(readOnlyByReservation(service.pending[0], service)).toBe(true);
  });

  test('the scan catches what its first, textual version missed', () => {
    // The review's two mutants, as source. First: a spaced, computed and
    // destructured signing call, and a pending read through a string alias.
    const unguarded = sitesIn(
      parse(`
        async function unguardedSend(signer, chainData, chainId, from, tx) {
          const method = "eth_getTransactionCount";
          await chainData.request(chainId, method, [from, "pending"]);
          const { signTransaction } = signer;
          return signer [ 'signTransaction' ] (tx) && signTransaction(tx);
        }`)
    );
    expect(unguarded.signing).toHaveLength(2);
    expect(unguarded.pending).toHaveLength(1);

    // Second: pending read before the lock, its count handed in later.
    const early = sitesIn(
      parse(`
        async function commitNewIntent(signer, from) {
          const readPending = async () => request('eth_getTransactionCount', [from, 'pending']);
          const before = await readPending();
          return reserve({ readPending: async () => before }, async (n) => signer.signTransaction(n));
        }`)
    );
    expect(inAccountLock(early.signing[0], early)).toBe(true);
    expect(readOnlyByReservation(early.pending[0], early)).toBe(false);
  });
});

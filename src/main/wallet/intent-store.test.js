const fs = require('fs');
const path = require('path');
const { Wallet, keccak256 } = require('ethers');
const FakeBetterSqlite3PaymentsDatabase = require('../../../test/helpers/fake-better-sqlite3-payments');
const {
  createTempUserDataDir,
  loadMainModule,
  removeTempUserDataDir,
} = require('../../../test/helpers/main-process-test-utils');
const { encodeLine, readJournal } = require('../../../test/helpers/reference-durable-journal');
const { mockVaultBackend } = require('../../../test/helpers/simulated-intents-core');
const { withSimulatedPayments } = require('../../../test/helpers/simulated-payments-core');

// Deterministic test keys (not real wallets)
const ALICE = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const BOB = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const CHAIN = 100;
const RECIPIENT = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const POSIX = process.platform !== 'win32';

let userDataDir;

beforeEach(() => {
  userDataDir = createTempUserDataDir('intent-store-');
});

afterEach(() => {
  jest.restoreAllMocks();
  removeTempUserDataDir(userDataDir);
});

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

// The adapter's store over the identity core's intent journal, simulated on
// the reference store (PRF-6(b2); test/helpers/simulated-intents-core.js),
// which writes wallet-intents.jsonl in the format these tests pin. Each
// store's sim, for what only the reference keeps (`quarantined`).
const sims = new WeakMap();
const quarantinedOf = (store) => sims.get(store).store().quarantined;
const referenceOf = (store) => sims.get(store).reference();

// A fresh module, as after a restart of main (and so of its core): a new
// run, the same userData. `limits` are the core's.
function start({ limits, extraMocks = {} } = {}) {
  const { mod } = loadMainModule(require.resolve('./intent-store'), {
    userDataDir,
    extraMocks: {
      [require.resolve('../logger')]: () => logger,
      'better-sqlite3': () => FakeBetterSqlite3PaymentsDatabase,
      [require.resolve('../core/vault-backend')]: () =>
        withSimulatedPayments(mockVaultBackend({ limits })),
      ...extraMocks,
    },
  });
  const store = mod.getIntentStore();
  const sim = require('../core/vault-backend').simulatedIntents;
  sims.set(store, sim);
  // The same module registry as the store's, so the lock tokens agree.
  const reservations = require('./nonce-reservations');
  return { mod, store, reservations, sim };
}

async function started(options) {
  const running = start(options);
  await running.store.load();
  return running;
}

const filePath = () => path.join(userDataDir, 'wallet-intents.jsonl');
const records = async () => (await readJournal(filePath())).records;

async function sign({
  nonce,
  signer = ALICE,
  chainId = CHAIN,
  to = RECIPIENT,
  value = 1000n,
  maxFeePerGas = 2_000_000_000n,
}) {
  const raw = await signer.signTransaction({
    type: 2,
    chainId,
    nonce,
    to,
    value,
    data: '0x',
    gasLimit: 21000n,
    maxFeePerGas,
    maxPriorityFeePerGas: 1_000_000_000n,
  });
  return { raw, hash: keccak256(raw) };
}

// A signed original commit of a new intent, as the send path will make it.
async function commitNew(
  store,
  { nonce, signer = ALICE, key, kind = 'wallet-send', ...rest } = {}
) {
  const { raw, hash } = await sign({ nonce, signer, ...rest });
  return store.commit({
    chainId: rest.chainId ?? CHAIN,
    sender: signer.address,
    nonce,
    hash,
    raw,
    via: 'original',
    context: { kind, origin: null, key: key ?? null, walletIndex: 0 },
  });
}

async function sendNotSent(store, id) {
  const { handoffId } = await store.handoff(id);
  return store.outcome({ intentId: id, handoffId, outcome: 'not_sent', source: null });
}

function underLock(reservations, intent, fn) {
  return reservations.withAccountLock({ chainId: intent.chainId, sender: intent.sender }, fn);
}

describe('commit', () => {
  test('a raw signed at another nonce, chain or sender, or of another hash, is refused', async () => {
    const { store } = await started();
    const { raw, hash } = await sign({ nonce: 7 });
    const base = {
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      hash,
      raw,
      via: 'original',
      context: { kind: 'wallet-send' },
    };
    const other = await sign({ nonce: 8 });

    const refusals = [
      [{ nonce: 8 }, 'signed at nonce 7, not 8'],
      [{ chainId: 1 }, 'signed for chain 100, not 1'],
      [{ sender: BOB.address }, "not signed by the intent's sender"],
      [{ hash: other.hash }, "does not hash to the intent's hash"],
      [{ raw: other.raw }, 'signed at nonce 8, not 7'],
      [{ raw: '0x02f8' }, 'does not decode'],
    ];
    for (const [change, message] of refusals) {
      await expect(store.commit({ ...base, ...change })).rejects.toMatchObject({
        code: 'INTENT_INVALID',
        message: expect.stringContaining(message),
      });
    }
    // Nothing was written, not even the file.
    expect(fs.existsSync(filePath())).toBe(false);
    expect(await store.held()).toEqual([]);
  });

  test('an unsigned transaction and an unsupported type are refused', async () => {
    const { store } = await started();
    const { Transaction } = require('ethers');
    const unsigned = Transaction.from({
      type: 2,
      chainId: CHAIN,
      nonce: 0,
      to: RECIPIENT,
      gasLimit: 21000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    }).unsignedSerialized;
    await expect(
      store.commit({
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 0,
        hash: keccak256(unsigned),
        raw: unsigned,
        via: 'original',
        context: { kind: 'wallet-send' },
      })
    ).rejects.toMatchObject({
      code: 'INTENT_INVALID',
      message: expect.stringContaining('not signed'),
    });

    const accessList = await ALICE.signTransaction({
      type: 1,
      chainId: CHAIN,
      nonce: 0,
      to: RECIPIENT,
      gasLimit: 21000n,
      gasPrice: 1n,
    });
    await expect(
      store.commit({
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 0,
        hash: keccak256(accessList),
        raw: accessList,
        via: 'original',
        context: { kind: 'wallet-send' },
      })
    ).rejects.toMatchObject({ message: expect.stringContaining('type 1 is not supported') });
  });

  test('commit, then a restart: the intent is held with its hash and raw', async () => {
    const first = await started();
    const { raw, hash } = await sign({ nonce: 7 });
    const committed = await first.store.commit({
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      hash,
      raw,
      via: 'original',
      context: { kind: 'dapp-send', origin: 'https://app.example', key: null, walletIndex: 2 },
    });
    // The store names the intent.
    const id = committed.intentId;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(committed).toMatchObject({ state: 'held', recovered: false, hash, raw });

    const { store } = await started();
    expect(await store.get(id)).toMatchObject({
      intentId: id,
      chainId: CHAIN,
      sender: ALICE.address.toLowerCase(),
      nonce: 7,
      state: 'held',
      recovered: true,
      hash,
      raw,
      hashes: [{ hash, raw, via: 'original' }],
      context: { kind: 'dapp-send', origin: 'https://app.example', key: null, walletIndex: 2 },
      fields: {
        type: 2,
        to: RECIPIENT.toLowerCase(),
        value: '1000',
        data: '0x',
        gasLimit: '21000',
        maxFeePerGas: '2000000000',
        maxPriorityFeePerGas: '1000000000',
        gasPrice: null,
      },
    });
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([7]);
    expect((await store.held()).map((intent) => intent.intentId)).toEqual([id]);
  });

  test('the commit is on disk when it resolves, with this run on the line', async () => {
    const { store, mod } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    const [line] = await records();
    expect(line).toMatchObject({
      type: 'commit',
      run: mod.RUN_ID,
      intent_id: intent.intentId,
      chain_id: CHAIN,
      sender: ALICE.address.toLowerCase(),
      nonce: 0,
      hash: intent.hash,
      raw: intent.raw,
      via: 'original',
      context: { kind: 'wallet-send', origin: null, key: null, wallet_index: 0 },
      fields: expect.objectContaining({ type: 2, gas_limit: '21000' }),
    });
    if (POSIX) expect(fs.statSync(filePath()).mode & 0o777).toBe(0o600);

    // The next run writes its own run id.
    const next = await started();
    await sendNotSent(next.store, intent.intentId);
    const lines = await records();
    expect(next.mod.RUN_ID).not.toBe(mod.RUN_ID);
    expect(lines.slice(1).map((record) => record.run)).toEqual([next.mod.RUN_ID, next.mod.RUN_ID]);
  });

  test("a new intent must go above the account's held nonces, and keys stay unique", async () => {
    const { store } = await started();
    await commitNew(store, { nonce: 5, key: 'safe-exec:100:0xabc' });
    await expect(commitNew(store, { nonce: 5 })).rejects.toMatchObject({
      message: expect.stringContaining('not above'),
    });
    await expect(commitNew(store, { nonce: 4 })).rejects.toMatchObject({ code: 'INTENT_INVALID' });
    await expect(commitNew(store, { nonce: 6, key: 'safe-exec:100:0xabc' })).rejects.toMatchObject({
      message: expect.stringContaining('same key'),
    });
    // Other accounts have their own nonces.
    await expect(commitNew(store, { nonce: 0, signer: BOB })).resolves.toMatchObject({ nonce: 0 });
    expect(await store.byKey('safe-exec:100:0xabc')).toMatchObject({ nonce: 5 });
    expect(await store.byKey('safe-exec:100:0xdef')).toBeNull();
  });

  test('a replacement keeps the nonce and the payment; anything else is refused', async () => {
    const { store } = await started();
    const intent = await commitNew(store, { nonce: 3 });
    const bump = await sign({ nonce: 3, maxFeePerGas: 3_000_000_000n });
    const replace = (signed, change = {}) =>
      store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 3,
        ...signed,
        via: 'replacement',
        ...change,
      });

    const replaced = await replace(bump);
    expect(replaced.hashes.map((entry) => entry.hash)).toEqual([intent.hash, bump.hash]);
    expect(replaced).toMatchObject({ hash: bump.hash, raw: bump.raw, nonce: 3 });

    // One nonce per intent, for good.
    const elsewhere = await sign({ nonce: 4, maxFeePerGas: 4_000_000_000n });
    await expect(replace(elsewhere, { nonce: 4 })).rejects.toMatchObject({
      message: expect.stringContaining('must keep its chain, sender and nonce'),
    });
    const otherPayment = await sign({ nonce: 3, value: 5n, maxFeePerGas: 5_000_000_000n });
    await expect(replace(otherPayment)).rejects.toMatchObject({
      message: expect.stringContaining('must pay what the original pays'),
    });
    await expect(replace(bump)).rejects.toMatchObject({
      message: expect.stringContaining('already committed'),
    });
    await expect(
      store.commit({
        intentId: 'nobody-here',
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 3,
        ...bump,
        via: 'replacement',
      })
    ).rejects.toMatchObject({ message: expect.stringContaining('unknown intent') });
  });
});

describe('handoffs and outcomes', () => {
  test('a handoff names the bytes to send; its outcome is recorded against it', async () => {
    const { store } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    const handoff = await store.handoff(intent.intentId);
    expect(handoff).toEqual({
      handoffId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      hash: intent.hash,
      raw: intent.raw,
    });
    const after = await store.outcome({
      intentId: intent.intentId,
      handoffId: handoff.handoffId,
      outcome: 'uncertain',
      source: 'myotis',
    });
    expect(after.handoffs).toEqual([
      {
        handoffId: handoff.handoffId,
        hash: intent.hash,
        at: expect.any(Number),
        outcome: {
          outcome: 'uncertain',
          source: 'myotis',
          reasonClass: null,
          at: expect.any(Number),
        },
      },
    ]);
    // One outcome per handoff: a second is ignored, and nothing is written.
    const before = fs.readFileSync(filePath());
    await expect(
      store.outcome({
        intentId: intent.intentId,
        handoffId: handoff.handoffId,
        outcome: 'not_sent',
      })
    ).resolves.toMatchObject({
      handoffs: [
        expect.objectContaining({ outcome: expect.objectContaining({ outcome: 'uncertain' }) }),
      ],
    });
    expect(fs.readFileSync(filePath())).toEqual(before);
    const next = await store.handoff(intent.intentId);
    await expect(
      store.outcome({ intentId: intent.intentId, handoffId: next.handoffId, outcome: 'lost' })
    ).rejects.toMatchObject({ code: 'INTENT_INVALID' });
  });

  test('open handoffs per intent are bounded; finished ones are not', async () => {
    const { store } = await started({ limits: { openHandoffsPerIntent: 2 } });
    const intent = await commitNew(store, { nonce: 0 });
    const first = await store.handoff(intent.intentId);
    await store.handoff(intent.intentId);
    await expect(store.handoff(intent.intentId)).rejects.toMatchObject({
      code: 'INTENT_HANDOFF_LIMIT',
    });
    await store.outcome({ intentId: intent.intentId, handoffId: first.handoffId, outcome: 'sent' });
    await expect(store.handoff(intent.intentId)).resolves.toMatchObject({ hash: intent.hash });
  });
});

describe('settle and void', () => {
  test('a settlement survives a restart, and its bytes are dropped from the file', async () => {
    const first = await started();
    const paid = await commitNew(first.store, { nonce: 0 });
    const taken = await commitNew(first.store, { nonce: 1 });
    const kept = await commitNew(first.store, { nonce: 2 });
    await first.store.settle({
      intentId: paid.intentId,
      label: 'paid',
      hash: paid.hash,
      block: 120,
    });
    const settled = await first.store.settle({
      intentId: taken.intentId,
      label: 'taken',
      hash: null,
      block: 121,
    });
    expect(settled).toMatchObject({
      state: 'settled',
      raw: null,
      fields: null,
      settlement: { label: 'taken', hash: null, block: 121 },
    });
    await expect(
      first.store.settle({ intentId: kept.intentId, label: 'paid', hash: paid.hash, block: 1 })
    ).rejects.toMatchObject({ message: expect.stringContaining('is not committed to intent') });
    await expect(first.store.handoff(paid.intentId)).rejects.toMatchObject({
      code: 'INTENT_NOT_HELD',
      message: 'This payment is already settled.',
    });

    const { store } = await started();
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([2]);
    expect((await store.held()).map((intent) => intent.intentId)).toEqual([kept.intentId]);
    expect(await store.get(paid.intentId)).toMatchObject({ state: 'settled', raw: null });
    // Startup compaction left tombstones of the settled ones, without bytes.
    expect((await records()).map((record) => [record.type, record.intent_id])).toEqual([
      ['tombstone', paid.intentId],
      ['tombstone', taken.intentId],
      ['held', kept.intentId],
    ]);
    expect(fs.readFileSync(filePath(), 'utf8')).not.toContain(paid.raw.slice(2));
  });

  test('a void survives a restart, also when its compaction failed', async () => {
    const first = await started();
    const voided = await commitNew(first.store, { nonce: 4 });
    const fsp = require('fs/promises');
    jest
      .spyOn(fsp, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
    const result = await underLock(first.reservations, voided, (lock) =>
      first.store.void(voided.intentId, lock)
    );
    expect(result).toMatchObject({ state: 'voided', raw: null, voidedAt: expect.any(Number) });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Compaction after a void failed')
    );
    // The void line is in the file; the bytes are still there until compaction.
    expect((await records()).map((record) => record.type)).toEqual(['commit', 'void']);

    const { store } = await started();
    expect(await store.get(voided.intentId)).toMatchObject({ state: 'voided', raw: null });
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([]);
    expect(await records()).toEqual([
      expect.objectContaining({ type: 'tombstone', intent_id: voided.intentId, closed: 'voided' }),
    ]);
    expect(fs.readFileSync(filePath(), 'utf8')).not.toContain(voided.raw.slice(2));
  });

  test("voiding needs the account's lock token", async () => {
    const { store, reservations } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    await expect(store.void(intent.intentId)).rejects.toMatchObject({
      code: 'INTENT_LOCK_REQUIRED',
    });
    await expect(
      store.void(intent.intentId, { chainId: CHAIN, sender: intent.sender })
    ).rejects.toMatchObject({
      code: 'INTENT_LOCK_REQUIRED',
    });
    await expect(
      reservations.withAccountLock({ chainId: CHAIN, sender: BOB.address }, (lock) =>
        store.void(intent.intentId, lock)
      )
    ).rejects.toMatchObject({ code: 'INTENT_LOCK_REQUIRED' });
    let stale;
    await underLock(reservations, intent, (lock) => {
      stale = lock;
    });
    await expect(store.void(intent.intentId, stale)).rejects.toMatchObject({
      code: 'INTENT_LOCK_REQUIRED',
    });
    expect((await store.get(intent.intentId)).state).toBe('held');
  });

  test('an intent with no handoffs, created in this run, can be voided: nothing was sent', async () => {
    const { store, reservations } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    expect(await store.voidRefusal(intent.intentId)).toBeNull();
    await expect(
      underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
    ).resolves.toMatchObject({ state: 'voided' });
    // Final.
    await expect(
      underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
    ).rejects.toMatchObject({ code: 'INTENT_NOT_HELD', message: 'This payment was voided.' });
  });

  test.each(['sent', 'uncertain', 'rejected'])(
    'a handoff that ended %s keeps the record',
    async (outcome) => {
      const { store, reservations } = await started();
      const intent = await commitNew(store, { nonce: 0 });
      await sendNotSent(store, intent.intentId);
      const { handoffId } = await store.handoff(intent.intentId);
      await store.outcome({ intentId: intent.intentId, handoffId, outcome });
      await expect(
        underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
      ).rejects.toMatchObject({
        code: 'INTENT_VOID_REFUSED',
        message: expect.stringContaining(`a handoff ended ${outcome}`),
      });
    }
  );

  test('a handoff with no outcome keeps the record', async () => {
    const { store, reservations } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    await store.handoff(intent.intentId);
    await expect(
      underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
    ).rejects.toMatchObject({ message: expect.stringContaining('no recorded outcome') });
  });

  test('a lost first reply, a restart, then a later not_sent: never voidable', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 0 });
    const lost = await first.store.handoff(intent.intentId);
    // Main dies before the reply is recorded.

    const { store, reservations } = await started();
    // That handoff's outcome can't be recorded by a later run: it was folded
    // into the summary as possibly sent, and a late not_sent is ignored.
    const before = fs.readFileSync(filePath());
    await store.outcome({
      intentId: intent.intentId,
      handoffId: lost.handoffId,
      outcome: 'not_sent',
    });
    expect(fs.readFileSync(filePath())).toEqual(before);
    expect(await store.get(intent.intentId)).toMatchObject({ handoffCount: 1, possiblySent: true });
    // Sent again in this run, and that one provably wasn't sent.
    await sendNotSent(store, intent.intentId);

    expect(await store.voidRefusal(intent.intentId)).toMatch(/recovered from disk/);
    await expect(
      underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
    ).rejects.toMatchObject({ code: 'INTENT_VOID_REFUSED' });
  });

  test('an intent recovered at startup is never voidable, even with every handoff not_sent', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 0 });
    await sendNotSent(first.store, intent.intentId);
    await sendNotSent(first.store, intent.intentId);
    expect(await first.store.voidRefusal(intent.intentId)).toBeNull();

    const { store, reservations } = await started();
    expect((await store.get(intent.intentId)).recovered).toBe(true);
    await expect(
      underLock(reservations, intent, (lock) => store.void(intent.intentId, lock))
    ).rejects.toMatchObject({
      code: 'INTENT_VOID_REFUSED',
      message: expect.stringContaining('recovered from disk'),
    });
    expect(await store.held()).toHaveLength(1);
  });

  test('A@7 and B@8 held: voiding A is refused; B first, then A', async () => {
    const { store, reservations } = await started();
    const a = await commitNew(store, { nonce: 7 });
    const b = await commitNew(store, { nonce: 8 });
    await sendNotSent(store, a.intentId);

    await expect(
      underLock(reservations, a, (lock) => store.void(a.intentId, lock))
    ).rejects.toMatchObject({
      code: 'INTENT_VOID_REFUSED',
      message: expect.stringContaining(`held intent ${b.intentId} has a higher nonce`),
    });
    await underLock(reservations, b, (lock) => store.void(b.intentId, lock));
    await underLock(reservations, a, (lock) => store.void(a.intentId, lock));
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([]);
  });

  test('a void and a resend racing for the lock: the resend refuses the voided intent', async () => {
    const { store, reservations } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    let resendRan = false;

    const voiding = underLock(reservations, intent, async (lock) => {
      // The resend is already waiting for the lock.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return store.void(intent.intentId, lock);
    });
    const resend = underLock(reservations, intent, async () => {
      resendRan = true;
      const current = await store.get(intent.intentId);
      expect(current).toMatchObject({ state: 'voided', raw: null });
      return store.handoff(intent.intentId);
    });

    await expect(voiding).resolves.toMatchObject({ state: 'voided' });
    await expect(resend).rejects.toMatchObject({
      code: 'INTENT_NOT_HELD',
      message: 'This payment was voided.',
    });
    expect(resendRan).toBe(true);
    // Nor can a replacement revive it.
    const bump = await sign({ nonce: 0, maxFeePerGas: 9_000_000_000n });
    await expect(
      store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 0,
        ...bump,
        via: 'replacement',
      })
    ).rejects.toMatchObject({ code: 'INTENT_NOT_HELD' });
  });

  test('a resend that wins the lock first keeps the intent: its handoff is open', async () => {
    const { store, reservations } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    const resend = underLock(reservations, intent, () => store.handoff(intent.intentId));
    const voiding = underLock(reservations, intent, (lock) => store.void(intent.intentId, lock));
    await expect(resend).resolves.toMatchObject({ hash: intent.hash });
    await expect(voiding).rejects.toMatchObject({ code: 'INTENT_VOID_REFUSED' });
  });

  test('an eligible void in this run frees the nonce: the next reservation gets N', async () => {
    const { store, reservations } = await started();
    const readPending = async () => 7;
    const account = { chainId: CHAIN, sender: ALICE.address, readPending, store };

    const intent = await reservations.reserve(account, (nonce) => commitNew(store, { nonce }));
    expect(intent.nonce).toBe(7);
    expect(await reservations.reserve(account, async (nonce) => nonce)).toBe(8);

    await sendNotSent(store, intent.intentId);
    await underLock(reservations, intent, (lock) => store.void(intent.intentId, lock));

    expect(await reservations.reserve(account, async (nonce) => nonce)).toBe(7);
    // The voided intent's bytes are gone from the file too: a tombstone stays.
    expect((await records()).map((record) => record.type)).toEqual(['tombstone']);
    expect(fs.readFileSync(filePath(), 'utf8')).not.toContain(intent.raw.slice(2));
  });
});

describe('loading', () => {
  test('a missing file behaves as a restore: nothing held, nothing to send again', async () => {
    const { store, reservations } = await started();
    expect(quarantinedOf(store)).toBeNull();
    expect(await store.held()).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(await store.byKey('safe-deploy:100:0xabc')).toBeNull();
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([]);
    expect(fs.existsSync(filePath())).toBe(false);
    const nonce = await reservations.reserve(
      { chainId: CHAIN, sender: ALICE.address, readPending: async () => 12, store },
      async (n) => n
    );
    expect(nonce).toBe(12);
  });

  test('a damaged file is moved aside, and the store starts empty', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 0 });
    await commitNew(first.store, { nonce: 1 });
    const bytes = fs.readFileSync(filePath(), 'utf8');
    const lines = bytes.split('\n');
    lines[0] = lines[0].replace('"nonce":0', '"nonce":9');
    const damaged = lines.join('\n');
    fs.writeFileSync(filePath(), damaged);

    const { store } = await started();
    const quarantined = quarantinedOf(store);
    expect(quarantined).toEqual({
      path: expect.stringMatching(/wallet-intents\.jsonl\.corrupt-\d+$/),
      at: expect.any(Number),
      reason: expect.stringContaining('1 damaged line(s), the first at line 1'),
    });
    expect(fs.readFileSync(quarantined.path, 'utf8')).toBe(damaged);
    expect(fs.existsSync(filePath())).toBe(false);
    expect(await store.held()).toEqual([]);
    expect(await store.get(intent.intentId)).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('were damaged'));

    // It works again from empty.
    await commitNew(store, { nonce: 0 });
    expect(await records()).toHaveLength(1);
  });

  test('a well-formed line that breaks the rules quarantines the file too', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 3 });
    // A replacement at another nonce: the rule itself.
    const elsewhere = await sign({ nonce: 4 });
    const [commit] = await records();
    fs.appendFileSync(
      filePath(),
      encodeLine({
        ...commit,
        via: 'replacement',
        nonce: 4,
        hash: elsewhere.hash,
        raw: elsewhere.raw.toLowerCase(),
      })
    );

    const { store } = await started();
    expect(quarantinedOf(store).reason).toContain('must keep its chain, sender and nonce');
    expect(await store.get(intent.intentId)).toBeNull();
  });

  test('a void line its own run could not have written quarantines the file', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 0 });
    await sendNotSent(first.store, intent.intentId);
    // A void from another run: that run never saw the intent's handoff.
    fs.appendFileSync(
      filePath(),
      encodeLine({ type: 'void', run: 'another-run-of-main', at: 1, intent_id: intent.intentId })
    );

    const { store } = await started();
    expect(quarantinedOf(store).reason).toContain('not all of it happened in this run of main');
    expect(await store.held()).toEqual([]);
  });

  test('a torn last line is dropped quietly, without quarantine', async () => {
    const first = await started();
    const intent = await commitNew(first.store, { nonce: 0 });
    fs.appendFileSync(filePath(), '{"v":1,"sha256":"00');

    const { store } = await started();
    expect(quarantinedOf(store)).toBeNull();
    expect(await store.get(intent.intentId)).toMatchObject({ state: 'held' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unfinished last line'));
    expect((await readJournal(filePath())).tornTail).toBe(0);
  });

  // The core loads the store at its first request, a read's too
  // (design 0013, "The intent journal"): nothing waits on main's `load()`.
  test('a read before the load loads the records, and so does a write', async () => {
    const { store } = start();
    await expect(store.held()).resolves.toEqual([]);
    const intent = await commitNew(store, { nonce: 0 });
    expect(await store.get(intent.intentId)).toMatchObject({ state: 'held' });
  });

  test('a load that fails leaves the store unavailable, and is tried again', async () => {
    const fsp = require('fs/promises');
    const { store } = start();
    jest
      .spyOn(fsp, 'readdir')
      .mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    await expect(store.load()).rejects.toMatchObject({ code: 'INTENT_STORE_UNAVAILABLE' });
    await expect(commitNew(store, { nonce: 0 })).resolves.toMatchObject({ state: 'held' });
  });

  test('a write that fails records nothing and applies nothing', async () => {
    const { store } = await started();
    const fsp = require('fs/promises');
    jest
      .spyOn(fsp, 'open')
      .mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    await expect(commitNew(store, { nonce: 0 })).rejects.toMatchObject({
      code: 'INTENT_WRITE_FAILED',
    });
    expect(await store.held()).toEqual([]);
    expect(fs.existsSync(filePath())).toBe(false);
  });
});

describe('bounds', () => {
  test('32 held intents per account; the 33rd is refused with a clear error', async () => {
    const { store } = await started();
    for (let nonce = 0; nonce < 32; nonce += 1) await commitNew(store, { nonce });
    await expect(commitNew(store, { nonce: 32 })).rejects.toMatchObject({
      code: 'INTENT_ACCOUNT_LIMIT',
      message:
        'This account already has 32 payments waiting to confirm. ' +
        'Wait for some of them before sending another.',
    });
    // Other accounts are not affected, and a settled intent makes room.
    await expect(commitNew(store, { nonce: 0, signer: BOB })).resolves.toBeTruthy();
    const oldest = (await store.held()).find(
      (intent) => intent.sender === ALICE.address.toLowerCase()
    );
    await store.settle({ intentId: oldest.intentId, label: 'paid', hash: oldest.hash, block: 9 });
    await expect(commitNew(store, { nonce: 32 })).resolves.toMatchObject({ nonce: 32 });
  });

  test('a new intent past the budget is refused, after compaction has tried to make room', async () => {
    // One small intent's budget, measured.
    const scratch = await started();
    await commitNew(scratch.store, { nonce: 0 });
    const perIntent = (await scratch.store.usage()).budget;
    fs.rmSync(filePath());

    // Room for two intents' budgets, not three.
    const { store } = await started({ limits: { journalBytes: Math.floor(perIntent * 2.5) } });
    const first = await commitNew(store, { nonce: 0 });
    await commitNew(store, { nonce: 1 });
    const size = fs.statSync(filePath()).size;
    await expect(commitNew(store, { nonce: 2 })).rejects.toMatchObject({
      code: 'INTENT_STORE_FULL',
      message: expect.stringContaining('are full'),
    });
    expect(fs.statSync(filePath()).size).toBe(size);

    // Settling one turns its budget into a tombstone's: room for one more.
    await store.settle({ intentId: first.intentId, label: 'paid', hash: first.hash, block: 1 });
    await expect(commitNew(store, { nonce: 2 })).resolves.toMatchObject({ nonce: 2 });
    expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(Math.floor(perIntent * 2.5));
  });

  test('a transaction too large for any txpool is refused', async () => {
    const { store } = await started({ limits: { rawBytes: 100 } });
    await expect(commitNew(store, { nonce: 0 })).rejects.toMatchObject({
      code: 'INTENT_TOO_LARGE',
    });
  });
});

describe('separate from payment history', () => {
  test('payment-history.clear() leaves the intent records intact', async () => {
    const { store } = await started();
    const intent = await commitNew(store, { nonce: 0 });
    const before = fs.readFileSync(filePath());

    const paymentHistory = require('../payment-history');
    await paymentHistory.append({
      kind: 'wallet-send',
      chainId: CHAIN,
      txHash: intent.hash,
      amount: '1000',
    });
    expect(await paymentHistory.clear()).toBe(1);
    expect(await paymentHistory.getCount()).toBe(0);

    expect(fs.readFileSync(filePath())).toEqual(before);
    const next = await started();
    expect(await next.store.get(intent.intentId)).toMatchObject({ state: 'held', raw: intent.raw });
  });

  test('main loads the records at startup, near the other wallet stores', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const load = source.indexOf('getIntentStore()');
    expect(load).toBeGreaterThan(source.indexOf('registerWalletIpc();'));
    expect(source.slice(load, load + 120)).toContain('.load()');
  });

  test('neither payment history nor the vault code knows the file', () => {
    for (const file of ['../payment-history.js', '../identity-manager.js', './vault-access.js']) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      expect(source).not.toMatch(/wallet-intents|intent-store/);
    }
  });
});

describe('review fixes (#702)', () => {
  const EIO = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  const voidUnderLock = (running, intent) =>
    underLock(running.reservations, intent, (lock) => running.store.void(intent.intentId, lock));

  describe('702-M1, durability HIGH: closed is final, across reloads and compactions', () => {
    test.each(['voided', 'settled'])('a %s id is never committed or sent again', async (closed) => {
      let running = await started();
      const intent = await commitNew(running.store, { nonce: 7 });
      if (closed === 'voided') {
        await voidUnderLock(running, intent);
      } else {
        await running.store.settle({
          intentId: intent.intentId,
          label: 'paid',
          hash: intent.hash,
          block: 1,
        });
      }
      await running.store.compact();
      const elsewhere = await sign({ nonce: 8 });
      const bump = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });

      for (let restart = 0; restart < 3; restart += 1) {
        running = await started();
        await running.store.compact();
        expect(quarantinedOf(running.store)).toBeNull();
        expect(await running.store.get(intent.intentId)).toMatchObject({ state: closed, raw: null });
        // The reviewer's probe: the same id as a new original at another
        // nonce. The store names originals, so no caller can.
        await expect(
          running.store.commit({
            intentId: intent.intentId,
            chainId: CHAIN,
            sender: ALICE.address,
            nonce: 8,
            ...elsewhere,
            via: 'original',
            context: { kind: 'wallet-send' },
          })
        ).rejects.toMatchObject({
          code: 'INTENT_INVALID',
          message: expect.stringContaining('without an intentId'),
        });
        await expect(
          running.store.commit({
            intentId: intent.intentId,
            chainId: CHAIN,
            sender: ALICE.address,
            nonce: 7,
            ...bump,
            via: 'replacement',
          })
        ).rejects.toMatchObject({ code: 'INTENT_NOT_HELD' });
        await expect(running.store.handoff(intent.intentId)).rejects.toMatchObject({
          code: 'INTENT_NOT_HELD',
        });
      }
      expect(await records()).toEqual([
        expect.objectContaining({ type: 'tombstone', intent_id: intent.intentId, closed }),
      ]);
    });

    test('a late outcome after settlement and compaction is ignored, and the file stays sound', async () => {
      // The durability review's probe.
      const first = await started();
      const a = await commitNew(first.store, { nonce: 0 });
      const handoff = await first.store.handoff(a.intentId);
      await first.store.settle({ intentId: a.intentId, label: 'paid', hash: a.hash, block: 10 });
      await first.store.compact();
      const b = await commitNew(first.store, { nonce: 1 });
      const before = fs.readFileSync(filePath());

      await expect(
        first.store.outcome({ intentId: a.intentId, handoffId: handoff.handoffId, outcome: 'sent' })
      ).resolves.toMatchObject({ state: 'settled' });
      expect(fs.readFileSync(filePath())).toEqual(before);

      const { store } = await started();
      expect(quarantinedOf(store)).toBeNull();
      expect((await store.held()).map((intent) => intent.intentId)).toEqual([b.intentId]);
    });

    test('a late outcome before compaction is ignored too', async () => {
      const first = await started();
      const a = await commitNew(first.store, { nonce: 0 });
      const handoff = await first.store.handoff(a.intentId);
      await first.store.settle({ intentId: a.intentId, label: 'paid', hash: a.hash, block: 10 });
      await first.store.outcome({
        intentId: a.intentId,
        handoffId: handoff.handoffId,
        outcome: 'sent',
      });
      expect((await records()).map((record) => record.type)).toEqual([
        'commit',
        'handoff',
        'settle',
      ]);
      const { store } = await started();
      expect(quarantinedOf(store)).toBeNull();
    });
  });

  describe('702-M2: a whole last record whose newline was lost', () => {
    test.each(['void', 'settle'])(
      'a terminal %s still closes the intent on reload',
      async (kind) => {
        const first = await started();
        const intent = await commitNew(first.store, { nonce: 7 });
        if (kind === 'void') {
          // Its compaction fails, so the void line stays the file's last.
          jest.spyOn(require('fs/promises'), 'rename').mockRejectedValueOnce(EIO());
          await voidUnderLock(first, intent);
        } else {
          await first.store.settle({
            intentId: intent.intentId,
            label: 'taken',
            hash: null,
            block: 3,
          });
        }
        const bytes = fs.readFileSync(filePath());
        expect((await records()).at(-1).type).toBe(kind);
        fs.writeFileSync(filePath(), bytes.subarray(0, bytes.length - 1));

        const { store } = await started();
        expect(quarantinedOf(store)).toBeNull();
        expect(await store.get(intent.intentId)).toMatchObject({
          state: kind === 'void' ? 'voided' : 'settled',
          raw: null,
        });
        await expect(store.handoff(intent.intentId)).rejects.toMatchObject({
          code: 'INTENT_NOT_HELD',
        });
      }
    );
  });

  describe('702-M3, durability MEDIUM: the file never outgrows what the reader takes', () => {
    test('64 handoffs of one intent keep the file within journalBytes, and it reloads', async () => {
      // The durability review's probe, at production's ratio of the bounds.
      const limits = { journalBytes: 6000, readBytes: 48000 };
      const first = await started({ limits });
      const intent = await commitNew(first.store, { nonce: 0 });
      for (let n = 0; n < 64; n += 1) {
        await sendNotSent(first.store, intent.intentId);
        expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(limits.journalBytes);
      }

      const { store } = await started({ limits });
      expect(quarantinedOf(store)).toBeNull();
      expect(await store.get(intent.intentId)).toMatchObject({ state: 'held', handoffCount: 64 });
    });

    test('a bound too small for an intent refuses the intent, and loses nothing', async () => {
      // The safety review's scaled limits: no room for even one intent's budget.
      const limits = { journalBytes: 2000, readBytes: 4000 };
      const { store } = await started({ limits });
      await expect(commitNew(store, { nonce: 7 })).rejects.toMatchObject({
        code: 'INTENT_STORE_FULL',
      });
      expect(fs.existsSync(filePath())).toBe(false);
    });

    test('random operations keep the file within journalBytes, and every reload is clean', async () => {
      // Deterministic pseudo-random walk over commits, sends, outcomes,
      // replacements, settlements, voids and restarts, at a bound tight
      // enough to make compaction and refusals happen often. About 2.6 s
      // alone; the timeout leaves room for a loaded machine.
      let seed = 702;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const limits = { journalBytes: 24000, readBytes: 192000 };
      const signers = [ALICE, BOB];
      const nextNonce = new Map(signers.map((signer) => [signer.address, 0]));
      const open = new Map();
      let running = await started({ limits });
      let refused = 0;

      for (let step = 0; step < 220; step += 1) {
        const held = await running.store.held();
        const pick = random();
        const intent = held.length ? held[Math.floor(random() * held.length)] : null;
        try {
          if (pick < 0.3 || !intent) {
            const signer = signers[Math.floor(random() * signers.length)];
            const nonce = nextNonce.get(signer.address);
            await commitNew(running.store, { nonce, signer });
            nextNonce.set(signer.address, nonce + 1);
          } else if (pick < 0.65) {
            const handoff = await running.store.handoff(intent.intentId);
            if (random() < 0.85) {
              const outcomes = ['sent', 'uncertain', 'rejected', 'not_sent'];
              await running.store.outcome({
                intentId: intent.intentId,
                handoffId: handoff.handoffId,
                outcome: outcomes[Math.floor(random() * outcomes.length)],
              });
            } else {
              open.set(handoff.handoffId, intent.intentId);
            }
          } else if (pick < 0.72) {
            const signer = signers.find((s) => s.address.toLowerCase() === intent.sender);
            const bump = await sign({
              nonce: intent.nonce,
              signer,
              maxFeePerGas: BigInt(3_000_000_000 + step),
            });
            await running.store.commit({
              intentId: intent.intentId,
              chainId: CHAIN,
              sender: intent.sender,
              nonce: intent.nonce,
              ...bump,
              via: 'replacement',
            });
          } else if (pick < 0.85) {
            await running.store.settle({
              intentId: intent.intentId,
              label: 'taken',
              hash: null,
              block: step,
            });
          } else if (pick < 0.93) {
            await voidUnderLock(running, intent);
          } else {
            running = await started({ limits });
            expect(quarantinedOf(running.store)).toBeNull();
            open.clear();
          }
        } catch (error) {
          expect(error.code).toMatch(
            /^INTENT_(STORE_FULL|VOID_REFUSED|REPLACEMENT_LIMIT|HANDOFF_LIMIT|ACCOUNT_LIMIT)$/
          );
          refused += 1;
        }
        if (fs.existsSync(filePath())) {
          expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(limits.journalBytes);
        }
      }
      expect(refused).toBeGreaterThan(0);
      const { store } = await started({ limits });
      expect(quarantinedOf(store)).toBeNull();
    }, 60000);

    test('the arithmetic: the reader cap is above anything the store can write', () => {
      const { mod, store } = start();
      const { LIMITS } = mod;
      const { LINE_MAX } = referenceOf(store);
      // The file never exceeds journalBytes (`budget` in intent-store.js).
      // Even a file written under other bounds, at journalBytes, can only
      // grow by the lines still owed to it before its first compaction.
      const owedMax =
        LIMITS.held * (LINE_MAX.terminal + LIMITS.openHandoffsPerIntent * LINE_MAX.outcome);
      expect(LIMITS.journalBytes + owedMax).toBeLessThan(LIMITS.readBytes);
      // 256 × (403 + 8 × 686) = 1,508,096 bytes: 8 MiB + 1.44 MiB < 16 MiB.
      expect(LINE_MAX).toEqual({ handoff: 442, outcome: 686, terminal: 403 });
      expect(owedMax).toBe(1_508_096);
    });
  });

  describe('702-M4: no lifetime cap strands a nonce', () => {
    test('64 not_sent handoffs and a restart: send again and a replacement still work', async () => {
      // The safety review's probe.
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 7 });
      for (let n = 0; n < 64; n += 1) await sendNotSent(first.store, intent.intentId);

      const running = await started();
      expect(await running.store.get(intent.intentId)).toMatchObject({
        recovered: true,
        handoffCount: 64,
        possiblySent: false,
      });
      await expect(running.store.handoff(intent.intentId)).resolves.toMatchObject({
        raw: intent.raw,
      });
      await expect(voidUnderLock(running, intent)).rejects.toMatchObject({
        code: 'INTENT_VOID_REFUSED',
      });
      const bump = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
      await running.store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 7,
        ...bump,
        via: 'replacement',
      });
      await expect(running.store.handoff(intent.intentId)).resolves.toMatchObject({
        hash: bump.hash,
        raw: bump.raw,
      });
    });

    test('replacements per intent are bounded', async () => {
      const { store } = await started({ limits: { hashesPerIntent: 2 } });
      const intent = await commitNew(store, { nonce: 0 });
      const replace = async (fee) =>
        store.commit({
          intentId: intent.intentId,
          chainId: CHAIN,
          sender: ALICE.address,
          nonce: 0,
          ...(await sign({ nonce: 0, maxFeePerGas: fee })),
          via: 'replacement',
        });
      await replace(3_000_000_000n);
      await expect(replace(4_000_000_000n)).rejects.toMatchObject({
        code: 'INTENT_REPLACEMENT_LIMIT',
      });
    });
  });

  describe('702-M5: reload recovers the signer', () => {
    test('bytes signed by another account than the record names quarantine the file', async () => {
      // The safety review's probe.
      const first = await started();
      await commitNew(first.store, { nonce: 7 });
      const [commit] = await records();
      fs.writeFileSync(filePath(), encodeLine({ ...commit, sender: BOB.address.toLowerCase() }));

      const { store } = await started();
      expect(quarantinedOf(store).reason).toContain('not signed by its sender');
      expect(await store.held()).toEqual([]);
    });

    test('so do they in a snapshot', async () => {
      const first = await started();
      await commitNew(first.store, { nonce: 7 });
      await started(); // compacts the commit into a snapshot
      const [held] = await records();
      expect(held.type).toBe('held');
      fs.writeFileSync(filePath(), encodeLine({ ...held, sender: BOB.address.toLowerCase() }));

      const { store } = await started();
      expect(quarantinedOf(store).reason).toContain('not signed by its sender');
    });
  });

  describe('702-M6: replay applies the live cross-intent rules', () => {
    test('two originals at one nonce of one account quarantine the file', async () => {
      // The safety review's probe.
      const first = await started();
      await commitNew(first.store, { nonce: 7 });
      const [commit] = await records();
      const other = await sign({ nonce: 7, value: 2n });
      fs.appendFileSync(
        filePath(),
        encodeLine({
          ...commit,
          ...other,
          raw: other.raw.toLowerCase(),
          fields: { ...commit.fields, value: '2' },
          intent_id: 'another-intent-0001',
        })
      );

      const { store } = await started();
      expect(quarantinedOf(store).reason).toContain("not above the account's held nonce 7");
      expect(await store.held()).toEqual([]);
    });

    test('two held intents with one key quarantine the file', async () => {
      const first = await started();
      await commitNew(first.store, { nonce: 7, key: 'safe-exec:100:0xabc' });
      const [commit] = await records();
      const other = await sign({ nonce: 8 });
      fs.appendFileSync(
        filePath(),
        encodeLine({
          ...commit,
          ...other,
          raw: other.raw.toLowerCase(),
          nonce: 8,
          intent_id: 'another-intent-0002',
        })
      );

      const { store } = await started();
      expect(quarantinedOf(store).reason).toContain('same key');
    });

    test.each(['void', 'settle'])(
      'a %s, then a new intent at the same nonce, is a valid history',
      async (kind) => {
        const first = await started();
        const a = await commitNew(first.store, { nonce: 7, key: 'safe-deploy:100:0xabc' });
        if (kind === 'void') {
          jest.spyOn(require('fs/promises'), 'rename').mockRejectedValueOnce(EIO());
          await voidUnderLock(first, a);
        } else {
          await first.store.settle({
            intentId: a.intentId,
            label: 'failed',
            hash: a.hash,
            block: 9,
          });
        }
        const c = await commitNew(first.store, {
          nonce: 7,
          value: 5n,
          key: 'safe-deploy:100:0xabc',
        });
        expect((await records()).map((record) => record.type)).toEqual(['commit', kind, 'commit']);

        // The whole history, then its compacted form.
        for (let restart = 0; restart < 2; restart += 1) {
          const { store } = await started();
          expect(quarantinedOf(store)).toBeNull();
          expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([7]);
          expect((await store.get(c.intentId)).state).toBe('held');
          expect((await store.get(a.intentId)).state).toBe(kind === 'void' ? 'voided' : 'settled');
          expect((await store.byKey('safe-deploy:100:0xabc')).intentId).toBe(c.intentId);
        }
      }
    );
  });

  describe('bounds', () => {
    test('held intents are bounded in all, across accounts', async () => {
      const { store } = await started({ limits: { held: 3 } });
      await commitNew(store, { nonce: 0 });
      await commitNew(store, { nonce: 1 });
      await commitNew(store, { nonce: 0, signer: BOB });
      await expect(commitNew(store, { nonce: 1, signer: BOB })).rejects.toMatchObject({
        code: 'INTENT_STORE_LIMIT',
      });
    });

    test('the newest tombstones are kept; an older id is forgotten, and nothing can be sent for it', async () => {
      const first = await started({ limits: { tombstones: 2 } });
      const closed = [];
      for (let nonce = 0; nonce < 3; nonce += 1) {
        const intent = await commitNew(first.store, { nonce });
        await first.store.settle({
          intentId: intent.intentId,
          label: 'taken',
          hash: null,
          block: nonce,
        });
        closed.push(intent);
      }
      await first.store.compact();
      expect((await records()).map((record) => record.intent_id)).toEqual([
        closed[1].intentId,
        closed[2].intentId,
      ]);

      const { store } = await started({ limits: { tombstones: 2 } });
      expect(await store.get(closed[0].intentId)).toBeNull();
      expect(await store.get(closed[2].intentId)).toMatchObject({ state: 'settled' });
      await expect(store.handoff(closed[0].intentId)).rejects.toMatchObject({
        code: 'INTENT_UNKNOWN',
      });
    });
  });

  describe('snapshots', () => {
    test('a held intent compacts to one line: its latest bytes, every hash, a handoff summary', async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 3 });
      const bump = await sign({ nonce: 3, maxFeePerGas: 3_000_000_000n });
      await first.store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 3,
        ...bump,
        via: 'replacement',
      });
      await sendNotSent(first.store, intent.intentId);
      const sent = await first.store.handoff(intent.intentId);
      await first.store.outcome({
        intentId: intent.intentId,
        handoffId: sent.handoffId,
        outcome: 'sent',
      });
      await first.store.handoff(intent.intentId); // open when this run ends

      const second = await started();
      const [held] = await records();
      expect(held).toMatchObject({
        type: 'held',
        intent_id: intent.intentId,
        hash: bump.hash,
        raw: bump.raw.toLowerCase(),
        hashes: [
          expect.objectContaining({ hash: intent.hash, via: 'original' }),
          expect.objectContaining({ hash: bump.hash, via: 'replacement' }),
        ],
        handoffs: { count: 3, possibly_sent: true },
      });
      expect(await records()).toHaveLength(1);
      expect(await second.store.get(intent.intentId)).toMatchObject({
        raw: bump.raw.toLowerCase(),
        hashes: [{ raw: null }, { raw: bump.raw.toLowerCase() }],
        handoffCount: 3,
        possiblySent: true,
      });
      await expect(second.store.handoff(intent.intentId, intent.hash)).rejects.toMatchObject({
        message: expect.stringContaining('no longer kept'),
      });

      // Already compact: a restart leaves the file as it is.
      const bytes = fs.readFileSync(filePath());
      await started();
      expect(fs.readFileSync(filePath())).toEqual(bytes);
    });

    test("a compaction mid-run keeps this run's open handoffs, so their outcomes replay", async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 0 });
      const handoff = await first.store.handoff(intent.intentId);
      await first.store.compact();
      expect((await records()).map((record) => record.type)).toEqual(['held', 'handoff']);
      await first.store.outcome({
        intentId: intent.intentId,
        handoffId: handoff.handoffId,
        outcome: 'not_sent',
      });

      const { store } = await started();
      expect(quarantinedOf(store)).toBeNull();
      expect(await store.get(intent.intentId)).toMatchObject({ handoffCount: 1, possiblySent: false });
    });

    test('a void after a compaction mid-run replays as valid', async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 0 });
      await sendNotSent(first.store, intent.intentId);
      await first.store.compact();
      jest.spyOn(require('fs/promises'), 'rename').mockRejectedValueOnce(EIO());
      await voidUnderLock(first, intent);
      expect((await records()).map((record) => record.type)).toEqual(['held', 'void']);

      const { store } = await started();
      expect(quarantinedOf(store)).toBeNull();
      expect((await store.get(intent.intentId)).state).toBe('voided');
    });
  });
});

describe('review fixes (#702, round 2)', () => {
  const voidUnderLock = (running, intent) =>
    underLock(running.reservations, intent, (lock) => running.store.void(intent.intentId, lock));

  describe('R2-M1: the store names originals, so an evicted id never comes back', () => {
    test.each(['paid', 'voided'])(
      'a %s id whose tombstone was evicted is refused as an original and as a replacement',
      async (closed) => {
        // The safety review's probe, at a tombstone bound of 2 instead of 1024.
        const limits = { tombstones: 2 };
        let running = await started({ limits });
        const old = await commitNew(running.store, { nonce: 7 });
        if (closed === 'voided') {
          await voidUnderLock(running, old);
        } else {
          await running.store.settle({
            intentId: old.intentId,
            label: 'paid',
            hash: old.hash,
            block: 1,
          });
        }
        for (let nonce = 8; nonce < 10; nonce += 1) {
          const newer = await commitNew(running.store, { nonce });
          await running.store.settle({
            intentId: newer.intentId,
            label: 'taken',
            hash: null,
            block: nonce,
          });
        }
        await running.store.compact();
        expect(await running.store.get(old.intentId)).toBeNull();

        running = await started({ limits });
        expect(await running.store.get(old.intentId)).toBeNull();
        const again = await sign({ nonce: 10 });
        await expect(
          running.store.commit({
            intentId: old.intentId,
            chainId: CHAIN,
            sender: ALICE.address,
            nonce: 10,
            ...again,
            via: 'original',
            context: { kind: 'wallet-send' },
          })
        ).rejects.toMatchObject({
          code: 'INTENT_INVALID',
          message: expect.stringContaining('without an intentId'),
        });
        const bump = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
        await expect(
          running.store.commit({
            intentId: old.intentId,
            chainId: CHAIN,
            sender: ALICE.address,
            nonce: 7,
            ...bump,
            via: 'replacement',
          })
        ).rejects.toMatchObject({ message: expect.stringContaining('unknown intent') });
        await expect(running.store.handoff(old.intentId)).rejects.toMatchObject({
          code: 'INTENT_UNKNOWN',
        });
        // A late outcome for it is ignored: nothing written.
        const before = fs.readFileSync(filePath());
        await expect(
          running.store.outcome({
            intentId: old.intentId,
            handoffId: '00000000-0000-4000-8000-000000000000',
            outcome: 'sent',
          })
        ).resolves.toBeNull();
        expect(fs.readFileSync(filePath())).toEqual(before);

        // A new intent gets a new id.
        const fresh = await commitNew(running.store, { nonce: 10 });
        expect(fresh.intentId).not.toBe(old.intentId);
      }
    );
  });

  describe('R2-M2: finished handoffs are folded in memory too', () => {
    test('a long run of handoffs stays bounded in memory, keeps its summary, and reloads alike', async () => {
      // The safety review's probe, scaled: 2000 finished handoffs, compacted
      // every 500. Each compaction folds the finished ones away.
      const running = await started();
      const intent = await commitNew(running.store, { nonce: 7 });
      for (let n = 1; n <= 2000; n += 1) {
        await sendNotSent(running.store, intent.intentId);
        if (n % 500 === 0) {
          await running.store.compact();
          expect(await running.store.get(intent.intentId)).toMatchObject({
            handoffs: [],
            handoffCount: n,
            possiblySent: false,
          });
        }
      }
      const open = await running.store.handoff(intent.intentId);
      await running.store.compact();
      // Open handoffs stay, as they do in the file.
      expect((await running.store.get(intent.intentId)).handoffs).toEqual([
        expect.objectContaining({ handoffId: open.handoffId, outcome: null }),
      ]);
      expect(await running.store.get(intent.intentId)).toMatchObject({ handoffCount: 2001 });

      // Restart parity: what memory said is what the file says.
      const { store } = await started();
      expect(await store.get(intent.intentId)).toMatchObject({
        handoffs: [],
        handoffCount: 2001,
        possiblySent: true, // the open one, at a run boundary
      });
    }, 60000);

    test('late and duplicate outcomes after folding are ignored, and write nothing', async () => {
      const { store } = await started();
      const intent = await commitNew(store, { nonce: 0 });
      const first = await store.handoff(intent.intentId);
      await store.outcome({
        intentId: intent.intentId,
        handoffId: first.handoffId,
        outcome: 'sent',
      });
      await store.compact();
      const before = fs.readFileSync(filePath());
      for (const outcome of ['not_sent', 'sent', 'rejected']) {
        await expect(
          store.outcome({ intentId: intent.intentId, handoffId: first.handoffId, outcome })
        ).resolves.toMatchObject({ handoffCount: 1, possiblySent: true });
      }
      expect(fs.readFileSync(filePath())).toEqual(before);
    });

    test('a void stays allowed after its not_sent handoffs are folded, and replays', async () => {
      const running = await started();
      const intent = await commitNew(running.store, { nonce: 0 });
      for (let n = 0; n < 5; n += 1) await sendNotSent(running.store, intent.intentId);
      await running.store.compact();
      expect(await running.store.get(intent.intentId)).toMatchObject({ handoffs: [], handoffCount: 5 });
      expect(await running.store.voidRefusal(intent.intentId)).toBeNull();
      jest
        .spyOn(require('fs/promises'), 'rename')
        .mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
      await voidUnderLock(running, intent);
      expect((await records()).map((record) => record.type)).toEqual(['held', 'void']);

      const { store } = await started();
      expect(quarantinedOf(store)).toBeNull();
      expect((await store.get(intent.intentId)).state).toBe('voided');
    });

    test('folding keeps a void refused once any folded handoff may have been sent', async () => {
      const running = await started();
      const intent = await commitNew(running.store, { nonce: 0 });
      const sent = await running.store.handoff(intent.intentId);
      await running.store.outcome({
        intentId: intent.intentId,
        handoffId: sent.handoffId,
        outcome: 'uncertain',
      });
      await sendNotSent(running.store, intent.intentId);
      await running.store.compact();
      expect(await running.store.get(intent.intentId)).toMatchObject({
        handoffs: [],
        possiblySent: true,
      });
      await expect(voidUnderLock(running, intent)).rejects.toMatchObject({
        code: 'INTENT_VOID_REFUSED',
        message: expect.stringContaining('may have been sent'),
      });
    });
  });

  describe("R2-m1, durability MEDIUM: an extra open handoff can't spend another intent's pair", () => {
    async function twoIntentBudget() {
      const scratch = await started();
      await commitNew(scratch.store, { nonce: 0 });
      await commitNew(scratch.store, { nonce: 1 });
      const { budget } = await scratch.store.usage();
      fs.rmSync(filePath());
      return budget;
    }

    test("at exactly two intents' budget, A's second open handoff is refused and B's first is not", async () => {
      // Both reviews' probe.
      const cap = await twoIntentBudget();
      const { store } = await started({ limits: { journalBytes: cap, readBytes: cap * 8 } });
      const a = await commitNew(store, { nonce: 0 });
      const b = await commitNew(store, { nonce: 1 });

      await expect(store.handoff(a.intentId)).resolves.toBeTruthy();
      await expect(store.handoff(a.intentId)).rejects.toMatchObject({ code: 'INTENT_STORE_FULL' });
      await expect(store.handoff(b.intentId)).resolves.toMatchObject({ hash: b.hash });
      expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(cap);
    });

    test('genuine slack still takes extra open handoffs, and only that', async () => {
      const { LINE_MAX } = referenceOf(start().store);
      const pair = LINE_MAX.handoff + LINE_MAX.outcome;
      // Room for two more open handoffs than the two intents' pairs.
      const cap = (await twoIntentBudget()) + 2 * pair;
      const { store } = await started({ limits: { journalBytes: cap, readBytes: cap * 8 } });
      const a = await commitNew(store, { nonce: 0 });
      const b = await commitNew(store, { nonce: 1 });
      const c = await commitNew(store, { nonce: 0, signer: BOB }).catch((error) => error);
      // The slack is smaller than a third intent's budget.
      expect(c).toMatchObject({ code: 'INTENT_STORE_FULL' });

      for (let n = 0; n < 3; n += 1) await store.handoff(a.intentId);
      await expect(store.handoff(a.intentId)).rejects.toMatchObject({ code: 'INTENT_STORE_FULL' });
      await expect(store.handoff(b.intentId)).resolves.toMatchObject({ hash: b.hash });
      expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(cap);
    });
  });
});

// #712 review: a settlement is read for one set of hashes; the store
// writes it only if the intent still has exactly those, checked in line
// with its other writes.
describe('settling against the hashes that were read', () => {
  test('a settlement for other hashes than the intent now has is refused, and nothing is written', async () => {
    const { store } = await started();
    const original = await sign({ nonce: 7 });
    const view = await store.commit({
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      ...original,
      via: 'original',
      context: { kind: 'wallet-send' },
    });
    const replacement = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
    await store.commit({
      intentId: view.intentId,
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      ...replacement,
      via: 'replacement',
    });
    const before = (await records()).length;
    await expect(
      store.settle({
        intentId: view.intentId,
        label: 'taken',
        hash: null,
        block: 100,
        hashes: [original.hash],
      })
    ).rejects.toMatchObject({ code: 'INTENT_CHANGED' });
    expect((await records()).length).toBe(before);
    expect((await store.get(view.intentId)).state).toBe('held');
    await expect(
      store.settle({
        intentId: view.intentId,
        label: 'taken',
        hash: null,
        block: 100,
        hashes: [original.hash, replacement.hash],
      })
    ).resolves.toMatchObject({ state: 'settled' });
  });

  test('commit-during-queued-settle: a replacement still being written keeps the intent held', async () => {
    const { fakeFinalityChain } = require('../../../test/helpers/fake-finality-chain');
    const { createIntentTracker } = require('./intent-tracker');
    const journalModule = jest.requireActual('../../../test/helpers/reference-durable-journal');
    let release;
    let reached;
    const paused = new Promise((resolve) => {
      release = resolve;
    });
    const inAppend = new Promise((resolve) => {
      reached = resolve;
    });
    const { store } = await started({
      extraMocks: {
        [require.resolve('../../../test/helpers/reference-durable-journal')]: () => ({
          ...journalModule,
          createJournal: (...args) => {
            const journal = journalModule.createJournal(...args);
            const append = journal.append.bind(journal);
            journal.append = async (record) => {
              if (record.type === 'commit' && record.via === 'replacement') {
                reached();
                await paused;
              }
              return append(record);
            };
            return journal;
          },
        }),
      },
    });
    const original = await sign({ nonce: 7 });
    const view = await store.commit({
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      ...original,
      via: 'original',
      context: { kind: 'wallet-send' },
    });
    const replacement = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
    const committing = store.commit({
      intentId: view.intentId,
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      ...replacement,
      via: 'replacement',
    });
    await inAppend;

    // The chain shows another transaction used nonce 7: the label for the
    // original hash alone is taken.
    const chain = fakeFinalityChain({
      sender: ALICE.address.toLowerCase(),
      startNonce: 7,
      txs: { 90: [{ hash: `0x${'ee'.repeat(32)}`, nonce: 7 }] },
    });
    const settle = jest.spyOn(store, 'settle');
    const recordSettlement = jest.fn();
    const tracker = createIntentTracker({
      store,
      request: chain.request,
      recordSettlement,
      coreReady: () => true,
    });
    const pass = tracker.pass();
    await new Promise((resolve) => {
      const wait = () => (settle.mock.calls.length ? resolve() : setImmediate(wait));
      wait();
    });
    release();
    await committing;
    await pass;

    const after = await store.get(view.intentId);
    expect(after.hashes).toHaveLength(2);
    expect(after.state).toBe('held');
    expect(after.hashes.every((entry) => entry.raw !== null)).toBe(true);
    expect(recordSettlement).not.toHaveBeenCalled();

    // The next pass reads both hashes, and settles.
    await tracker.pass();
    expect(await store.get(view.intentId)).toMatchObject({
      state: 'settled',
      settlement: { label: 'taken' },
    });
    tracker.stop();
  });
});

// #712 review, round 3: voiding a chain's last held intent between passes
// released nothing, and an empty pass returned before releasing.
test("voiding a chain's last held intent releases its verified headers, at once and for good", async () => {
  const { fakeFinalityChain } = require('../../../test/helpers/fake-finality-chain');
  const { createIntentTracker } = require('./intent-tracker');
  const { store, reservations } = await started();
  const commit = async (nonce) =>
    store.commit({
      chainId: CHAIN,
      sender: ALICE.address,
      nonce,
      ...(await sign({ nonce })),
      via: 'original',
      context: { kind: 'wallet-send' },
    });
  const first = await commit(7);
  const last = await commit(8);
  // Nonce 7 paid at block 100, under the finalized 200; nonce 8 nowhere.
  const chain = fakeFinalityChain({
    sender: ALICE.address.toLowerCase(),
    startNonce: 7,
    head: 220,
    finalized: 200,
    txs: { 100: [{ hash: first.hashes[0].hash, nonce: 7, status: 1 }] },
  });
  const timers = new Map();
  let next = 0;
  const tracker = createIntentTracker({
    store,
    request: chain.request,
    recordSettlement: jest.fn(),
    coreReady: () => true,
    timers: {
      setTimeout: (fn) => {
        next += 1;
        timers.set(next, fn);
        return next;
      },
      clearTimeout: (id) => timers.delete(id),
    },
  });
  tracker.start();
  await tracker.pass();
  expect((await store.get(first.intentId)).state).toBe('settled');
  expect((await store.get(last.intentId)).state).toBe('held');
  expect(tracker.verifiedHeaderCount(CHAIN)).toBe(101); // 200 down to 100

  // The user voids the last held intent between passes.
  expect(await store.voidRefusal(last.intentId)).toBeNull();
  await reservations.withAccountLock({ chainId: CHAIN, sender: ALICE.address }, (lock) =>
    store.void(last.intentId, lock)
  );
  expect(await store.held()).toHaveLength(0);
  // The tracker hears of the void at once (its change listener reads the
  // core), not at its next pass.
  for (let i = 0; i < 100 && tracker.verifiedHeaderCount(CHAIN) !== 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(tracker.verifiedHeaderCount(CHAIN)).toBe(0);

  await tracker.pass();
  expect(tracker.verifiedHeaderCount(CHAIN)).toBe(0);
  for (const [id, fire] of [...timers]) {
    timers.delete(id);
    fire();
  }
  await tracker.pass();
  expect(tracker.verifiedHeaderCount(CHAIN)).toBe(0);
  tracker.stop();
});

// freedom-core design 0005, "State history" (#94): the tracker's bracket
// and day count kept with the record, and closing by hand.
describe('state history (#94)', () => {
  const BRACKET = { number: 120, hash: `0x${'c0'.repeat(32)}` };

  describe("the tracker's state", () => {
    test('kept with the record across restarts and compactions, quietly, and without counting as activity', async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 7 });
      const heard = jest.fn();
      first.store.onChange(heard);
      const tracked = await first.store.track({
        intentId: intent.intentId,
        bracket: { number: BRACKET.number, hash: BRACKET.hash.toUpperCase().replace('0X', '0x') },
        unreadSince: 1234,
      });
      expect(tracked).toMatchObject({ bracket: BRACKET, unreadSince: 1234 });
      expect(tracked.updatedAt).toBe(intent.updatedAt);
      expect(heard).not.toHaveBeenCalled();
      expect((await records()).at(-1)).toMatchObject({
        type: 'track',
        intent_id: intent.intentId,
        bracket: BRACKET,
        unread_since: 1234,
      });

      // Replayed after a restart, then carried by the compacted snapshot.
      let running = await started();
      expect(await running.store.get(intent.intentId)).toMatchObject({
        state: 'held',
        bracket: BRACKET,
        unreadSince: 1234,
      });
      expect(await records()).toEqual([
        expect.objectContaining({ type: 'held', bracket: BRACKET, unread_since: 1234 }),
      ]);
      running = await started();
      expect(await running.store.get(intent.intentId)).toMatchObject({
        bracket: BRACKET,
        unreadSince: 1234,
      });

      // Cleared: the snapshot carries nothing.
      await running.store.track({ intentId: intent.intentId, bracket: null, unreadSince: null });
      await running.store.compact();
      expect((await records())[0]).not.toHaveProperty('bracket');
      expect((await records())[0]).not.toHaveProperty('unread_since');
    });

    test("a held intent's budget has room for its widest tracked state", async () => {
      const { store } = await started();
      const intent = await commitNew(store, { nonce: 7 });
      const { budget } = await store.usage();
      const widest = Number.MAX_SAFE_INTEGER;
      await store.track({
        intentId: intent.intentId,
        bracket: { number: widest, hash: BRACKET.hash },
        unreadSince: widest,
      });
      await store.compact();
      expect((await store.usage()).budget).toBe(budget);
      // The file is the intent's snapshot alone, within what its budget
      // keeps for it beside its owed lines.
      const { terminal, handoff, outcome } = referenceOf(store).LINE_MAX;
      expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(
        budget - terminal - handoff - outcome
      );
    });

    test('refused for an intent no longer held, and for a malformed bracket', async () => {
      const { store } = await started();
      const intent = await commitNew(store, { nonce: 7 });
      await expect(
        store.track({ intentId: intent.intentId, bracket: { number: -1, hash: BRACKET.hash } })
      ).rejects.toMatchObject({ code: 'INTENT_INVALID' });
      await expect(
        store.track({ intentId: intent.intentId, bracket: { number: 1, hash: '0x12' } })
      ).rejects.toMatchObject({ code: 'INTENT_INVALID' });
      await store.settle({ intentId: intent.intentId, label: 'taken', hash: null, block: 1 });
      await expect(
        store.track({ intentId: intent.intentId, bracket: BRACKET })
      ).rejects.toMatchObject({ code: 'INTENT_NOT_HELD' });
    });

    test('a track line for a closed intent is damage on reload', async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 7 });
      await first.store.settle({ intentId: intent.intentId, label: 'taken', hash: null, block: 1 });
      const { RUN_ID } = first.mod;
      fs.appendFileSync(
        filePath(),
        encodeLine({ type: 'track', run: RUN_ID, at: 5, intent_id: intent.intentId, bracket: null })
      );
      const { store } = await started();
      expect(quarantinedOf(store)).toMatchObject({ reason: expect.stringContaining('is settled') });
    });

    test('never past the journal bound: compacted to make room, else refused, and the intent can still be sent', async () => {
      // Room for one intent's budget and a little more.
      const scratch = await started();
      await commitNew(scratch.store, { nonce: 0 });
      const perIntent = (await scratch.store.usage()).budget;
      fs.rmSync(filePath());

      const limits = { journalBytes: perIntent + 600, readBytes: perIntent * 8 };
      const { store } = await started({ limits });
      const intent = await commitNew(store, { nonce: 0 });
      for (let pass = 0; pass < 40; pass += 1) {
        await store.track({
          intentId: intent.intentId,
          bracket: { number: 1000 + pass, hash: BRACKET.hash },
          unreadSince: pass,
        });
        expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(limits.journalBytes);
      }
      expect((await store.get(intent.intentId)).bracket.number).toBe(1039);
      // A send again still fits.
      await expect(store.handoff(intent.intentId)).resolves.toMatchObject({ hash: intent.hash });
      expect(fs.statSync(filePath()).size).toBeLessThanOrEqual(limits.journalBytes);
      const reloaded = await started({ limits });
      expect(quarantinedOf(reloaded.store)).toBeNull();
      expect((await reloaded.store.get(intent.intentId)).bracket.number).toBe(1039);
    });
  });

  describe('closing by hand', () => {
    const retireUnderLock = (running, intent, hashes = [intent.hash], block = 3000) =>
      underLock(running.reservations, intent, (lock) =>
        running.store.retire({ intentId: intent.intentId, block, hashes }, lock)
      );

    test('retired: final, its bytes forgotten, its hashes kept, across restarts and compactions', async () => {
      let running = await started();
      const intent = await commitNew(running.store, { nonce: 7 });
      const bump = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
      await running.store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 7,
        ...bump,
        via: 'replacement',
      });
      const hashes = [intent.hash, bump.hash];
      await running.store.track({ intentId: intent.intentId, bracket: BRACKET, unreadSince: 5 });
      const closed = await retireUnderLock(running, intent, hashes);
      expect(closed).toMatchObject({
        state: 'retired',
        raw: null,
        // What the tracker kept goes with the bytes.
        bracket: null,
        unreadSince: null,
        retirement: { block: 3000, at: expect.any(Number) },
        hashes: hashes.map((hash) => expect.objectContaining({ hash, raw: null })),
      });
      expect(await running.store.heldNonces(CHAIN, ALICE.address)).toEqual([]);
      await expect(running.store.handoff(intent.intentId)).rejects.toMatchObject({
        code: 'INTENT_NOT_HELD',
        message: 'This payment was closed.',
      });

      for (let restart = 0; restart < 3; restart += 1) {
        running = await started();
        expect(quarantinedOf(running.store)).toBeNull();
        expect(await running.store.get(intent.intentId)).toMatchObject({
          state: 'retired',
          raw: null,
          hashes: hashes.map((hash) => expect.objectContaining({ hash })),
        });
        await expect(running.store.handoff(intent.intentId)).rejects.toMatchObject({
          code: 'INTENT_NOT_HELD',
        });
      }
      expect(await records()).toEqual([
        {
          type: 'tombstone',
          at: expect.any(Number),
          intent_id: intent.intentId,
          chain_id: CHAIN,
          sender: ALICE.address.toLowerCase(),
          nonce: 7,
          closed: 'retired',
          hashes,
        },
      ]);
      expect(fs.readFileSync(filePath(), 'utf8')).not.toContain(bump.raw.slice(2));
    });

    test("needs the account's lock token", async () => {
      const { store } = await started();
      const intent = await commitNew(store, { nonce: 7 });
      await expect(
        store.retire({ intentId: intent.intentId, block: 1, hashes: [intent.hash] })
      ).rejects.toMatchObject({ code: 'INTENT_LOCK_REQUIRED' });
      await expect(
        store.retire(
          { intentId: intent.intentId, block: 1, hashes: [intent.hash] },
          { chainId: CHAIN, sender: intent.sender }
        )
      ).rejects.toMatchObject({ code: 'INTENT_LOCK_REQUIRED' });
      expect((await store.get(intent.intentId)).state).toBe('held');
    });

    test('only for the hashes the user saw: a replacement committed meanwhile, one still being written included, closes nothing', async () => {
      const running = await started();
      const intent = await commitNew(running.store, { nonce: 7 });
      const bump = await sign({ nonce: 7, maxFeePerGas: 3_000_000_000n });
      // The replacement's commit is queued first, still being written,
      // when the close is written.
      const replacing = running.store.commit({
        intentId: intent.intentId,
        chainId: CHAIN,
        sender: ALICE.address,
        nonce: 7,
        ...bump,
        via: 'replacement',
      });
      const closing = retireUnderLock(running, intent);
      await expect(closing).rejects.toMatchObject({ code: 'INTENT_CHANGED' });
      await replacing;
      expect(await running.store.get(intent.intentId)).toMatchObject({ state: 'held', hash: bump.hash });
      expect((await records()).map((record) => record.type)).toEqual(['commit', 'commit']);
      // Without the hashes it closes nothing either.
      await expect(retireUnderLock(running, intent, [])).rejects.toMatchObject({
        code: 'INTENT_INVALID',
      });
    });

    test('durable: with a crash at each step and a restart, it is still held or retired with its hashes, never revived', async () => {
      const first = await started();
      const intent = await commitNew(first.store, { nonce: 7 });
      const before = fs.readFileSync(filePath());
      // Retired, as a settlement is, with no compaction after it: its line
      // is the file's last.
      await retireUnderLock(first, intent);
      const after = fs.readFileSync(filePath());
      expect((await records()).at(-1)).toMatchObject({ type: 'retire', block: 3000 });
      const line = after.subarray(before.length);

      const outcomes = new Set();
      // A crash partway through the line's append: before its first byte,
      // torn (inside its header, its checksum and its record, and one byte
      // short of whole), whole without its newline, and whole.
      const lengths = [0, 1, 20, 60, 120, Math.floor(line.length / 2), line.length - 2];
      for (const length of [...lengths, line.length - 1, line.length]) {
        fs.writeFileSync(filePath(), Buffer.concat([before, line.subarray(0, length)]));
        const { store } = await started();
        expect(quarantinedOf(store)).toBeNull();
        const state = await store.get(intent.intentId);
        if (length >= line.length - 1) {
          expect(state).toMatchObject({ state: 'retired', hashes: [{ hash: intent.hash }] });
        } else {
          expect(state).toMatchObject({ state: 'held', raw: intent.raw });
        }
        outcomes.add(state.state);
        // Whatever it found, a restart after that finds the same.
        expect((await (await started()).store.get(intent.intentId)).state).toBe(state.state);
      }
      expect([...outcomes].sort()).toEqual(['held', 'retired']);

      // A crash during the compaction after it: the temp file written, the
      // rename never made.
      fs.writeFileSync(filePath(), after);
      fs.writeFileSync(`${filePath()}.compact-crash.tmp`, 'partial');
      const { store } = await started();
      expect(await store.get(intent.intentId)).toMatchObject({
        state: 'retired',
        hashes: [{ hash: intent.hash }],
      });
      expect(fs.existsSync(`${filePath()}.compact-crash.tmp`)).toBe(false);
    }, 30000);

    test('a failed write closes nothing', async () => {
      const running = await started();
      const intent = await commitNew(running.store, { nonce: 7 });
      jest
        .spyOn(require('fs/promises'), 'open')
        .mockRejectedValueOnce(Object.assign(new Error('EIO'), { code: 'EIO' }));
      await expect(retireUnderLock(running, intent)).rejects.toMatchObject({
        code: 'INTENT_WRITE_FAILED',
      });
      expect(await running.store.get(intent.intentId)).toMatchObject({ state: 'held', raw: intent.raw });
      expect((await (await started()).store.get(intent.intentId)).state).toBe('held');
    });

    test('a tombstone of a retired intent must keep its hashes, and only a retired one has them', async () => {
      for (const [closed, extra] of [
        ['retired', {}],
        ['retired', { hashes: [] }],
        ['retired', { hashes: ['0x12'] }],
        ['voided', { hashes: [`0x${'ab'.repeat(32)}`] }],
      ]) {
        fs.writeFileSync(
          filePath(),
          encodeLine({
            type: 'tombstone',
            at: 1,
            intent_id: 'intent-retired-1',
            chain_id: CHAIN,
            sender: ALICE.address.toLowerCase(),
            nonce: 7,
            closed,
            ...extra,
          })
        );
        const { store } = await started();
        expect(quarantinedOf(store)).not.toBeNull();
      }
    });
  });
});

// freedom-core design 0011, PRQ-5b (Codex round 2 on #1191): a site's Safe
// execution that its site no longer holds is the wallet's own, in the records
// too.
describe('withdrawOrigin', () => {
  test("a held intent loses its site, for good, with its bytes, hashes and handoffs kept", async () => {
    const { store } = await started();
    const { raw, hash } = await sign({ nonce: 7 });
    const intent = await store.commit({
      chainId: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      hash,
      raw,
      via: 'original',
      context: { kind: 'safe-send', origin: 'https://app.example', key: 'safe-exec:100:0xabc', walletIndex: 0 },
    });
    await sendNotSent(store, intent.intentId);
    const heard = [];
    store.onChange((id) => heard.push(id));
    await expect(store.withdrawOrigin(intent.intentId)).resolves.toBe(true);
    const after = await store.get(intent.intentId);
    expect(after.context).toEqual({ kind: 'safe-send', origin: null, key: 'safe-exec:100:0xabc', walletIndex: 0 });
    expect(after.state).toBe('held');
    expect(after.hashes.map((entry) => entry.hash)).toEqual([hash]);
    expect(heard).toEqual([intent.intentId]);
    // Nothing more to withdraw; an unknown id is no intent.
    await expect(store.withdrawOrigin(intent.intentId)).resolves.toBe(false);
    await expect(store.withdrawOrigin('unknown-intent')).resolves.toBe(false);
    // After a restart of main, from the file: still no site, still sendable.
    const reloaded = (await started()).store;
    expect(await reloaded.get(intent.intentId)).toMatchObject({
      state: 'held',
      context: { origin: null, key: 'safe-exec:100:0xabc' },
    });
    expect((await reloaded.byKey('safe-exec:100:0xabc')).intentId).toBe(intent.intentId);
  });
});

// PRF-6(b2): this module is main's adapter to the identity core's
// `intents.*` (freedom-core design 0013, "The intent journal"), here the
// simulated core, which checks each request's members as the core does.
describe('through the identity core', () => {
  const methods = (sim) => sim.calls.map(([method]) => method);

  test("every line carries main's run, and a lifecycle's members are the wire's", async () => {
    const { mod, store, sim } = await started();
    const intent = await commitNew(store, { nonce: 7, key: 'k' });
    const handoff = await store.handoff(intent.intentId);
    await store.outcome({
      intentId: intent.intentId,
      handoffId: handoff.handoffId,
      outcome: 'sent',
      source: 42, // not a text: kept as null, never a refusal
      reasonClass: undefined,
    });
    expect((await store.get(intent.intentId)).handoffs[0].outcome).toMatchObject({
      outcome: 'sent',
      source: null,
    });
    await store.track({ intentId: intent.intentId, bracket: null, unreadSince: 5 });
    await store.settle({ intentId: intent.intentId, label: 'paid', hash: intent.hash, block: 9 });
    expect(sim.foreignRuns).toEqual([]);
    expect((await records()).map((record) => record.run)).toEqual(Array(5).fill(mod.RUN_ID));
    const [, commit] = sim.calls.find(([method]) => method === 'intents.commit');
    expect(commit).toEqual({
      run: mod.RUN_ID,
      chain_id: CHAIN,
      sender: ALICE.address,
      nonce: 7,
      hash: intent.hash,
      raw: intent.raw,
      via: 'original',
      context: { kind: 'wallet-send', origin: null, key: 'k', wallet_index: 0 },
    });
    const [, outcome] = sim.calls.find(([method]) => method === 'intents.outcome');
    expect(outcome).toMatchObject({ source: null, reason_class: null });
  });

  test('listeners hear each write but the tracker’s, and a withdrawal only when it withdrew', async () => {
    const { store, reservations } = await started();
    const heard = [];
    store.onChange((id) => heard.push(id));
    const intent = await commitNew(store, { nonce: 7, origin: 'https://site.example' });
    await store.track({ intentId: intent.intentId, bracket: null, unreadSince: 1 });
    expect(await store.withdrawOrigin(intent.intentId)).toBe(false); // no site
    const handoff = await store.handoff(intent.intentId);
    await store.outcome({
      intentId: intent.intentId,
      handoffId: handoff.handoffId,
      outcome: 'not_sent',
    });
    await underLock(reservations, intent, (lock) => store.void(intent.intentId, lock));
    expect(heard).toEqual(Array(4).fill(intent.intentId));
  });

  test("void and retire go only under main's lock for the intent's account, as lock: true", async () => {
    const { store, reservations, sim } = await started();
    const intent = await commitNew(store, { nonce: 7 });
    const before = sim.calls.length;
    await expect(store.void(intent.intentId, null)).rejects.toMatchObject({
      code: 'INTENT_LOCK_REQUIRED',
    });
    // Another account's lock is not this one's.
    await reservations.withAccountLock({ chainId: CHAIN, sender: BOB.address }, async (lock) => {
      await expect(store.void(intent.intentId, lock)).rejects.toMatchObject({
        code: 'INTENT_LOCK_REQUIRED',
      });
      await expect(
        store.retire({ intentId: intent.intentId, block: 9, hashes: [intent.hash] }, lock)
      ).rejects.toMatchObject({ code: 'INTENT_LOCK_REQUIRED' });
    });
    await expect(
      store.retire({ intentId: intent.intentId, block: 9, hashes: [] }, null)
    ).rejects.toMatchObject({
      code: 'INTENT_INVALID',
    });
    // Only reads went out: nothing reached the core's writes.
    expect(
      methods(sim)
        .slice(before)
        .every((m) => m === 'intents.get')
    ).toBe(true);
    // An unknown intent goes without the lock; the core refuses it first.
    await expect(store.void('00000000-0000-4000-8000-000000000000', null)).rejects.toMatchObject({
      code: 'INTENT_UNKNOWN',
    });
    expect(sim.calls.at(-1)).toEqual(['intents.void', expect.objectContaining({ lock: false })]);

    await underLock(reservations, intent, (lock) =>
      store.retire({ intentId: intent.intentId, block: 9, hashes: [intent.hash] }, lock)
    );
    expect(sim.calls.at(-1)).toEqual([
      'intents.retire',
      expect.objectContaining({ lock: true, hashes: [intent.hash], block: 9 }),
    ]);
    expect(await store.get(intent.intentId)).toMatchObject({ state: 'retired' });
  });

  test('writes go to the core one at a time, in the order they were made', async () => {
    const { store, sim } = await started();
    const intents = await Promise.all([7, 8, 9].map((nonce) => commitNew(store, { nonce })));
    expect(intents.map((intent) => intent.nonce)).toEqual([7, 8, 9]);
    expect(methods(sim).filter((m) => m === 'intents.commit')).toHaveLength(3);
    expect(await store.heldNonces(CHAIN, ALICE.address)).toEqual([7, 8, 9]);
  });

  test("on a core that didn't take the store, every operation fails requirement_unmet", async () => {
    const { store, sim } = start();
    sim.moved = false;
    await expect(store.ready).rejects.toMatchObject({ code: 'requirement_unmet' });
    const { raw, hash } = await sign({ nonce: 7 });
    for (const operation of [
      () =>
        store.commit({
          chainId: CHAIN,
          sender: ALICE.address,
          nonce: 7,
          hash,
          raw,
          via: 'original',
          context: { kind: 'wallet-send' },
        }),
      () => store.held(),
      () => store.heldNonces(CHAIN, ALICE.address),
      () => store.byKey('k'),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'requirement_unmet' });
    }
    expect(fs.existsSync(filePath())).toBe(false);
    // The load is tried again once a core takes it.
    sim.moved = true;
    await expect(store.ready).resolves.toBeUndefined();
  });
});

// freedom-core #700 (cored 0.48.0): the held intents are listed with the
// core's bounded reads, page by page, so one intent whose whole view is too
// large for one frame no longer keeps the others from being listed.
describe("the held intents' bounded reads (intents.held_page, fields, hashes)", () => {
  const methods = (sim) => sim.calls.map(([method]) => method);

  // An original whose transaction carries `bytes` of calldata.
  async function commitWithData(store, { nonce, bytes, maxFeePerGas = 2_000_000_000n, intentId } = {}) {
    const data = '0x' + 'ab'.repeat(bytes);
    const raw = await ALICE.signTransaction({
      type: 2,
      chainId: CHAIN,
      nonce,
      to: RECIPIENT,
      value: 0n,
      data,
      gasLimit: 900000n,
      maxFeePerGas,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    const hash = keccak256(raw);
    const intent = await store.commit({
      ...(intentId ? { intentId } : {}),
      chainId: CHAIN,
      sender: ALICE.address,
      nonce,
      hash,
      raw,
      via: intentId ? 'replacement' : 'original',
      ...(intentId ? {} : { context: { kind: 'wallet-send', origin: null, key: null, walletIndex: 0 } }),
    });
    return { intent, data, hash };
  }

  test('the listing follows held_page page by page, as summaries, never asking intents.held; one too large for a frame is listed', async () => {
    const { store, sim } = await started();
    const committed = [];
    for (const nonce of [4, 5, 6, 7, 8]) committed.push(await commitNew(store, { nonce }));
    sim.heldPage = 2;
    sim.tooLarge.add(committed[2].intentId);
    // The whole listing, or the whole view, is past a frame...
    await expect(sim.intents.held()).rejects.toMatchObject({ code: 'too_large' });
    await expect(store.get(committed[2].intentId)).rejects.toMatchObject({ code: 'too_large' });
    sim.calls.length = 0;
    // ...and the listing answers every held intent, in held's order.
    const held = await store.held();
    expect(held.map((intent) => intent.nonce)).toEqual([4, 5, 6, 7, 8]);
    expect(methods(sim)).toEqual(['intents.held_page', 'intents.held_page', 'intents.held_page']);
    expect(sim.calls.map(([, params]) => params)).toEqual([
      { limit: 100 },
      { limit: 100, cursor: `${CHAIN}:${ALICE.address.toLowerCase()}:5:${committed[1].intentId}` },
      { limit: 100, cursor: `${CHAIN}:${ALICE.address.toLowerCase()}:7:${committed[3].intentId}` },
    ]);
    // A summary: the latest hash and fields, the data's length, no signed bytes.
    expect(held[0]).toMatchObject({
      intentId: committed[0].intentId,
      hash: committed[0].hash,
      hashCount: 1,
      fields: { to: RECIPIENT.toLowerCase(), dataBytes: 0 },
      lastHandoff: null,
    });
    expect(held[0]).not.toHaveProperty('raw');
    expect(held[0]).not.toHaveProperty('hashes');
  });

  test("an intent's calldata and hashes come in pages, whole", async () => {
    const { store, sim } = await started();
    const { intent, data } = await commitWithData(store, { nonce: 3, bytes: 600 });
    const bump = await commitWithData(store, { nonce: 3, bytes: 600, maxFeePerGas: 3_000_000_000n, intentId: intent.intentId });
    sim.fieldsPage = 256;
    sim.hashesPage = 1;
    sim.calls.length = 0;
    // The whole view's fields: the calldata whole, no dataBytes.
    const read = await store.fields(intent.intentId, { expectedBytes: 600 });
    expect(read).toMatchObject({ to: RECIPIENT.toLowerCase(), value: '0', data, gasLimit: '900000' });
    expect(read).not.toHaveProperty('dataBytes');
    expect(sim.calls.map(([, params]) => params.offset ?? 0)).toEqual([0, 256, 512]);
    // A summary's length the pages don't come to: none.
    expect(await store.fields(intent.intentId, { expectedBytes: 599 })).toBeNull();
    sim.calls.length = 0;
    const hashes = await store.hashes(intent.intentId);
    expect(hashes.map((entry) => entry.hash)).toEqual([intent.hash, bump.hash]);
    expect(hashes.map((entry) => entry.via)).toEqual(['original', 'replacement']);
    expect(hashes[0]).not.toHaveProperty('raw');
    expect(sim.calls.map(([method, params]) => [method, params.cursor ?? 0])).toEqual([
      ['intents.hashes', 0],
      ['intents.hashes', 1],
    ]);
    // An unknown intent is the core's INTENT_UNKNOWN.
    await expect(store.fields('nobody-here')).rejects.toMatchObject({ code: 'INTENT_UNKNOWN' });
    await expect(store.hashes('nobody-here')).rejects.toMatchObject({ code: 'INTENT_UNKNOWN' });
  });

  // Codex's review of #1637: the simulated core answers these as the core
  // does (intent-store.integration.test.js checks the same on the binary).
  test('the simulated core: an offset past the data is its end; a cursor past a safe integer is refused', async () => {
    const { store, sim } = await started();
    const { intent } = await commitWithData(store, { nonce: 3, bytes: 600 });
    await expect(sim.intents.fields({ intent_id: intent.intentId, offset: 610 })).resolves.toMatchObject({
      data: '0x',
      offset: 600,
      next: null,
    });
    const sender = ALICE.address.toLowerCase();
    for (const cursor of [`9007199254740992:${sender}:3:${intent.intentId}`, `${CHAIN}:${sender}:9007199254740992:${intent.intentId}`]) {
      await expect(sim.intents.heldPage({ limit: 1, cursor })).rejects.toMatchObject({ code: 'invalid_argument' });
    }
    // The largest safe ones are a place like any other.
    await expect(
      sim.intents.heldPage({ limit: 1, cursor: `${CHAIN}:${sender}:9007199254740991:${intent.intentId}` })
    ).resolves.toEqual({ intents: [], next: null });
  });

  // Codex's review: a close between the summary and the fields read clears
  // the fields (the core keeps the closed record): before the first page or
  // between pages, the read gives none, never empty or partial calldata.
  test('fields that go before the first page, or between pages, give none', async () => {
    const { store, sim, reservations } = await started();
    const { intent } = await commitWithData(store, { nonce: 3, bytes: 600 });
    sim.fieldsPage = 256;
    const fields = sim.intents.fields;
    // Closed before the first page.
    await underLock(reservations, intent, (lock) => store.void(intent.intentId, lock));
    expect(await store.fields(intent.intentId, { expectedBytes: 600 })).toBeNull();
    // Closed between the second and the third.
    const second = await commitWithData(store, { nonce: 4, bytes: 600 });
    let pages = 0;
    sim.intents.fields = async (params) => {
      pages += 1;
      if (pages === 2) await underLock(reservations, second.intent, (lock) => store.void(second.intent.intentId, lock));
      return fields(params);
    };
    try {
      expect(await store.fields(second.intent.intentId, { expectedBytes: 600 })).toBeNull();
    } finally {
      sim.intents.fields = fields;
    }
  });

  test("a lost original's commit is found among the listing's pages by its account, nonce and hash", async () => {
    const { store, sim } = await started();
    await commitNew(store, { nonce: 6 });
    const heard = [];
    store.onChange((id) => heard.push(id));
    sim.heldPage = 1;
    sim.loseReply('intents.commit');
    await expect(commitNew(store, { nonce: 7 })).rejects.toMatchObject({ code: 'core_unavailable' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const landed = (await store.held()).find((intent) => intent.nonce === 7);
    expect(heard).toEqual([landed.intentId]);
    expect(methods(sim)).not.toContain('intents.held');
  });

  test("a paged read whose place comes back, doesn't add up, or pages emptily is refused, not followed", async () => {
    const { createIntentStore } = require('./intent-store');
    const pages = [];
    const backend = {
      usage: async () => ({ usage: {} }),
      heldPage: jest.fn(async () => pages.shift()),
      fields: jest.fn(async () => pages.shift()),
      hashes: jest.fn(async () => pages.shift()),
    };
    const store = createIntentStore({ backend });
    const summary = (id) => ({ intentId: id });
    const refused = /The identity core's intents\.(held_page|fields|hashes) answer can't be read/;
    // A cursor that comes back, not next to the first: A, B, A.
    pages.push(
      { intents: [summary('a')], next: 'A' },
      { intents: [summary('b')], next: 'B' },
      { intents: [summary('c')], next: 'A' }
    );
    await expect(store.held()).rejects.toThrow(refused);
    // An empty page that isn't the last.
    pages.length = 0;
    pages.push({ intents: [], next: 'A' });
    await expect(store.held()).rejects.toThrow(refused);
    // A hash history whose count grows, or whose cursor skips.
    pages.length = 0;
    pages.push({ hashes: [{ hash: '0x1' }], count: 2, next: 1 }, { hashes: [{ hash: '0x2' }], count: 3, next: 2 });
    await expect(store.hashes('intent-0001')).rejects.toThrow(refused);
    pages.length = 0;
    pages.push({ hashes: [{ hash: '0x1' }], count: 3, next: 2 });
    await expect(store.hashes('intent-0001')).rejects.toThrow(refused);
    // One that ends short of its count.
    pages.length = 0;
    pages.push({ hashes: [{ hash: '0x1' }], count: 2, next: null });
    await expect(store.hashes('intent-0001')).rejects.toThrow(refused);
    // Calldata whose place doesn't move on, or that skips: none, the pages
    // not adding up.
    const fields = { type: 2, to: '0x1', value: '0', dataBytes: 4 };
    pages.length = 0;
    pages.push({ fields, data: '0x', offset: 0, next: 0 });
    expect(await store.fields('intent-0001')).toBeNull();
    pages.length = 0;
    pages.push({ fields, data: '0xabab', offset: 0, next: 3 });
    expect(await store.fields('intent-0001')).toBeNull();
    // A page at another offset than asked.
    pages.length = 0;
    pages.push({ fields, data: '0xabab', offset: 0, next: 2 }, { fields, data: '0xabab', offset: 1, next: null });
    expect(await store.fields('intent-0001')).toBeNull();
    // Malformed: refused.
    pages.length = 0;
    pages.push({ fields, data: '0xabc', offset: 0, next: null });
    await expect(store.fields('intent-0001')).rejects.toThrow(refused);
    // And one that adds up is read whole.
    pages.length = 0;
    pages.push({ fields, data: '0xabab', offset: 0, next: 2 }, { fields, data: '0xcdcd', offset: 2, next: null });
    expect(await store.fields('intent-0001')).toEqual(expect.objectContaining({ to: '0x1', data: '0xababcdcd' }));
  });
});

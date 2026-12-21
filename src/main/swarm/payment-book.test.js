const {
  createPaymentBook,
  createMemoryPendingStore,
  OPEN_BLOCK_MS,
  SETTLED_KEEP_MS,
  MAX_RECORDS,
  lookupDelay,
} = require('./payment-book');

const WALLET = '0x1234567890abcdef1234567890abcdef12345678';
const OTHER_WALLET = '0x' + '9'.repeat(40);
const CHEQUEBOOK = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
const OTHER_BOOK = '0x' + 'cd'.repeat(20);
const HASH_A = `0x${'7'.repeat(64)}`;
const HASH_B = `0x${'8'.repeat(64)}`;
const TENTH = '1000000000000000';

function world({ kind = 'deposit', store = createMemoryPendingStore(), runId = 'run-1' } = {}) {
  const clock = { now: 1_800_000_000_000 };
  const log = { warn: jest.fn() };
  const book = createPaymentBook({ kind, store, runId, now: () => clock.now, log });
  return { book, store, clock, log };
}

const sent = (book, opId = 1, hash = HASH_A, extra = {}) => {
  book.admit({ opId, wallet: WALLET, chequebook: CHEQUEBOOK, hash, amountPlur: TENTH, ...extra });
  book.markSent(opId, hash, extra);
};

describe('payment book (#1571): only proof settles a payment', () => {
  test('admitted is open at once; told sent, still open; only a verified receipt settles it, landed or reverted', () => {
    const { book } = world();
    book.admit({
      opId: 1,
      wallet: WALLET,
      chequebook: CHEQUEBOOK,
      hash: HASH_A,
      amountPlur: TENTH,
    });
    expect(book.blocking().map((record) => record.state)).toEqual(['admitted']);
    book.markSent(1, HASH_A, { uncertain: true });
    expect(book.blocking()).toEqual([
      expect.objectContaining({ state: 'open', uncertain: true, hash: HASH_A, amountPlur: TENTH }),
    ]);
    expect(book.settle(HASH_A, 'landed', { seq: 4 })).toHaveLength(1);
    expect(book.blocking()).toEqual([]);
    expect(book.landed()).toMatchObject({ hash: HASH_A, landedSeq: 4 });

    const reverted = world().book;
    sent(reverted);
    reverted.settle(HASH_A, 'reverted');
    expect(reverted.blocking()).toEqual([]);
    expect(reverted.landed()).toBeNull();
    // A settled record is settled for good: another receipt changes nothing.
    expect(reverted.settle(HASH_A, 'landed')).toEqual([]);
  });

  test("a give-back removes only the attempt's own record: another attempt sending the same transaction keeps its own", () => {
    const { book } = world();
    sent(book, 1, HASH_A);
    book.admit({
      opId: 2,
      wallet: WALLET,
      chequebook: CHEQUEBOOK,
      hash: HASH_A,
      amountPlur: TENTH,
    });
    expect(book.giveBack(2, HASH_A)).toBe(true);
    expect(book.blocking()).toEqual([expect.objectContaining({ opId: 1, hash: HASH_A })]);
    // Nothing to give back for an attempt with no record, or one settled.
    expect(book.giveBack(3, HASH_A)).toBe(false);
    book.settle(HASH_A, 'landed');
    expect(book.giveBack(1, HASH_A)).toBe(false);
    expect(book.landed()).toMatchObject({ hash: HASH_A });
  });

  test("one verified receipt settles every attempt that sent that transaction, this run's and a restored one", () => {
    const store = createMemoryPendingStore();
    const first = world({ store, runId: 'run-1' });
    sent(first.book, 1, HASH_A);
    const second = world({ store, runId: 'run-2' });
    sent(second.book, 1, HASH_A);
    expect(second.book.blocking()).toHaveLength(2);
    expect(second.book.settle(HASH_A, 'landed')).toHaveLength(2);
    expect(second.book.blocking()).toEqual([]);
  });

  test('a hashless payment (unknown, no hash): open with nothing to look up; only one for an attempt that has none', () => {
    const { book } = world();
    expect(
      book.noteUnknown({ opId: 1, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH })
    ).toMatchObject({ hash: null, state: 'open' });
    expect(book.noteUnknown({ opId: 1, wallet: WALLET })).toBeNull();
    sent(book, 2, HASH_A);
    expect(book.noteUnknown({ opId: 2, wallet: WALLET })).toBeNull();
    expect(book.due().map((record) => record.hash)).toEqual([HASH_A]);
    expect(book.nextLookup()).not.toBeNull();
  });

  test('a day after it was sent an open payment stops blocking and is a note; dismissed only then; still looked up', () => {
    const { book, clock } = world();
    sent(book);
    const id = book.idOf(book.blocking()[0]);
    expect(book.dismiss(id)).toBe(false);
    expect(book.nextTransition()).toBe(clock.now + OPEN_BLOCK_MS);
    clock.now += OPEN_BLOCK_MS;
    expect(book.blocking()).toHaveLength(1);
    clock.now += 1;
    expect(book.blocking()).toEqual([]);
    expect(book.notes()).toHaveLength(1);
    expect(book.nextTransition()).toBeNull();
    expect(book.due()).toHaveLength(1);
    expect(book.dismiss(id)).toBe(true);
    expect(book.notes()).toEqual([]);
    expect(book.open()).toHaveLength(1);
    // It may land yet: its receipt still settles it.
    book.settle(HASH_A, 'landed');
    expect(book.landed()).toMatchObject({ hash: HASH_A });
  });

  test('receipt lookups back off from 30 s to 6 h, kept in the record across a restart', () => {
    expect([1, 2, 3, 4, 10, 11, 20].map(lookupDelay)).toEqual([
      30_000,
      60_000,
      120_000,
      240_000,
      15_360_000,
      6 * 60 * 60_000,
      6 * 60 * 60_000,
    ]);
    const store = createMemoryPendingStore();
    const { book, clock } = world({ store });
    sent(book);
    expect(book.due()).toHaveLength(1);
    book.asked(HASH_A);
    book.asked(HASH_A);
    expect(book.due()).toEqual([]);
    expect(book.nextLookup()).toBe(clock.now + 60_000);
    const restored = createPaymentBook({
      kind: 'deposit',
      store,
      runId: 'run-2',
      now: () => clock.now,
    });
    expect(restored.open()[0]).toMatchObject({ tries: 2, nextLookupAt: clock.now + 60_000 });
    expect(restored.due()).toEqual([]);
    clock.now += 60_000;
    expect(restored.due()).toHaveLength(1);
  });

  test('due asks each transaction once, the longest waiting first, at most the limit', () => {
    const { book, clock } = world();
    sent(book, 1, HASH_A);
    sent(book, 2, HASH_A);
    clock.now += 1000;
    sent(book, 3, HASH_B);
    expect(book.due().map((record) => record.hash)).toEqual([HASH_B, HASH_A]);
    book.asked(HASH_B);
    clock.now += 60_000;
    expect(book.due(1).map((record) => record.hash)).toEqual([HASH_A]);
  });

  test("a restart keeps every state; a record from another run is never this run's attempt", () => {
    const store = createMemoryPendingStore();
    const { book, clock } = world({ store });
    book.admit({
      opId: 1,
      wallet: WALLET,
      chequebook: CHEQUEBOOK,
      hash: HASH_A,
      amountPlur: TENTH,
    });
    sent(book, 2, HASH_B);
    const restored = createPaymentBook({
      kind: 'deposit',
      store,
      runId: 'run-2',
      now: () => clock.now,
    });
    expect(restored.blocking().map((record) => [record.hash, record.state])).toEqual([
      [HASH_A, 'admitted'],
      [HASH_B, 'open'],
    ]);
    expect(restored.ofOperation(1)).toEqual([]);
    expect(restored.giveBack(1, HASH_A)).toBe(false);
    restored.settle(HASH_A, 'landed');
    restored.settle(HASH_B, 'reverted');
    const third = createPaymentBook({
      kind: 'deposit',
      store,
      runId: 'run-3',
      now: () => clock.now,
    });
    expect(third.blocking()).toEqual([]);
    // A landing restored: every read of this run comes after it.
    expect(third.landed()).toMatchObject({ hash: HASH_A, landedSeq: 0 });
  });

  test('lists written before #1571 load as open payments, and a time ahead of the clock counts from now', () => {
    const now = 1_800_000_000_000;
    const store = createMemoryPendingStore([
      {
        wallet: WALLET,
        chequebook: CHEQUEBOOK,
        amountPlur: TENTH,
        beforePlur: '0',
        proof: 'none',
        at: now - 1000,
        transferHash: HASH_A,
      },
      {
        wallet: WALLET,
        chequebook: CHEQUEBOOK,
        amountPlur: TENTH,
        at: now - 2000,
        landed: true,
        landedAt: now - 500,
        transferHash: HASH_B,
      },
      { wallet: WALLET, at: now + 10 * 60_000, swapHash: null },
      { wallet: 'nope', at: now },
      null,
    ]);
    const book = createPaymentBook({ kind: 'deposit', store, runId: 'run-1', now: () => now });
    expect(book.size()).toBe(3);
    expect(book.blocking().map((record) => [record.hash, record.at])).toEqual([
      [HASH_A, now - 1000],
      [null, now],
    ]);
    expect(book.landed()).toMatchObject({ hash: HASH_B, settledAt: now - 500 });
  });

  test('settled records go a day after they settled; open ones stay, past MAX_RECORDS too; dismissed notes go before them', () => {
    const { book, clock, store } = world();
    sent(book, 1, HASH_A);
    book.settle(HASH_A, 'landed');
    clock.now += SETTLED_KEEP_MS + 1;
    expect(book.landed()).toBeNull();
    book.save();
    expect(store.load()).toEqual([]);
    // More open payments than the cap: none goes.
    for (let i = 0; i < MAX_RECORDS + 6; i += 1) {
      clock.now += 1;
      sent(book, 100 + i, `0x${i.toString(16).padStart(64, '0')}`);
    }
    expect(book.size()).toBe(MAX_RECORDS + 6);
    // Past their day and dismissed: those go first, oldest first, down to the cap.
    clock.now += OPEN_BLOCK_MS + 1;
    for (const record of book.notes().slice(0, 10)) book.dismiss(book.idOf(record));
    expect(book.size()).toBe(MAX_RECORDS);
    expect(book.open()).toHaveLength(MAX_RECORDS);
  });

  test('matching: a wallet, and for top-ups a chequebook; a record with no chequebook matches any', () => {
    const { book } = world();
    sent(book, 1, HASH_A);
    book.admit({ opId: 2, wallet: OTHER_WALLET, chequebook: CHEQUEBOOK, hash: HASH_B });
    book.noteUnknown({ opId: 3, wallet: WALLET, chequebook: null });
    expect(book.blocking({ wallet: WALLET, chequebook: CHEQUEBOOK })).toHaveLength(2);
    expect(
      book.blocking({ wallet: WALLET, chequebook: OTHER_BOOK }).map((record) => record.hash)
    ).toEqual([null]);
    expect(book.blocking()).toHaveLength(3);
    const swaps = world({ kind: 'swap' }).book;
    swaps.admit({ opId: 1, wallet: WALLET, hash: HASH_A });
    expect(swaps.blocking({ wallet: WALLET, chequebook: OTHER_BOOK })).toHaveLength(1);
    expect(swaps.publicRecord(swaps.open()[0])).toEqual({
      id: `swap|run-1:1|${HASH_A}`,
      kind: 'swap',
      amountPlur: null,
      at: expect.any(Number),
      hash: HASH_A,
    });
  });

  test('a store that fails to save is logged, and the book goes on', () => {
    const store = {
      load: () => {
        throw new Error('unreadable');
      },
      save: () => false,
    };
    const { book, log } = world({ store });
    sent(book);
    expect(book.blocking()).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith('[PaymentBook] could not keep the deposit list');
    const throwing = world({
      store: {
        load: () => [],
        save: () => {
          throw new Error('disk full');
        },
      },
    });
    sent(throwing.book);
    expect(throwing.log.warn).toHaveBeenCalledWith(
      '[PaymentBook] could not keep the deposit list: disk full'
    );
  });
});

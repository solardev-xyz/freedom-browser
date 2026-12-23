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

function world({ kind = 'deposit', store = createMemoryPendingStore(), runId = 'run-1', keeps } = {}) {
  const clock = { now: 1_800_000_000_000 };
  const log = { warn: jest.fn() };
  const book = createPaymentBook({ kind, store, runId, now: () => clock.now, log, ...(keeps ? { keeps } : {}) });
  return { book, store, clock, log };
}

// Admission `admission` of operation `opId`, told sent.
let next = 0;
const sent = (book, opId = 1, hash = HASH_A, extra = {}) => {
  const admission = ++next;
  book.admit({ opId, admission, wallet: WALLET, chequebook: CHEQUEBOOK, hash, amountPlur: TENTH, ...extra });
  book.markSent(opId, admission, hash, extra);
  return admission;
};

describe('payment book (#1571): only proof settles a payment', () => {
  test('admitted is open at once; told sent, still open; only a verified receipt settles it, landed or reverted', () => {
    const { book } = world();
    expect(book.admit({ opId: 1, admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH })).toMatchObject({ kept: true });
    expect(book.blocking().map((record) => record.state)).toEqual(['admitted']);
    book.markSent(1, 1, HASH_A, { uncertain: true });
    expect(book.blocking()).toEqual([expect.objectContaining({ state: 'open', uncertain: true, hash: HASH_A, amountPlur: TENTH })]);
    expect(book.settle(HASH_A, 'landed')).toHaveLength(1);
    expect(book.blocking()).toEqual([]);
    expect(book.landed()).toEqual([expect.objectContaining({ hash: HASH_A })]);

    const reverted = world().book;
    sent(reverted);
    reverted.settle(HASH_A, 'reverted');
    expect(reverted.blocking()).toEqual([]);
    expect(reverted.landed()).toEqual([]);
    // A settled record is settled for good: another receipt changes nothing.
    expect(reverted.settle(HASH_A, 'landed')).toEqual([]);
  });

  test("a give-back removes only the attempt's own record: another attempt sending the same transaction keeps its own", () => {
    const { book } = world();
    sent(book, 1, HASH_A);
    book.admit({ opId: 2, admission: 99, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    expect(book.giveBack(2, 99, HASH_A)).toBe(true);
    expect(book.blocking()).toEqual([expect.objectContaining({ opId: 1, hash: HASH_A })]);
    // Nothing to give back for an attempt with no record, or one settled.
    expect(book.giveBack(3, 100, HASH_A)).toBe(false);
    book.settle(HASH_A, 'landed');
    expect(book.giveBack(1, null, HASH_A)).toBe(false);
    expect(book.landed()).toEqual([expect.objectContaining({ hash: HASH_A })]);
  });

  test.each([
    ['after the first one was told sent', true],
    ['before the first one was told sent', false],
  ])('two admissions of one transaction by one operation each need their own give-back: %s', (_label, firstSent) => {
    const { book } = world({ kind: 'swap' });
    book.admit({ opId: 1, admission: 1, wallet: WALLET, hash: HASH_A, amountWei: '5' });
    if (firstSent) book.markSent(1, 1, HASH_A);
    book.admit({ opId: 1, admission: 2, wallet: WALLET, hash: HASH_A, amountWei: '5' });
    expect(book.ofOperation(1)).toHaveLength(2);
    // The second broadcast was never sent: only its own record goes.
    expect(book.giveBack(1, 2, HASH_A)).toBe(true);
    if (!firstSent) book.markSent(1, 1, HASH_A);
    expect(book.blocking()).toEqual([expect.objectContaining({ admission: 1, hash: HASH_A, state: 'open' })]);
    expect(book.due().map((record) => record.hash)).toEqual([HASH_A]);
    // The same admission told twice is one record.
    expect(book.admit({ opId: 1, admission: 1, wallet: WALLET, hash: HASH_A })).toMatchObject({ kept: true });
    expect(book.ofOperation(1)).toHaveLength(1);
  });

  test("one verified receipt settles every attempt that sent that transaction, this run's and a restored one", () => {
    const store = createMemoryPendingStore();
    const first = world({ store, runId: 'run-1' });
    sent(first.book, 1, HASH_A);
    const second = world({ store, runId: 'run-2' });
    sent(second.book, 1, HASH_A);
    // One transaction, one payment: listed once (round 24 on #1571).
    expect(second.book.blocking()).toHaveLength(1);
    expect(second.book.settle(HASH_A, 'landed')).toHaveLength(2);
    expect(second.book.blocking()).toEqual([]);
    expect(second.book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'landed' })]);
  });

  // Codex round 24, finding 1: one transaction hash is one payment, whichever
  // purchases sent it, in every list the screens read; two hashes are two.
  test('one transaction sent by two purchases is one payment in every list; two transactions are two', () => {
    const { book } = world();
    book.admit({ opId: 1, admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    book.admit({ opId: 2, admission: 2, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    expect(book.ofOperation(1)).toHaveLength(1);
    expect(book.ofOperation(2)).toHaveLength(1);
    // Listed once, by its latest admission; a definite send of one copy is a send of both.
    expect(book.open()).toEqual([expect.objectContaining({ opId: 2, hash: HASH_A, sent: false })]);
    book.markSent(1, 1, HASH_A);
    expect(book.open()).toEqual([expect.objectContaining({ opId: 2, hash: HASH_A, sent: true })]);
    expect(book.blocking()).toHaveLength(1);
    expect(book.settle(HASH_A, 'landed')).toHaveLength(2);
    expect(book.settledList()).toEqual([expect.objectContaining({ opId: 2, hash: HASH_A, state: 'landed' })]);
    // Another transaction is another payment.
    book.admit({ opId: 3, admission: 3, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_B, amountPlur: TENTH });
    expect(book.open()).toEqual([expect.objectContaining({ hash: HASH_B })]);
    book.settle(HASH_B, 'reverted');
    expect(book.settledList().map((record) => [record.hash, record.state])).toEqual([[HASH_A, 'landed'], [HASH_B, 'reverted']]);
  });

  // Codex round 25, finding 3: copies of one transaction are grouped by hash
  // across states and times.
  test('a fresh copy of a day-old transaction holds another back from its own time, and shows its own time', () => {
    const { book, clock } = world();
    sent(book, 1, HASH_A, { uncertain: true });
    clock.now += OPEN_BLOCK_MS - 60_000;
    // B resubmits A's signed transaction, sent for certain.
    const b = sent(book, 2, HASH_A);
    clock.now += 2 * 60_000;
    // A's day is over; B's isn't: still blocking, one entry, B's time and send.
    expect(book.blocking()).toEqual([expect.objectContaining({ opId: 2, admission: b, at: clock.now - 2 * 60_000, sent: true })]);
    expect(book.notes()).toEqual([]);
    clock.now += OPEN_BLOCK_MS;
    expect(book.blocking()).toEqual([]);
    expect(book.notes()).toEqual([expect.objectContaining({ opId: 2 })]);
  });

  test('a copy admitted after another copy was sent for certain is sent too, before any word of its own', () => {
    const { book } = world();
    sent(book, 1, HASH_A);
    book.admit({ opId: 2, admission: 77, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    expect(book.ofOperation(2)).toEqual([expect.objectContaining({ sent: true })]);
    expect(book.open()).toEqual([expect.objectContaining({ opId: 2, sent: true })]);
  });

  test('a copy admitted after the first was dismissed as a note shows again, and blocks', () => {
    const { book, clock } = world();
    sent(book, 1, HASH_A);
    clock.now += OPEN_BLOCK_MS + 60_000;
    const [note] = book.notes();
    expect(book.dismiss(book.idOf(note))).toBe(true);
    expect(book.notes()).toEqual([]);
    sent(book, 2, HASH_A);
    expect(book.blocking()).toEqual([expect.objectContaining({ opId: 2, hash: HASH_A, dismissed: false })]);
  });

  test("a copy admitted after the transaction's receipt was verified is settled at once: never open beside its landing", () => {
    const { book } = world();
    sent(book, 1, HASH_A);
    expect(book.settle(HASH_A, 'landed')).toHaveLength(1);
    const { record, kept } = book.admit({ opId: 2, admission: 99, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    expect(kept).toBe(true);
    expect(record).toMatchObject({ state: 'landed', sent: true });
    expect(book.open()).toEqual([]);
    expect(book.due()).toEqual([]);
    expect(book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'landed' })]);
    // A reverted one likewise.
    sent(book, 3, HASH_B);
    book.settle(HASH_B, 'reverted');
    expect(book.admit({ opId: 4, admission: 100, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_B }).record).toMatchObject({ state: 'reverted' });
  });

  // Codex round 26: the times of a transaction whose proof is reused, a
  // mixed pair from an earlier build, and records a shown result keeps.
  test("a copy admitted hours after the transaction's receipt keeps the transaction's own times, and stays settled after its own give-back and a reload", () => {
    const { book, clock, store } = world();
    sent(book, 1, HASH_A);
    const startedAt = clock.now;
    clock.now += 60_000;
    book.settle(HASH_A, 'landed');
    const verifiedAt = clock.now;
    clock.now += 3 * 60 * 60_000;
    book.admit({ opId: 2, admission: 50, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    expect(book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A, at: startedAt, settledAt: verifiedAt })]);
    // Its give-back changes nothing settled.
    expect(book.giveBack(2, 50, HASH_A)).toBe(false);
    expect(book.landed().at(-1)).toMatchObject({ settledAt: verifiedAt });
    // Read back on the next start: the same times, no later landing.
    const again = createPaymentBook({ kind: 'deposit', store, runId: 'run-2', now: () => clock.now, log: { warn: jest.fn() } });
    expect(again.settledList()).toEqual([expect.objectContaining({ hash: HASH_A, at: startedAt, settledAt: verifiedAt })]);
  });

  test("an earlier build's open copy beside its settled one is settled on load", () => {
    const at = 1_800_000_000_000 - 60_000;
    const store = createMemoryPendingStore([
      // Admitted after the transaction was verified (round 27): dated by the transaction.
      { owner: 'old:1', admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: at + 30_000, hash: HASH_A, state: 'open' },
      { owner: 'old:2', admission: 2, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at, hash: HASH_A, state: 'landed', settledAt: at + 1 },
    ]);
    const { book } = world({ store });
    expect(book.open()).toEqual([]);
    expect(book.due()).toEqual([]);
    expect(book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A, state: 'landed', at, settledAt: at + 1 })]);
    expect(store.load().every((entry) => entry.state === 'landed' && entry.at === at)).toBe(true);
  });

  test('records of an operation whose result still shows are neither pruned (past the cap, past their day) nor dismissed', () => {
    const shown = new Set([1]);
    const at = 1_800_000_000_000 - SETTLED_KEEP_MS - 60_000;
    const store = createMemoryPendingStore(Array.from({ length: MAX_RECORDS }, (_, i) => ({ owner: `old:${i}`, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: '1', at: at + i, hash: null, state: 'open' })));
    const { book, clock } = world({ store, keeps: (opId) => shown.has(opId) });
    sent(book, 1, HASH_A);
    book.settle(HASH_A, 'reverted');
    expect(book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A })]);
    clock.now += SETTLED_KEEP_MS + 60_000;
    book.pruneNow();
    expect(book.settledList()).toEqual([expect.objectContaining({ hash: HASH_A })]);
    expect(book.nextPrune()).toBeNull();
    // An open one past its day can't be dismissed while it shows.
    sent(book, 1, HASH_B);
    clock.now += OPEN_BLOCK_MS + 60_000;
    const note = book.notes().find((record) => record.hash === HASH_B);
    expect(book.dismiss(book.idOf(note))).toBe(false);
    // The result gone: both go their usual way.
    shown.delete(1);
    expect(book.dismiss(book.idOf(note))).toBe(true);
    book.pruneNow();
    expect(book.settledList()).toEqual([]);
  });

  test("a new record the store can't keep isn't kept, so its payment isn't sent; a later change it can't save is kept and saved again", () => {
    let saving = false;
    let saved = [];
    const store = { load: () => saved, save: (entries) => (saving ? ((saved = entries), true) : false) };
    const { book } = world({ store });
    expect(book.admit({ opId: 1, admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A })).toEqual({ record: null, kept: false });
    expect(book.size()).toBe(0);
    // The list is written again without them, and while the store refuses that too it stays to retry.
    expect(book.unsaved()).toBe(true);
    saving = true;
    expect(book.retrySave()).toBe(true);
    expect(saved).toEqual([]);
    expect(book.admit({ opId: 1, admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A })).toMatchObject({ kept: true });
    // Told sent while the store refuses: kept in memory, saved again later.
    saving = false;
    book.markSent(1, 1, HASH_A);
    expect(book.unsaved()).toBe(true);
    expect(saved).toEqual([expect.objectContaining({ state: 'admitted' })]);
    saving = true;
    expect(book.retrySave()).toBe(true);
    expect(saved).toEqual([expect.objectContaining({ state: 'open' })]);
    expect(book.unsaved()).toBe(false);
  });

  test('one cutoff: blocking before it, a note from the very millisecond it is reached; dismissed only then; still looked up', () => {
    const { book, clock } = world();
    sent(book);
    const id = book.idOf(book.blocking()[0]);
    expect(book.dismiss(id)).toBe(false);
    expect(book.nextTransition()).toBe(clock.now + OPEN_BLOCK_MS);
    clock.now += OPEN_BLOCK_MS - 1;
    expect(book.blocking()).toHaveLength(1);
    expect(book.notes()).toEqual([]);
    clock.now += 1;
    // Exactly at the cutoff: a note, and nothing left to wait for.
    expect(book.blocking()).toEqual([]);
    expect(book.notes()).toHaveLength(1);
    expect(book.nextTransition()).toBeNull();
    expect(book.due()).toHaveLength(1);
    expect(book.dismiss(id)).toBe(true);
    expect(book.notes()).toEqual([]);
    expect(book.open()).toHaveLength(1);
    // It may land yet: its receipt still settles it.
    book.settle(HASH_A, 'landed');
    expect(book.landed()).toEqual([expect.objectContaining({ hash: HASH_A })]);
  });

  test('receipt lookups back off from 30 s to 6 h, kept in the record across a restart', () => {
    expect([1, 2, 3, 4, 10, 11, 20].map(lookupDelay)).toEqual([30_000, 60_000, 120_000, 240_000, 15_360_000, 6 * 60 * 60_000, 6 * 60 * 60_000]);
    const store = createMemoryPendingStore();
    const { book, clock } = world({ store });
    sent(book);
    expect(book.due()).toHaveLength(1);
    book.asked(HASH_A);
    book.asked(HASH_A);
    expect(book.due()).toEqual([]);
    expect(book.nextLookup()).toBe(clock.now + 60_000);
    const restored = createPaymentBook({ kind: 'deposit', store, runId: 'run-2', now: () => clock.now });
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
    book.admit({ opId: 1, admission: 7, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
    sent(book, 2, HASH_B);
    const restored = createPaymentBook({ kind: 'deposit', store, runId: 'run-2', now: () => clock.now });
    expect(restored.blocking().map((record) => [record.hash, record.state, record.admission])).toEqual([
      [HASH_A, 'admitted', 7],
      [HASH_B, 'open', expect.any(Number)],
    ]);
    expect(restored.ofOperation(1)).toEqual([]);
    expect(restored.giveBack(1, 7, HASH_A)).toBe(false);
    restored.settle(HASH_A, 'landed');
    restored.settle(HASH_B, 'reverted');
    const third = createPaymentBook({ kind: 'deposit', store, runId: 'run-3', now: () => clock.now });
    expect(third.blocking()).toEqual([]);
    expect(third.landed()).toEqual([expect.objectContaining({ hash: HASH_A })]);
  });

  test("lists written before #1571 load as open payments, and a time ahead of the clock counts from now; an earlier build's 'dispatch' row loads as a plain open record", () => {
    const now = 1_800_000_000_000;
    const store = createMemoryPendingStore([
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, beforePlur: '0', proof: 'none', at: now - 1000, transferHash: HASH_A },
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: now - 2000, landed: true, landedAt: now - 500, transferHash: HASH_B },
      { wallet: WALLET, at: now + 10 * 60_000, swapHash: null },
      { owner: 'old:9', admission: 'dispatch', upTo: true, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: now - 3000, hash: null, state: 'open' },
      { wallet: 'nope', at: now },
      null,
    ]);
    const book = createPaymentBook({ kind: 'deposit', store, runId: 'run-1', now: () => now });
    expect(book.size()).toBe(4);
    expect(book.blocking().map((record) => [record.hash, record.at, record.admission])).toEqual([
      [null, now - 3000, null],
      [HASH_A, now - 1000, null],
      [null, now, null],
    ]);
    expect(book.publicRecord(book.blocking()[0])).not.toHaveProperty('upTo');
    expect(book.landed()).toEqual([expect.objectContaining({ hash: HASH_B, settledAt: now - 500 })]);
    // What couldn't be read is gone from the store at once.
    expect(store.load()).toHaveLength(4);
  });

  test.each([['deposit'], ['swap']])("round 12, finding 4: an earlier build's quoted %s row loads with its amount unknown, saved so at once; its hash, time, identity, blocking, receipt and note stay, and a bridge admission keeps its amount", (kind) => {
    const now = 1_800_000_000_000;
    const amounts = { amountPlur: TENTH, amountWei: '432000000000000000' };
    const store = createMemoryPendingStore([
      // Kept before its write left, with a ceiling for an amount.
      { owner: 'old:1', admission: 'dispatch', upTo: true, wallet: WALLET, chequebook: CHEQUEBOOK, ...amounts, at: now - 3000, hash: HASH_A, state: 'open' },
      // Kept before its write left, without the flag.
      { owner: 'old:2', admission: 'dispatch', wallet: WALLET, chequebook: CHEQUEBOOK, ...amounts, at: now - 2000, hash: null, state: 'open' },
      // The bridge's own admission: its amount is the transfer's.
      { owner: 'old:3', admission: 4, wallet: WALLET, chequebook: CHEQUEBOOK, ...amounts, at: now - 1000, hash: HASH_B, state: 'open' },
    ]);
    const clock = { now };
    const book = createPaymentBook({ kind, store, runId: 'run-1', now: () => clock.now });
    const shown = () => book.blocking().map((record) => book.publicRecord(record));
    const expected = [
      // Kept from before, with no word that it was sent: "started" (round 22).
      { id: `${kind}|old:1|${HASH_A}`, kind, amountPlur: null, amountWei: null, at: now - 3000, hash: HASH_A, sent: false, kept: false, wallet: WALLET, chequebook: kind === 'swap' ? null : CHEQUEBOOK },
      { id: `${kind}|old:2|at:${now - 2000}`, kind, amountPlur: null, amountWei: null, at: now - 2000, hash: null, sent: false, kept: false, wallet: WALLET, chequebook: kind === 'swap' ? null : CHEQUEBOOK },
      { id: `${kind}|old:3|#4|${HASH_B}`, kind, ...amounts, at: now - 1000, hash: HASH_B, sent: false, kept: false, wallet: WALLET, chequebook: kind === 'swap' ? null : CHEQUEBOOK },
    ];
    expect(shown()).toEqual(expected);
    // Saved so at once: the next start reads the same, quoted figures gone for good.
    expect(store.load().map((entry) => [entry.amountPlur, entry.amountWei])).toEqual([[null, null], [null, null], [TENTH, '432000000000000000']]);
    const reloaded = createPaymentBook({ kind, store, runId: 'run-2', now: () => clock.now });
    expect(reloaded.blocking().map((record) => reloaded.publicRecord(record))).toEqual(expected);
    // Its receipt still settles it, with no amount to say.
    reloaded.settle(HASH_A, 'landed');
    expect(reloaded.landed()).toEqual([expect.objectContaining({ hash: HASH_A, amountPlur: null, amountWei: null })]);
    // The hashless one turns into a note past its day, as before.
    clock.now += OPEN_BLOCK_MS;
    expect(reloaded.notes().map((record) => record.owner)).toEqual(['old:2', 'old:3']);
  });

  test.each([['deposit'], ['swap']])("round 13, finding 6: a %s row a build in between saved without its marker, and an earlier hashless chosen amount, load with the amount unknown; a hashed legacy row and a bridge admission keep theirs", (kind) => {
    const now = 1_800_000_000_000;
    const amounts = { amountPlur: TENTH, amountWei: '432000000000000000' };
    const store = createMemoryPendingStore([
      // Saved by 49df6fdb5 as a dispatch, loaded and saved again by 50df7494b: marker and flag gone, the quote kept.
      { owner: 'old:1', admission: null, wallet: WALLET, chequebook: CHEQUEBOOK, ...amounts, at: now - 4000, hash: null, state: 'open', uncertain: false, settledAt: null, dismissed: false, tries: 2, nextLookupAt: now + 1000 },
      // An earlier build's chosen amount, kept before anything was sent: no admission, no hash.
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: now - 3000, state: 'open' },
      // Genuine legacy rows with their hash (#1568's transferHash): their figure stays.
      { wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: now - 2000, transferHash: HASH_A },
      // The bridge's own admission, hashless (never sent yet): its figure is the transfer's.
      { owner: 'old:3', admission: 9, wallet: WALLET, chequebook: CHEQUEBOOK, ...amounts, at: now - 1000, hash: null, state: 'open' },
    ]);
    const book = createPaymentBook({ kind, store, runId: 'run-1', now: () => now });
    const shown = (b) => b.blocking().map((record) => [record.owner, record.amountPlur, record.hash, record.at]);
    const expected = [
      ['old:1', null, null, now - 4000],
      [`restored:${now - 3000}`, null, null, now - 3000],
      [`restored:${now - 2000}`, TENTH, HASH_A, now - 2000],
      ['old:3', TENTH, null, now - 1000],
    ];
    expect(shown(book)).toEqual(expected);
    // Saved so at once, and read the same on the next start, its lookup schedule kept.
    expect(store.load().map((entry) => entry.amountPlur)).toEqual([null, null, TENTH, TENTH]);
    const reloaded = createPaymentBook({ kind, store, runId: 'run-2', now: () => now });
    expect(shown(reloaded)).toEqual(expected);
    expect(reloaded.blocking()[0]).toMatchObject({ tries: 2, nextLookupAt: now + 1000 });
  });

  test.each([['deposit'], ['swap']])("round 14, finding 9: a %s ceiling a build in between saved with its hash and without its markers loads with its amounts unknown, through a save, a reload and a verified receipt; this build's own known amounts keep", (kind) => {
    const now = 1_800_000_000_000;
    const store = createMemoryPendingStore([
      // 49df6fdb5's dispatch with the hash taken from an error, saved again by 50df7494b (or this PR's round 12-13 builds).
      { owner: 'old:1', admission: null, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, amountWei: '432000000000000000', at: now - 2000, hash: HASH_A, state: 'open', uncertain: true, tries: 3, nextLookupAt: now + 5000 },
      // A bridge admission: its figures are the transfer's.
      { owner: 'old:2', admission: 7, wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, amountWei: '432000000000000000', at: now - 1000, hash: HASH_B, state: 'open' },
    ]);
    const book = createPaymentBook({ kind, store, runId: 'run-1', now: () => now });
    const shown = (b) => b.blocking().map((record) => [record.owner, record.amountPlur, record.amountWei, record.hash, record.uncertain, record.tries, record.nextLookupAt]);
    const expected = [
      ['old:1', null, null, HASH_A, true, 3, now + 5000],
      ['old:2', TENTH, '432000000000000000', HASH_B, false, 0, null],
    ];
    expect(shown(book)).toEqual(expected);
    // Saved so, and this build's save says which amounts are known.
    expect(store.load().map((entry) => [entry.amountPlur, entry.amountKnown])).toEqual([[null, false], [TENTH, true]]);
    const reloaded = createPaymentBook({ kind, store, runId: 'run-2', now: () => now });
    expect(shown(reloaded)).toEqual(expected);
    // Its verified receipt lands it, with no amount to say.
    reloaded.settle(HASH_A, 'landed');
    expect(reloaded.landed()).toEqual([expect.objectContaining({ hash: HASH_A, amountPlur: null, amountWei: null })]);
    // A genuine pre-#1571 row keeps its amount across this build's saves.
    const legacy = createMemoryPendingStore([{ wallet: WALLET, chequebook: CHEQUEBOOK, amountPlur: TENTH, at: now - 500, transferHash: HASH_A }]);
    // A new payment makes this build save the whole list, the legacy row in its own shape.
    sent(createPaymentBook({ kind, store: legacy, runId: 'run-1', now: () => now }), 1, HASH_B);
    expect(legacy.load()[0]).toMatchObject({ admission: null, hash: HASH_A, amountPlur: TENTH, amountKnown: true });
    expect(createPaymentBook({ kind, store: legacy, runId: 'run-4', now: () => now }).blocking().find((record) => record.hash === HASH_A).amountPlur).toBe(TENTH);
  });

  test('settled records go a day after they settled, also from the store on the next start; open ones stay, past MAX_RECORDS too; dismissed notes go before them', () => {
    const { book, clock, store } = world();
    sent(book, 1, HASH_A);
    book.settle(HASH_A, 'landed');
    expect(book.nextPrune()).toBe(clock.now + SETTLED_KEEP_MS);
    clock.now += SETTLED_KEEP_MS;
    expect(createPaymentBook({ kind: 'deposit', store, runId: 'run-2', now: () => clock.now }).size()).toBe(0);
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
    book.admit({ opId: 2, admission: 50, wallet: OTHER_WALLET, chequebook: CHEQUEBOOK, hash: HASH_B });
    book.admit({ opId: 3, admission: 51, wallet: WALLET, chequebook: null, hash: `0x${'9'.repeat(64)}` });
    expect(book.blocking({ wallet: WALLET, chequebook: CHEQUEBOOK })).toHaveLength(2);
    expect(book.blocking({ wallet: WALLET, chequebook: OTHER_BOOK }).map((record) => record.hash)).toEqual([`0x${'9'.repeat(64)}`]);
    expect(book.blocking()).toHaveLength(3);
    const swaps = world({ kind: 'swap' }).book;
    swaps.admit({ opId: 1, admission: 4, wallet: WALLET, hash: HASH_A, amountWei: '432000000000000000' });
    expect(swaps.blocking({ wallet: WALLET, chequebook: OTHER_BOOK })).toHaveLength(1);
    expect(swaps.publicRecord(swaps.open()[0])).toEqual({
      id: `swap|run-1:1|#4|${HASH_A}`,
      kind: 'swap',
      amountPlur: null,
      amountWei: '432000000000000000',
      at: expect.any(Number),
      hash: HASH_A,
      // Admitted only: not yet sent, on the bridge's word.
      sent: false,
      kept: false,
      wallet: WALLET,
      chequebook: null,
    });
    expect(swaps.byId(`swap|run-1:1|#4|${HASH_A}`)).toBe(swaps.open()[0]);
  });

  test('a store that fails to save is logged, and the book goes on', () => {
    const store = {
      load: () => {
        throw new Error('unreadable');
      },
      save: () => false,
    };
    const { book, log } = world({ store });
    expect(book.size()).toBe(0);
    book.save();
    expect(log.warn).toHaveBeenCalledWith('[PaymentBook] could not keep the deposit list');
    const throwing = world({
      store: {
        load: () => [],
        save: () => {
          throw new Error('disk full');
        },
      },
    });
    throwing.book.save();
    expect(throwing.log.warn).toHaveBeenCalledWith('[PaymentBook] could not keep the deposit list: disk full');
  });
});

// Codex round 22 (#1571): the bridge's word that a payment was sent is kept
// apart from the hold, through a save and a load.
test('a payment is "sent" only on a definite send: admitted, uncertain and earlier records are not; it survives a save and a load', () => {
  const { book, store } = world();
  book.admit({ opId: 1, admission: 1, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_A, amountPlur: TENTH });
  const record = () => book.open().find((r) => r.hash === HASH_A);
  expect(book.publicRecord(record()).sent).toBe(false);
  book.markSent(1, 1, HASH_A, { uncertain: true });
  expect(book.isOpen(record())).toBe(true);
  expect(book.publicRecord(record()).sent).toBe(false);
  book.admit({ opId: 2, admission: 2, wallet: WALLET, chequebook: CHEQUEBOOK, hash: HASH_B, amountPlur: TENTH });
  book.markSent(2, 2, HASH_B);
  const sentRecord = book.open().find((r) => r.hash === HASH_B);
  expect(book.publicRecord(sentRecord).sent).toBe(true);
  const reloaded = createPaymentBook({ kind: 'deposit', store, runId: 'run-2', now: () => 1_800_000_000_000 });
  const byHash = (hash) => reloaded.publicRecord(reloaded.open().find((r) => r.hash === hash));
  expect(byHash(HASH_A).sent).toBe(false);
  expect(byHash(HASH_B).sent).toBe(true);
});

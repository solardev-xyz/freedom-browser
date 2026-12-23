'use strict';

/**
 * Payments of the Swarm node's wallet that may still land: top-ups of its
 * chequebook deposit, and swaps of xDAI for xBZZ (#1571). One book per kind,
 * kept with the profile (publish-setup-service.js gives each its store).
 *
 * The rule, and nothing else:
 *   - A payment is settled only by proof: a verified receipt for its hash
 *     (status 0x1: landed; 0x0: reverted, nothing paid), or evidence that it
 *     never went out (the chain bridge handing it back unsent, or a refusal
 *     before anything was sent), which removes it.
 *   - A balance never settles, attributes or clears a payment.
 *   - An open payment (let out, and not settled) blocks another one of its
 *     kind until OPEN_BLOCK_MS after it was sent, unless the user says they
 *     checked it; from then on it is a note the user can dismiss.
 *   - Its receipt is looked up until it settles, with a backoff kept in the
 *     record, so a restart keeps it. A record with no hash (one kept by an
 *     earlier build) can't get one: it stays open for OPEN_BLOCK_MS, then
 *     becomes a note.
 *   - Settled records go SETTLED_KEEP_MS after they settled; an open one is
 *     never pruned. Past MAX_RECORDS only settled, then dismissed records go.
 *
 * Each admission is a record of its own (`admission`, the bridge's number
 * for it): two admissions of one transaction by one operation need a
 * give-back each. Only the node Freedom runs pays, through its chain bridge,
 * so every record comes from the bridge (#1571). A transaction is one
 * payment however many admissions it has (one operation's, or two
 * purchases' that sent the same signed transaction): its copies are grouped
 * by hash, every list names it once, by its latest admission (whose time
 * decides how long it holds another back), a send of it is a send of every
 * copy, and a receipt already held for it settles a new copy at once.
 *
 * Saving a new record is a condition of sending it: `admit` says whether it
 * was kept, and drops it when it wasn't. A later change that can't be saved
 * stays in memory and is saved again (`retrySave`).
 */

const OPEN_BLOCK_MS = 24 * 60 * 60_000;
const SETTLED_KEEP_MS = 24 * 60 * 60_000;
const MAX_RECORDS = 64;
// Receipt lookups: the first at once, then 30 s, 1 min, 2 min, … up to 6 h.
const LOOKUP_FIRST_MS = 30_000;
const LOOKUP_MAX_MS = 6 * 60 * 60_000;
// A time this far ahead of the clock (a clock set back, a bad entry) counts
// from now.
const CLOCK_SLACK_MS = 60_000;
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AMOUNT = /^\d{1,40}$/;
const STATES = new Set(['admitted', 'open', 'landed', 'reverted']);

/** Pending payments kept only for this process (tests, and the default). */
function createMemoryPendingStore(initial = []) {
  let entries = initial;
  return {
    load: () => entries,
    save(next) {
      entries = next;
      return true;
    },
  };
}

function lookupDelay(tries) {
  return Math.min(LOOKUP_FIRST_MS * 2 ** Math.max(0, tries - 1), LOOKUP_MAX_MS);
}

const amountOf = (value) => (value === null || value === undefined ? null : AMOUNT.test(String(value)) ? String(value) : null);
// The bridge's number for an admission. A record kept by an earlier build
// with another marker loads with none, and is settled the same way.
const admissionOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
// What a kept record's amount can be trusted for. Only some records name
// what was sent: a bridge admission (a numeric `admission`), a list written
// before #1571 (no `admission` field, its transaction named `transferHash`
// or `swapHash`), and one this build saved with `amountKnown` (from either).
// Anything else lost its provenance: an earlier build kept a record before
// the write left (`admission: 'dispatch'`) or with only a ceiling (`upTo`),
// and a build in between saved those markers away (`admission: null`, no
// flag, a hash it may have taken from an error, and the quote or cap). Its
// amounts are unknown; its hash, owner, time, blocking and lookup schedule
// stay.
const legacyHashed = (entry) =>
  !Object.hasOwn(entry, 'admission') &&
  [entry.transferHash, entry.swapHash].some((value) => typeof value === 'string' && HASH.test(value));
const amountTrusted = (entry) =>
  entry.upTo !== true && (admissionOf(entry.admission) !== null || entry.amountKnown === true || legacyHashed(entry));
const quotedOnly = (entry) => !amountTrusted(entry);

/**
 * @param {object} options
 * @param {'deposit'|'swap'} options.kind
 * @param {{ load(): unknown[], save(entries: object[]): boolean }} options.store
 * @param {string} options.runId  this run of the service: with an operation
 *   id it names the attempt that owns a record, so a record restored from
 *   another run is never taken for an attempt of this one.
 * @param {(opId: unknown) => boolean} [options.keeps]  whether an operation
 *   still shows its result (on screen or as a kept outcome): its records
 *   are neither pruned nor dismissed meanwhile, so the list its result
 *   points to still has them (#1571).
 */
function createPaymentBook({ kind, store = createMemoryPendingStore(), runId, now = () => Date.now(), log = console, keeps = () => false }) {
  const ownerOf = (opId) => `${runId}:${opId}`;
  const records = new Map();
  // A change kept in memory that the store refused: saved again later.
  let dirty = false;

  function idOf(record) {
    const admission = record.admission === null ? '' : `#${record.admission}|`;
    return `${kind}|${record.owner}|${admission}${record.hash ?? `at:${record.at}`}`;
  }

  function fromStored(entry) {
    if (!entry || typeof entry !== 'object' || !ADDRESS.test(entry.wallet ?? '') || !Number.isFinite(entry.at)) return null;
    const hash = typeof entry.hash === 'string' && HASH.test(entry.hash) ? entry.hash.toLowerCase() : null;
    // Lists written before #1571 name the hash `transferHash` or `swapHash`.
    const legacyHash = [entry.transferHash, entry.swapHash].find((value) => typeof value === 'string' && HASH.test(value));
    const record = {
      owner: typeof entry.owner === 'string' && entry.owner.length <= 128 ? entry.owner : `restored:${entry.at}`,
      opId: null,
      admission: admissionOf(entry.admission),
      wallet: entry.wallet.toLowerCase(),
      chequebook: typeof entry.chequebook === 'string' && ADDRESS.test(entry.chequebook) ? entry.chequebook.toLowerCase() : null,
      amountPlur: quotedOnly(entry) ? null : amountOf(entry.amountPlur),
      amountWei: quotedOnly(entry) ? null : amountOf(entry.amountWei),
      amountKnown: amountTrusted(entry),
      at: entry.at,
      hash: hash ?? (legacyHash ? legacyHash.toLowerCase() : null),
      state: STATES.has(entry.state) ? entry.state : entry.landed === true ? 'landed' : 'open',
      // The bridge's word that it sent it, kept apart from the hold (an
      // uncertain broadcast is held too): older records have none.
      sent: entry.sent === true,
      uncertain: entry.uncertain === true,
      settledAt: Number.isFinite(entry.settledAt) ? entry.settledAt : Number.isFinite(entry.landedAt) ? entry.landedAt : null,
      dismissed: entry.dismissed === true,
      tries: Number.isSafeInteger(entry.tries) && entry.tries >= 0 ? entry.tries : 0,
      nextLookupAt: Number.isFinite(entry.nextLookupAt) ? entry.nextLookupAt : null,
    };
    if (record.at > now() + CLOCK_SLACK_MS) record.at = now();
    if (!isOpen(record) && record.settledAt === null) record.settledAt = now();
    return record;
  }

  function load() {
    let entries;
    try {
      entries = store.load();
    } catch {
      entries = null;
    }
    let dropped = false;
    let migrated = false;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = fromStored(entry);
      if (record) records.set(idOf(record), record);
      else dropped = true;
      // Saved again only if a figure actually went.
      if (record && quotedOnly(entry) && (amountOf(entry.amountPlur) !== null || amountOf(entry.amountWei) !== null)) migrated = true;
    }
    // An earlier build could keep a transaction open beside its settled
    // copy: the receipt it has settles the open one too.
    let reconciled = false;
    for (const record of records.values()) {
      if (!isOpen(record) || !record.hash) continue;
      const proof = [...records.values()].find((other) => other.hash === record.hash && !isOpen(other));
      if (!proof) continue;
      record.state = proof.state;
      // The transaction's own times: a copy admitted after its receipt
      // never dates it after it was verified (Codex round 27).
      record.at = proof.at;
      record.settledAt = proof.settledAt;
      reconciled = true;
    }
    // What is past keeping goes now, not at the next payment, and so does
    // an earlier build's quoted amount.
    if (prune() || dropped || migrated || reconciled) save();
  }

  function toStored(record) {
    return {
      owner: record.owner,
      admission: record.admission,
      wallet: record.wallet,
      chequebook: record.chequebook,
      amountPlur: record.amountPlur,
      amountWei: record.amountWei,
      // Its amounts are what was sent (amountTrusted), for the next load.
      amountKnown: record.admission !== null || record.amountKnown === true,
      at: record.at,
      hash: record.hash,
      state: record.state,
      sent: record.sent === true,
      uncertain: record.uncertain,
      settledAt: record.settledAt,
      dismissed: record.dismissed,
      tries: record.tries,
      nextLookupAt: record.nextLookupAt,
    };
  }

  /** Writes the list; true if the store kept it. */
  function save() {
    prune();
    let kept;
    try {
      kept = store.save([...records.values()].map(toStored)) !== false;
      if (!kept) log.warn(`[PaymentBook] could not keep the ${kind} list`);
    } catch (err) {
      kept = false;
      log.warn(`[PaymentBook] could not keep the ${kind} list: ${err.message}`);
    }
    dirty = !kept;
    return kept;
  }

  /** Saves again what the store refused earlier; true when nothing is left unsaved. */
  function retrySave() {
    return dirty ? save() : true;
  }

  /** Drops what is past keeping, and saves if anything went. */
  function pruneNow() {
    if (prune()) save();
  }

  function isOpen(record) {
    return record.state === 'admitted' || record.state === 'open';
  }
  const settled = (record) => !isOpen(record);
  // One cutoff for every question: blocking before it, a note from it on.
  const blockEnd = (record) => record.at + OPEN_BLOCK_MS;
  const blockingNow = (record) => now() < blockEnd(record);
  /** Whether `record` is open and still holds another payment back. */
  const holds = (record) => isOpen(record) && blockingNow(record);

  // Settled records go after SETTLED_KEEP_MS; past MAX_RECORDS, settled and
  // then dismissed ones, oldest first. An open record is never pruned. True
  // if any went.
  // A record of an operation whose result still shows (`keeps`).
  const kept = (record) => record.opId !== null && record.owner === ownerOf(record.opId) && keeps(record.opId);

  function prune() {
    const before = records.size;
    for (const [id, record] of records) {
      if (settled(record) && !kept(record) && now() - (record.settledAt ?? record.at) >= SETTLED_KEEP_MS) records.delete(id);
    }
    if (records.size > MAX_RECORDS) {
      const spare = [...records.entries()]
        .filter(([, record]) => (settled(record) || record.dismissed) && !kept(record))
        .sort(([, a], [, b]) => Number(isOpen(a)) - Number(isOpen(b)) || a.at - b.at);
      for (const [id] of spare) {
        if (records.size <= MAX_RECORDS) break;
        records.delete(id);
      }
    }
    return records.size !== before;
  }

  // The record of admission `admission` by operation `opId`, or (an event
  // with no admission number) its latest open one of `hash`.
  function ownRecord(opId, admission, hash) {
    const owner = ownerOf(opId);
    const number = admissionOf(admission);
    const mine = [...records.values()].filter((record) => record.owner === owner);
    if (number !== null) return mine.find((record) => record.admission === number) ?? null;
    const lower = typeof hash === 'string' ? hash.toLowerCase() : null;
    return mine.filter((record) => record.hash === lower && isOpen(record)).sort((a, b) => b.at - a.at)[0] ?? null;
  }

  function newRecord({ opId, admission, wallet, chequebook = null, hash = null, amountPlur = null, amountWei = null }) {
    return {
      owner: ownerOf(opId),
      opId,
      admission,
      wallet: wallet.toLowerCase(),
      chequebook: typeof chequebook === 'string' && ADDRESS.test(chequebook) ? chequebook.toLowerCase() : null,
      amountPlur: amountOf(amountPlur),
      amountWei: amountOf(amountWei),
      at: now(),
      hash: hash ? hash.toLowerCase() : null,
      state: 'admitted',
      sent: false,
      uncertain: false,
      settledAt: null,
      dismissed: false,
      tries: 0,
      nextLookupAt: null,
    };
  }

  // A new record, kept only if the store keeps it for good. One it
  // couldn't keep is dropped, and the list is written again without it (a
  // write that replaced the file but couldn't flush it may have put it
  // there); if that fails too, it is retried with whatever else is unsaved.
  function keepNew(record) {
    const id = idOf(record);
    records.set(id, record);
    if (save()) return { record, kept: true };
    records.delete(id);
    save();
    return { record: null, kept: false };
  }

  /**
   * The bridge let a payment of operation `opId` out (`hash`, its admission
   * number `admission`): open from now. `kept` says whether it was saved; a
   * payment that couldn't be is not sent (node-spend-policy.js).
   */
  function admit({ opId, admission = null, wallet, chequebook = null, hash, amountPlur = null, amountWei = null }) {
    if (!ADDRESS.test(wallet ?? '') || typeof hash !== 'string' || !HASH.test(hash)) return { record: null, kept: false };
    const number = admissionOf(admission);
    const existing = number === null ? null : ownRecord(opId, number, hash);
    if (existing) return { record: existing, kept: true };
    const record = newRecord({ opId, admission: number, wallet, chequebook, hash, amountPlur, amountWei });
    const copies = [...records.values()].filter((other) => other.hash === record.hash);
    // The same transaction again: the verified receipt already held for it
    // settles this copy too, at the transaction's own times (when it
    // started, when its receipt was verified), and a definite send of it is
    // this copy's.
    const proof = copies.find((other) => other.state === 'landed' || other.state === 'reverted');
    if (proof) {
      record.state = proof.state;
      record.at = proof.at;
      record.settledAt = proof.settledAt;
      record.sent = true;
    } else if (copies.some((other) => isOpen(other) && other.sent)) {
      record.sent = true;
    }
    return keepNew(record);
  }

  /** The bridge said it sent (`uncertain`: only that its outcome is unknown). */
  function markSent(opId, admission, hash, { uncertain = false } = {}) {
    const record = ownRecord(opId, admission, hash);
    if (!record || !isOpen(record)) return;
    record.state = 'open';
    // Sent only on a definite send: an uncertain broadcast may still come
    // back unsent. A definite send of the transaction is one of every open
    // copy of it.
    if (uncertain) record.uncertain = true;
    else for (const copy of records.values()) if (copy === record || (record.hash && copy.hash === record.hash && isOpen(copy))) copy.sent = true;
    save();
  }

  /** The bridge handed it back unsent (refused, or never broadcast): it goes. */
  function giveBack(opId, admission, hash) {
    const record = ownRecord(opId, admission, hash);
    if (!record || !isOpen(record)) return false;
    records.delete(idOf(record));
    save();
    return true;
  }

  /**
   * A verified receipt for `hash`: every open record of that transaction
   * (whichever attempts sent it) settles, landed or reverted. Returns them.
   */
  function settle(hash, outcome) {
    const settledNow = [];
    for (const record of records.values()) {
      if (record.hash !== hash.toLowerCase() || !isOpen(record)) continue;
      record.state = outcome === 'landed' ? 'landed' : 'reverted';
      record.settledAt = now();
      settledNow.push(record);
    }
    if (settledNow.length > 0) save();
    return settledNow;
  }

  /** Transactions whose receipt is due, oldest due first, one per hash. */
  function due(limit = Infinity) {
    const byHash = new Map();
    for (const record of records.values()) {
      if (!record.hash || !isOpen(record)) continue;
      if (record.nextLookupAt !== null && record.nextLookupAt > now()) continue;
      const seen = byHash.get(record.hash);
      if (!seen || (record.nextLookupAt ?? 0) < (seen.nextLookupAt ?? 0)) byHash.set(record.hash, record);
    }
    return [...byHash.values()].sort((a, b) => (a.nextLookupAt ?? 0) - (b.nextLookupAt ?? 0) || b.at - a.at).slice(0, limit);
  }

  /** A lookup for `hash` came back without settling it: ask again later. */
  function asked(hash) {
    let changed = false;
    for (const record of records.values()) {
      if (record.hash !== hash.toLowerCase() || !isOpen(record)) continue;
      record.tries += 1;
      record.nextLookupAt = now() + lookupDelay(record.tries);
      changed = true;
    }
    if (changed) save();
  }

  function matches(record, wallet, chequebook) {
    if (wallet && record.wallet !== wallet.toLowerCase()) return false;
    if (kind === 'deposit' && chequebook && record.chequebook && record.chequebook !== chequebook.toLowerCase()) return false;
    return true;
  }

  // One record per transaction, oldest first: its latest admission stands
  // for every copy of the same hash (a record without one stands alone), so
  // a fresh copy of an old transaction holds another back from its own
  // time, and a copy admitted after an earlier one was dismissed shows.
  function oneEach(list) {
    const latest = new Map();
    const alone = [];
    for (const record of list) {
      if (!record.hash) alone.push(record);
      else if (!latest.has(record.hash) || record.at >= latest.get(record.hash).at) latest.set(record.hash, record);
    }
    return [...alone, ...latest.values()].sort((a, b) => a.at - b.at);
  }

  /** Open payments for the wallet (and, for top-ups, chequebook); all with neither known. One per transaction. */
  function open({ wallet = null, chequebook = null } = {}) {
    return oneEach([...records.values()].filter((record) => isOpen(record) && matches(record, wallet, chequebook)));
  }

  /** Settled payments still kept (landed or reverted), one per transaction, oldest first. */
  function settledList({ wallet = null, chequebook = null } = {}) {
    return oneEach([...records.values()].filter((record) => settled(record) && matches(record, wallet, chequebook)));
  }

  /** Open payments still blocking (before their cutoff). */
  function blocking(where = {}) {
    return open(where).filter(blockingNow);
  }

  /** Open payments past their cutoff the user hasn't dismissed. */
  function notes(where = {}) {
    return open(where).filter((record) => !blockingNow(record) && !record.dismissed);
  }

  /** The book's landed payments, newest last. */
  function landed() {
    return [...records.values()].filter((record) => record.state === 'landed').sort((a, b) => a.settledAt - b.settledAt);
  }

  /** The record with this id, or null. */
  function byId(id) {
    return records.get(id) ?? null;
  }

  /** Dismiss a note (an open payment past its cutoff). True if it was one. */
  function dismiss(id) {
    const record = records.get(id);
    // A result that still points to it keeps it listed.
    if (!record || !isOpen(record) || blockingNow(record) || kept(record)) return false;
    record.dismissed = true;
    save();
    return true;
  }

  /** Operation `opId`'s records of this run. */
  function ofOperation(opId) {
    if (opId === null || opId === undefined) return [];
    const owner = ownerOf(opId);
    return [...records.values()].filter((record) => record.owner === owner);
  }

  /** When the next open record stops blocking, or null. */
  function nextTransition() {
    const ends = [...records.values()].filter(isOpen).map(blockEnd).filter((end) => end > now());
    return ends.length ? Math.min(...ends) : null;
  }

  /** When the next receipt lookup is due (now, for one never asked), or null. */
  function nextLookup() {
    const times = [...records.values()].filter((record) => record.hash && isOpen(record)).map((record) => record.nextLookupAt ?? now());
    return times.length ? Math.min(...times) : null;
  }

  /** When the next settled record is past keeping, or null. */
  function nextPrune() {
    const ends = [...records.values()].filter((record) => settled(record) && !kept(record)).map((record) => (record.settledAt ?? record.at) + SETTLED_KEEP_MS);
    return ends.length ? Math.min(...ends) : null;
  }

  /** Every record of transaction `hash` (its copies, one per admission). */
  function copiesOf(hash) {
    const key = typeof hash === 'string' ? hash.toLowerCase() : null;
    return key ? [...records.values()].filter((record) => record.hash === key) : [];
  }

  function publicRecord(record) {
    // `sent`: the bridge said it sent it; before that it was only admitted.
    // `kept`: a result on screen points to it, so it stays listed and can't
    // be dismissed until that result is gone: the screens say so in place
    // of a Dismiss that would do nothing (Codex round 27).
    // `wallet` and `chequebook`: the account it is of, so a screen listing it
    // can say so beside the list another screen reads for the account now.
    return { id: idOf(record), kind, amountPlur: record.amountPlur, amountWei: record.amountWei, at: record.at, hash: record.hash, sent: record.sent === true, kept: kept(record), wallet: record.wallet ?? null, chequebook: kind === 'deposit' ? (record.chequebook ?? null) : null };
  }

  load();

  return {
    ownerOf,
    idOf,
    admit,
    markSent,
    giveBack,
    settle,
    settledList,
    due,
    asked,
    open,
    blocking,
    holds,
    copiesOf,
    notes,
    landed,
    byId,
    dismiss,
    ofOperation,
    nextTransition,
    nextLookup,
    nextPrune,
    publicRecord,
    isOpen,
    save,
    retrySave,
    pruneNow,
    unsaved: () => dirty,
    // For tests: what is kept.
    size: () => records.size,
  };
}

module.exports = {
  createPaymentBook,
  createMemoryPendingStore,
  OPEN_BLOCK_MS,
  SETTLED_KEEP_MS,
  MAX_RECORDS,
  lookupDelay,
};

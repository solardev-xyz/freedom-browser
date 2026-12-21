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
 *   - An open payment (let out, or written to a node whose transactions
 *     Freedom doesn't see, and not settled) blocks another one of its kind
 *     until OPEN_BLOCK_MS after it was sent, unless the user says they
 *     checked it; from then on it is a note the user can dismiss.
 *   - Its receipt is looked up until it settles, with a backoff kept in the
 *     record, so a restart keeps it. A payment with no hash can't get one:
 *     it stays open for OPEN_BLOCK_MS, then becomes a note.
 *   - Settled records go SETTLED_KEEP_MS after they settled; an open one is
 *     never pruned. Past MAX_RECORDS only settled, then dismissed records go.
 *
 * Each admission is a record of its own (`admission`, the bridge's number
 * for it): two admissions of one transaction by one operation need a
 * give-back each. A write to an external node gets one record at dispatch
 * (`admission: 'dispatch'`), before anything is sent.
 *
 * Saving a new record is a condition of sending it: `admit` and `dispatch`
 * say whether it was kept, and drop it when it wasn't. A later change that
 * can't be saved stays in memory and is saved again (`retrySave`).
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
const DISPATCH = 'dispatch';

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
const admissionOf = (value) =>
  value === DISPATCH || (Number.isSafeInteger(value) && value > 0) ? value : null;

/**
 * @param {object} options
 * @param {'deposit'|'swap'} options.kind
 * @param {{ load(): unknown[], save(entries: object[]): boolean }} options.store
 * @param {string} options.runId  this run of the service: with an operation
 *   id it names the attempt that owns a record, so a record restored from
 *   another run is never taken for an attempt of this one.
 */
function createPaymentBook({ kind, store = createMemoryPendingStore(), runId, now = () => Date.now(), log = console }) {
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
      amountPlur: amountOf(entry.amountPlur),
      amountWei: amountOf(entry.amountWei),
      // The amount is the most it could be (an external node's write), not what went.
      upTo: entry.upTo === true,
      at: entry.at,
      hash: hash ?? (legacyHash ? legacyHash.toLowerCase() : null),
      state: STATES.has(entry.state) ? entry.state : entry.landed === true ? 'landed' : 'open',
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
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = fromStored(entry);
      if (record) records.set(idOf(record), record);
      else dropped = true;
    }
    // What is past keeping goes now, not at the next payment.
    if (prune() || dropped) save();
  }

  function toStored(record) {
    return {
      owner: record.owner,
      admission: record.admission,
      wallet: record.wallet,
      chequebook: record.chequebook,
      amountPlur: record.amountPlur,
      amountWei: record.amountWei,
      upTo: record.upTo,
      at: record.at,
      hash: record.hash,
      state: record.state,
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

  // Settled records go after SETTLED_KEEP_MS; past MAX_RECORDS, settled and
  // then dismissed ones, oldest first. An open record is never pruned. True
  // if any went.
  function prune() {
    const before = records.size;
    for (const [id, record] of records) {
      if (settled(record) && now() - (record.settledAt ?? record.at) >= SETTLED_KEEP_MS) records.delete(id);
    }
    if (records.size > MAX_RECORDS) {
      const spare = [...records.entries()]
        .filter(([, record]) => settled(record) || record.dismissed)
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

  function newRecord({ opId, admission, wallet, chequebook = null, hash = null, amountPlur = null, amountWei = null, upTo = false }) {
    return {
      owner: ownerOf(opId),
      opId,
      admission,
      wallet: wallet.toLowerCase(),
      chequebook: typeof chequebook === 'string' && ADDRESS.test(chequebook) ? chequebook.toLowerCase() : null,
      amountPlur: amountOf(amountPlur),
      amountWei: amountOf(amountWei),
      upTo,
      at: now(),
      hash: hash ? hash.toLowerCase() : null,
      state: 'admitted',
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
    return keepNew(newRecord({ opId, admission: number, wallet, chequebook, hash, amountPlur, amountWei }));
  }

  /** The bridge said it sent (`uncertain`: only that its outcome is unknown). */
  function markSent(opId, admission, hash, { uncertain = false } = {}) {
    const record = ownRecord(opId, admission, hash);
    if (!record || !isOpen(record)) return;
    record.state = 'open';
    if (uncertain) record.uncertain = true;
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
   * A write of operation `opId` to a node whose transactions the bridge
   * doesn't see (an external node) may send this payment: recorded before
   * the write goes. `kept` false: it couldn't be saved, so the write isn't
   * sent. One per operation.
   */
  function dispatch({ opId, wallet, chequebook = null, amountPlur = null, amountWei = null }) {
    const staged = stageDispatch({ opId, wallet, chequebook, amountPlur, amountWei });
    if (!staged) return { record: null, kept: false };
    if (!staged.fresh) return { record: staged.record, kept: true };
    if (save()) return { record: staged.record, kept: true };
    unstage(staged.record);
    save();
    return { record: null, kept: false };
  }

  /**
   * A dispatch record added in memory only, for a write that saves it
   * together with another book's (publish-setup-service.js saves both lists
   * in one settings update): `{ record, fresh }`, or null. `unstage` takes
   * a fresh one back when that write fails. Its amount is the most the
   * write could pay (`upTo`).
   */
  function stageDispatch({ opId, wallet, chequebook = null, amountPlur = null, amountWei = null }) {
    if (!ADDRESS.test(wallet ?? '')) return null;
    const existing = ownRecord(opId, DISPATCH);
    if (existing && isOpen(existing)) return { record: existing, fresh: false };
    const record = newRecord({ opId, admission: DISPATCH, wallet, chequebook, amountPlur, amountWei, upTo: true });
    records.set(idOf(record), record);
    return { record, fresh: true };
  }

  function unstage(record) {
    records.delete(idOf(record));
  }

  /** The list as the store keeps it (pruned first). */
  function entries() {
    prune();
    return [...records.values()].map(toStored);
  }

  /** A write of `entries()` made elsewhere: whether the store kept it. */
  function saved(kept) {
    dirty = !kept;
    return kept;
  }

  /** Evidence that the write never sent it: its dispatch record goes. */
  function retireDispatch(opId) {
    const record = ownRecord(opId, DISPATCH);
    if (!record || record.state !== 'admitted') return false;
    records.delete(idOf(record));
    save();
    return true;
  }

  /**
   * The write may have sent it (an answer that doesn't prove otherwise, a
   * success with no receipt): open, with its transaction's hash when the
   * node named it in full, which its receipt can then settle.
   */
  function dispatchSent(opId, { hash = null } = {}) {
    const record = ownRecord(opId, DISPATCH);
    if (!record || !isOpen(record)) return null;
    const id = idOf(record);
    record.state = 'open';
    record.uncertain = true;
    if (!record.hash && typeof hash === 'string' && HASH.test(hash)) {
      records.delete(id);
      record.hash = hash.toLowerCase();
      records.set(idOf(record), record);
    }
    save();
    return record;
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

  /** Open payments for the wallet (and, for top-ups, chequebook); all with neither known. */
  function open({ wallet = null, chequebook = null } = {}) {
    return [...records.values()].filter((record) => isOpen(record) && matches(record, wallet, chequebook)).sort((a, b) => a.at - b.at);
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
    if (!record || !isOpen(record) || blockingNow(record)) return false;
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
    const ends = [...records.values()].filter(settled).map((record) => (record.settledAt ?? record.at) + SETTLED_KEEP_MS);
    return ends.length ? Math.min(...ends) : null;
  }

  function publicRecord(record) {
    return { id: idOf(record), kind, amountPlur: record.amountPlur, amountWei: record.amountWei, upTo: record.upTo, at: record.at, hash: record.hash };
  }

  load();

  return {
    ownerOf,
    idOf,
    admit,
    markSent,
    giveBack,
    dispatch,
    stageDispatch,
    unstage,
    entries,
    saved,
    retireDispatch,
    dispatchSent,
    settle,
    due,
    asked,
    open,
    blocking,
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

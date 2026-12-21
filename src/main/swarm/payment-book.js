'use strict';

/**
 * Payments of the Swarm node's wallet that may still land: top-ups of its
 * chequebook deposit, and swaps of xDAI for xBZZ (#1571). One book per kind,
 * kept with the profile (publish-setup-service.js gives each its store).
 *
 * The rule, and nothing else:
 *   - A payment is settled only by proof: a verified receipt for its hash
 *     (status 0x1: landed; 0x0: reverted, nothing paid), or the chain bridge
 *     handing it back unsent (refused, or never broadcast), which removes it.
 *   - A balance never settles, attributes or clears a payment. Balances are
 *     for display; after a landing, only a read taken since counts for
 *     advice (`landed().fresh`, a freshness rule).
 *   - An open payment (let out, and not settled) blocks another one of its
 *     kind for OPEN_BLOCK_MS unless the user says they checked
 *     (`acknowledged`); after that it is a note the user can dismiss.
 *   - Its receipt is looked up until it settles, with a backoff kept in the
 *     record, so a restart keeps it. A payment with no hash (an external
 *     node's lost answer) can't get one: it stays open for OPEN_BLOCK_MS,
 *     then becomes a note.
 *   - Settled records go SETTLED_KEEP_MS after they settled; an open one is
 *     never pruned. Past MAX_RECORDS only settled, then dismissed records go.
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

/**
 * @param {object} options
 * @param {'deposit'|'swap'} options.kind
 * @param {{ load(): unknown[], save(entries: object[]): boolean }} options.store
 * @param {string} options.runId  this run of the service: with an operation
 *   id it names the attempt that owns a record, so a record restored from
 *   another run is never taken for an attempt of this one.
 */
function createPaymentBook({
  kind,
  store = createMemoryPendingStore(),
  runId,
  now = () => Date.now(),
  log = console,
}) {
  const ownerOf = (opId) => `${runId}:${opId}`;
  const records = new Map();
  load();

  function idOf(record) {
    return `${kind}|${record.owner}|${record.hash ?? `at:${record.at}`}`;
  }

  function fromStored(entry) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !ADDRESS.test(entry.wallet ?? '') ||
      !Number.isFinite(entry.at)
    )
      return null;
    const hash =
      typeof entry.hash === 'string' && HASH.test(entry.hash) ? entry.hash.toLowerCase() : null;
    // Lists written before #1571 name the hash `transferHash` or `swapHash`.
    const legacyHash = [entry.transferHash, entry.swapHash].find(
      (value) => typeof value === 'string' && HASH.test(value)
    );
    const record = {
      owner:
        typeof entry.owner === 'string' && entry.owner.length <= 128
          ? entry.owner
          : `restored:${entry.at}`,
      opId: null,
      wallet: entry.wallet.toLowerCase(),
      chequebook:
        typeof entry.chequebook === 'string' && ADDRESS.test(entry.chequebook)
          ? entry.chequebook.toLowerCase()
          : null,
      amountPlur:
        typeof entry.amountPlur === 'string' && /^\d{1,40}$/.test(entry.amountPlur)
          ? entry.amountPlur
          : null,
      at: entry.at,
      hash: hash ?? (legacyHash ? legacyHash.toLowerCase() : null),
      state: STATES.has(entry.state) ? entry.state : entry.landed === true ? 'landed' : 'open',
      uncertain: entry.uncertain === true,
      settledAt: Number.isFinite(entry.settledAt)
        ? entry.settledAt
        : Number.isFinite(entry.landedAt)
          ? entry.landedAt
          : null,
      dismissed: entry.dismissed === true,
      tries: Number.isSafeInteger(entry.tries) && entry.tries >= 0 ? entry.tries : 0,
      nextLookupAt: Number.isFinite(entry.nextLookupAt) ? entry.nextLookupAt : null,
      // Every account read of this run comes after a landing restored here.
      landedSeq: 0,
    };
    if (record.at > now() + CLOCK_SLACK_MS) record.at = now();
    if (record.state !== 'open' && record.state !== 'admitted' && record.settledAt === null)
      record.settledAt = now();
    return record;
  }

  function load() {
    let entries;
    try {
      entries = store.load();
    } catch {
      entries = null;
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = fromStored(entry);
      if (record) records.set(idOf(record), record);
    }
  }

  function save() {
    prune();
    const entries = [...records.values()].map((record) => ({
      owner: record.owner,
      wallet: record.wallet,
      chequebook: record.chequebook,
      amountPlur: record.amountPlur,
      at: record.at,
      hash: record.hash,
      state: record.state,
      uncertain: record.uncertain,
      settledAt: record.settledAt,
      dismissed: record.dismissed,
      tries: record.tries,
      nextLookupAt: record.nextLookupAt,
    }));
    try {
      if (store.save(entries) === false) log.warn(`[PaymentBook] could not keep the ${kind} list`);
    } catch (err) {
      log.warn(`[PaymentBook] could not keep the ${kind} list: ${err.message}`);
    }
  }

  const isOpen = (record) => record.state === 'admitted' || record.state === 'open';
  const settled = (record) => !isOpen(record);

  // Settled records go after SETTLED_KEEP_MS; past MAX_RECORDS, settled and
  // then dismissed ones, oldest first. An open record is never pruned.
  function prune() {
    for (const [id, record] of records) {
      if (settled(record) && now() - (record.settledAt ?? record.at) > SETTLED_KEEP_MS)
        records.delete(id);
    }
    if (records.size <= MAX_RECORDS) return;
    const spare = [...records.entries()]
      .filter(([, record]) => settled(record) || record.dismissed)
      .sort(([, a], [, b]) => Number(isOpen(a)) - Number(isOpen(b)) || a.at - b.at);
    for (const [id] of spare) {
      if (records.size <= MAX_RECORDS) break;
      records.delete(id);
    }
  }

  function ownRecord(opId, hash) {
    const owner = ownerOf(opId);
    return (
      [...records.values()].find(
        (record) => record.owner === owner && record.hash === (hash ? hash.toLowerCase() : null)
      ) ?? null
    );
  }

  /** The bridge let a payment of operation `opId` out (`hash`): open from now. */
  function admit({ opId, wallet, chequebook = null, hash, amountPlur = null }) {
    if (!ADDRESS.test(wallet ?? '') || typeof hash !== 'string' || !HASH.test(hash)) return null;
    const existing = ownRecord(opId, hash);
    if (existing) return existing;
    const record = {
      owner: ownerOf(opId),
      opId,
      wallet: wallet.toLowerCase(),
      chequebook:
        typeof chequebook === 'string' && ADDRESS.test(chequebook)
          ? chequebook.toLowerCase()
          : null,
      amountPlur: amountPlur === null || amountPlur === undefined ? null : String(amountPlur),
      at: now(),
      hash: hash.toLowerCase(),
      state: 'admitted',
      uncertain: false,
      settledAt: null,
      dismissed: false,
      tries: 0,
      nextLookupAt: null,
      landedSeq: 0,
    };
    records.set(idOf(record), record);
    save();
    return record;
  }

  /** The bridge said it sent (`uncertain`: only that its outcome is unknown). */
  function markSent(opId, hash, { uncertain = false } = {}) {
    const record = ownRecord(opId, hash);
    if (!record || !isOpen(record)) return;
    record.state = 'open';
    if (uncertain) record.uncertain = true;
    save();
  }

  /** The bridge handed it back unsent (refused, or never broadcast): it goes. */
  function giveBack(opId, hash) {
    const record = ownRecord(opId, hash);
    if (!record || !isOpen(record)) return false;
    records.delete(idOf(record));
    save();
    return true;
  }

  /**
   * Operation `opId` ended with its payment's outcome unknown and no hash the
   * bridge let out (an external node, whose transactions the bridge doesn't
   * see): open, with no receipt to wait for. An operation the bridge let a
   * payment out for already has its record.
   */
  function noteUnknown({ opId, wallet, chequebook = null, amountPlur = null }) {
    if (!ADDRESS.test(wallet ?? '')) return null;
    const owner = ownerOf(opId);
    if ([...records.values()].some((record) => record.owner === owner)) return null;
    const record = {
      owner,
      opId,
      wallet: wallet.toLowerCase(),
      chequebook:
        typeof chequebook === 'string' && ADDRESS.test(chequebook)
          ? chequebook.toLowerCase()
          : null,
      amountPlur: amountPlur === null || amountPlur === undefined ? null : String(amountPlur),
      at: now(),
      hash: null,
      state: 'open',
      uncertain: true,
      settledAt: null,
      dismissed: false,
      tries: 0,
      nextLookupAt: null,
      landedSeq: 0,
    };
    records.set(idOf(record), record);
    save();
    return record;
  }

  /**
   * A verified receipt for `hash`: every open record of that transaction
   * (whichever attempts sent it) settles, landed or reverted. Returns them.
   */
  function settle(hash, outcome, { seq = 0 } = {}) {
    const settledNow = [];
    for (const record of records.values()) {
      if (record.hash !== hash.toLowerCase() || !isOpen(record)) continue;
      record.state = outcome === 'landed' ? 'landed' : 'reverted';
      record.settledAt = now();
      record.landedSeq = seq;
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
      if (!seen || (record.nextLookupAt ?? 0) < (seen.nextLookupAt ?? 0))
        byHash.set(record.hash, record);
    }
    return [...byHash.values()]
      .sort((a, b) => (a.nextLookupAt ?? 0) - (b.nextLookupAt ?? 0) || b.at - a.at)
      .slice(0, limit);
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
    if (
      kind === 'deposit' &&
      chequebook &&
      record.chequebook &&
      record.chequebook !== chequebook.toLowerCase()
    )
      return false;
    return true;
  }

  /** Open payments for the wallet (and, for top-ups, chequebook); all with neither known. */
  function open({ wallet = null, chequebook = null } = {}) {
    return [...records.values()]
      .filter((record) => isOpen(record) && matches(record, wallet, chequebook))
      .sort((a, b) => a.at - b.at);
  }

  /** Open payments still blocking (within OPEN_BLOCK_MS). */
  function blocking(where = {}) {
    return open(where).filter((record) => now() - record.at <= OPEN_BLOCK_MS);
  }

  /** Open payments past OPEN_BLOCK_MS the user hasn't dismissed. */
  function notes(where = {}) {
    return open(where).filter((record) => now() - record.at > OPEN_BLOCK_MS && !record.dismissed);
  }

  /** The newest landed payment, within SETTLED_KEEP_MS, or null. */
  function landed(where = {}) {
    return (
      [...records.values()]
        .filter(
          (record) =>
            record.state === 'landed' &&
            now() - record.settledAt <= SETTLED_KEEP_MS &&
            matches(record, where.wallet ?? null, where.chequebook ?? null)
        )
        .sort((a, b) => a.settledAt - b.settledAt)
        .at(-1) ?? null
    );
  }

  /** Dismiss a note (an open payment past OPEN_BLOCK_MS). True if it was one. */
  function dismiss(id) {
    const record = records.get(id);
    if (!record || !isOpen(record) || now() - record.at <= OPEN_BLOCK_MS) return false;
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
    const ends = [...records.values()]
      .filter(isOpen)
      .map((record) => record.at + OPEN_BLOCK_MS)
      .filter((end) => end > now());
    return ends.length ? Math.min(...ends) : null;
  }

  /** When the next receipt lookup is due (now, for one never asked), or null. */
  function nextLookup() {
    const times = [...records.values()]
      .filter((record) => record.hash && isOpen(record))
      .map((record) => record.nextLookupAt ?? now());
    return times.length ? Math.min(...times) : null;
  }

  function publicRecord(record) {
    return {
      id: idOf(record),
      kind,
      amountPlur: record.amountPlur,
      at: record.at,
      hash: record.hash,
    };
  }

  return {
    ownerOf,
    idOf,
    admit,
    markSent,
    giveBack,
    noteUnknown,
    settle,
    due,
    asked,
    open,
    blocking,
    notes,
    landed,
    dismiss,
    ofOperation,
    nextTransition,
    nextLookup,
    publicRecord,
    isOpen,
    save,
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

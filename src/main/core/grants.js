/**
 * The permission files the identity core writes (freedom-core design 0012,
 * "The files (Q10)"; APB-3, X402-2): `swarm-permissions.json`,
 * `radicle-permissions.json` and `x402-permissions.json`. Main names their
 * stores in the hello's `grant_moved` (core-client.js) and writes none of
 * them: every change goes to the core's write methods (`approval.grant`,
 * `approval.revoke`, `approval.touch`; x402's caps change as the core pays,
 * `x402.authorize` and `x402.settle`), and main reads each store through
 * the core (`approval.grants`). The stores' modules
 * (swarm/swarm-permissions.js, radicle/radicle-permissions.js, x402/caps.js)
 * keep their reads synchronous on the mirror kept here. x402's key is a
 * seller's origin, and its record the list of that origin's caps, each as
 * `getAllPermissions` gives it (`{ origin, chainId, asset, capAmount,
 * spentAmount, createdAt, expiresAt }`).
 *
 * - **The mirror** holds each store as the core last answered for it: the
 *   whole store at each start of the core (its `ready`), and a key again
 *   after each write main makes there, whatever its outcome, and at each
 *   `approval.changed` the core sends for it. Only the core's answers fill
 *   it; nothing here reads the file. Answers are applied in the order they
 *   were asked, so an older one never replaces a newer one.
 * - **No stale grant:** a key the core reports changed (`approval.changed`)
 *   is forgotten at once and reads as no grant until the core's answer for
 *   it lands, so a narrowing never waits behind that read. A revoke or a
 *   connect main writes (a connect replaces a site's rules) hides its key
 *   the same way, from before the write until the answer after it; a
 *   widening keeps the narrower record while the core writes it, then
 *   forgets it until that answer; a last use (`touch`) hides nothing.
 * - **A miss proves nothing:** a change main makes only if the site holds
 *   something reads the key afresh first (`confirm`) and goes on only on
 *   the core's answer, never on the mirror's no grant, which may be a key
 *   just forgotten.
 * - **One mirror per core process:** each exit and each start of the core
 *   makes a new, empty mirror that isn't ready until that process's load.
 *   A page's request waits for it (`whenLoaded`), and is refused if it
 *   fails or the core gives up (`failed`): nothing the previous process
 *   answered is used. Every check before the load answers as for a site
 *   that isn't connected. A key that can't be read is dropped until the
 *   core answers for it again.
 * - **Callers** (design 0012, API): a page's write under `page` with its
 *   PageContext, for its own key; the chrome's narrowing (a revoke, a rule
 *   turned off) as `chrome`; main's own as `shell`, naming the key (a Swarm
 *   manifest's projection, a site's own disconnect relayed without its
 *   page).
 * - **A failed write** keeps the core's outcome (design 0012, "The files"):
 *   a widening not applied rejects (`storage`, `applied: false`), as
 *   Swarm's failed save did; a narrowing stands, not saved (`applied:
 *   true`, a disconnect's owed feed revoke among them), and resolves with a
 *   warning; a failed directory flush (`durable: false`) resolves with a
 *   warning, as main's own saves did. Whatever the outcome, the key is read
 *   again before the write answers, so nothing is retried on a stale
 *   record.
 * - **A change the core refused before Swarm had started, for a store it
 *   can't read, or that Swarm couldn't apply yet** (cored 0.48.0,
 *   freedom-core #701 and #704) rejects in main's words, its code and data
 *   kept, the three read apart (`refusalOf`): SWARM_STARTING for the
 *   admission refusal "The Swarm stores aren't read yet" (`storage`,
 *   `data.store: "swarm_feeds"`, the swarm thread's first load still to
 *   come); STORE_UNREAD for `storage` with `reason: "unread"`, the admission
 *   refusal naming a Swarm store it can't read (`data.store` alone), or a
 *   Swarm op's own unread refusal (swarm-stores.js reads it as `data:
 *   { refusal: "unread" }`); CHANGE_WAITS for `busy` with `reason:
 *   "manifest_journal"` or `"feed_identity"`, or a Swarm op's own wait
 *   (`refusal: "waits"`: a signature pending, the order of the site's changes
 *   uncertain, a journal or a revoke's debt still to be written). A write
 *   that failed (`applied: false`) keeps the core's words. None claims
 *   nothing changed: a Swarm op's typed refusal can come after part of it
 *   was made, which the caller reads back (swarm-permissions.js
 *   `readBackAfterRefusal`), unless the core returns it at an admission
 *   gate, before any replay or change (a `busy` that isn't the store's
 *   failure). No refusal is sent again.
 * - **A narrowing that stands, not saved,** resolves `{ saved: false,
 *   reason }`, the core's reason with it (`feed_revoke_owed`: a disconnect
 *   whose owed feed revoke isn't on disk yet), for the caller to tell.
 */

/** A change the core refused before its swarm thread had read the Swarm stores (freedom-core #701). */
const SWARM_STARTING = 'Swarm is still starting. Try again in a moment.';
// The core's admission refusal while its swarm thread's first load is to
// come (freedom-cored's `STORES_PENDING`), which names the feed store as
// its unread one does.
const STORES_PENDING = "The Swarm stores aren't read yet";
/** A change the core refused because a store it needs can't be read (freedom-core #701). */
const STORE_UNREAD = "Freedom can't read the permission files right now. Try again in a moment.";
/**
 * A change the core refused as one Swarm couldn't apply yet (freedom-core
 * #704, D17): a signature pending for the site's feed access, the order of
 * its changes uncertain, a manifest journal (its own or another site's) or
 * a revoke's debt still to be written.
 */
const CHANGE_WAITS = "Swarm couldn't apply this change yet. Check the site's permissions and try again.";
// The core's reasons a site's change waits (design 0015, D17).
const WAIT_REASONS = new Set(['manifest_journal', 'feed_identity']);
// The Swarm stores the core names when it refuses a user's change at
// admission, before anything is made, while it can't read them (#701).
const UNREAD_STORES = new Set(['swarm_feeds', 'swarm_manifests', 'swarm']);

/**
 * Why the core refused a permission change, where main says so: `starting`
 * (its swarm thread hasn't read the Swarm stores yet), `unread` (a store it
 * can't read) or `waits` (a change Swarm couldn't apply yet), else null. A
 * `storage` that applied (`applied: true`) is a narrowing that stands, and
 * one with `applied: false` a write that failed: neither is any of these.
 */
function refusalOf(err) {
  const data = err?.data && typeof err.data === 'object' ? err.data : {};
  if (data.refusal === 'unread' || data.refusal === 'waits') return data.refusal;
  if (err?.code === 'storage' && data.store === 'swarm_feeds' && err.message === STORES_PENDING) return 'starting';
  if (err?.code === 'storage') {
    if (data.reason === 'unread' && data.applied === undefined) return 'unread';
    const admission = UNREAD_STORES.has(data.store) && data.applied === undefined && data.reason === undefined;
    return admission ? 'unread' : null;
  }
  if (err?.code === 'busy' && WAIT_REASONS.has(data.reason)) return 'waits';
  return null;
}

/**
 * The core's refusal of a permission change in main's words
 * (SWARM_STARTING, STORE_UNREAD, CHANGE_WAITS: `refusalOf`), with its code
 * and data kept and the core's error as its cause, or null for any other
 * error.
 */
function refusedChange(err) {
  const refusal = refusalOf(err);
  if (refusal === null) return null;
  const message = { starting: SWARM_STARTING, unread: STORE_UNREAD, waits: CHANGE_WAITS }[refusal];
  return Object.assign(new Error(message, { cause: err }), { code: err.code, ...(err.data ? { data: err.data } : {}) });
}

// Logged as the stores' own messages were, on the console.
const log = console;

const STORES = Object.freeze(['swarm', 'radicle', 'x402']);
const LABELS = Object.freeze({
  swarm: '[SwarmPermissions]',
  radicle: '[RadiclePermissions]',
  x402: '[x402:permissions]',
});
// The stores whose key holds a list of records (x402: an origin's caps).
const LISTS = new Set(['x402']);

let backendOverride = null;

/** The core's approval methods (vault-backend.js), or a test's. */
function backend() {
  return backendOverride || require('./vault-backend').vaultBackend.approval;
}

/** The core's `x402.update` (vault-backend.js): a cap's narrowing. */
function x402Update(params, caller) {
  return require('./vault-backend').vaultBackend.x402.update(params, caller);
}

function createMirror(store) {
  const label = LABELS[store];
  const listed = LISTS.has(store);
  // The current core process's mirror (a generation): key -> the record as
  // that process holds it, the order of its answers, key -> the latest read
  // asked for it until it lands, and its load: not yet answered
  // (`unready`), `loaded`, or `failed`.
  const generation = (state = 'unready') => ({
    records: new Map(),
    wholeAt: 0,
    keyAt: new Map(),
    reading: new Map(),
    // The keys whose latest read to land failed: dropped until the core
    // answers for them again.
    unread: new Set(),
    state,
  });
  let gen = generation();
  // Every read takes the next number; one is applied only to the generation
  // it was asked in, and only if no read asked after it has been applied
  // for that key (or for the whole store).
  let asked = 0;
  // whenLoaded() calls waiting for a generation's load.
  let waiters = [];
  // key -> the grant and revoke writes in flight for it: the key reads as
  // no grant until the last one ends and the core has answered for it.
  const writing = new Map();
  // key -> every write in flight for it that can change its record (all
  // but a last use): no answer for the key is confirmed while one is out.
  const changing = new Map();
  // What the core last confirmed of each key, whatever the mirror shows
  // meanwhile: present while the latest load or keyed read the mirror
  // applied found a record (absent keys aren't kept). A forget, a write
  // that hides the key, a read that failed or a core restart leaves it as
  // it was. After the first load that succeeds, each change is a
  // transition: `onPresence` listeners hear it, and each arrival (absent to
  // present) is numbered, across keys, for one caller to claim
  // (`claimArrival`). The first load sets it silently.
  const presence = new Set();
  let presenceKnown = false;
  let arrivalCount = 0;
  const arrivals = new Map();
  const presenceListeners = new Set();

  function confirmPresence(key, present) {
    const before = presence.has(key);
    if (present) presence.add(key);
    else presence.delete(key);
    if (!presenceKnown || before === present) return;
    if (present) arrivals.set(key, { seq: ++arrivalCount, claimed: false });
    else arrivals.delete(key);
    for (const listener of presenceListeners) {
      try {
        listener(key, present);
      } catch (err) {
        log.warn(`${label} a presence listener failed:`, err?.message ?? err);
      }
    }
  }

  function settleWaiters(ok) {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve(ok);
  }

  // A core process exited, or one started: an empty mirror, not ready.
  function restart() {
    gen = generation();
  }

  // The core gave up: an empty mirror that stays unready.
  function fail() {
    gen = generation('failed');
    settleWaiters(false);
  }

  async function load() {
    const g = gen;
    const n = ++asked;
    let reply;
    try {
      reply = await backend().grants({ store });
    } catch (err) {
      if (g !== gen) return false;
      log.warn(`${label} could not read the grants from the identity core:`, err.message);
      if (g.state === 'unready') {
        g.state = 'failed';
        settleWaiters(false);
      }
      return false;
    }
    // An answer from a process that has since exited loads nothing.
    if (g !== gen) return false;
    if (n > g.wholeAt) {
      const next = new Map();
      for (const record of Array.isArray(reply?.records) ? reply.records : []) {
        if (!record || typeof record !== 'object' || typeof record.origin !== 'string') continue;
        if (!listed) next.set(record.origin, record);
        else next.set(record.origin, [...(next.get(record.origin) || []), record]);
      }
      // What this load confirms, for every key it answers for: one read or
      // dropped after it asked keeps its newer state, and its presence.
      for (const key of new Set([...presence, ...next.keys()])) {
        if ((g.keyAt.get(key) || 0) < n) confirmPresence(key, next.has(key));
      }
      presenceKnown = true;
      // A key read or dropped after this load asked keeps its newer state.
      for (const [key, at] of g.keyAt) {
        if (at < n) continue;
        if (g.records.has(key)) next.set(key, g.records.get(key));
        else next.delete(key);
      }
      g.records = next;
      g.wholeAt = n;
    }
    g.state = 'loaded';
    settleWaiters(true);
    return true;
  }

  // The key's record read from the core. Never rejects: a read that fails
  // drops the key until the core answers again (fail closed).
  function refresh(key) {
    const g = gen;
    const n = ++asked;
    const apply = (record, ok = true) => {
      if (g !== gen || n < g.wholeAt || n < (g.keyAt.get(key) || 0)) return;
      g.keyAt.set(key, n);
      if (ok) g.unread.delete(key);
      else g.unread.add(key);
      if (record) g.records.set(key, record);
      else g.records.delete(key);
      if (ok) confirmPresence(key, Boolean(record));
    };
    const read = Promise.resolve()
      .then(() => backend().grants({ store, key }))
      .then(
        (reply) => {
          const records = (Array.isArray(reply?.records) ? reply.records : []).filter(
            (record) => record && typeof record === 'object' && record.origin === key
          );
          if (listed) apply(records.length > 0 ? records : null);
          else apply(records[0] || null);
        },
        (err) => {
          log.warn(`${label} could not read a grant from the identity core:`, err.message);
          apply(null, false);
        }
      )
      .finally(() => {
        if (g.reading.get(key) === read) g.reading.delete(key);
      });
    g.reading.set(key, read);
    return read;
  }

  // The key reads as no grant from here until a read asked after this
  // lands: one already in flight can't bring back the record.
  function forget(key) {
    gen.keyAt.set(key, ++asked);
    gen.records.delete(key);
  }

  // Resolves once no read of the key is in flight for the current process.
  async function settled(key) {
    while (gen.reading.has(key)) await gen.reading.get(key);
  }

  /**
   * `approval.changed` for the key: forgotten at once, then read again.
   * A narrowing the core has applied never waits behind the read.
   */
  function changed(key) {
    forget(key);
    return refresh(key);
  }

  /**
   * One write to the core, then its key read back. `mode` is what the key
   * reads as meanwhile:
   * - `hide`, a write that can narrow (a revoke; a connect, which replaces
   *   a site's record and its rules): no grant, from before the write
   *   until the core's answer after it;
   * - `forget`, a widening: the record as it was (never more than the core
   *   now holds) while the core writes, then no grant until its answer;
   * - `keep`, a last use: the record.
   * Resolves the core's reply (`{ saved: false }` for a narrowing that
   * stands unsaved) once the key's reads have landed; rejects with the
   * core's error for a write that took no effect.
   */
  async function write(method, params, caller, key, mode) {
    if (mode === 'hide') count(writing, key, 1);
    if (mode !== 'keep') count(changing, key, 1);
    let reply = null;
    let failure = null;
    try {
      reply = await (typeof method === 'function' ? method(params, caller) : backend()[method](params, caller));
    } catch (err) {
      failure = err;
    } finally {
      // Whatever was read while the write was in flight may predate it.
      if (mode !== 'keep') {
        forget(key);
        count(changing, key, -1);
      }
      if (mode === 'hide') count(writing, key, -1);
    }
    refresh(key);
    await settled(key);
    if (failure) {
      if (failure.code === 'storage' && failure.data?.applied === true) {
        log.warn(
          failure.data.reason === 'feed_revoke_owed'
            ? `${label} Disconnected, but the revoke of its feed access could not be saved: until it is made, a restart could bring that access back`
            : `${label} Changed, but the change could not be saved: it stands until the browser restarts`
        );
        return { saved: false, reason: failure.data.reason ?? null };
      }
      throw refusedChange(failure) ?? failure;
    }
    if (reply?.durable === false) {
      log.warn(`${label} Saved, but the save may not survive a power loss yet (the flush after the rename failed)`);
    }
    return reply;
  }

  // One more or one fewer write in flight for the key in `counts`.
  function count(counts, key, delta) {
    const left = (counts.get(key) || 0) + delta;
    if (left > 0) counts.set(key, left);
    else counts.delete(key);
  }

  const visible = (key) => !writing.has(key);

  /**
   * The key read again (`refresh`), then every read of it in flight landed:
   * `{ ok: true, record }` (`record` a copy, or null for no grant) once the
   * mirror holds the core's answer for the key and no write that can change
   * the record is in flight for it; else `{ ok: false, record: null }`:
   * the read that landed last failed, the core process changed meanwhile,
   * or a write that can change the record is still out. Never rejects.
   */
  async function confirm(key) {
    const g = gen;
    await refresh(key);
    await settled(key);
    if (g !== gen || g.unread.has(key) || changing.has(key)) return { ok: false, record: null };
    const record = g.records.get(key);
    return { ok: true, record: record ? structuredClone(record) : null };
  }

  return {
    /**
     * Whether the core last confirmed a record for the key (`presence`),
     * whatever the mirror shows now: a miss for a key confirmed present
     * (hidden by a write, forgotten by a change event, unread after a read
     * that failed) says nothing of what the core holds.
     */
    confirmedPresent(key) {
      return presence.has(key);
    },
    /**
     * `listener(key, present)` at each transition the core confirms (after
     * the first load): a key's record arrived, or went. Returns the
     * unsubscribe.
     */
    onPresence(listener) {
      presenceListeners.add(listener);
      return () => presenceListeners.delete(listener);
    },
    /** Tests: a fresh world, nothing confirmed of any key (the listeners stay). */
    forgetPresence() {
      presence.clear();
      arrivals.clear();
      presenceKnown = false;
    },
    /** The latest arrival's number, across keys: a caller's mark for `claimArrival`. */
    arrivalMark() {
      return arrivalCount;
    },
    /**
     * Claims the key's latest arrival, once, for the caller that marked
     * before it (`arrivalMark`): its number while the key is still present
     * and no one claimed that arrival yet; else 0.
     */
    claimArrival(key, since) {
      const arrival = arrivals.get(key);
      if (!arrival || arrival.claimed || arrival.seq <= since || !presence.has(key)) return 0;
      arrival.claimed = true;
      return arrival.seq;
    },
    /**
     * Whether arrival `seq` still stands: the key present since, with no
     * removal (and no later arrival) in between.
     */
    arrivalStands(key, seq) {
      return presence.has(key) && arrivals.get(key)?.seq === seq;
    },
    /** The key's record (a copy), or null. */
    get(key) {
      const record = visible(key) ? gen.records.get(key) : null;
      return record ? structuredClone(record) : null;
    },
    /** Every record (copies), most recently used first; x402's caps in the core's order. */
    all() {
      if (listed) {
        return [...gen.records.entries()]
          .filter(([key]) => visible(key))
          .flatMap(([, records]) => structuredClone(records));
      }
      return [...gen.records.values()]
        .filter((record) => visible(record.origin))
        .map((record) => structuredClone(record))
        .sort((a, b) => b.lastUsed - a.lastUsed);
    },
    /**
     * Resolves once the current core process's load has been answered: true
     * once it has loaded, false if it failed or the core gave up. A wait
     * across an exit waits for the next process's load.
     */
    whenLoaded() {
      if (gen.state === 'loaded') return Promise.resolve(true);
      if (gen.state === 'failed') return Promise.resolve(false);
      return new Promise((resolve) => waiters.push(resolve));
    },
    load,
    restart,
    fail,
    changed,
    /**
     * The key read again, its record kept until the core's answer lands: a
     * change main made itself through a method that isn't a grant write
     * (x402's payments), which the core decides again at each payment.
     */
    reread: refresh,
    /**
     * The key read back after a change the core made itself, outside main's
     * grant writes (a Swarm manifest's projection, which the core writes
     * inside its `swarm.manifest` decide: design 0012's amendment for
     * 0015): a read asked now, then every read of the key in flight landed,
     * an `approval.changed` one among them. Resolves true once the mirror
     * holds the core's answer for the key, false when the read that landed
     * last failed (the key reads as no grant) or the core process changed
     * meanwhile. Never rejects.
     */
    async readBack(key) {
      const g = gen;
      await refresh(key);
      await settled(key);
      return g === gen && !g.unread.has(key);
    },
    /**
     * The key read back (as `readBack`) and its record, as one answer:
     * `{ read: true, record }` (`record` null for no grant) once the mirror
     * holds the core's answer for the key and no write for it is in flight;
     * `{ read: false }` otherwise. A write in flight makes the key read as no
     * grant, which says nothing of what the core holds (#1599). Never
     * rejects.
     */
    async readStable(key) {
      const g = gen;
      await refresh(key);
      await settled(key);
      if (g !== gen || g.unread.has(key) || !visible(key)) return { read: false };
      const record = g.records.get(key);
      return { read: true, record: record ? structuredClone(record) : null };
    },
    /**
     * The key's record as the core holds it now, for a change main makes
     * only if the site holds something (swarm-permissions.js
     * `confirmPermission`, under the site's lock): a read asked now, then
     * every read of the key in flight landed, as `readBack`. A miss in the
     * mirror alone proves nothing: an `approval.changed` forgets the key at
     * once and reads it again. Resolves `{ ok: true, record }` (a copy, or
     * null for none) once the mirror holds the core's answer with no write
     * of the key in flight; else `{ ok: false, record: null }`: the read
     * that landed last failed, the core process changed meanwhile, or a
     * write that can change the record is still out. Never rejects.
     */
    confirm,
    /**
     * The key's record read back after the core refused a change of it
     * (swarm-permissions.js `readBackAfterRefusal`), as `confirm` reads it,
     * within `timeoutMs`. The mirror takes the core's answer when it lands;
     * until then, the record reads as it was. A read that comes to nothing
     * (it failed, ran past `timeoutMs`, or the core restarted) leaves the key
     * unread, as a failed read does, which fails closed: no grant until a
     * read asked after this lands, one in flight unable to bring the old
     * record back; but only in the core process it was asked of, so a later
     * process's fresh grant stays. Resolves `{ ok, record }`; never rejects.
     */
    async observe(key, timeoutMs) {
      const g = gen;
      let timer = null;
      try {
        const late = new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        });
        const answer = await Promise.race([confirm(key).catch(() => null), late]);
        if (answer?.ok) return answer;
        if (g === gen) {
          forget(key);
          g.unread.add(key);
        }
        return { ok: false, record: null };
      } finally {
        clearTimeout(timer);
      }
    },
    /**
     * `approval.grant { store, change }`: a page's for its own key, or main's
     * (`shell`, `change.key`).
     */
    grant(change, caller) {
      const key = callerKey(caller, change.key);
      return write('grant', { store, change }, caller, key, change.op === 'connect' ? 'hide' : 'forget');
    },
    /** `approval.revoke { store, key, what }`. */
    revoke(key, what, caller) {
      return write('revoke', { store, key, what }, caller, key, 'hide');
    },
    /**
     * `x402.update`: a cap's narrowing (cored 0.19.0), the chrome's. The
     * key reads as no cap while the core writes, as for a revoke.
     */
    narrow(key, params, caller) {
      return write(x402Update, params, caller, key, 'hide');
    },
    /** `approval.touch { store }`: a page's last use, under `page`. */
    touch(page) {
      return write('touch', { store }, page, page.origin, 'keep');
    },
  };
}

function callerKey(caller, key) {
  if (caller && typeof caller === 'object') return caller.origin;
  return key;
}

const mirrors = new Map(STORES.map((store) => [store, createMirror(store)]));

/** The store's mirror and writes: `swarm`, `radicle` or `x402`. */
function grantStore(store) {
  const mirror = mirrors.get(store);
  if (!mirror) throw new Error(`unknown grant store ${store}`);
  return mirror;
}

function loadAll() {
  return Promise.all([...mirrors.values()].map((mirror) => mirror.load()));
}

let detach = null;

/**
 * Keeps the mirrors with the core `client` (core-process.js, before its
 * start). Each process the client runs gets its own empty mirror, not
 * ready until that process's load: made at its `exit` and again at the
 * next `ready`, which loads every store. A key is forgotten and read again
 * at each `approval.changed`. A client that gives up (`failed`) leaves the
 * mirrors empty and unready, and `whenLoaded` answers false.
 */
function attachGrants(client) {
  detachGrants();
  const each = (fn) => {
    for (const mirror of mirrors.values()) fn(mirror);
  };
  const onReady = () => {
    each((mirror) => mirror.restart());
    loadAll().catch(() => {});
  };
  const onExit = () => each((mirror) => mirror.restart());
  const onEvent = (name, data) => {
    if (name !== 'approval.changed' || typeof data?.key !== 'string' || !mirrors.has(data?.store)) return;
    // x402's caps change at each payment, as the core charges one, and the
    // core decides each payment again: they are read again, not hidden, so
    // a seller's next payment isn't sent to its card while the read is out.
    if (LISTS.has(data.store)) mirrors.get(data.store).reread(data.key);
    else mirrors.get(data.store).changed(data.key);
  };
  const onFailed = () => each((mirror) => mirror.fail());
  client.on('ready', onReady);
  client.on('exit', onExit);
  client.on('event', onEvent);
  client.on('failed', onFailed);
  detach = () => {
    client.removeListener('ready', onReady);
    client.removeListener('exit', onExit);
    client.removeListener('event', onEvent);
    client.removeListener('failed', onFailed);
  };
}

function detachGrants() {
  detach?.();
  detach = null;
}

/**
 * Tests: the core's approval methods (`{ grants, grant, revoke, touch }`,
 * test/helpers/simulated-grant-core.js) in place of the core's, a new empty
 * mirror for each store (as at a core's start), then every store loaded
 * from it. Null goes back to the core, with the mirrors left unready.
 */
async function useBackendForTests(fake) {
  backendOverride = fake;
  for (const mirror of mirrors.values()) {
    mirror.restart();
    mirror.forgetPresence();
  }
  if (fake) await loadAll();
}

/**
 * `approval.radicle_write { key }` (cored 0.16.0, design 0012 "A page's
 * Radicle write"): whether a page's COB write its "always allow writes" rule
 * would answer is covered, judged by the core with its own Radicle grant for
 * the page's own key (connected, outside custody, the signing grant and its
 * rule) and counted in R-6 when it is. Under `page`, for `page.origin`.
 * Changes no grant: the mirror isn't touched.
 *
 * @param {object} page the requester's PageContext
 * @returns {Promise<{covered: boolean, reason?: string}>}
 */
function radicleWrite(page) {
  return backend().radicleWrite({ key: page.origin }, page);
}

module.exports = {
  GRANT_STORES: STORES,
  SWARM_STARTING,
  STORE_UNREAD,
  CHANGE_WAITS,
  refusalOf,
  refusedChange,
  grantStore,
  radicleWrite,
  attachGrants,
  detachGrants,
  _useBackendForTests: useBackendForTests,
};

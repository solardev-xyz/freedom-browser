/**
 * The identity core's grant stores for Swarm and Radicle (freedom-core
 * design 0012, APB-3: both in the hello's `grant_moved`) for unit tests:
 * `approval.grants`, `approval.grant`, `approval.revoke` and
 * `approval.touch`, simulated in memory with the reference's operations (the
 * JS stores before the move, which the core ports with vectors), and
 * `approval.radicle_write` (cored 0.16.0, design 0012 "A page's Radicle
 * write"): a page's rule-answered COB write judged with its Radicle grant
 * (outside custody, connected with the signing grant and its rule) and
 * counted in R-6 when covered, a burst of 5, one more per 30 s and at most
 * 50 in any 24 hours, per key, on `now`, forgotten with each revoke of the
 * key's grant. Its callers as the core takes them:
 * - a page (a PageContext object) changes only its own key;
 * - `shell` (null) grants only in the Swarm store, naming `change.key`;
 * - `'chrome'` only narrows; a last use only from a page.
 * The Swarm store has #1416's storage grant (freedom-core #674, #675): a
 * connect writes `storage: false` among its rules and brings back the key's
 * batch claims (`storage.batches`, the live entry's and the parked ones),
 * without the grant; `{ op: "storage" }` and the `storage` rule are granted
 * under `page` alone; `approval.revoke "storage"` drops the grant and the
 * rule and keeps the claims; a disconnect parks them (`core.claims`, as
 * `swarm-storage-claims.json` holds them).
 *
 * Install it with `useSimulatedGrantCore()`, which loads main's mirrors
 * (src/main/core/grants.js) from it. `core.calls` records each write as
 * `{ method, params, caller }`; `core.failNext(method, error, { skip })`
 * makes the next such write (`'*'`: any write), after `skip` more, fail
 * with the core's error (`storage` with `data.applied`, as the core reports
 * a failed save), applying a narrowing first as the core does.
 * `core.file(store)` is the file's text as the core would write it.
 * `core.holdKeyReads()` holds the answers to the reads of one key (the
 * store as it stood when each was asked) until its `release()`.
 * `core.onUserNarrowing(key, projection)`, when set, hears each Swarm flag
 * a user's caller (the chrome, or a page) revokes on a connected site, even
 * one already off, as the pinned core counts it (fc-approval's
 * `SwarmStore::set_flag`, always a narrowing; a chrome or page change is the
 * user's): a manifest store detaches that projection (D17). Main's own
 * (`shell`) revokes are no user's change.
 *
 * `attachedCoreClient()` is a core client as core-process.js attaches it
 * to the mirrors: `client.changed(store, key)` sends `approval.changed`, as
 * the core does after a change; `exit`, `ready` and `failed` are its own.
 *
 * **A rule's signer** (freedom-cored 0.49.0, freedom-core #753), with
 * `signerOf(key)`: the site's signer as the core reads it, a value naming
 * it (an owner, or any token a suite gives each signer), `null` for a site
 * with no identity that can sign, or `LOCKED_SIGNER` for one with a signer
 * while the vault is locked. A Swarm `feeds` or `signing` flag turned on
 * records it (`feedsSigner`, `signingSigner`): a page's grant always binds
 * it again, and is refused `vault_locked` (`data.reason:
 * "rule_signer_locked"`) while locked; main's own (`shell`, a manifest's
 * projection) keeps a rule already on as it is, its signer or none, and
 * records `null` while locked. A flag turned off drops its signer. The reads
 * carry `feedsSignerMatches` and `signingSignerMatches` for a rule that is
 * on: false for one bound to no owner, locked or not; for a bound one, true
 * only while its signer is the site's now, omitted while locked. Without `signerOf` none of this is simulated: the reference's
 * grants, with no signer.
 */

const { EventEmitter } = require('events');

const STORES = ['swarm', 'radicle'];
// R-6 (design 0012, "The rules"): as the core counts a page's Radicle writes.
const R6 = Object.freeze({ burst: 5, refillMs: 30000, dailyMax: 50, dayMs: 86400000 });

function coreError(code, message, data) {
  return Object.assign(new Error(message), { code, data });
}

// `signerOf`'s answer for a site with a signer while the vault is locked.
const LOCKED_SIGNER = Object.freeze({ locked: true });
// The rules the core binds to a signer, and their fields.
const SIGNER_FIELDS = Object.freeze({ feeds: 'feedsSigner', signing: 'signingSigner' });
const MATCH_FIELDS = Object.freeze({ feeds: 'feedsSignerMatches', signing: 'signingSignerMatches' });

function simulatedGrantCore({ now = () => Date.now(), signerOf = null } = {}) {
  const entries = { swarm: {}, radicle: {} };
  // Disconnected Swarm sites' batch claims: { [key]: { batches } }.
  const claims = {};
  const calls = [];
  const failures = [];
  // The key reads' answers held by holdKeyReads(), or null.
  let held = null;
  // R-6's buckets: key -> { tokens, at, recent }.
  const buckets = new Map();
  function admitWrite(key, time) {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { tokens: R6.burst, at: time, recent: [] };
      buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(R6.burst, bucket.tokens + Math.max(0, time - bucket.at) / R6.refillMs);
    bucket.at = time;
    while (bucket.recent.length && time - bucket.recent[0] >= R6.dayMs) bucket.recent.shift();
    if (bucket.tokens < 1 || bucket.recent.length >= R6.dailyMax) return false;
    bucket.tokens -= 1;
    bucket.recent.push(time);
    return true;
  }

  const callerName = (caller) => (caller === 'chrome' ? 'chrome' : caller ? 'page' : 'shell');

  function storeOf(params) {
    if (!STORES.includes(params?.store)) throw coreError('invalid_argument', 'store: expected swarm or radicle');
    return params.store;
  }

  // A widening applies only if its save works; a narrowing stands either way.
  function applying(method, narrowing, apply) {
    const index = failures.findIndex((failure) => failure.method === method || failure.method === '*');
    const failure = index >= 0 ? failures[index] : null;
    if (!failure) return apply();
    if (failure.skip > 0) {
      failure.skip -= 1;
      return apply();
    }
    failures.splice(index, 1);
    if (narrowing && failure.error.data?.applied === true) apply();
    throw failure.error;
  }

  // A Swarm record as the core reads it: each bound rule that is on with
  // whether its recorded signer is the site's now (`signerOf`).
  function withMatches(record) {
    const out = structuredClone(record);
    if (!signerOf) return out;
    const signer = signerOf(record.origin);
    for (const [flag, field] of Object.entries(SIGNER_FIELDS)) {
      if (out.autoApprove?.[flag] !== true) continue;
      const recorded = out[field];
      // A rule bound to no owner reads false, locked or not; a bound one
      // can't be told while the vault is locked.
      if (recorded === undefined || recorded === null) out[MATCH_FIELDS[flag]] = false;
      else if (signer !== LOCKED_SIGNER) out[MATCH_FIELDS[flag]] = signer !== null && recorded === signer;
    }
    return out;
  }

  // A bound rule turned on: its signer recorded, as the core records it.
  function bindSigner(entry, flag, caller) {
    if (!signerOf || !Object.hasOwn(SIGNER_FIELDS, flag)) return;
    const field = SIGNER_FIELDS[flag];
    const signer = signerOf(entry.origin);
    if (caller) {
      if (signer === LOCKED_SIGNER) {
        throw coreError('vault_locked', 'The vault is locked', { reason: 'rule_signer_locked', rule: flag });
      }
      entry[field] = signer;
      return;
    }
    // Main's own (a manifest's projection): a rule already on keeps its own
    // signer, or its having none.
    if (entry.autoApprove?.[flag] === true) return;
    entry[field] = signer === LOCKED_SIGNER ? null : signer;
  }

  const swarmDefaults = () => ({ publish: false, feeds: false, signing: false, messaging: false, storage: false });
  const hasBatches = (batches) => !!batches && typeof batches === 'object' && Object.keys(batches).length > 0;
  const radicleDefaults = () => ({ node: false, signing: false });

  return {
    calls,
    entries,
    claims,
    failNext(method, error, { skip = 0 } = {}) {
      failures.push({ method, error, skip });
    },
    file(store) {
      return JSON.stringify(entries[store], null, 2);
    },
    holdKeyReads() {
      const answers = [];
      held = answers;
      return {
        get count() {
          return answers.length;
        },
        release() {
          if (held === answers) held = null;
          for (const answer of answers.splice(0)) answer();
        },
      };
    },
    async grants(params) {
      const store = storeOf(params);
      const all = entries[store];
      const read = (record) => (store === 'swarm' ? withMatches(record) : structuredClone(record));
      if (params.key !== undefined) {
        const reply = { records: all[params.key] ? [read(all[params.key])] : [] };
        if (!held) return reply;
        const answers = held;
        return new Promise((resolve) => answers.push(() => resolve(reply)));
      }
      return {
        records: Object.values(all)
          .sort((a, b) => b.lastUsed - a.lastUsed)
          .map(read),
      };
    },
    async grant(params, caller) {
      calls.push({ method: 'approval.grant', params: structuredClone(params), caller: callerName(caller) });
      const store = storeOf(params);
      const change = params.change || {};
      if (caller === 'chrome' || (caller === null && store !== 'swarm')) {
        throw coreError('forbidden', "this caller can't write this store's grants");
      }
      if (caller && change.key !== undefined) throw coreError('invalid_argument', 'change: a page changes its own grant');
      // The storage grant and its rule: a page's own decision only.
      if (!caller && (change.op === 'storage' || (change.op === 'flag' && change.flag === 'storage'))) {
        throw coreError('forbidden', "this caller can't write this store's grants");
      }
      const key = caller ? caller.origin : change.key;
      if (typeof key !== 'string') throw coreError('invalid_argument', 'missing field key');
      const all = entries[store];
      return applying('approval.grant', false, () => {
        const time = now();
        if (change.op === 'connect') {
          if (store === 'swarm') {
            const entry = { origin: key, connectedAt: time, lastUsed: time, autoApprove: swarmDefaults() };
            // The site's claims come back, without the grant.
            const batches = { ...(claims[key]?.batches || {}), ...(all[key]?.storage?.batches || {}) };
            if (hasBatches(batches)) entry.storage = { batches };
            all[key] = entry;
            delete claims[key];
          } else {
            all[key] = { origin: key, connectedAt: time, lastUsed: time, signing: false, autoApprove: radicleDefaults() };
          }
        } else if (store === 'swarm' && change.op === 'storage') {
          if (!all[key]) return { grant: null };
          all[key].storage = { grantedAt: time, batches: all[key].storage?.batches || {} };
        } else if (change.op === 'flag') {
          if (!all[key]) return { grant: null };
          if (store === 'swarm') bindSigner(all[key], change.flag, caller);
          all[key].autoApprove ||= store === 'swarm' ? swarmDefaults() : radicleDefaults();
          all[key].autoApprove[change.flag] = true;
        } else if (store === 'swarm' && change.op === 'messaging') {
          if (!all[key]) return { grant: null };
          all[key].messaging = { grantedAt: time };
        } else if (store === 'swarm' && change.op === 'act') {
          // An ACT publisher (freedom-core #668): a page's own, its key
          // compressed and lowercase.
          if (!caller || typeof caller !== 'object') throw coreError('forbidden', 'an ACT grant comes only from its own prompt, for the page');
          if (typeof change.publisher !== 'string' || !/^0[23][0-9a-f]{64}$/.test(change.publisher)) {
            throw coreError('invalid_params', 'change: publisher is not a key');
          }
          if (!all[key]) return { grant: null };
          if (!all[key].act || typeof all[key].act !== 'object' || Array.isArray(all[key].act)) all[key].act = {};
          all[key].act[change.publisher] = { grantedAt: time };
        } else if (store === 'radicle' && change.op === 'signing') {
          if (!all[key]) return { grant: null };
          all[key].signing = true;
        } else {
          throw coreError('invalid_argument', 'change: unknown op for this store');
        }
        return { grant: structuredClone(all[key]) };
      });
    },
    onUserNarrowing: null,
    async revoke(params, caller) {
      calls.push({ method: 'approval.revoke', params: structuredClone(params), caller: callerName(caller) });
      const store = storeOf(params);
      const { key, what } = params;
      if (caller && typeof caller === 'object' && caller.origin !== key) {
        throw coreError('forbidden', 'a page revokes only its own grant');
      }
      const all = entries[store];
      // A user's flag narrowing on a connected site, applied: its manifest
      // projection detaches (see above), whether or not its save failed.
      let narrowedFlag = false;
      const revoked = () => applying('approval.revoke', true, () => {
        if (what === 'grant') {
          const had = Boolean(all[key]);
          // A disconnect parks the site's batch claims.
          const batches = store === 'swarm' ? all[key]?.storage?.batches : null;
          if (hasBatches(batches)) claims[key] = { batches: { ...(claims[key]?.batches || {}), ...batches } };
          delete all[key];
          // A revoked Radicle grant forgets the key's R-6 count.
          if (store === 'radicle') buckets.delete(key);
          return { revoked: had };
        }
        if (store === 'swarm' && what === 'messaging') {
          if (!all[key]?.messaging) return { revoked: false };
          delete all[key].messaging;
          if (all[key].autoApprove) all[key].autoApprove.messaging = false;
          return { revoked: true };
        }
        if (store === 'swarm' && what === 'storage') {
          if (!all[key]?.storage?.grantedAt) return { revoked: false };
          all[key].storage = { batches: all[key].storage.batches || {} };
          if (all[key].autoApprove) all[key].autoApprove.storage = false;
          return { revoked: true };
        }
        if (store === 'swarm' && typeof what?.act === 'string') {
          const grants = all[key]?.act;
          if (!grants || typeof grants !== 'object' || !Object.hasOwn(grants, what.act)) return { revoked: false };
          delete grants[what.act];
          if (Object.keys(grants).length === 0) delete all[key].act;
          return { revoked: true };
        }
        if (typeof what?.flag === 'string') {
          if (!all[key]) return { revoked: false };
          all[key].autoApprove ||= store === 'swarm' ? swarmDefaults() : radicleDefaults();
          all[key].autoApprove[what.flag] = false;
          if (store === 'swarm' && Object.hasOwn(SIGNER_FIELDS, what.flag)) delete all[key][SIGNER_FIELDS[what.flag]];
          narrowedFlag = true;
          return { revoked: true };
        }
        throw coreError('invalid_argument', 'what: unknown for this store');
      });
      try {
        return revoked();
      } finally {
        if (narrowedFlag && caller !== null && store === 'swarm') await this.onUserNarrowing?.(key, `autoApprove.${what.flag}`);
      }
    },
    async radicleWrite(params, page) {
      calls.push({ method: 'approval.radicle_write', params: structuredClone(params), caller: callerName(page) });
      if (!page || typeof page !== 'object') throw coreError('forbidden', 'a standing rule answers only a page');
      if (params?.key !== page.origin) throw coreError('forbidden', 'a page asks only for its own key');
      if (page.agent !== false) return { covered: false, reason: 'custody' };
      const entry = entries.radicle[page.origin];
      if (!entry || entry.signing !== true || entry.autoApprove?.signing !== true) return { covered: false, reason: 'no_rule' };
      return admitWrite(page.origin, now()) ? { covered: true } : { covered: false, reason: 'rate_limited' };
    },
    async touch(params, page) {
      calls.push({ method: 'approval.touch', params: structuredClone(params), caller: callerName(page) });
      const store = storeOf(params);
      if (!page || typeof page !== 'object') throw coreError('forbidden', 'only a page marks its own use');
      const entry = entries[store][page.origin];
      if (!entry) return {};
      const time = now();
      // Radicle's last use is written at most once a minute.
      if (store === 'radicle' && time - (entry.lastUsed || 0) < 60000) return {};
      entry.lastUsed = time;
      return {};
    },
  };
}

/**
 * Main's grant mirrors (core/grants.js) on a fresh simulated core, loaded
 * from it; resolves the core. `seed` gives each store's entries first.
 */
async function useSimulatedGrantCore(seed = {}, options = {}) {
  const core = simulatedGrantCore(options);
  for (const store of STORES) Object.assign(core.entries[store], structuredClone(seed[store] || {}));
  const grants = require('../../src/main/core/grants');
  grants.detachGrants();
  await grants._useBackendForTests(core);
  return core;
}

function attachedCoreClient() {
  const client = new EventEmitter();
  require('../../src/main/core/grants').attachGrants(client);
  client.changed = (store, key) => client.emit('event', 'approval.changed', { store, key });
  return client;
}

/** A page's PageContext, for a test's own grant writes. */
function testPage(origin, overrides = {}) {
  return { origin, top_origin: origin, frame: 1, navigation: 1, agent: false, ...overrides };
}

module.exports = { LOCKED_SIGNER, simulatedGrantCore, useSimulatedGrantCore, attachedCoreClient, testPage };

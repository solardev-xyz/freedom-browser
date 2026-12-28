/**
 * Swarm Provider Permissions
 *
 * Manages which origins have been granted permission to publish through
 * the user's Swarm node. Separate from dApp wallet permissions — Swarm
 * permissions consume storage/bandwidth, wallet permissions expose accounts.
 *
 * Schema per origin (`swarm-permissions.json`):
 *   { origin, connectedAt, lastUsed,
 *     autoApprove: { publish: false, feeds: false, signing: false, messaging: false, storage: false },
 *     messaging?: { grantedAt },
 *     storage?: { grantedAt?, batches: { [batchId]: { relay, addedAt } } } }
 *
 * `messaging` is the messaging-tier grant (PSS/GSOC subscribe + send +
 * identity disclosure); `autoApprove.messaging` additionally skips the
 * per-send prompt for granted origins.
 *
 * `storage` is the storage tier (#1416, freedom-core design 0012, "A page's
 * storage grant"): held while `grantedAt` is there. `storage.batches` are
 * the batches the site added with swarm_addBatch, its claims on them, which
 * only the core writes. They outlive the grant: a revoke keeps them, and a
 * disconnect parks them in `swarm-storage-claims.json`, the core's too,
 * until the site connects again.
 *
 * `act` holds the publishers this origin may open ACT shares from without a
 * prompt (#648): `{ [compressed publisher key]: { grantedAt } }`. It is per
 * publisher on purpose: the node's ACT key is one identity for every site,
 * so a per-site flag would hand everything ever shared with the user to any
 * site allowed once. It lives in the origin's record, so disconnecting the
 * origin drops it with everything else. Only a page writes it, from main's
 * ACT prompt (`approval.grant { op: 'act' }` under `page`, freedom-core
 * #668); the chrome only removes one.
 *
 * The identity core writes the file (freedom-core design 0012, APB-3:
 * `swarm` is in the hello's `grant_moved`), and main writes it nowhere.
 * Reads are the core's store as main last read it (core/grants.js); each
 * change goes to the core, and resolves once main has read the key back:
 * - a page's (`{ page }`, its PageContext) under `page`, for its own key;
 * - the chrome's narrowing (`source: 'user'` with no page: a revoke, a rule
 *   turned off) as `chrome`;
 * - a manifest's projection (`source: 'manifest'`) as `shell`, naming the
 *   key (design 0012, "The model").
 * A widening with neither a page nor a manifest behind it is refused here.
 * A change made only if the site holds something (connected, or holding
 * the grant a revoke removes) asks the core first (`confirmPermission`),
 * never the mirror alone.
 */
const { ipcMain } = require('electron');
const IPC = require('../../shared/ipc-channels');
const { normalizeOrigin } = require('../../shared/origin-utils');
const { withOriginLock } = require('./origin-mutation-lock');
const { grantStore, refusalOf, refusedChange } = require('../core/grants');
const { storeFailed } = require('../core/swarm-stores');
const { watchdogMs } = require('../core/core-deadlines');
const { normalizeActPublisher } = require('./act-publisher');
const { validateActRequest } = require('./act-request');

const store = () => grantStore('swarm');
// A widening that is neither a page's nor a manifest's (see above).
const NO_DECISION = 'A Swarm grant is written only from its prompt or a manifest';
// How long a change waits for the site's grant read from the core
// (`confirmPermission`): a grant read's own watchdog.
const CONFIRM_MS = watchdogMs('approval.grants');
const UNCONFIRMED = "Couldn't read this site's Swarm permission from the identity core";
const FEED_RULE_NOT_OFF = 'The core still holds feed auto-approve on';
const RULE_NOT_SAVED = "turned off, but the change couldn't be saved: it would come back at the next start";
// A Disconnect the core made but couldn't save (`{ saved: false }`, #1599),
// and one whose owed revoke of the site's feed access isn't on disk yet
// (`reason: "feed_revoke_owed"`, freedom-core #704): disconnected now, as
// each says.
const DISCONNECT_NOT_SAVED =
  "The site was disconnected, but the change couldn't be saved: it would come back at the next start";
const DISCONNECT_FEEDS_OWED =
  "The site was disconnected, but Freedom couldn't save it yet: its feed access could come back after a restart until Freedom finishes the disconnect";
// What a Disconnect the core refused came to, as main read the site's grant
// back (`readBackAfterRefusal`): gone, still there, or not known. Gone is
// what the core holds in memory: whether that was saved main can't read, so
// the rest unfinished says it may not be (Codex's third look at #1634);
// the Swarm grants' own write failing (freedom-cored's
// `GRANTS_WRITE_FAILED`, uncoded) says it wasn't. The feed debt's words
// stay `feed_revoke_owed`'s alone.
const DISCONNECT_UNFINISHED =
  "The site was disconnected, but Freedom couldn't finish removing its manifest permissions or confirm the disconnect was saved: the connection could come back after a restart. Try again in a moment.";
const GRANTS_NOT_WRITTEN = 'The Swarm grants could not be written';
const STILL_CONNECTED = 'The site is still connected:';
const DISCONNECT_UNCONFIRMED = "Freedom couldn't confirm whether the site was disconnected. Check again in a moment.";

// Each site's flags whose last narrowing the core applied but couldn't save
// (`{ saved: false }`), as `${key}\n${flag}`: a restart would bring them
// back. Main rewrites one before a signer switch (`feedRuleOffFirst`), and
// forgets it at a later saved write of the flag.
const unsavedNarrowings = new Set();
const narrowingKey = (key, flag) => `${key}\n${flag}`;
function noteFlagWrite(key, flag, reply) {
  if (reply?.saved === false) unsavedNarrowings.add(narrowingKey(key, flag));
  else unsavedNarrowings.delete(narrowingKey(key, flag));
}

// The chrome's grant writes main refuses (freedom-core design 0011,
// "Grants"; PRQ-7b): main writes them itself, for the key it attested, from
// the user's decision on the prompt it issued (page/page-swarm.js).
const GRANT_REFUSED = 'A Swarm connection is granted only from its own prompt';
const MESSAGING_GRANT_REFUSED = 'Swarm messaging is granted only from its own prompt';
const MESSAGING_RULE_REFUSED = 'Messaging auto-approve is turned on only from a messaging prompt';
const STORAGE_GRANT_REFUSED = 'Swarm storage is granted only from its own prompt';
const STORAGE_RULE_REFUSED = 'Storage auto-approve is turned on only from a storage prompt';
const ACT_GRANT_REFUSED = 'An ACT publisher is allowed only from its own prompt';
const PUBLISH_RULE_REFUSED = 'Publish auto-approve is turned on only from a publish prompt';
const FEEDS_RULE_REFUSED = 'Feed auto-approve is turned on only from a feed prompt';
const SIGNING_RULE_REFUSED = 'Signing auto-approve is turned on only from a signing prompt';
const RULE_REFUSED = 'Swarm auto-approve is turned on only from its own prompt';
// Every rule is main's alone to turn on, from the user's "always allow" on
// the prompt it showed (freedom-core design 0011, "Grants"): messaging from
// PRQ-7b, publishing from PRQ-7c, feeds and signing from PRQ-7d, storage
// from #1416's prompts (the core takes it only under `page`).
const RULES_ONLY_FROM_MAIN = Object.freeze({
  messaging: MESSAGING_RULE_REFUSED,
  publish: PUBLISH_RULE_REFUSED,
  feeds: FEEDS_RULE_REFUSED,
  signing: SIGNING_RULE_REFUSED,
  storage: STORAGE_RULE_REFUSED,
});

/**
 * Who makes a change (core/grants.js): a page's own (its PageContext), a
 * manifest's projection (`shell`), or the chrome's narrowing. A page writes
 * only its own key.
 */
function callerFor(key, { page = null, source = 'user' } = {}, widening = false) {
  if (page) {
    if (page.origin !== key) throw new Error('A page changes only its own Swarm grant');
    return page;
  }
  if (source === 'manifest') return null;
  if (widening) throw new Error(NO_DECISION);
  return 'chrome';
}

// A grant main names the key of (`shell`), as the core's API has it.
function withKey(change, caller, key) {
  return caller === null ? { ...change, key } : change;
}

/**
 * Check if an origin has Swarm publishing permission.
 * @param {string} origin
 * @returns {Object|null} Permission data or null
 */
function getPermission(origin) {
  return store().get(normalizeOrigin(origin));
}

/**
 * Whether the core last confirmed the origin connected (core/grants.js
 * `confirmedPresent`), whatever main's mirror shows now. A miss in the
 * mirror for such an origin is uncertain: a narrowing write hides the
 * record while it is out, an `approval.changed` forgets it until its read
 * lands, a read that failed leaves it unread. A caller that must know asks
 * the core under the site's lock (`confirmPermission`).
 * @param {string} origin
 * @returns {boolean}
 */
function wasConnected(origin) {
  return store().confirmedPresent(normalizeOrigin(origin));
}

/**
 * A mark taken before a request that may connect a site, for
 * `claimConnection`.
 * @returns {number}
 */
function connectionMark() {
  return store().arrivalMark();
}

/**
 * Whether the caller tells the site's pages `connect`: once per
 * connection the core confirmed after `mark` (core/grants.js
 * `claimArrival`), to the first caller that claims it, while the site is
 * still connected. Resolves the connection's number to tell it by
 * (`connectionStands`), or 0: a request that found the site connected, or
 * shared a check whose sheet another request's claim already told.
 * @param {string} origin
 * @param {number} mark - `connectionMark()` from before the request's change
 * @returns {number}
 */
function claimConnection(origin, mark) {
  return store().claimArrival(normalizeOrigin(origin), mark);
}

/**
 * Whether connection `seq` (`claimConnection`) still stands: the site
 * connected since, with no removal in between. A removal confirmed before
 * the `connect`'s delivery starts suppresses it; one confirmed once the
 * delivery has started is told after it, in the key's event order.
 * @param {string} origin
 * @param {number} seq
 * @returns {boolean}
 */
function connectionStands(origin, seq) {
  return store().arrivalStands(normalizeOrigin(origin), seq);
}

/**
 * `listener(origin)` once for each connection the core confirms gone
 * (core/grants.js `onPresence`), whichever route removed it: a direct
 * revoke, a manifest Disconnect (the banner's, Manage's) or a check's
 * prune. A tier revoked alone leaves the site connected and tells nothing.
 * Returns the unsubscribe.
 * @param {(origin: string) => void} listener
 * @returns {() => void}
 */
function onDisconnected(listener) {
  return store().onPresence((key, present) => {
    if (!present) listener(key);
  });
}

/**
 * The origin's grant as the core holds it now, or null (core/grants.js
 * `confirm`), for a change main makes only if the site holds something.
 * Each such change runs under the site's lock (page-swarm.js
 * `writeUnderKey`, the chrome's handlers below), as does the permission
 * screen's read (swarm:get-permission), where the mirror alone
 * can't answer: another change's `approval.changed`, a manifest check's
 * among them, forgets the key at once and reads it again, and the check
 * frees the lock before that read lands. Rejects, with nothing changed,
 * when the core's answer can't be had within a grant read's watchdog: the
 * read failed, the core restarted, or the key kept changing.
 * @param {string} origin
 * @returns {Promise<Object|null>}
 */
async function confirmPermission(origin) {
  const key = normalizeOrigin(origin);
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), CONFIRM_MS);
  });
  try {
    const answer = await Promise.race([store().confirm(key), late]);
    if (!answer?.ok) throw new Error(UNCONFIRMED);
    return answer.record;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Before anything that can change a site's signer (feed-store.js's identity
 * changes, page-swarm.js's feed prompt): its feed auto-approve off, saved
 * and confirmed off by the core, in the caller's task under the site's
 * lock, so no rule the user chose for one signer ever answers for another.
 * A revoke goes only when it must: the core counts a user's revoke of a
 * flag, even one already off, as the user's change and takes that rule out
 * of the site's manifest for good, so an off rule, saved, sends nothing.
 * - The rule on: the user's narrowing (the chrome's, or the page's own).
 * - The rule off, but its last narrowing unsaved (`unsavedNarrowings`): a
 *   rewrite that only saves what the core already applied, as main's own
 *   (`shell`), so the core counts no second change of the user's.
 * Resolves whether the rule was on. Rejects when the core can't confirm it
 * off and saved (a `{ saved: false }` answer, or a reading still on), and
 * the caller then changes no signer; an error with `revoked` set came after
 * the revoke went out, so the rule may be off already. If the change fails
 * after this, the rule stays off, the safe side.
 *
 * Only the switches main makes need it. The core binds each rule to the
 * signer it was turned on for (freedom-cored 0.49.0, freedom-core #753), so
 * a signer the core changes (a manifest decision's new identity, a feed
 * store restarted empty, another seed) leaves a rule that covers nothing:
 * main sends no revoke before a manifest decision, and this stays the feed
 * rule's alone, the signing rule bound to its own signer.
 * @param {string} origin
 * @param {{ page?: object }} [options] a page's own, under `page`
 * @returns {Promise<boolean>}
 */
async function feedRuleOffFirst(origin, options = {}) {
  const key = normalizeOrigin(origin);
  const before = await confirmPermission(key);
  if (!before) return false;
  const on = before.autoApprove?.feeds === true;
  if (!on && !unsavedNarrowings.has(narrowingKey(key, 'feeds'))) return false;
  const reply = await store().revoke(key, { flag: 'feeds' }, on ? callerFor(key, options) : null);
  noteFlagWrite(key, 'feeds', reply);
  let after;
  try {
    if (reply?.saved === false) throw new Error(`Feed auto-approve was ${RULE_NOT_SAVED}`);
    after = await confirmPermission(key);
  } catch (err) {
    err.revoked = true;
    throw err;
  }
  if (after?.autoApprove?.feeds === true) throw Object.assign(new Error(FEED_RULE_NOT_OFF), { revoked: true });
  return on;
}

/**
 * Grant Swarm publishing permission to an origin: a new connection, with
 * no rule, replacing any it had.
 * @param {string} origin
 * @param {{ page?: object, source?: string }} [options]
 * @returns {Promise<Object>} The created permission
 */
async function grantPermission(origin, options = {}) {
  const key = normalizeOrigin(origin);
  const caller = callerFor(key, options, true);
  await store().grant(withKey({ op: 'connect' }, caller, key), caller);
  console.log('[SwarmPermissions] Granted permission to:', key);
  return getPermission(key);
}

/**
 * Revoke Swarm publishing permission for an origin.
 * @param {string} origin
 * @param {{ page?: object, source?: string }} [options]
 * @returns {Promise<boolean>} True if permission was revoked
 */
async function revokePermission(origin, options = {}) {
  const key = normalizeOrigin(origin);
  if (!(await confirmPermission(key))) return false;
  const reply = await store().revoke(key, 'grant', callerFor(key, options));
  if (getPermission(key)) return false;
  notifyRevokeListeners(key);
  if ((options.source ?? 'user') === 'user') notifyManifestMutation(key, 'connection');
  console.log('[SwarmPermissions] Revoked permission for:', key);
  // Disconnected, and not saved: said, with the core's reason (#704).
  if (reply?.saved === false) {
    throw Object.assign(new Error(reply.reason === 'feed_revoke_owed' ? DISCONNECT_FEEDS_OWED : DISCONNECT_NOT_SAVED), {
      saved: false,
      reason: reply.reason ?? null,
    });
  }
  return true;
}

/**
 * The site's grant read back after the core refused a change of it
 * (`readBackAfterRefusal`; core/grants.js `observe`): `present` or
 * `removed` once main's mirror holds the core's answer for the key, with no
 * write for it out; else `unknown` (the read failed, ran past a grant
 * read's watchdog, or the core restarted), the key left unread, reading as
 * no grant until a later read lands, never as its old record. While it
 * reads, the record reads as it was, for anyone outside the site's lock.
 */
async function observedGrant(key) {
  const answer = await store().observe(key, CONFIRM_MS);
  if (!answer.ok) return 'unknown';
  return answer.record ? 'present' : 'removed';
}

/**
 * `op()`, a change of `origin`'s Swarm permissions the core makes on its
 * swarm thread (a manifest op, a feed grant), in the caller's task under the
 * site's lock, and sent once. If the core answers `storage` (cored 0.48.0,
 * freedom-core #701), with or without `data.store`, refuses it in a way main
 * reads (`refusalOf`), or the store or its files fail (core/swarm-stores.js
 * `storeFailed`: a typed refusal, `store_full`, a file that couldn't be
 * read or written), the op may have changed the grant before it failed (a
 * Disconnect already waiting takes access away first; a check may replay a
 * journal or prune; a Disconnect's backup copy or a feed write may fail
 * after the revoke), so the site's grant is read back into main's mirror
 * before the error goes on (`observedGrant`), and nothing is sent again.
 * Nothing extra is read back after an op's own refusal of what it was asked
 * (a TypeError, a label too long), a protocol error but `storage`, or a
 * `busy` that isn't the store's failure: a Swarm op's typed SITE_WAITS
 * (core/swarm-stores.js `REFUSED_FIRST`), which the core returns at its
 * admission gate, before any journal replay or change. Only a `busy` the
 * store counts as its failure (CHANGED_WAITS, which can follow a replay) is
 * read back. A refusal read nothing back for may still have replayed older
 * work first (a journal another op left pending, a check that recovered
 * before its fetch ran out of time): the site's grant then follows the
 * core's `approval.changed`, which it sends after the answer, or the next
 * read. Main's direct grant writes (core/grants.js `write`) aren't this:
 * each reads its key back after any answer, a refusal among them. Rejects
 * with the core's error in main's words where main has them (core/grants.js
 * `refusedChange`). For a Disconnect (`disconnect`), its message and its
 * `connection` say what the read back saw: `removed` (disconnected, the
 * rest unfinished and the disconnect perhaps unsaved, or, when the Swarm
 * grants' write failed, not saved), `present` (still connected) or
 * `unknown`.
 */
async function readBackAfterRefusal(origin, op, { disconnect = false } = {}) {
  const key = normalizeOrigin(origin);
  try {
    return await op();
  } catch (err) {
    // The op may have changed the grant before the core refused it: a
    // `storage` answer, a refusal main reads (core/grants.js `refusalOf`),
    // or a failure of the store or its files, coded or not (a manifest's
    // backup copy that couldn't be read, a feed write that failed after a
    // revoke). Not a refusal of what it was asked, nor a `busy` that isn't
    // the store's failure (SITE_WAITS, from the admission gate).
    const admitted = err?.code !== 'busy' || storeFailed(err);
    const reached = admitted && (err?.code === 'storage' || refusalOf(err) !== null || storeFailed(err));
    const connection = reached ? await observedGrant(key) : null;
    const told = refusedChange(err) ?? err;
    if (!disconnect || connection === null) throw told;
    let message;
    if (connection === 'removed') message = err?.message === GRANTS_NOT_WRITTEN ? DISCONNECT_NOT_SAVED : DISCONNECT_UNFINISHED;
    else if (connection === 'present') message = `${STILL_CONNECTED} ${told.message}`;
    else message = DISCONNECT_UNCONFIRMED;
    throw Object.assign(new Error(message, { cause: err }), {
      code: err.code,
      ...(err.data ? { data: err.data } : {}),
      connection,
    });
  }
}

// Revocation hook — this module is a pure permission store; live-resource
// teardown (e.g. cancelling messaging subscriptions) is owned by the
// provider layer, which registers itself here at startup.
const revokeListeners = new Set();
let manifestMutationListener = null;

function onRevoke(listener) {
  if (listener === null) {
    revokeListeners.clear();
    return () => {};
  }
  if (typeof listener !== 'function') return () => {};
  revokeListeners.add(listener);
  return () => revokeListeners.delete(listener);
}

function onManifestMutation(listener) {
  manifestMutationListener = listener;
}

function notifyManifestMutation(origin, projectionKey) {
  manifestMutationListener?.(origin, projectionKey);
}

function notifyRevokeListeners(origin) {
  for (const listener of revokeListeners) {
    try {
      listener(origin);
    } catch (err) {
      console.error('[SwarmPermissions] Revoke listener failed:', err);
    }
  }
}

// A connection the core confirms gone tears down what the site held live
// (its messaging subscriptions, swarm-provider-ipc.js), whichever route
// removed it: a manifest Disconnect or prune reaches main only through its
// change event. A direct revoke also tells the listeners itself, which
// covers one whose read back failed; teardown runs again harmlessly.
onDisconnected(notifyRevokeListeners);

/**
 * Get all granted Swarm permissions.
 * @returns {Object[]} Array of permission objects, sorted by lastUsed desc
 */
function getAllPermissions() {
  return store().all();
}

/**
 * Update the last used timestamp for an origin: a page's own use, under
 * `page` (the core takes it from no other caller).
 * @param {string} origin
 * @param {{ page?: object }} [options]
 * @returns {Promise<boolean>} True if updated
 */
async function updateLastUsed(origin, { page = null } = {}) {
  const key = normalizeOrigin(origin);
  if (!page || !(await confirmPermission(key))) return false;
  if (page.origin !== key) throw new Error('A page changes only its own Swarm grant');
  await store().touch(page);
  return true;
}

const VALID_AUTO_APPROVE_TYPES = new Set(['publish', 'feeds', 'signing', 'messaging', 'storage']);

/**
 * Check if an auto-approve type is enabled for an origin.
 * @param {string} origin
 * @param {'publish'|'feeds'|'signing'|'messaging'|'storage'} type
 * @returns {boolean}
 */
function getAutoApprove(origin, type) {
  if (!VALID_AUTO_APPROVE_TYPES.has(type)) return false;
  const permission = getPermission(origin);
  return permission?.autoApprove?.[type] === true;
}

// The rules the core binds to the signer they were turned on for, and the
// field its reads say whether that signer is the site's active one with
// (freedom-cored 0.49.0, freedom-core #753).
const SIGNER_MATCHES = Object.freeze({ feeds: 'feedsSignerMatches', signing: 'signingSignerMatches' });

/**
 * Set an auto-approve type for an origin: on as a grant (`flag`), off as a
 * revoke of the flag.
 *
 * A feed or signing rule covers only the signer it was turned on for
 * (freedom-cored 0.49.0, freedom-core #753): the grant binds it to the
 * site's active signer, even when the flag is on already. So it is sent
 * again unless the core's reading confirms the rule covers the active
 * signer (`feedsSignerMatches` or `signingSignerMatches` true) and the
 * caller says the write it allows signs with the active identity
 * (`signerActive`). Turning one on for a site with a signer while the vault
 * is locked rejects with the core's `vault_locked` (`data.reason:
 * "rule_signer_locked"`): unlock and try again.
 * @param {string} origin
 * @param {'publish'|'feeds'|'signing'|'messaging'|'storage'} type
 * @param {boolean} enabled
 * @param {{ page?: object, source?: string, signerActive?: boolean }} [options]
 * @returns {Promise<boolean>} True if updated
 */
async function setAutoApprove(origin, type, enabled, options = {}) {
  if (!VALID_AUTO_APPROVE_TYPES.has(type)) return false;
  const key = normalizeOrigin(origin);
  const record = await confirmPermission(key);
  if (!record) return false;
  const on = enabled === true;
  const caller = callerFor(key, options, on);
  // A rule the core holds on already, and saved, is left alone: written
  // again it would count as the user's widening, the rule taken out of
  // the site's manifest (a prompt a mirror emptied for a moment showed).
  // A feed or signing rule only while it covers the signer the write uses.
  const bound = SIGNER_MATCHES[type];
  const covers = !bound || (record[bound] === true && options.signerActive === true);
  if (on && record.autoApprove?.[type] === true && covers && !unsavedNarrowings.has(narrowingKey(key, type))) return true;
  // The caller's own last check, after this function's read: false, and
  // nothing is written (`beforeWrite`, a request whose params went stale
  // meanwhile, page-swarm.js).
  if (on && options.beforeWrite && options.beforeWrite() === false) return false;
  if (on) {
    await store().grant(withKey({ op: 'flag', flag: type }, caller, key), caller);
    unsavedNarrowings.delete(narrowingKey(key, type));
  } else {
    // A rule off only in memory isn't off: a restart would bring it back.
    const reply = await store().revoke(key, { flag: type }, caller);
    noteFlagWrite(key, type, reply);
    if (reply?.saved === false) throw new Error(`Auto-approve ${type} was ${RULE_NOT_SAVED}`);
  }
  if ((options.source ?? 'user') === 'user') notifyManifestMutation(key, `autoApprove.${type}`);

  console.log(`[SwarmPermissions] Auto-approve ${type} ${on ? 'enabled' : 'disabled'} for:`, key);
  return true;
}

/**
 * Grant the messaging tier (PSS/GSOC) to an already-connected origin.
 * @param {string} origin
 * @param {{ page?: object, source?: string }} [options]
 * @returns {Promise<boolean>} True if granted
 */
async function grantMessaging(origin, options = {}) {
  const key = normalizeOrigin(origin);
  const record = await confirmPermission(key);
  if (!record) return false;
  const caller = callerFor(key, options, true);
  // Held already, as the core holds it: no second grant (its time reset, a
  // widening counted).
  if (record.messaging) return true;
  await store().grant(withKey({ op: 'messaging' }, caller, key), caller);
  if ((options.source ?? 'user') === 'user') notifyManifestMutation(key, 'messagingGrant');

  console.log('[SwarmPermissions] Messaging granted for:', key);
  return true;
}

/**
 * Revoke the messaging tier. Rejects, as a rule's revoke does
 * (`setAutoApprove`), when the core applied the revoke but couldn't save it
 * (`RULE_NOT_SAVED`): the grant would come back at the next start, so the
 * site's screen says so (#1599). The revoke listeners hear it either way,
 * for the grant is gone until then.
 * @param {string} origin
 * @param {{ page?: object, source?: string }} [options]
 * @returns {Promise<boolean>} True if revoked
 */
async function revokeMessaging(origin, options = {}) {
  const key = normalizeOrigin(origin);
  if (!(await confirmPermission(key))?.messaging) return false;
  const reply = await store().revoke(key, 'messaging', callerFor(key, options));
  notifyRevokeListeners(key);
  if (reply?.saved === false) throw new Error(`Messaging access was ${RULE_NOT_SAVED}`);
  if ((options.source ?? 'user') === 'user') notifyManifestMutation(key, 'messagingGrant');
  return true;
}

/**
 * Check whether an origin holds the messaging-tier grant.
 * @param {string} origin
 * @returns {boolean}
 */
function hasMessagingGrant(origin) {
  const permission = getPermission(origin);
  return !!permission?.messaging;
}

/**
 * Check whether an origin holds the storage-tier grant (#1416).
 * @param {string} origin
 * @returns {boolean}
 */
function hasStorageGrant(origin) {
  const permission = getPermission(origin);
  return !!permission?.storage?.grantedAt;
}

/**
 * Grant the storage tier (#1416) to an already-connected origin, from the
 * user's approval on main's own storage prompt: `approval.grant { op:
 * "storage" }` under `page` alone, for the page's own key, the only caller
 * the core takes it from (freedom-core design 0012, "A page's storage
 * grant"). The batches the origin added before stay as they were.
 * @param {string} origin
 * @param {{ page: object, beforeWrite?: () => boolean }} options the
 *   requester's PageContext, and the caller's last check before the write
 * @returns {Promise<boolean>} True if granted
 */
async function grantStorage(origin, options = {}) {
  const key = normalizeOrigin(origin);
  const record = await confirmPermission(key);
  if (!record) return false;
  if (!options.page) throw new Error(STORAGE_GRANT_REFUSED);
  const caller = callerFor(key, options, true);
  // Held already, as the core holds it: no second grant.
  if (record.storage?.grantedAt) return true;
  // The caller's own last check, after this function's read (`beforeWrite`,
  // as setAutoApprove's): false, and nothing is written.
  if (options.beforeWrite && options.beforeWrite() === false) return false;
  await store().grant({ op: 'storage' }, caller);
  notifyManifestMutation(key, 'storageGrant');
  console.log('[SwarmPermissions] Storage granted for:', key);
  return true;
}

/**
 * Revoke the storage tier: the grant and its rule go (`approval.revoke {
 * what: "storage" }`). The batches the origin added stay with the node, and
 * their claims stay on its record, so a later grant lists them again and
 * they still count toward its limit. The revoke listeners hear it, as on
 * main: the site's live subscriptions end (it keeps its messaging grant,
 * and subscribes again). Rejects, as messaging's does, when the core
 * applied the revoke but couldn't save it (`RULE_NOT_SAVED`, #1599).
 * @param {string} origin
 * @param {{ page?: object, source?: string }} [options]
 * @returns {Promise<boolean>} True if revoked
 */
async function revokeStorage(origin, options = {}) {
  const key = normalizeOrigin(origin);
  if (!(await confirmPermission(key))?.storage?.grantedAt) return false;
  const reply = await store().revoke(key, 'storage', callerFor(key, options));
  notifyRevokeListeners(key);
  if (reply?.saved === false) throw new Error(`Storage access was ${RULE_NOT_SAVED}`);
  if ((options.source ?? 'user') === 'user') notifyManifestMutation(key, 'storageGrant');
  console.log('[SwarmPermissions] Storage revoked for:', key);
  return true;
}

/**
 * Take back a storage grant the page's own request just made, when the core
 * then refused that request's params (an add whose relay only the core's
 * URL reading refuses, page-swarm.js): the grant and its rule go, as
 * `revokeStorage`, under the request's `page`. Nothing else came with the
 * grant, so the site's live subscriptions stay, unlike a user's revoke, and
 * no manifest projection is touched. Rejects when the core applied the
 * revoke but couldn't save it.
 * @param {string} origin
 * @param {{ page: object }} options the requester's PageContext
 * @returns {Promise<boolean>} True if taken back
 */
async function takeBackStorage(origin, options = {}) {
  const key = normalizeOrigin(origin);
  if (!(await confirmPermission(key))?.storage?.grantedAt) return false;
  const reply = await store().revoke(key, 'storage', callerFor(key, options));
  if (reply?.saved === false) throw new Error(`Storage access was ${RULE_NOT_SAVED}`);
  console.log('[SwarmPermissions] Storage taken back for:', key);
  return true;
}

/**
 * Let an origin open ACT shares from one publisher without asking ("always
 * allow" on the ACT prompt), from the page's own decision: `approval.grant
 * { op: "act", publisher }` under `page`, the only caller the core takes it
 * from (freedom-core #668). Needs the origin's connection grant.
 * @param {string} origin
 * @param {string} publisher - any spelling normalizeActPublisher accepts
 * @param {{ page: object }} options the requester's PageContext
 * @returns {Promise<boolean>} True if stored
 */
async function grantActPublisher(origin, publisher, options = {}) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const key = normalizeOrigin(origin);
  const record = await confirmPermission(key);
  if (!record) return false;
  if (!options.page) throw new Error(ACT_GRANT_REFUSED);
  const caller = callerFor(key, options, true);
  // Allowed already, as the core holds it (another prompt's grant, or one a
  // mirror emptied for a moment didn't show): written again it would reset
  // its time and count as the user's widening.
  if (actGrantedIn(record, normalized.publicKey)) return true;
  await store().grant({ op: 'act', publisher: normalized.publicKey }, caller);
  console.log('[SwarmPermissions] ACT publisher allowed for:', key);
  return true;
}

/**
 * Remove the "always allow" for one publisher (`approval.revoke { what:
 * { act: publisher } }`), by the chrome or the page for its own key.
 * @returns {Promise<boolean>} True if a stored grant was removed
 */
async function revokeActPublisher(origin, publisher, options = {}) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const key = normalizeOrigin(origin);
  const grants = (await confirmPermission(key))?.act;
  if (!grants || typeof grants !== 'object' || !Object.hasOwn(grants, normalized.publicKey)) return false;
  await store().revoke(key, { act: normalized.publicKey }, callerFor(key, options));
  console.log('[SwarmPermissions] ACT publisher removed for:', key);
  return true;
}

/**
 * Whether `origin` may open ACT shares from `publisher` without a prompt.
 * False for a malformed publisher and for an origin with no connection.
 */
function hasActGrant(origin, publisher) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const grants = getPermission(origin)?.act;
  return !!grants && typeof grants === 'object' && Object.hasOwn(grants, normalized.publicKey);
}

/**
 * The publishers an origin may open ACT shares from without a prompt.
 * @returns {{ publicKey: string, address: string, grantedAt: number }[]}
 */
function getActGrants(origin) {
  return actGrantsOf(getPermission(origin));
}

// A grant record's ACT publishers, as getActGrants lists them (#1599).
function actGrantsOf(permission) {
  const grants = permission?.act;
  if (!grants || typeof grants !== 'object') return [];
  const out = [];
  for (const [publicKey, entry] of Object.entries(grants)) {
    const normalized = normalizeActPublisher(publicKey);
    if (!normalized) continue;
    out.push({ ...normalized, grantedAt: Number(entry?.grantedAt) || 0 });
  }
  return out.sort((a, b) => b.grantedAt - a.grantedAt);
}

/**
 * What the ACT prompt shows for a swarm_openAct request: main's own
 * validation of the whole request (act-request.js), its canonical values,
 * and whether a rule for this publisher already exists. The prompt shows
 * only these, never the page's text, and is not shown at all for a request
 * main would refuse. Main's dispatcher asks it (page-swarm.js); no channel
 * gives it to the chrome.
 * @returns {{ valid: false, reason: string, message: string }
 *   | { valid: true, request: Object, publicKey: string, address: string, granted: boolean }}
 */
function describeActRequest(origin, params, record = undefined) {
  const checked = validateActRequest(params);
  if (!checked.ok) {
    return {
      valid: false,
      reason: checked.reason,
      message: checked.message,
      ...(checked.option && { option: checked.option }),
    };
  }
  const request = checked.value;
  return {
    valid: true,
    request,
    publicKey: request.publisher,
    address: request.address,
    granted: record === undefined ? hasActGrant(origin, request.publisher) : actGrantedIn(record, request.publisher),
  };
}

// Whether `record` (a site's grant) allows `publisher`'s ACT shares.
function actGrantedIn(record, publisher) {
  const normalized = normalizeActPublisher(publisher);
  if (!normalized) return false;
  const grants = record?.act;
  return !!grants && typeof grants === 'object' && Object.hasOwn(grants, normalized.publicKey);
}

/**
 * Resolves once the running core's store has been read: true, or false if
 * it can't be (core/grants.js).
 */
function whenLoaded() {
  return store().whenLoaded();
}

/**
 * Register IPC handlers for Swarm permissions.
 */
function registerSwarmPermissionsIpc() {
  // The site's permission screen reads the record as the core holds it,
  // after every change to the site queued before it (`confirmPermission`
  // under the site's lock), never main's mirror alone, which forgets the
  // key at each `approval.changed` until its read lands. Rejects when the
  // core can't be asked. The connection banner reads the mirror
  // (swarm:get-all-permissions): it never waits for a site's lock.
  // A record carries its ACT publishers as getActGrants lists them
  // (`actGrants`), from that same record, so the screen names each
  // publisher it allows without main's mirror (#1599).
  ipcMain.handle(IPC.SWARM_GET_PERMISSION, (_event, origin) =>
    withOriginLock(origin, async () => {
      const record = await confirmPermission(origin);
      return record ? { ...record, actGrants: actGrantsOf(record) } : null;
    })
  );

  // The grant read from the core, said whether the read succeeded
  // (`readPermission`), after the site's own changes on their way.
  ipcMain.handle(IPC.SWARM_READ_PERMISSION, (_event, origin) => withOriginLock(origin, () => readPermission(origin)));

  // Refused for every site (freedom-core design 0011, "Grants"; PRQ-7b): a
  // Swarm connection is written by main itself, for the key it attested,
  // from the user's decision on the prompt it issued. The chrome named the
  // site here, so a compromised chrome could connect any site. Revoking
  // stays open: it only narrows.
  ipcMain.handle(IPC.SWARM_GRANT_PERMISSION, () => {
    throw new Error(GRANT_REFUSED);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_PERMISSION, (_event, origin) => {
    return withOriginLock(origin, () => revokePermission(origin));
  });

  ipcMain.handle(IPC.SWARM_GET_ALL_PERMISSIONS, () => {
    return getAllPermissions();
  });

  // Every rule only from main (PRQ-7b to 7d): main sets each, for the
  // requester's key, from the user's "always allow" on the prompt it showed.
  // The chrome named the site here, so turning any rule on is refused;
  // turning one off only narrows, and stays open.
  ipcMain.handle(IPC.SWARM_SET_AUTO_APPROVE, (_event, origin, type, enabled) => {
    if (enabled !== false) {
      throw new Error(Object.prototype.hasOwnProperty.call(RULES_ONLY_FROM_MAIN, type) ? RULES_ONLY_FROM_MAIN[type] : RULE_REFUSED);
    }
    return withOriginLock(origin, () => setAutoApprove(origin, type, enabled));
  });

  // Refused for every site (PRQ-7b): the messaging grant is written by main
  // from the user's decision on its own messaging prompt. Revoking it
  // (swarm:revoke-messaging) stays open.
  ipcMain.handle(IPC.SWARM_GRANT_MESSAGING, () => {
    throw new Error(MESSAGING_GRANT_REFUSED);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_MESSAGING, (_event, origin) => {
    return withOriginLock(origin, () => revokeMessaging(origin));
  });

  // Refused for every site, as messaging's (#1416 on the core): the storage
  // grant is written by main from the user's decision on its own storage
  // prompt, under `page`, which is the only caller the core takes it from.
  // Revoking it (swarm:revoke-storage) stays open. Main's
  // swarm:describe-storage-batch has no channel: main describes a batch for
  // its own prompt.
  ipcMain.handle(IPC.SWARM_GRANT_STORAGE, () => {
    throw new Error(STORAGE_GRANT_REFUSED);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_STORAGE, (_event, origin) => {
    return withOriginLock(origin, () => revokeStorage(origin));
  });

  // Refused for every site, as messaging's (#1187 on the core): an ACT
  // publisher is allowed by main from the user's "always allow" on its own
  // ACT prompt, under `page`, the only caller the core takes it from.
  // Listing and removing stay open (the site's permission screen). Main's
  // swarm:describe-act-request has no channel: main describes a request
  // for its own prompt.
  ipcMain.handle(IPC.SWARM_GRANT_ACT, () => {
    throw new Error(ACT_GRANT_REFUSED);
  });

  ipcMain.handle(IPC.SWARM_REVOKE_ACT, (_event, origin, publisher) => {
    return withOriginLock(origin, () => revokeActPublisher(origin, publisher));
  });

  ipcMain.handle(IPC.SWARM_GET_ACT_GRANTS, (_event, origin) => {
    return getActGrants(origin);
  });

  console.log('[SwarmPermissions] IPC handlers registered');
}

/**
 * The origin's grant read back from the core after a change the core made
 * itself (a manifest's projection, written inside its `swarm.manifest`
 * decide): resolves true once main's mirror holds the core's answer for
 * it, false if that read failed (core/grants.js `readBack`).
 * @param {string} origin
 * @returns {Promise<boolean>}
 */
function readBack(origin) {
  return store().readBack(normalizeOrigin(origin));
}

/**
 * The origin's grant read from the core now: `{ read: true, permission,
 * actGrants }` (`permission` null for no grant; `actGrants` its ACT
 * publishers as getActGrants lists them, from the same record, so a screen
 * draws every control from this one read) once main's mirror holds the core's
 * answer for the key, with no write for it in flight, or `{ read: false }`
 * when that read failed, ran past a grant read's watchdog, or a write for
 * the site was still running (which hides the key). The mirror's own answer
 * (getPermission) can't tell an absent grant from one it couldn't read, or
 * one a write hides for now: a rule is said to be off only on a read that
 * succeeded and saw it so (#1599). The chrome's call waits for the site's
 * own changes first (`withOriginLock`, the IPC below).
 * @param {string} origin
 * @returns {Promise<{ read: true, permission: Object|null, actGrants: Object[] } | { read: false }>}
 */
async function readPermission(origin) {
  let timer = null;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ read: false }), watchdogMs('approval.grants'));
  });
  try {
    const answer = await Promise.race([store().readStable(normalizeOrigin(origin)), late]);
    return answer?.read === true
      ? { read: true, permission: answer.record, actGrants: actGrantsOf(answer.record) }
      : { read: false };
  } catch {
    return { read: false };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  getPermission,
  wasConnected,
  connectionMark,
  claimConnection,
  connectionStands,
  onDisconnected,
  confirmPermission,
  feedRuleOffFirst,
  readBack,
  readBackAfterRefusal,
  readPermission,
  grantPermission,
  revokePermission,
  getAllPermissions,
  updateLastUsed,
  getAutoApprove,
  setAutoApprove,
  grantMessaging,
  revokeMessaging,
  hasMessagingGrant,
  grantActPublisher,
  revokeActPublisher,
  hasActGrant,
  getActGrants,
  describeActRequest,
  hasStorageGrant,
  grantStorage,
  revokeStorage,
  takeBackStorage,
  onRevoke,
  onManifestMutation,
  registerSwarmPermissionsIpc,
  whenLoaded,
};

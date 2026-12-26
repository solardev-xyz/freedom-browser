/**
 * Main's typed calls to the Swarm stores in freedom-cored (freedom-core
 * design 0015, "Methods main calls"; SWM-4's D3, D5, D7 and D8; the
 * SWM-6 to SWM-9 plan's PR 6.1): `swarm.identities` (the feed store,
 * `swarm-feeds.json`), `swarm.manifest` (the manifest store,
 * `swarm-manifest-grants.json`, with its projections onto the Swarm grants)
 * and `swarm.history` (the publish history, `publish-history.sqlite`).
 *
 * **On the core.** The core serves these only once a hello names
 * `swarm_stores` (D3; `not_moved` before), which every build's hello does
 * (core-client.js `STORE_MOVED`). So every call goes with
 * `requires: requiresStore('swarm_stores')`, and on any process whose hello
 * didn't echo the name it fails `requirement_unmet` in main, unsent. PRs
 * 6.2 to 6.4 made feed-store.js, permission-manifests.js and
 * publish-history.js clients of these, and row 9.3 removed main's own
 * writers: these are the stores' only path.
 *
 * **The wire form** (D5, D7; fc-swarm-provider's `ops::Members`): params
 * are `{ op, ...members }`, `op` a string naming the op and each member a
 * value in the typed form (swarm-typed.js `writeTyped`), since the
 * reference reads the chrome's IPC values by their JavaScript types. A
 * member whose value is `undefined` is left out: the core reads an absent
 * member as `undefined`, and a string member (a site's key, a token, a URL)
 * as missing. The answer is `{ result_typed }`, the op's result as the
 * reference returned it, or `{ error_typed: { name, message, code? } }`,
 * what it threw: thrown here again as that class (`Error`, `TypeError` or
 * `RangeError`), with its `code` where it had one (`identity_taken`,
 * `store_full`, `history_blob`, …). An answer in any other form is the
 * core's fault: `CoreError` `internal`. The protocol's own errors stay the
 * client's `CoreError`s with their codes: `not_moved` (data.store
 * `swarm_stores`, or `swarm` for a manifest op before the grants moved),
 * `invalid_argument` (an op or member the core doesn't read),
 * `forbidden` (main's own op from the chrome), `busy`, `cancelled`,
 * `core_unavailable` and `requirement_unmet`; and `state_unknown`
 * (core-client.js) for a change op whose answer was too large for one
 * frame (freedom-core #697), which may have taken effect.
 *
 * **The ops** (`OPS`), as the core defines them, each with its members and
 * who may call it; an op, a member or a caller not listed throws a
 * TypeError here, unsent (main's own bug):
 * - `swarm.identities` (fc-swarm-provider's `ops/identities.rs`): the
 *   chrome's, one per feed-store.js IPC handler, named by its channel,
 *   which main relays as `chrome`; and main's own (D7), shell only, named
 *   by the function main calls: page-swarm.js's feed prompt, its two reads,
 *   and `getEthereumWalletIdentityReferences` for `accounts.remove` (D8).
 * - `swarm.history` (`ops/history.rs`): `list`, `clear` and `remove`, the
 *   chrome's and main's; `add` and `update`, main's own (core PR K1, from
 *   cored 0.33.0, so the pinned 0.49.0 too: a core before it answers
 *   `invalid_argument`).
 * - `swarm.manifest` (`ops/manifest.rs`): main's only (the schema's
 *   callers), the page path's `check`, `decide` and `release`, and the
 *   chrome's three IPC handlers' `get`, `use-individual` and `disconnect`,
 *   which main proxies as `shell`.
 *
 * **The watchdog** (design 0001's hang watchdog, main's only: the methods
 * stay deadline-less, D5). An op that takes no place in the swarm thread's
 * gate is answered at once, under its method's immediate watchdog
 * (core-deadlines.js). The ops that do (design 0015, Budgets: the identity
 * ops that read owners, and `manifest`'s `check`; fc-swarm-provider's
 * `Call::gated`) may wait as D13 lets them, each wait 60 s at most before
 * the core answers `busy` (freedom-cored's `engine/store_ops.rs`): for a
 * place and its base, together, and, for `check`, for each fetch's charge
 * and then the fetch itself (`shell.swarm_manifest`, 60 s in all), twice
 * over: a check reads `swarm-manifest.json`, then, where the lookup goes on,
 * `freedom-manifest.json` (#1160, freedom-core #672). Their
 * watchdog is those waits, in turn, plus the margin (`storeWatchdogMs`): a
 * healthy core that answers after its waits is never taken for hung.
 *
 * `createSwarmStores({ request })` makes the calls
 * over another sender (a test's simulated core,
 * test/helpers/simulated-swarm-stores-core.js); the module's own
 * `identities`, `history` and `manifest` send to the running core.
 */

const { CoreError, requiresStore, SWARM_STORES } = require('./core-client');
const { WATCHDOG_MARGIN_MS, watchdogMs } = require('./core-deadlines');
const { readPlain, writeTyped, TypedFormError } = require('./swarm-typed');

const IDENTITIES = 'swarm.identities';
const HISTORY = 'swarm.history';
const MANIFEST = 'swarm.manifest';

const BOTH = Object.freeze(['chrome', 'shell']);
const SHELL = Object.freeze(['shell']);

/**
 * D13's bound on each wait of a store op with no total deadline: a place in
 * the swarm thread's gate and its base, together; a fetch's charge; and
 * `shell.swarm_manifest` in all. Past it the core answers `busy` (the fetch:
 * failed).
 */
const STORE_WAIT_MS = 60_000;

// The D13 waits a gated op can make, in turn.
const OWNERS = Object.freeze(['place']);
// A check's two files, one after the other: each fetch's charge, then the
// fetch (#1160).
const CHECK = Object.freeze(['place', 'charge', 'fetch', 'charge', 'fetch']);

function op(members, callers, waits = []) {
  return Object.freeze({ members: Object.freeze(members), callers, waits });
}

/**
 * Each method's ops: their members (the core's names), their callers, and
 * the D13 waits of those that take a place in the swarm thread's gate.
 * Members a site's key (`origin`, `key`), a token, a URL or an outcome are
 * strings to the core, and `eager` and `live` booleans; every other member
 * is the JavaScript value the reference reads.
 */
const OPS = Object.freeze({
  [IDENTITIES]: Object.freeze({
    // The chrome's (feed-store.js `registerFeedStoreIpc`).
    'get-all-origins': op([], BOTH),
    'has-feed-identity': op(['origin'], BOTH),
    'get-identity-mode': op(['origin'], BOTH),
    'get-origin-identities': op(['origin'], BOTH, OWNERS),
    'create-app-scoped-identity': op(['origin', 'options'], BOTH, OWNERS),
    'ensure-ant-wallet-identity': op(['origin', 'options'], BOTH, OWNERS),
    'activate-feed-identity': op(['origin', 'identity_id'], BOTH, OWNERS),
    'set-feed-identity': op([], BOTH),
    'revoke-feed-access': op(['origin'], BOTH),
    // Main's own (D7, D8).
    getOriginIdentityStateWithOwners: op(['key'], SHELL, OWNERS),
    previewAppScopedIdentity: op(['key', 'options'], SHELL, OWNERS),
    createAppScopedIdentityAt: op(['key', 'index', 'options'], SHELL),
    ensureAntWalletIdentity: op(['key', 'options'], SHELL),
    activateIdentity: op(['key', 'identity_id'], SHELL),
    grantFeedAccess: op(['key'], SHELL),
    hasFeedGrant: op(['key'], SHELL),
    assertFeedGrantable: op(['key'], SHELL),
    getEthereumWalletIdentityReferences: op(['wallet_index'], SHELL),
    // The identity a feed's update or entry signs with, and its key's owner
    // (freedom-core #756): main names a fixed feed's publisher from it.
    getFeedSigningIdentity: op(['key', 'name'], SHELL, OWNERS),
  }),
  [HISTORY]: Object.freeze({
    list: op([], BOTH),
    clear: op([], BOTH),
    remove: op(['id'], BOTH),
    // Main's own (core PR K1).
    add: op(['entry'], SHELL),
    update: op(['id', 'updates'], SHELL),
  }),
  [MANIFEST]: Object.freeze({
    check: op(['key', 'url', 'eager'], SHELL, CHECK),
    decide: op(['key', 'token', 'outcome', 'live'], SHELL),
    release: op(['token'], SHELL),
    get: op(['origin'], SHELL),
    'use-individual': op(['origin', 'capability'], SHELL),
    disconnect: op(['origin'], SHELL),
  }),
});

// Every call's `requires`: only a process whose hello echoed the name.
const REQUIRES = requiresStore(SWARM_STORES);

// The classes a store op throws (fc-swarm-provider's `ErrorName`).
const ERROR_CLASSES = Object.freeze({ Error, TypeError, RangeError });

/**
 * The params of `method`'s `op` with `members`, for `caller`: `{ op,
 * ...typed members }`, each member written by `writeTyped`, one that is
 * undefined left out. Throws a TypeError for an op, a member or a caller
 * `OPS` doesn't list, and `writeTyped`'s TypedFormError for a member no
 * store holds.
 *
 * @param {string} method
 * @param {string} name - the op
 * @param {object} [members]
 * @param {'chrome'|'shell'} [caller]
 * @returns {object}
 */
function storeParams(method, name, members = {}, caller = 'shell') {
  const ops = Object.hasOwn(OPS, method) ? OPS[method] : null;
  if (!ops) throw new TypeError(`${method} is no Swarm store method`);
  const spec = typeof name === 'string' && Object.hasOwn(ops, name) ? ops[name] : null;
  if (!spec) throw new TypeError(`${method} has no op ${name}`);
  if (!spec.callers.includes(caller)) {
    throw new TypeError(`${method} ${name} is not for the ${caller}`);
  }
  if (members === null || typeof members !== 'object' || Array.isArray(members)) {
    throw new TypeError(`${method} ${name}: members must be an object`);
  }
  const params = { op: name };
  for (const key of Object.keys(members)) {
    if (!spec.members.includes(key)) {
      throw new TypeError(`${method} ${name} takes no member ${key}`);
    }
    if (members[key] !== undefined) params[key] = writeTyped(members[key]);
  }
  return params;
}

/**
 * The hang watchdog of `method`'s `op`, in ms: the method's immediate one
 * for an op that takes no place in the gate, else each of its D13 waits
 * (`STORE_WAIT_MS`) in turn plus the margin: 75 s for an identity op that
 * reads owners, 315 s for `check`. Throws a TypeError for an op `OPS`
 * doesn't list.
 *
 * @param {string} method
 * @param {string} name - the op
 * @returns {number}
 */
function storeWatchdogMs(method, name) {
  const ops = Object.hasOwn(OPS, method) ? OPS[method] : null;
  const spec = ops && typeof name === 'string' && Object.hasOwn(ops, name) ? ops[name] : null;
  if (!spec) throw new TypeError(`${method} has no op ${name}`);
  if (spec.waits.length === 0) return watchdogMs(method);
  return spec.waits.length * STORE_WAIT_MS + WATCHDOG_MARGIN_MS;
}

/** A malformed answer: the core's fault. */
function malformed(method, why) {
  return new CoreError('internal', `The core's ${method} answer is malformed: ${why}`);
}

/**
 * The core's typed refusals of a user's Swarm change by its own words
 * (fc-swarm-provider's and freedom-cored's constants; design 0015, D17, and
 * freedom-core #701, cored 0.48.0), which carry no data of their own: code
 * (none for an uncoded one), then message, to what they are. `waits`: a
 * change Swarm couldn't apply yet (a signature pending for the site's feed
 * access, the order of its changes uncertain, a manifest journal or a
 * revoke's debt still to be written). `unread`: the Swarm grants, the feed
 * store or the manifest file can't be read (the last uncoded, as a manifest
 * read or its backup's copy throws it). Any other, a failed write and
 * `store_full` among them, keeps its own meaning.
 */
const UNCODED = '';
const TYPED_REFUSALS = Object.freeze({
  busy: Object.freeze({
    "Another change of this site's Swarm feed access waits for a signature; try again": 'waits',
    "This site's Swarm access changed while the change waited; try again": 'waits',
  }),
  storage: Object.freeze({
    "This site's last Swarm permission change waits to be written; try again": 'waits',
    "This site's last Swarm disconnect isn't written yet; try again": 'waits',
    "The Swarm permissions can't be read yet; try again": 'unread',
    "The Swarm feed store can't be read yet; try again": 'unread',
  }),
  [UNCODED]: Object.freeze({
    'swarm-manifest-grants.json could not be read': 'unread',
  }),
});

// What a store op throws when its store or its files failed, or its change
// must wait, rather than its own checks of what it was asked: by code (the
// typed refusals above, a store past its bound), then, uncoded, by message
// (fc-swarm-provider's and freedom-cored's constants, cored 0.48.0: a
// file that couldn't be read or written, the feed store's settlement
// before a manifest save, which prefixes its write's text (keeper.rs
// `ChangeError::Write`) or says the store would pass its bound, a feed
// store write not yet on disk, the manifest world's own internal failure).
// Such an op may have changed the site's grant before it threw (a
// Disconnect's revoke, a manifest's removals, a journal replayed).
//
// Anything else is no failure of the store's files. Most of it comes before
// the op changes anything: a TypeError, a RangeError, an argument's own
// refusal (a label too long), an `identity_taken`. Not all: an identity op
// can write the new identity and its detach before it derives the owners
// its answer lists, and a vault locked by then fails that derivation. Such
// an op changed no connection, so no grant is read back, but the site's
// signer may have changed (feed-store.js `switchingSigner` turns feed
// auto-approve off first, and its warning says so): read the identities
// again before trying it again. A pending journal another op left can also
// be replayed first, then the op refused on its own checks: the grant then
// follows the core's `approval.changed`. A coded refusal the store makes at
// its admission gate (`REFUSED_FIRST`) comes before any replay or change:
// SITE_WAITS, which fc-swarm-provider's `unsettled` (ops/identities.rs) and
// the manifest decide's D17 gate (ops/manifest.rs) each return first.
// CHANGED_WAITS can follow a journal replay, and stays a failure.
const STORE_FAILURE_CODES = new Set(['storage', 'busy', 'store_full']);
const REFUSED_FIRST = Object.freeze({
  busy: new Set(["Another change of this site's Swarm feed access waits for a signature; try again"]),
});
const STORE_FAILURE_TEXTS = new Set([
  'swarm-manifest-grants.json could not be read',
  'swarm-manifest-grants.json and its backup are unreadable',
  'The Swarm feed store could not be written',
  "the feed store's write failed: The Swarm feed store could not be written",
  "the store's file would pass its bound",
  'The Swarm manifest store could not be written',
  'The Swarm grants could not be written',
  'The Swarm grants could not be read',
  "The Swarm feed store's last write isn't on disk yet; try again",
  'Internal error',
]);
const failedInStores = new WeakSet();

/**
 * Whether `err` is a failure a Swarm store op threw from its store or its
 * files (`STORE_FAILURE_CODES`, `STORE_FAILURE_TEXTS`), as opposed to its
 * own validation's refusal or the protocol's error.
 */
function storeFailed(err) {
  return err !== null && typeof err === 'object' && failedInStores.has(err);
}

/**
 * What a store op threw (`{ name, message, code? }`, typed), as an Error of
 * its class, with its code where it had one; anything else is malformed.
 * One of the core's typed refusals (`TYPED_REFUSALS`) says which, as
 * `data: { refusal }` (core/grants.js `refusalOf`).
 */
function thrownError(method, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw malformed(method, 'error_typed is not an object');
  }
  const { name, message, code } = value;
  const extra = Object.keys(value).filter((k) => !['name', 'message', 'code'].includes(k));
  if (
    typeof name !== 'string' ||
    !Object.hasOwn(ERROR_CLASSES, name) ||
    typeof message !== 'string' ||
    (Object.hasOwn(value, 'code') && typeof code !== 'string') ||
    extra.length > 0
  ) {
    throw malformed(method, 'error_typed is not { name, message, code? }');
  }
  const err = new ERROR_CLASSES[name](message);
  if (Object.hasOwn(value, 'code')) err.code = code;
  const table = Object.hasOwn(value, 'code') ? code : UNCODED;
  if (Object.hasOwn(TYPED_REFUSALS, table) && Object.hasOwn(TYPED_REFUSALS[table], message)) {
    err.data = { refusal: TYPED_REFUSALS[table][message] };
  }
  const failed = Object.hasOwn(value, 'code')
    ? STORE_FAILURE_CODES.has(code) && !(Object.hasOwn(REFUSED_FIRST, code) && REFUSED_FIRST[code].has(message))
    : name === 'Error' && STORE_FAILURE_TEXTS.has(message);
  if (failed) failedInStores.add(err);
  return err;
}

/**
 * `method`'s answer read: the result, or what the op threw, thrown again
 * (`thrownError`). Throws `CoreError` `internal` for any other form.
 *
 * @param {string} method
 * @param {*} answer - the request's result
 * @returns {*}
 */
function readStoreAnswer(method, answer) {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
    throw malformed(method, 'not an object');
  }
  const keys = Object.keys(answer);
  if (keys.length !== 1 || (keys[0] !== 'result_typed' && keys[0] !== 'error_typed')) {
    throw malformed(method, 'not { result_typed } or { error_typed }');
  }
  let value;
  try {
    value = readPlain(answer[keys[0]]);
  } catch (err) {
    if (err instanceof TypedFormError) throw malformed(method, err.message);
    throw err;
  }
  if (keys[0] === 'error_typed') throw thrownError(method, value);
  return value;
}

/** The running core's request, or `core_unavailable`. */
function coreRequest(method, params, context, options) {
  const core = require('./core-process').getCoreClient();
  if (!core) throw new CoreError('core_unavailable', 'The identity core is not running');
  return core.request(method, params, context, options);
}

/**
 * The typed calls over `request(method, params, context, options)`, the
 * client's `request` (the running core's by default).
 *
 * Each of `identities`, `history` and `manifest` is `(op, members = {},
 * { caller = 'shell', signal = null, onSent = null } = {})`: `members` the
 * op's own as JavaScript values, `caller` `'chrome'` for a chrome's request
 * main relays, `onSent(id, generation)` the client's, once the request is
 * written (a check's: the ID its `shell.swarm_manifest` names as `for`). It
 * resolves with the op's result, or rejects with what the op threw or the
 * protocol's error (above).
 *
 * @param {{ request?: Function }} [deps]
 */
function createSwarmStores({ request = coreRequest } = {}) {
  const call =
    (method) =>
    async (name, members = {}, { caller = 'shell', signal = null, onSent = null } = {}) => {
      const params = storeParams(method, name, members, caller);
      const answer = await request(
        method,
        params,
        { caller },
        { watchdogMs: storeWatchdogMs(method, name), requires: REQUIRES, signal, onSent }
      );
      return readStoreAnswer(method, answer);
    };
  return Object.freeze({
    identities: call(IDENTITIES),
    history: call(HISTORY),
    manifest: call(MANIFEST),
  });
}

const stores = createSwarmStores();

module.exports = {
  IDENTITIES,
  HISTORY,
  MANIFEST,
  OPS,
  STORE_WAIT_MS,
  identities: stores.identities,
  history: stores.history,
  manifest: stores.manifest,
  createSwarmStores,
  storeFailed,
  storeParams,
  storeWatchdogMs,
  readStoreAnswer,
};

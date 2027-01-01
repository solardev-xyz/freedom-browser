/**
 * The core's deadline classes and main's hang watchdogs (freedom-core design
 * 0001, "Deadlines, cancellation and commit"). Each method's class is the
 * core's method table: `fc_protocol::methods` (crates/fc-protocol/src/
 * methods.rs), rendered as `protocol/schema.json`.
 *
 * - immediate: answered at once, with no deadline;
 * - vault: 30 s from admission, queue time included (the vault queue);
 * - key store: 70 s, off the vault queue, for a request that may wait on
 *   the OS key store's prompt (freedom-core design 0013, T5: main's 60 s
 *   for the helper, its spawn and the relay fit inside);
 * - session: 120 s, or the caller's shorter `deadline_ms` (designs 0004,
 *   0005);
 * - head: `dweb.verify`'s time to the head, 360 s (design 0009, Bounds);
 * - swarm: 300 s, or the caller's shorter `deadline_ms` (design 0015, D5);
 * - idle: no total deadline, only idle bounds: the request runs for as long
 *   as its streams and asks make progress (design 0015, D5 and D13);
 * - device: a request that may drive a Ledger, with no total deadline: each
 *   APDU has its own, which its `shell.ledger_apdu` carries (design 0016,
 *   D7, "The device lane").
 *
 * The core enforces its deadlines and always replies. Main runs only a hang
 * watchdog on every request: the core's deadline + 15 s, or 15 s for an
 * immediate method. When one fires, the core is hung: the client kills it,
 * which fails its pending requests `core_unavailable`, and restarts it; the
 * callers then reconcile (service-client.js, vault-backend.js). An idle
 * method has no total deadline, only the core's idle bounds (design 0015,
 * D13), so it has no total watchdog: its watchdog follows its progress
 * instead (`idleWatchdogMs`). A device-class method's watchdog depends
 * on whether its request drives the device (design 0016, D7): one that
 * doesn't, a vault key's `sign.*` and x402's settle by outcome or by
 * signature, keeps the immediate 15 s, and the one that does gets the
 * lane's watchdog, which each APDU resets (`deviceWatchdogMs`,
 * `apduWatchdogMs`); `safe.sign_owner` and `safe.message_sign` read the
 * chain first, so each adds the chain machine's 120 s: 135 s for vault
 * owners, 7 minutes and 15 s for a Ledger owner until its first APDU. A
 * phone owner's (cored 0.35.0; design 0016, "Phone owners") isn't a device
 * request: the core answers it once the owner's phone job is open, so it
 * keeps the vault owners' 135 s, and the phone's wait is the job's own 5
 * minutes, which the core holds.
 * The table is kept whole, but `core.hello` and `core.shutdown` are the
 * client's own: its 10 s handshake timeout and 3 s shutdown grace bound
 * them instead.
 *
 * Main's copy, checked against the core's file when it is found
 * (core-deadlines.test.js). It holds the rows the file marks
 * `"protocol": 2` too: `dweb.verify` and `dweb.forget` (design 0009,
 * amendment 3), and `swarm.body` and `swarm.publish` (design 0015, D5). The
 * core serves them only on a protocol-2 connection, which is the one main
 * asks for (core-process.js). dweb-verify.js sends the first two with the
 * same watchdogs.
 */

/** The watchdog's margin past the core's deadline. */
const WATCHDOG_MARGIN_MS = 15_000;
/** An immediate method's watchdog: it has no deadline, only the margin. */
const IMMEDIATE_WATCHDOG_MS = WATCHDOG_MARGIN_MS;
/** The vault queue's deadline. */
const VAULT_DEADLINE_MS = 30_000;
/** The key-store class's deadline (design 0013, T5). */
const KEY_STORE_DEADLINE_MS = 70_000;
/** A session's deadline, and the longest `deadline_ms` it takes. */
const SESSION_DEADLINE_MS = 120_000;
/** The time to the head (design 0009, Bounds: `dweb.verify`'s `head`
 * deadline kind). */
const HEAD_DEADLINE_MS = 360_000;
/** A Swarm request's deadline (design 0015, D5: the `swarm` kind), and the
 * longest `deadline_ms` it takes. */
const SWARM_DEADLINE_MS = 300_000;

const IMMEDIATE = 'immediate';
const VAULT = 'vault';
const KEY_STORE = 'key_store';
const SESSION = 'session';
const HEAD = 'head';
const SWARM = 'swarm';
const IDLE = 'idle';
const DEVICE = 'device';

/** Every method the core serves, by class, in the core's table order. */
const METHOD_CLASSES = Object.freeze({
  'core.hello': IMMEDIATE,
  'core.shutdown': IMMEDIATE,
  // cored-v0.50.0 (freedom-core #707): an app's report that it went to the
  // background or came back, which locks the vault after five minutes
  // away. It is the engine's in an app; a desktop main never sends it.
  'host.lifecycle': IMMEDIATE,
  'vault.status': IMMEDIATE,
  'vault.lock': IMMEDIATE,
  'vault.touch': IMMEDIATE,
  'vault.unlock': VAULT,
  'vault.verify_password': VAULT,
  'vault.change_password': VAULT,
  'vault.delete': VAULT,
  'vault.export_mnemonic': VAULT,
  'vault.export_private_key': VAULT,
  'vault.create': VAULT,
  'vault.import': VAULT,
  'vault.reconcile': VAULT,
  // Design 0013's quick unlock (cored-v0.17.0, PRF-1c): the vault password
  // in the core's key store. `enroll` is main's own (`shell`); the rest are
  // the chrome's alone. All but `status` wait for the vault worker. Main
  // sends none of them yet (PRF-2).
  'quick_unlock.enroll': VAULT,
  'quick_unlock.unlock': VAULT,
  'quick_unlock.export_mnemonic': VAULT,
  'quick_unlock.export_private_key': VAULT,
  'quick_unlock.status': IMMEDIATE,
  'quick_unlock.disable': VAULT,
  // Design 0013's set-A stores (cored-v0.23.0, PRF-5), served once main
  // names the store in the hello's `store_moved`: the RPC API keys in the
  // core's secrets file (`rpc_api_keys`) and `vault-meta.json`'s accounts
  // (`vault_meta`). Both wait for the vault worker. Main sends none of them
  // yet (PRF-6).
  'secrets.rpc_api_keys': VAULT,
  'secrets.rpc_api_key_status': VAULT,
  'secrets.set_rpc_api_key': VAULT,
  'secrets.remove_rpc_api_key': VAULT,
  'accounts.list': VAULT,
  'accounts.meta': VAULT,
  'accounts.active': VAULT,
  'accounts.add_mnemonic': VAULT,
  // cored-v0.44.0: an account at a path the user chose (freedom-browser
  // #1095).
  'accounts.preview_path': VAULT,
  'accounts.add_at_path': VAULT,
  'accounts.preview_import': VAULT,
  'accounts.import': VAULT,
  'accounts.add_ledger': VAULT,
  'accounts.add_remote': VAULT,
  'accounts.record_address_check': VAULT,
  'accounts.add_safe': VAULT,
  'accounts.mark_safe_deployed': VAULT,
  'accounts.set_active': VAULT,
  'accounts.rename': VAULT,
  'accounts.remove': VAULT,
  // cored-v0.47.0: which account the core signs as, by index or address
  // (freedom-core #696).
  'accounts.resolve': VAULT,
  'nodes.write_identity': VAULT,
  'nodes.op_status': VAULT,
  'nodes.seal_radicle_key': IMMEDIATE,
  // Design 0013, 5.4c (cored-v0.38.0, PRF-7g and PRF-7h): Bee's keystore
  // password handed to antd as a one-use file, that file removed, and
  // #946's seal or config.yaml's line adopted into the core's entry. Main's
  // own (ant-manager.js, at each Ant start), on the core's Bee thread, off
  // the vault queue, under the key-store class.
  'nodes.bee_handoff': KEY_STORE,
  'nodes.bee_handoff_done': KEY_STORE,
  'nodes.adopt_bee_password': KEY_STORE,
  'keys.generate_mnemonic': IMMEDIATE,
  'keys.validate_mnemonic': IMMEDIATE,
  // cored-v0.44.0: the address an import would give (freedom-browser #1107).
  'keys.preview_import': IMMEDIATE,
  'keys.addresses': IMMEDIATE,
  'keys.radicle_did': IMMEDIATE,
  // cored-v0.30.0 (design 0016, LDG-2, D7): a `sign.*` request may drive
  // a Ledger (`key: { kind: 'ledger', index }`), so the rows take the
  // `device` class. Until LDG-3 main signs only with the vault's keys,
  // whose requests keep the immediate 15 s (`watchdogMs`).
  'sign.transaction': DEVICE,
  'sign.message': DEVICE,
  'sign.typed_data': DEVICE,
  // cored-v0.30.0 (design 0016, LDG-2's L3): a Ledger's discovery and the
  // adding of one of its accounts, each on the device lane, the chrome's
  // and main's, writing `vault-meta.json` once `vault_meta` is moved. Main
  // sends neither yet (LDG-3).
  'ledger.accounts': DEVICE,
  'ledger.add': DEVICE,
  'typed_data.hash': IMMEDIATE,
  'naming.configure': IMMEDIATE,
  'naming.availability': IMMEDIATE,
  'naming.resolve_content': SESSION,
  'naming.resolve_address': SESSION,
  'naming.resolve_reverse': SESSION,
  'naming.resolve_tezos': SESSION,
  'naming.invalidate_content': IMMEDIATE,
  'naming.invalidate_tezos': IMMEDIATE,
  // Design 0012's approvals (cored-v0.14.0, APR-3): main mints and spends
  // its tokens through the first four (APB-1). cored-v0.16.0 adds two
  // methods, both `page` only: `approval.radicle_write` (a page's Radicle
  // write counted in R-6) and `approval.remember` (a device send's "Always
  // allow", from `approval.spend`'s receipt).
  'approval.issue': IMMEDIATE,
  'approval.discard': IMMEDIATE,
  'approval.spend': IMMEDIATE,
  'approval.end': IMMEDIATE,
  'approval.check': IMMEDIATE,
  'approval.grant': IMMEDIATE,
  'approval.revoke': IMMEDIATE,
  'approval.touch': IMMEDIATE,
  // Asked by radicle-provider-ipc.js before a rule-answered write.
  'approval.radicle_write': IMMEDIATE,
  'approval.grants': IMMEDIATE,
  'approval.forget_account': IMMEDIATE,
  // Sent by page-core-sends.js once a device's flagged send is recorded.
  'approval.remember': IMMEDIATE,
  // cored-v0.18.0 (design 0012): the phone payment jobs (PHN-1), which every
  // caller may send; x402's authorization and settlement under the core's
  // caps (X402-1), main's own (`shell`); and a page's EIP-1193 request
  // (APR-5b), `page` only. Main sends the phone jobs (PHN-2) and x402's
  // (X402-2), and `eip1193.request` from APB-4a (page/page-eip1193.js).
  // The core's class for `eip1193.request` is `Steps`: a session's 120 s
  // outside its own prompts, none while one is open. Main gives it a
  // session's watchdog, held while main answers one of its prompts
  // (service-client.js `holdWatchdog`).
  'phone.job': IMMEDIATE,
  'phone.sent': IMMEDIATE,
  'phone.result': SESSION,
  'x402.authorize': IMMEDIATE,
  // cored-v0.30.0 (design 0016, LDG-2's L5): a settle may sign on a Ledger
  // (`{ reservation, typed_data }`), so it takes the `device` class. Until
  // LDG-3 main settles only by outcome or with a device's signature, whose
  // requests keep the immediate 15 s.
  'x402.settle': DEVICE,
  // cored-v0.19.0 (freedom-core #393): the narrowing of an x402 cap, from
  // the chrome and main (`shell`). Main sends it from X402-2b.
  'x402.update': IMMEDIATE,
  // cored-v0.23.0 (design 0013, PRF-5): the other three set-A stores,
  // `safe_pending`, `payments` and `intents`, under the same `store_moved`
  // names, all answered at once. Main sends none of them yet (PRF-6).
  'safe_pending.get': IMMEDIATE,
  'safe_pending.set': IMMEDIATE,
  'safe_pending.clear': IMMEDIATE,
  'safe_pending.list': IMMEDIATE,
  // cored-v0.30.0 (design 0016, SAFE-2's S2 and S3): a Safe in the core.
  // `safe.create` writes its record on the vault queue; `safe.status`,
  // `safe.deploy` and `safe.deployed` read the chain (the `session` class)
  // and may mark the record verified or deployed; `safe.pending` and
  // `safe.discard` are the pending board's, answered at once. All are the
  // chrome's and main's but `safe.deployed`, main's alone after its
  // receipt. `safe.prepare` and `safe.propose` build and propose a Safe
  // transaction from the chain's reads (`session`), a page's, the chrome's
  // and main's. Main sends none of them yet (SAFE-3's PRs 3 to 9).
  'safe.create': VAULT,
  'safe.status': SESSION,
  'safe.deploy': SESSION,
  'safe.deployed': SESSION,
  'safe.pending': IMMEDIATE,
  'safe.discard': IMMEDIATE,
  'safe.prepare': SESSION,
  'safe.propose': SESSION,
  // cored-v0.31.0 (design 0016, SAFE-2's S4 to S6), pinned from 0.32.0
  // (SAFE-3). `safe.execute` reads the setup and the nonce first (`session`)
  // and answers the executor's prepared send, the chrome's and main's;
  // `safe.executed`, main's alone after its broadcast, reads no chain. A
  // page's Safe message: `safe.message_start` is the page's alone and
  // reads the chain (`session`); the board's calls are the chrome's and
  // main's, `safe.message_sign` reading the chain before each owner's
  // signature (`device`: a Ledger owner signs on the lane), the other three
  // answered at once. `safe.sign_owner`, the chrome's and main's, signs a
  // proposed SafeTx after its reads, a Ledger owner on the lane
  // (`device`). The two `device` rows' watchdog is `deviceWatchdogMs`'s,
  // from main's record of the owner: a phone owner's is no device request
  // (its request answers once its phone job is open: 135 s). Main sends none of them yet (SAFE-3's
  // PRs 3 to 9).
  'safe.execute': SESSION,
  'safe.executed': IMMEDIATE,
  'safe.message_start': SESSION,
  'safe.message_sign': DEVICE,
  'safe.message_state': IMMEDIATE,
  'safe.message_cancel': IMMEDIATE,
  'safe.message_complete': IMMEDIATE,
  'safe.sign_owner': DEVICE,
  'payments.append': IMMEDIATE,
  'payments.update': IMMEDIATE,
  'payments.mark_confirmed': IMMEDIATE,
  'payments.mark_failed': IMMEDIATE,
  'payments.mark_dropped': IMMEDIATE,
  'payments.set_dropped_seen': IMMEDIATE,
  'payments.pending': IMMEDIATE,
  'payments.get_recent': IMMEDIATE,
  'payments.get_by_id': IMMEDIATE,
  'payments.get_count': IMMEDIATE,
  'payments.clear': IMMEDIATE,
  'intents.commit': IMMEDIATE,
  'intents.handoff': IMMEDIATE,
  'intents.outcome': IMMEDIATE,
  'intents.settle': IMMEDIATE,
  'intents.void': IMMEDIATE,
  'intents.retire': IMMEDIATE,
  'intents.track': IMMEDIATE,
  'intents.withdraw_origin': IMMEDIATE,
  'intents.compact': IMMEDIATE,
  'intents.get': IMMEDIATE,
  'intents.by_key': IMMEDIATE,
  'intents.held': IMMEDIATE,
  'intents.list': IMMEDIATE,
  'intents.held_nonces': IMMEDIATE,
  'intents.usage': IMMEDIATE,
  'intents.void_refusal': IMMEDIATE,
  // cored-v0.48.0 (freedom-core #700): the core's own bounded reads of the
  // held intents, a page of summaries and one intent's calldata and hash
  // history in pages, so no one intent's whole view keeps the others from
  // being listed (wallet/intent-store.js).
  'intents.held_page': IMMEDIATE,
  'intents.fields': IMMEDIATE,
  'intents.hashes': IMMEDIATE,
  'eip1193.request': SESSION,
  'dweb.open': SESSION,
  'dweb.verify': HEAD,
  'dweb.forget': IMMEDIATE,
  // cored-v0.29.0 (design 0015, SWM-4, D5): `window.swarm`'s backend.
  // `swarm.request` is a page's (`page` only) and `swarm.feed` main's,
  // `swarm.stamps` and `swarm.upload_status` the chrome's and main's, all
  // under the `swarm` deadline. `swarm.body` (the streamed body of one of
  // the core's `shell.swarm_api` calls) and `swarm.publish` (main's own
  // uploads) are main's, with idle bounds only, at protocol 2 only. The
  // stores' ops, `swarm.identities` and `swarm.history` (the chrome's and
  // main's) and `swarm.manifest` (main's), are answered at once. Main sends
  // them on the core's Swarm backend only (from SWM-7's flip); its own
  // `swarm.publish`, `swarm.stamps` and `swarm.upload_status` go through
  // core/swarm-own-calls.js (SWM-8), `swarm.publish`'s watchdog moved on by
  // its progress (core/swarm-shell.js). cored 0.45.0 (#1416, freedom-core
  // #681): `swarm.describe`, a page's (`page` only) like `swarm.request`,
  // is main's description of a page's `swarm_addBatch` before its prompt.
  'swarm.request': SWARM,
  'swarm.describe': SWARM,
  'swarm.body': IDLE,
  'swarm.publish': IDLE,
  'swarm.feed': SWARM,
  'swarm.stamps': SWARM,
  'swarm.upload_status': SWARM,
  'swarm.identities': IMMEDIATE,
  'swarm.history': IMMEDIATE,
  'swarm.manifest': IMMEDIATE,
  // cored-v0.52.0 (freedom-core #788; design 0005, "Built-in chains and
  // tokens"): the chains and tokens every app has built in, from constants,
  // answered at once; main reads it at each handshake
  // (networks/core-builtins.js).
  'builtins.list': IMMEDIATE,
  'chain.configure': IMMEDIATE,
  'chain.availability': IMMEDIATE,
  'chain.request': SESSION,
  'chain.fee_quote': SESSION,
  'chain.fee_reference': SESSION,
  'chain.broadcast': SESSION,
  'chain.html': SESSION,
});

/** The methods the core serves only at protocol 2, the rows its file marks
 * `"protocol": 2` (design 0009, amendment 3; design 0015, D5), in the
 * table's order. */
const PROTOCOL_2_METHODS = Object.freeze([
  'dweb.verify',
  'dweb.forget',
  'swarm.body',
  'swarm.publish',
]);

/** The methods that take `expect: { address, kind }`, the signer the caller
 * approved, and refuse `signer_changed` for another (freedom-core #702,
 * design 0013, "The expected signer"; cored 0.48.0): the rows its file marks
 * `"expect": true`, in the table's order. */
const EXPECT_METHODS = Object.freeze([
  'sign.transaction',
  'sign.message',
  'sign.typed_data',
  'phone.job',
  'x402.authorize',
  'safe.deploy',
  'safe.propose',
  'safe.execute',
  'safe.message_start',
  'safe.message_sign',
  'safe.sign_owner',
]);

/** The core's own bounds on an idle request's asks of main (design 0015,
 * D13; fc-swarm-provider's `ask_bound`): 60 s without progress, and 300 s
 * for a whole node reply, which shows the core no progress while main
 * reads it, from the ask or from the terminal of the body a call streams. */
const ASK_IDLE_MS = 60_000;
const ASK_REPLY_MS = 300_000;

/**
 * An idle request's watchdog: design 0001's hang watchdog for a request
 * with no total deadline, the core's bounds above plus the margin, each
 * counted from the progress that gives it. It is armed with `progress` as
 * the request is sent (service-client.js, `idleWatchdogMs`), and each later
 * progress sets its deadline to the later of what it was and now plus its
 * bound (`ServiceClient#watchdogProgress`). Nothing holds it: a hold would
 * leave a core that never cancels a stuck POST unbounded.
 *
 * - `swarm.body`: `progress`, 75 s, for the core's head, data or terminal
 *   and main's credit (the client counts those itself), and for main's
 *   frames and the core's credit on that upload's part (D13's one timer
 *   for the two). It ends at the body's terminal, not its head.
 * - `swarm.publish`: `progress`, 75 s, for each of the core's asks naming
 *   it, a cancel, main's answers, and the frames of a stream open under
 *   it; `whole_call`, 315 s, for the ask of a whole `shell.swarm_api`
 *   call; `body_end`, 315 s, for the terminal of the body a streaming call
 *   sends (its `swarm.body`'s). It ends at its response.
 */
const IDLE_WATCHDOGS = Object.freeze({
  'swarm.body': Object.freeze({ progress: ASK_IDLE_MS + WATCHDOG_MARGIN_MS }),
  'swarm.publish': Object.freeze({
    progress: ASK_IDLE_MS + WATCHDOG_MARGIN_MS,
    whole_call: ASK_REPLY_MS + WATCHDOG_MARGIN_MS,
    body_end: ASK_REPLY_MS + WATCHDOG_MARGIN_MS,
  }),
});

/** Whether `method` is an idle method: no total deadline, only idle
 * bounds (design 0015, D5), so main sends it only with its idle watchdog. */
function isIdleMethod(method) {
  return Object.hasOwn(METHOD_CLASSES, method) && METHOD_CLASSES[method] === IDLE;
}

/**
 * An idle request's watchdog bound, in ms, after progress of kind `after`
 * (IDLE_WATCHDOGS): what main sends it with (`progress`), and what each
 * later progress of that kind gives it. Throws for a method that isn't
 * idle, whose watchdog is `watchdogMs`'s, and for a kind of progress the
 * method doesn't have.
 * @param {string} method
 * @param {'progress'|'whole_call'|'body_end'} [after]
 * @returns {number}
 */
function idleWatchdogMs(method, after = 'progress') {
  const bounds = isIdleMethod(method) ? IDLE_WATCHDOGS[method] : undefined;
  if (!bounds) throw new Error(`${method} is not an idle method: its watchdog is watchdogMs's`);
  if (!Object.hasOwn(bounds, after)) throw new Error(`${method} has no ${after} watchdog bound`);
  return bounds[after];
}

/** The device-class methods whose every request drives the device (design
 * 0016, D7): main has no form of them that keeps the immediate watchdog. */
const DEVICE_ONLY = Object.freeze(['ledger.accounts', 'ledger.add']);

/** The device lane's longest wait in its queue (design 0016, "The device
 * lane"; the core's `MAX_QUEUE_WAIT`): no request waits longer for its
 * first `shell.ledger_apdu`. */
const LANE_QUEUE_MS = 300_000;

/** The two exchange deadlines a `shell.ledger_apdu` carries as
 * `deadline_ms` (design 0016, `shell.ledger_apdu`): 15 s, or 5 minutes for
 * the APDU that waits for the user to confirm. */
const APDU_DEADLINES_MS = Object.freeze([15_000, 300_000]);

/** The Safe methods that sign with an owner, and so may drive the device
 * for a Ledger owner (design 0016, D7): the `device` class's two Safe rows
 * (cored-v0.31.0), after the verified setup reads, under the chain
 * machine's 120 s, that come before each owner's signature. Whether one
 * drives the device is main's record of the owner its params name
 * (`ledgerOwner`), never its params alone. */
const SAFE_OWNER_METHODS = Object.freeze(['safe.sign_owner', 'safe.message_sign']);

/** Whether `method` may drive the device (design 0016, D7): one of the
 * `device` class. Its watchdog is `deviceWatchdogMs`'s, from its params
 * (and, for the two Safe owner methods, main's record of the owner). */
function isDeviceMethod(method) {
  return Object.hasOwn(METHOD_CLASSES, method) && METHOD_CLASSES[method] === DEVICE;
}

/**
 * Whether a request drives the device (design 0016, "The device lane"), as
 * main sees from its method and params: a `sign.*` whose `key.kind` is
 * `"ledger"`; every `ledger.accounts` and `ledger.add`; `x402.settle`'s
 * Ledger form, `{ reservation, typed_data }`; and a `safe.sign_owner` or
 * `safe.message_sign` whose `owner` is a Ledger's, which main tells from
 * its record (`ledgerOwner`), since the params name only the owner's index.
 * Without an `owner` those sign with the vault owners, whatever
 * `ledgerOwner` says. Any other request of these methods doesn't. Throws
 * for any other method: it is never a device request.
 * @param {string} method
 * @param {object} params - the request's params, as main sends them
 * @param {{ ledgerOwner?: boolean }} [options]
 * @returns {boolean}
 */
function drivesDevice(method, params, { ledgerOwner = false } = {}) {
  if (!isDeviceMethod(method)) {
    throw new Error(`${method} is not a device-class method: its watchdog is watchdogMs's`);
  }
  if (SAFE_OWNER_METHODS.includes(method)) return ledgerOwner === true && params?.owner != null;
  if (DEVICE_ONLY.includes(method)) return true;
  if (method === 'x402.settle') return params?.typed_data !== undefined;
  return params?.key?.kind === 'ledger';
}

/**
 * A device-class request's hang watchdog as it is sent, in ms, picked from
 * its method and params (design 0016, D7, "Deadlines, cancel and
 * unplugging"):
 * - a request that drives the device (`drivesDevice`): the lane's longest
 *   wait in the queue plus the margin, 5 minutes and 15 s, until a
 *   `shell.ledger_apdu` first names it; for a Ledger owner's
 *   `safe.sign_owner` or `safe.message_sign`, its setup reads' 120 s more,
 *   7 minutes and 15 s. It goes as the client's resettable watchdog
 *   (service-client.js `deviceWatchdogMs`), and from each
 *   `shell.ledger_apdu` on, each APDU and each answer to one resets it to
 *   that APDU's `apduWatchdogMs`;
 * - any other: the immediate 15 s, a vault key's `sign.*` and x402's
 *   settle by outcome or by signature, or for `safe.sign_owner` and
 *   `safe.message_sign` with vault owners, the chain machine's 120 s plus
 *   the margin, 135 s. It goes as the client's plain watchdog.
 *
 * Throws for a method outside the device class, whose watchdog is
 * `watchdogMs`'s.
 * @param {string} method
 * @param {object} params - the request's params, as main sends them
 * @param {{ ledgerOwner?: boolean }} [options] - whether a Safe method's
 *   `owner` is a Ledger's, from main's record of it
 * @returns {number}
 */
function deviceWatchdogMs(method, params, { ledgerOwner = false } = {}) {
  const device = drivesDevice(method, params, { ledgerOwner });
  const reads = SAFE_OWNER_METHODS.includes(method) ? SESSION_DEADLINE_MS : 0;
  return reads + (device ? LANE_QUEUE_MS : 0) + WATCHDOG_MARGIN_MS;
}

/**
 * The watchdog a device request's `shell.ledger_apdu` gives it, in ms: the
 * APDU's `deadline_ms` plus the margin, 30 s, or 5 minutes and 15 s for
 * the APDU that waits for the user (design 0016, "The device lane"). Main
 * resets the request's watchdog to it when the APDU arrives and again when
 * main answers it (service-client.js `watchdogReset`). Throws for a
 * `deadline_ms` that is neither of the two.
 * @param {number} deadlineMs - the APDU's `deadline_ms`
 * @returns {number}
 */
function apduWatchdogMs(deadlineMs) {
  if (!APDU_DEADLINES_MS.includes(deadlineMs)) {
    throw new TypeError("An APDU's deadline_ms is 15000 or 300000");
  }
  return deadlineMs + WATCHDOG_MARGIN_MS;
}

/** `longest`, or the caller's own `deadline_ms` where it is shorter. */
function ownDeadline(deadlineMs, longest) {
  const own = Number.isSafeInteger(deadlineMs) && deadlineMs >= 0;
  return own ? Math.min(deadlineMs, longest) : longest;
}

/**
 * A request's hang watchdog, in ms. A method the core doesn't serve is
 * refused at once (`unknown_method`), so it gets an immediate one.
 *
 * An idle method (`swarm.body`, `swarm.publish`) has no total deadline,
 * only design 0015's D13 bounds by progress, so it has no total watchdog:
 * asking for one throws. Its watchdog follows its progress
 * (`idleWatchdogMs`), and the client refuses to send it without that.
 *
 * A device-class method (design 0016, D7) gets the immediate 15 s, the
 * watchdog of a request that doesn't drive the device (its own keys'
 * `sign.*`, x402's settle by outcome or by signature): this takes no
 * params, so it can't tell the other kind. A request that drives the
 * device gets `deviceWatchdogMs` instead, from its params. A `ledger.*`
 * request always drives it, so asking for its watchdog here throws, and
 * none goes out under 15 s. So does asking for `safe.sign_owner`'s or
 * `safe.message_sign`'s: their setup reads come first, and whether one
 * drives the device is main's record of its owner, so theirs is
 * `deviceWatchdogMs`'s, 135 s at the least, never 15 s.
 * @param {string} method
 * @param {number} [deadlineMs] - a session or Swarm request's own
 *   `deadline_ms`
 * @returns {number|null}
 */
function watchdogMs(method, deadlineMs) {
  switch (METHOD_CLASSES[method]) {
    case VAULT:
      return VAULT_DEADLINE_MS + WATCHDOG_MARGIN_MS;
    case KEY_STORE:
      return KEY_STORE_DEADLINE_MS + WATCHDOG_MARGIN_MS;
    case SESSION:
      return ownDeadline(deadlineMs, SESSION_DEADLINE_MS) + WATCHDOG_MARGIN_MS;
    case HEAD:
      return HEAD_DEADLINE_MS + WATCHDOG_MARGIN_MS;
    case SWARM:
      return ownDeadline(deadlineMs, SWARM_DEADLINE_MS) + WATCHDOG_MARGIN_MS;
    case IDLE:
      throw new Error(
        `${method} is an idle method: its watchdog follows its progress (idleWatchdogMs, design 0015, D13)`
      );
    case DEVICE:
      if (DEVICE_ONLY.includes(method)) {
        throw new Error(
          `${method} drives the device: its watchdog is deviceWatchdogMs's (design 0016, D7)`
        );
      }
      if (SAFE_OWNER_METHODS.includes(method)) {
        throw new Error(
          `${method} reads the chain before an owner's signature: its watchdog is deviceWatchdogMs's, from main's record of the owner (design 0016, D7)`
        );
      }
      return IMMEDIATE_WATCHDOG_MS;
    default:
      return IMMEDIATE_WATCHDOG_MS;
  }
}

module.exports = {
  WATCHDOG_MARGIN_MS,
  IMMEDIATE_WATCHDOG_MS,
  VAULT_DEADLINE_MS,
  KEY_STORE_DEADLINE_MS,
  SESSION_DEADLINE_MS,
  HEAD_DEADLINE_MS,
  SWARM_DEADLINE_MS,
  ASK_IDLE_MS,
  ASK_REPLY_MS,
  METHOD_CLASSES,
  PROTOCOL_2_METHODS,
  EXPECT_METHODS,
  IDLE_WATCHDOGS,
  DEVICE_ONLY,
  LANE_QUEUE_MS,
  APDU_DEADLINES_MS,
  SAFE_OWNER_METHODS,
  isIdleMethod,
  idleWatchdogMs,
  watchdogMs,
  isDeviceMethod,
  drivesDevice,
  deviceWatchdogMs,
  apduWatchdogMs,
};

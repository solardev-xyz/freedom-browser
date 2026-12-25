/**
 * The single module every vault and key consumer imports (freedom-core
 * design 0001, "Migration in freedom-browser"). It talks to freedom-cored
 * through the CoreClient; no key material is kept here.
 *
 * - Secret fields travel as base64 of their UTF-8 bytes (`Buffer.from(s,
 *   'utf8')`, as passworder does), and come back the same way (`mnemonic_b64`)
 *   or as `private_key_hex`.
 * - Core errors become `Error`s with the JS message (the core sends the
 *   parity strings) and a `code`. The key store's and the secrets file's
 *   errors (design 0013) get main's own message, a cause and a way forward
 *   (key-store-messages.js), with the core's `code` and `data` kept.
 * - Vault mutations run one at a time (design 0001, "Reconciliation"), so
 *   the `vault.status` recorded before each belongs to exactly that
 *   operation. If the core dies before replying, this waits for the
 *   restarted core and asks `vault.reconcile` whether the mutation committed.
 *   If the core can't come back, the operation stays pending: it is settled,
 *   with its continuation, as soon as the core is ready again, and no other
 *   mutation runs before that.
 * - Every request runs under its method's hang watchdog (core-deadlines.js):
 *   15 s for an immediate method, 45 s on the vault queue. A core that hangs
 *   past it is killed and restarted, which fails the request
 *   `core_unavailable`, so a mutation reconciles as after a crash. A
 *   request that drives a Ledger (design 0016) goes only through
 *   `ledgerCall`, under the device watchdog its params give it, and so
 *   does a Safe owner's signature (SAFE-3), whose watchdog main's record
 *   of the owner decides too. A Ledger key's `sign.*` (LDG-3) is sent so
 *   by `deviceCall`, opened in main's
 *   relay for the core's `shell.ledger_apdu` (ledger-relay.js) as it is
 *   written.
 */

const log = require('../logger');
const { getCoreClient, getLedgerRelay } = require('./core-process');
const {
  SAFE_OWNER_METHODS,
  deviceWatchdogMs,
  drivesDevice,
  isDeviceMethod,
  watchdogMs,
} = require('./core-deadlines');
const { keyStoreMessage } = require('./key-store-messages');
const { requiresStore, requiresSafe3, isStateUnknown } = require('./core-client');
const { coreSafeCode } = require('../wallet/safe/errors');

const CORE_UNAVAILABLE = 'core_unavailable';
// A write whose answer didn't come back (`core_unavailable`: the core died
// or hung with it written), or came back as a success whose state is
// unknown (`state_unknown`, freedom-core #697: too large for one frame):
// either way it may have committed, and it is reconciled, never sent again.
const lostReply = (err) => err?.code === CORE_UNAVAILABLE || isStateUnknown(err);
// The intent journal is the core's (design 0013, PRF-6(b)): its requests go
// only to a core whose hello echoed `intents`.
const INTENTS = Object.freeze({ requires: requiresStore('intents') });
// payment-history.sqlite is the core's (design 0013, PRF-6(c)): its requests
// go only to a core whose hello echoed `payments`.
const PAYMENTS = Object.freeze({ requires: requiresStore('payments') });
// The JavaScript classes a payment-history refusal names (`data.name`).
const PAYMENT_ERROR_CLASSES = Object.freeze({ Error, TypeError, RangeError, SyntaxError });
// `vault-meta.json` is the core's (design 0013, PRF-6(a)): its requests,
// and `vault.create`'s and `vault.import`'s, which write it with the vault,
// go only to a core whose hello echoed `vault_meta`.
const VAULT_META = requiresStore('vault_meta');
// `safe-pending.json` is the core's (design 0013, PRF-6(d)): its requests go
// only to a core whose hello echoed `safe_pending`.
const SAFE_PENDING = requiresStore('safe_pending');
// A Safe's requests that read or write `safe-pending.json` through the
// core's store (design 0016, SAFE-3): they read the Safe's record from
// `vault-meta.json` too, so they go only to a core whose hello echoed both.
const SAFE_RECORD_AND_PENDING = (hello) => VAULT_META(hello) && SAFE_PENDING(hello);
// A site's `safe.propose` (design 0016, SAFE-3's C1): only to a core that
// took the hello's `safe3` too, under which its page's `safe-send` binds
// the SafeTx the core built before the page's prompt.
const SITE_SAFE_PROPOSE = (hello) => SAFE_RECORD_AND_PENDING(hello) && requiresSafe3(hello);
// The RPC-key requests' `requires` (PRF-6(e)).
const RPC_KEYS = Object.freeze({ requires: requiresStore('rpc_api_keys') });
// The mutations that write vault-meta.json with the vault, and so their
// reconcile too.
const META_OPS = new Set(['create', 'import']);
// @scure/bip39 strengths (bits) and their word counts.
const WORDS_BY_STRENGTH = { 128: 12, 160: 15, 192: 18, 224: 21, 256: 24 };

class VaultBackendError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'VaultBackendError';
    this.code = code;
    this.data = data;
  }
}

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** `b64(text)` for a secret: the UTF-8 copy is wiped once encoded, not
 * left to the garbage collector (the request needs only the base64). */
function wipedB64(text) {
  const bytes = Buffer.from(text, 'utf8');
  try {
    return bytes.toString('base64');
  } finally {
    bytes.fill(0);
  }
}

function unb64(value) {
  return Buffer.from(value, 'base64').toString('utf8');
}

/**
 * An exported recovery phrase, with its BIP-39 passphrase ('' for none): the
 * words alone open another wallet, with no error to show it.
 */
function recoveryPhrase(result) {
  return {
    mnemonic: unb64(result.mnemonic_b64),
    passphrase: typeof result.passphrase_b64 === 'string' ? unb64(result.passphrase_b64) : '',
  };
}

function client() {
  const core = getCoreClient();
  if (!core) throw new VaultBackendError(CORE_UNAVAILABLE, 'The identity core is not running');
  return core;
}

/**
 * Sends to the process `to` names (a client generation, core/chain.js
 * `chainServingGeneration`), failing unsent if it no longer serves, or,
 * with none, to the current one (waiting for one that is starting).
 */
function sendTo(to, method, params, context, options) {
  const core = client();
  return to ? core.requestTo(to, method, params, context, options) : core.request(method, params, context, options);
}

/**
 * Whether `page` is a PageContext the core can decode (fc-protocol's
 * `PageContext`): `origin` and `top_origin` strings, `frame` and
 * `navigation` unsigned integers, `agent` a boolean or absent, and
 * `transport_key` (cored 0.21.0, for a DNS name over IPNS) a string or
 * absent. The core reads any other as a protocol error and exits, failing
 * every request in flight. A keyless document has no key to send: from cored 0.18.0 the core
 * answers an empty `origin` `invalid_argument` on every page method but
 * `eip1193.request`, and main sends no page method for one (the page
 * providers refuse it first).
 */
function decodablePage(page) {
  return (
    typeof page === 'object' &&
    typeof page.origin === 'string' &&
    typeof page.top_origin === 'string' &&
    Number.isSafeInteger(page.frame) &&
    page.frame >= 0 &&
    Number.isSafeInteger(page.navigation) &&
    page.navigation >= 0 &&
    (page.agent == null || typeof page.agent === 'boolean') &&
    (page.transport_key == null || typeof page.transport_key === 'string')
  );
}

/** A request's context: main itself (`shell`), the chrome's relayed
 * (`'chrome'`), or a page's with its PageContext (`call`). */
function contextOf(page) {
  if (page === 'chrome') return { caller: 'chrome' };
  if (!page) return { caller: 'shell' };
  if (decodablePage(page)) return { caller: 'page', page };
  throw new VaultBackendError('invalid_argument', 'A page request needs its page’s context');
}

/** A request's failure as a VaultBackendError, the key store's and the
 * secrets file's with main's own message, and the core's refusals of the
 * expected signer in main's words (`call`). */
function backendError(err) {
  if (err instanceof VaultBackendError) return err;
  const code = err.code || CORE_UNAVAILABLE;
  // A shared index is the duplicate account's refusal (wallet/account-resolve.js).
  if (code === 'invalid_argument' && err.data?.code === 'ACCOUNT_INDEX_SHARED') {
    return new VaultBackendError('ACCOUNT_AMBIGUOUS', expectMessage(code, err.data), err.data);
  }
  return new VaultBackendError(code, keyStoreMessage(code, err.data) ?? expectMessage(code, err.data) ?? err.message, err.data);
}

/**
 * The core's refusals of a request's `expect` (freedom-core #702), in
 * main's words: `signer_changed`, the account that would sign isn't the one
 * approved (never retried: the user reviews it again); a shared index
 * (`invalid_argument` with `data.code: ACCOUNT_INDEX_SHARED`), the
 * duplicate account's refusal. Null for any other.
 */
function expectMessage(code, data) {
  if (code === SIGNER_CHANGED) return SIGNER_CHANGED_TEXT;
  if (code === 'invalid_argument' && data?.code === 'ACCOUNT_INDEX_SHARED') {
    return "Two accounts in your wallet have this account's number, so Freedom can't tell which one this is.";
  }
  return null;
}

const SIGNER_CHANGED = 'signer_changed';
const SIGNER_CHANGED_TEXT = 'The account changed while you were approving; nothing was signed. Please review it again.';

/**
 * One core request under its watchdog: from main itself (caller `shell`), or
 * for a page's request under `page` with its PageContext (freedom-core
 * designs 0011 and 0012, "PageContext"): `{ origin, top_origin, frame,
 * navigation, agent, transport_key? }`. `'chrome'` relays the chrome's own request (a
 * grant's narrowing from its settings: design 0012, "The model"). A
 * PageContext the core couldn't decode (a null `origin`, say) is refused
 * here, `invalid_argument`, and never sent: it would end the core.
 *
 * `requires` is the shared client's (service-client.js): a set-A store's
 * requests (design 0013, "One writer per store") pass
 * `requiresStore(name)` (core-client.js), so a core whose hello didn't
 * echo the store fails them `requirement_unmet` in main, unsent. Null
 * (the default) for every other request.
 *
 * The watchdog is the method's (`watchdogMs`), which takes no params. A
 * request that drives a Ledger (design 0016, `drivesDevice`: a Ledger
 * key's `sign.*`, every `ledger.*`, `x402.settle { reservation,
 * typed_data }`) would be killed at its 15 s, so it is refused here,
 * `invalid_argument`, unsent: it goes through `ledgerCall`. So is a Safe
 * owner's signature (`safe.sign_owner`, `safe.message_sign`), whose
 * watchdog is the chain reads' at the least and main's record of the
 * owner decides the rest.
 *
 * `to`: the process it goes to alone (`sendTo`), for a Safe's request whose
 * reads the core makes itself (`safeProcess`); by default the current one.
 */
async function call(method, params = {}, page = null, { requires = null, to = null } = {}) {
  const context = contextOf(page);
  try {
    if (isDeviceMethod(method) && drivesDevice(method, params)) {
      throw new VaultBackendError('invalid_argument', 'A Ledger request goes through ledgerCall');
    }
    if (SAFE_OWNER_METHODS.includes(method)) {
      throw new VaultBackendError(
        'invalid_argument',
        "A Safe owner's signature goes through ledgerCall"
      );
    }
    return await sendTo(to, method, params, context, {
      watchdogMs: watchdogMs(method),
      requires,
    });
  } catch (err) {
    throw backendError(err);
  }
}

/**
 * Why main can't derive a Ledger's stream for a request (ledger-relay.js
 * `prepare`'s `reason`), as the core refuses the same before its first
 * APDU (design 0016, "Bounds", API, "Errors"): what a Ledger can't carry is
 * `device_failed` with its `LEDGER_*` code; anything else is invalid.
 */
const UNPREPARED_CODES = Object.freeze({
  'device-bounds': 'LEDGER_TOO_LARGE',
  'empty-message': 'LEDGER_EMPTY_MESSAGE',
  'not-canonical': 'LEDGER_TYPE_NOT_CANONICAL',
});

function unprepared({ rule, reason }) {
  const ledger = Object.hasOwn(UNPREPARED_CODES, reason) ? UNPREPARED_CODES[reason] : null;
  if (ledger) return new VaultBackendError('device_failed', 'Ledger device failed', { ledger });
  const message =
    reason === 'hash-mismatch'
      ? 'The typed data changed after it was confirmed'
      : "A Ledger can't sign this request";
  return new VaultBackendError('invalid_argument', message, { rule, reason });
}

/**
 * A Ledger key's `sign.*` (freedom-core design 0016, "Accounts", API;
 * LDG-3's PR 7): `params.key` is `{ kind:
 * 'ledger', index, path, address }`, `path` the account's path from main's
 * own record snapshot (`getWalletRecord`, the LDG-3 plan's point 2). The
 * core builds every APDU and sends each to main as one `shell.ledger_apdu`;
 * main's relay (ledger-relay.js) admits each against the stream main
 * derives here itself, before the request is sent (`prepare`), and carries
 * it to the device:
 * - **Refused unsent** when main can't derive the stream (`unprepared`):
 *   what a Ledger can't carry (`LEDGER_TOO_LARGE`, `LEDGER_EMPTY_MESSAGE`,
 *   `LEDGER_TYPE_NOT_CANONICAL`, as the core's `device_failed` would name
 *   it), typed data that isn't the confirmed hash's, or a path that isn't
 *   one of the schemes'. Nothing is presented, so a token stays unspent
 *   (its caller discards it).
 * - **Sent with `ledgerCall`**, under the device watchdog (point 3) and
 *   with `requires: vault_meta` (D9: the core reads the Ledger's record
 *   only once `vault-meta.json` is its own, `not_moved` otherwise), and
 *   opened in the relay from its `onSent`, before the core can ask
 *   anything for it.
 * - `beforeSign`, the caller's last check, is held by the relay before the
 *   first APDU after `B0 01` (point 7); its refusal is main's own cancel,
 *   and the caller gets that refusal, not the cancel. `hashOnlySurface` is
 *   the hash-only warning's (point 12; LDG-3's PR 11). `signal` is main's
 *   own cancel (the user's Cancel, point 5): the core is told, and the
 *   relay closes the device at once.
 * - The parent's end closes it in the relay, whatever the response.
 *
 * `page` is `call`'s.
 */
function deviceCall(
  method,
  params,
  page = null,
  { beforeSign = null, hashOnlySurface = null, signal = null } = {}
) {
  return relayedCall(method, params, page, {
    capture: { path: params?.key?.path },
    requires: VAULT_META,
    beforeSign,
    hashOnlySurface,
    signal,
  });
}

/**
 * A request that drives a Ledger through main's relay (`deviceCall`'s, and
 * a Safe's Ledger owner's, `safeDeviceCall`): its stream prepared from
 * `capture` (ledger-relay.js `prepare`, beside `method` and `params`) and
 * refused unsent when main can't derive it (`unprepared`), then sent with
 * `ledgerCall` (`ledgerOwner` and `requires` its own) and opened in the
 * relay from its `onSent`; closed there whatever the response. A response
 * that fails after the relay refused one of its APDUs carries that rule
 * (`relayRefused`).
 */
async function relayedCall(
  method,
  params,
  page,
  { capture, ledgerOwner = false, requires, beforeSign = null, hashOnlySurface = null, signal = null, to = null }
) {
  const relay = getLedgerRelay();
  if (!relay) throw new VaultBackendError(CORE_UNAVAILABLE, 'The identity core is not running');
  const prepared = relay.prepare({ method, params, ...capture });
  if (!prepared.ok) throw unprepared(prepared);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  let handle = null;
  let unopened = null;
  try {
    return await ledgerCall(method, params, page, {
      ledgerOwner,
      signal: controller.signal,
      requires,
      to,
      onSent: (id, generation) => {
        try {
          handle = relay.open({ id, generation }, { prepared, controller, beforeSign, hashOnlySurface });
        } catch (err) {
          // Its APDUs would all be refused: main cancels it at once.
          unopened = err;
          controller.abort();
        }
      },
    });
  } catch (err) {
    // The caller's last check refused it: its own error, not the cancel.
    if (handle?.stopped) throw handle.stopped;
    if (unopened) throw unopened;
    if (handle?.refused && err && typeof err === 'object') err.relayRefused = handle.refused;
    throw err;
  } finally {
    signal?.removeEventListener('abort', cancel);
    handle?.close();
  }
}

/**
 * A request of a device-class method (freedom-core design 0016, D7) under
 * the watchdog its params give it (core-deadlines.js `deviceWatchdogMs`):
 * one that drives a Ledger (`drivesDevice`) goes with the client's device
 * watchdog, 5 minutes and 15 s until its first `shell.ledger_apdu` (7
 * minutes and 15 s for a Ledger owner's Safe signature), which main's
 * relay sets again at each APDU and each answer (service-client.js
 * `watchdogReset`, keyed by what `onSent` reports); any other goes with
 * its plain watchdog. LDG-3's Ledger flows send through this.
 *
 * `ledgerOwner`: whether a `safe.sign_owner` or `safe.message_sign`
 * names a Ledger owner, from main's record of it. `page`, `requires` and
 * `to` are `call`'s; `onSent` and `signal` the client's (service-client.js
 * `requestTo`).
 */
async function ledgerCall(
  method,
  params,
  page = null,
  { ledgerOwner = false, onSent = null, signal = null, requires = null, to = null } = {}
) {
  const context = contextOf(page);
  try {
    const ms = deviceWatchdogMs(method, params, { ledgerOwner });
    const watchdog = drivesDevice(method, params, { ledgerOwner })
      ? { deviceWatchdogMs: ms }
      : { watchdogMs: ms };
    return await sendTo(to, method, params, context, {
      ...watchdog,
      onSent,
      signal,
      requires,
    });
  } catch (err) {
    throw backendError(err);
  }
}

/**
 * A `safe_pending.*` request (design 0013, PRF-6(d)), main's own, with
 * `requires: SAFE_PENDING`. With `mark` (`coreProcess()`), it goes to that
 * very process or nowhere: one that has ended, or a client main has
 * replaced, fails it `core_unavailable`, unsent, so a request meant for one
 * process's copy of the store never reaches its successor. Without one, to
 * whichever process serves.
 */
async function safePendingCall(method, params, mark) {
  if (!mark) return call(method, params, null, { requires: SAFE_PENDING });
  try {
    if (getCoreClient() !== mark.core) {
      throw new VaultBackendError(CORE_UNAVAILABLE, 'The identity core is not running');
    }
    return await mark.core.requestTo(mark.gen, method, params, { caller: 'shell' }, {
      watchdogMs: watchdogMs(method),
      requires: SAFE_PENDING,
    });
  } catch (err) {
    if (err instanceof VaultBackendError) throw err;
    const code = err.code || CORE_UNAVAILABLE;
    throw new VaultBackendError(code, err.message, err.data);
  }
}

/**
 * An intent-journal request (`intents.*`, design 0013, "The intent
 * journal"), always main's own (`shell`: the core refuses every one from
 * the chrome or a page). It goes with `requires: INTENTS`, so a core that
 * didn't take the store fails it `requirement_unmet` in main, unsent. A
 * rule's refusal (`invalid_argument`), a failed append and a load that
 * can't read the file (`storage`) carry the reference's `INTENT_*` code as
 * `data.code`: that code becomes the error's, with the reference's
 * message, so callers keep branching on today's codes (`INTENT_NOT_HELD`,
 * `INTENT_CHANGED`, `INTENT_STORE_FULL`, …). Anything else keeps its own
 * code: `core_unavailable` for a request whose reply was lost, whose
 * outcome is then unknown (main never sends it again: design 0013's
 * coordinator call G9).
 */
async function intentsCall(method, params) {
  try {
    return await call(method, params, null, INTENTS);
  } catch (err) {
    const code = err.data?.code;
    if (typeof code === 'string' && code.startsWith('INTENT_')) {
      throw new VaultBackendError(code, err.message, err.data);
    }
    throw err;
  }
}

/**
 * A payment-history request (`payments.*`, design 0013, "Payment history"),
 * from main itself (`caller` null: `shell`) or relayed for the chrome
 * (`'chrome'`, which the core takes only for `get_recent`, `get_by_id`,
 * `get_count` and `clear`). It goes with `requires: PAYMENTS`, so a core
 * that didn't take the store fails it `requirement_unmet` in main, unsent.
 * A refusal is `invalid_argument` with payment-history.js's message and its
 * class as `data.name`: it is thrown again as that class (coordinator call
 * G13), with the core's code and data, so callers see what the module threw
 * before. A database the core can't use is `storage` with `{ store:
 * 'payments', kind }`, and that and anything else keep their own code:
 * `core_unavailable` for a request whose reply was lost, whose outcome is
 * then unknown (main never sends it again: G9).
 */
async function paymentsCall(method, params, caller = null) {
  try {
    return await call(method, params, caller, PAYMENTS);
  } catch (err) {
    const name = err.code === 'invalid_argument' ? err.data?.name : undefined;
    if (typeof name === 'string' && Object.hasOwn(PAYMENT_ERROR_CLASSES, name)) {
      const ErrorClass = PAYMENT_ERROR_CLASSES[name];
      throw Object.assign(new ErrorClass(err.message), { code: err.code, data: err.data });
    }
    throw err;
  }
}

/**
 * A `vault-meta.json` request (`accounts.*`, design 0013, "`vault-meta.json`"),
 * from main itself (`caller` null: `shell`) or relayed for the chrome
 * (`'chrome'`). It goes with `requires: VAULT_META`, so a core that didn't
 * take the store fails it `requirement_unmet` in main, unsent. A refusal is
 * `invalid_argument` with the reference's message, and its `err.code` as
 * `data.code` where it set one: that code becomes the error's, so callers
 * keep branching on today's codes (`LEDGER_ACCOUNT_UNCHECKED`,
 * `SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE`, …).
 */
async function accountsCall(method, params, caller = null) {
  try {
    return await call(method, params, caller, { requires: VAULT_META });
  } catch (err) {
    if (err.code === 'invalid_argument' && typeof err.data?.code === 'string') {
      throw new VaultBackendError(err.data.code, err.message, err.data);
    }
    throw err;
  }
}

/** `params` with `name` when one is given: absent means the core's default. */
function named(params, name) {
  return name === undefined ? params : { ...params, name };
}

/** `members` without the ones left undefined: an optional member is sent
 * only when it is given (JSON has no undefined, and the core reads only
 * the members it names). */
function given(members) {
  return Object.fromEntries(Object.entries(members).filter(([, value]) => value !== undefined));
}

/** A Safe refusal with main's code (design 0016, API, "Errors"):
 * `invalid_argument` whose `data.safe` wallet/safe/errors.js names takes
 * that code (`coreSafeCode`), the core's message and data kept; any other
 * error is as it came. */
function safeError(err) {
  const code = coreSafeCode(err);
  return code ? new VaultBackendError(code, err.message, err.data) : err;
}

/**
 * A `safe.*` request (freedom-core design 0016, SAFE-3) under its method's
 * watchdog (`call`), with `requires` (`VAULT_META`, or
 * `SAFE_RECORD_AND_PENDING`), its refusals with main's codes
 * (`safeError`).
 */
// The `safe.*` methods whose reads the core makes itself, on chain 100
// (core-deadlines.js's session and device rows): each waits for the running
// core's chain data to be configured first, as main's own chain requests
// wait for it, and goes to that process alone (`safeProcess`). Sent before
// (a Safe's card asked as the app starts), or to a replacement whose chain
// data isn't configured yet, the core would find no endpoint and answer
// the read unverified.
const SAFE_CHAIN_READS = new Set([
  'safe.status',
  'safe.deploy',
  'safe.deployed',
  'safe.prepare',
  'safe.propose',
  'safe.execute',
  'safe.message_start',
  'safe.message_sign',
  'safe.sign_owner',
]);

/**
 * The process a `safe.*` request of `method` goes to (`call`'s `to`): for
 * one whose reads the core makes itself, the one whose chain data is
 * configured (core/chain.js `chainServingGeneration`), which it waits for;
 * that process gone meanwhile (a restart), it fails `core_unavailable`,
 * unsent. Null for any other, or while the core runs no chain data.
 */
async function safeProcess(method) {
  if (!SAFE_CHAIN_READS.has(method)) return null;
  try {
    return await require('./chain').chainServingGeneration();
  } catch (err) {
    throw backendError(err);
  }
}

async function safeCall(method, params, caller, requires) {
  try {
    const to = await safeProcess(method);
    return await call(method, params, caller, { requires, to });
  } catch (err) {
    throw safeError(err);
  }
}

/**
 * `safe.message_start`'s `authorization` in one of its two forms: the
 * site's standing rule, `{ standing: { paused? } }`, or its token, `{
 * token, handle }`. Both at once is refused here, `invalid_argument`,
 * unsent: the core reads either form whole, and would refuse the two.
 */
function messageAuthorization(authorization) {
  const { token, handle, standing } = authorization ?? {};
  if (standing === undefined) return given({ token, handle });
  if (token !== undefined || handle !== undefined) {
    throw new VaultBackendError(
      'invalid_argument',
      'A Safe message’s authorization is its token or the site’s rule, not both'
    );
  }
  const rule = standing !== null && typeof standing === 'object';
  return { standing: rule ? given({ paused: standing.paused }) : standing };
}

/**
 * Whether wallet index `owner` is a Ledger's account, by main's own record
 * of it (identity-manager.js `getWalletRecord`): what a Safe owner's
 * signature's watchdog turns on (core-deadlines.js `deviceWatchdogMs`),
 * since its params name only the index. No owner (the vault owners'
 * sweep) is none.
 */
function ledgerOwner(owner) {
  if (owner === undefined || owner === null) return false;
  // Required here: identity-manager.js requires this module.
  const { getWalletRecord, WALLET_TYPES } = require('../identity-manager');
  return getWalletRecord(owner)?.type === WALLET_TYPES.LEDGER;
}

/**
 * A Safe owner's signature, `safe.sign_owner` or `safe.message_sign`
 * (design 0016, D7), through `ledgerCall` with `ledgerOwner` from main's
 * record of `params.owner`: 135 s for vault owners, and for a Ledger
 * owner the client's device watchdog, 7 minutes and 15 s until its first
 * `shell.ledger_apdu`. Its refusals take main's codes (`safeError`).
 */
async function safeOwnerCall(method, params, caller, { onSent, signal, requires }) {
  try {
    const to = await safeProcess(method);
    return await ledgerCall(method, params, caller, {
      ledgerOwner: ledgerOwner(params.owner),
      onSent,
      signal,
      requires,
      to,
    });
  } catch (err) {
    throw safeError(err);
  }
}

/**
 * A Safe's Ledger owner's signature (SAFE-3's PR 8; design 0016, Main's
 * typed-data binding): `safe.sign_owner` or `safe.message_sign` naming a
 * Ledger owner, through main's relay (`relayedCall`) under the device
 * watchdog (`ledgerOwner`: 7 minutes and 15 s until its first
 * `shell.ledger_apdu`, then each APDU's), the relay admitting the core's
 * stream only as `device` binds it: `{ path, typedData, expectedHash,
 * hashOnlySurface?, signal? }`, the owner's path from main's record and the
 * SafeTx or SafeMessage main itself holds (wallet/safe/ledger-owners.js).
 * Its refusals take main's codes (`safeError`).
 */
async function safeDeviceCall(method, params, caller, device, requires) {
  const { path, typedData, expectedHash, hashOnlySurface = null, signal = null } = device;
  try {
    const to = await safeProcess(method);
    return await relayedCall(method, params, caller, {
      capture: { path, typedData, expectedHash },
      ledgerOwner: true,
      requires,
      hashOnlySurface,
      signal,
      to,
    });
  } catch (err) {
    throw safeError(err);
  }
}

/**
 * `sign.*`'s caller and `authorization` (freedom-core design 0012, API):
 * `{ token, handle? }`, or `{ token, intent: { id } }` for an
 * intent-replace, or `{ standing: { paused? } }` for a request a site's
 * standing rule answers, checked by the core before any key is derived; a
 * page's under `page` with its PageContext. None, from main itself, as
 * before. `expect`, the signer the caller expects (`{ address, kind }`,
 * freedom-core #702), goes beside it at the top level (`withExpect`).
 */
function signed(params, { authorization = null, expect = null } = {}) {
  return withExpect(authorization ? { ...params, authorization } : params, expect);
}

/**
 * `params` with `expect: { address, kind }`, the signer the caller expects,
 * where it has one: the pinned core (freedom-cored 0.48.0, freedom-core
 * #702) takes it on each of the eleven signing and spending requests, and
 * refuses with `SIGNER_CHANGED` when the account resolves to another.
 * Every caller that has one passes it (wallet/approved-accounts.js
 * `expectFor`; a rule's send, the core's own `send.expect`,
 * page-core-sends.js).
 */
function withExpect(params, expect) {
  return expect ? { ...params, expect } : params;
}

/**
 * A `sign.*` request: a Ledger key's through the relay (`deviceCall`),
 * any other key's as `call` sends it.
 */
function signCall(method, params, options) {
  if (params.key?.kind === 'ledger') {
    return deviceCall(method, params, options.page || null, {
      beforeSign: options.beforeSign || null,
      hashOnlySurface: options.hashOnlySurface || null,
      signal: options.signal || null,
    });
  }
  return call(method, params, options.page);
}

// ---- lock tracking (for reconciliation's `install`) ----

// Counts locks main requested and `vault.locked` events, across core
// generations. A reconciled mutation installs its secrets only if none
// happened since it started: an acknowledged lock is never undone.
let locks = 0;
let watchedClient = null;

function watchCore() {
  const core = getCoreClient();
  if (!core || core === watchedClient) return;
  watchedClient = core;
  core.on('event', (name) => {
    if (name === 'vault.locked') locks += 1;
  });
  // A lost mutation is settled as soon as the core is back.
  core.on('ready', () => {
    if (pending) drain();
  });
}

// ---- mutations: one at a time, with reconciliation ----

// Everything from settling an earlier lost mutation, through the status
// snapshot and the call, to reconciliation and its continuation, runs in
// this queue. Locks, unlocks and reads stay outside it.
let queue = Promise.resolve();

function serialized(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

/**
 * A mutation whose reply was lost and that isn't settled yet:
 * `{ op, password, mnemonic?, install, before, locksAtStart, onCommitted? }`.
 * `found` is set once reconciliation has established the commit; the record
 * stays until its continuation has succeeded too.
 */
let pending = null;

/** A mutation's `requires`: `VAULT_META` for a create or an import. */
function requiresFor(op) {
  return META_OPS.has(op) ? VAULT_META : null;
}

/**
 * Whether the lost mutation committed: its committed result, or null. A
 * create's or an import's carries `meta` (design 0013, "The vault and its
 * metadata, one write"): `"written"`, or `"pending"` while the core's
 * journal waits for its recovery to install the metadata. Main writes
 * nothing for either.
 */
async function reconcile(record) {
  const result = await call(
    'vault.reconcile',
    {
      op: record.op,
      fingerprint_before: record.before,
      password_b64: b64(record.password),
      ...(record.mnemonic ? { mnemonic_b64: b64(record.mnemonic) } : {}),
      ...(record.passphrase ? { passphrase_b64: b64(record.passphrase) } : {}),
      install: record.install && locks === record.locksAtStart,
    },
    null,
    { requires: requiresFor(record.op) }
  );
  if (result.status !== 'committed') return null;
  if (result.meta === 'pending') {
    log.warn(
      "[VaultBackend] A lost vault operation committed; the core's recovery installs its metadata"
    );
  }
  return result;
}

/**
 * Settles the pending mutation, if any: reconciles it (throws while the core
 * is still down), then runs its continuation (a failure keeps it pending, to
 * be retried). Returns `{ record, found }` when it had committed.
 */
async function settlePending() {
  if (!pending) return null;
  const record = pending;
  if (!record.found) {
    const found = await reconcile(record);
    if (!found) {
      pending = null;
      return null;
    }
    record.found = found;
  }
  if (record.onCommitted) await record.onCommitted(record.found);
  pending = null;
  return { record, found: record.found };
}

// What an automatic settlement found, kept briefly for a caller that retries
// the same request (see mutate). Consumed by the next mutation.
let lastSettled = null;
let lastSettledTimer = null;
const SETTLED_KEEP_MS = 5 * 60_000;

function keepSettled(settled) {
  clearTimeout(lastSettledTimer);
  lastSettled = settled;
  if (!settled) return;
  lastSettledTimer = setTimeout(() => {
    lastSettled = null;
  }, SETTLED_KEEP_MS);
  lastSettledTimer.unref?.();
}

function drain() {
  serialized(async () => keepSettled(await settlePending())).catch((err) => {
    log.warn('[VaultBackend] A lost vault operation is still unsettled', { code: err.code });
  });
}

function sameRequest(a, b) {
  return (
    a.op === b.op &&
    a.password === b.password &&
    (a.mnemonic || null) === (b.mnemonic || null) &&
    (a.passphrase || '') === (b.passphrase || '')
  );
}

/**
 * Runs a vault mutation with lost-reply reconciliation.
 * @param {string} method
 * @param {object|Function} params - or a function returning them, called
 *   after `precheck`
 * @param {object} record - { op, password, mnemonic?, passphrase?, install, onCommitted? }
 * @param {Function} [precheck] - runs once earlier work is settled
 */
function mutate(method, params, record, precheck) {
  watchCore();
  return serialized(async () => {
    const settled = (await settlePending()) || lastSettled;
    keepSettled(null);
    // The same request again (a retry after `core_unavailable`) gets the
    // result its first attempt committed.
    if (settled && sameRequest(settled.record, record)) {
      return { ...settled.found, reconciled: true };
    }
    if (precheck) await precheck();
    const request = typeof params === 'function' ? params() : params;
    const status = await call('vault.status');
    const full = { ...record, before: status.fingerprint, locksAtStart: locks };
    try {
      return await call(method, request, null, { requires: requiresFor(record.op) });
    } catch (err) {
      // Error replies always mean "not committed"; only a missing reply, or
      // a success whose state is unknown, needs reconciliation.
      if (!lostReply(err)) throw err;
      let found;
      try {
        await client().whenReady();
        found = await reconcile(full);
      } catch {
        pending = full;
        throw err;
      }
      if (!found) throw err;
      return { ...found, reconciled: true };
    }
  });
}

// ---- local checks main keeps (parity with the JS it replaces) ----

/**
 * A recovery phrase and its BIP-39 passphrase as the core takes them. A text
 * that isn't well-formed UTF-16 is refused here: encoding it would make it
 * another one, and another passphrase is another wallet, with no error.
 */
function seedParams(mnemonic, passphrase) {
  if (typeof mnemonic !== 'string' || !mnemonic.isWellFormed()) {
    throw new VaultBackendError('invalid_mnemonic', 'Invalid mnemonic');
  }
  if (typeof passphrase !== 'string' || !passphrase.isWellFormed()) {
    throw new VaultBackendError(
      'invalid_argument',
      'Passphrase contains a character that cannot be used'
    );
  }
  return {
    mnemonic_b64: b64(mnemonic),
    ...(passphrase ? { passphrase_b64: b64(passphrase) } : {}),
  };
}

/** `createMnemonic(strength = 256)` → @scure/bip39's argument errors. */
function wordsFor(strength = 256) {
  if (typeof strength !== 'number') {
    throw new TypeError(`expected number, got ${typeof strength}`);
  }
  if (!Number.isInteger(strength) || strength < 0) {
    throw new RangeError(`expected integer >= 0, got ${strength}`);
  }
  if (strength % 32 !== 0 || strength > 256) throw new RangeError('Invalid entropy');
  const words = WORDS_BY_STRENGTH[strength];
  if (!words) throw new RangeError('invalid entropy length');
  return words;
}

// ---- the API ----

const vaultBackend = {
  /** `{ exists, unlocked, epoch, fingerprint }` */
  status() {
    return call('vault.status');
  },

  async generateMnemonic(strength) {
    const words = wordsFor(strength);
    const result = await call('keys.generate_mnemonic', { words });
    return unb64(result.mnemonic_b64);
  },

  async validateMnemonic(mnemonic) {
    if (!mnemonic || typeof mnemonic !== 'string' || !mnemonic.isWellFormed()) return false;
    const result = await call('keys.validate_mnemonic', { mnemonic_b64: b64(mnemonic) });
    return result.valid === true;
  },

  /**
   * The vault and its `vault-meta.json`, written by the core as one
   * operation (design 0013, PRF-6(a)), and only on a core that took
   * `vault_meta` (`requirement_unmet` on any other, nothing written).
   * @returns {{ mnemonic: string, addresses: { user_wallet, bee_wallet } }}
   * @param {boolean} [userKnowsPassword] - the metadata's
   *   `userKnowsPassword` (false for Quick Setup), required by the core
   * @param {Function} [onCommitted] - continuation if the reply was lost and
   *   the core only came back later
   */
  async createVault(password, strength = 256, { userKnowsPassword = true, onCommitted } = {}) {
    let words;
    const result = await mutate(
      'vault.create',
      () => ({ password_b64: b64(password), words, user_knows_password: userKnowsPassword }),
      { op: 'create', password, install: true, onCommitted },
      // JS order: an existing vault, then the strength, then the password.
      async () => {
        if ((await call('vault.status')).exists) {
          throw new VaultBackendError(
            'vault_exists',
            'Vault already exists. Use importVault to replace.'
          );
        }
        words = wordsFor(strength);
      }
    );
    return { mnemonic: unb64(result.mnemonic_b64), addresses: result.addresses };
  },

  /**
   * The vault and its `vault-meta.json`, as `createVault` writes them.
   * @param {boolean} [userKnowsPassword] - as `createVault`'s
   * @param {boolean} [quickUnlock] - Quick Setup (design 0013, "The re-wrap's
   *   two entries"): the core writes quick unlock's credential for the new
   *   vault before the vault commits, so the vault never exists without it
   * @param {string} [passphrase] - the phrase's BIP-39 passphrase, as typed
   *   ('' for none): part of the seed
   */
  async importVault(
    password,
    mnemonic,
    {
      overwrite = false,
      quickUnlock = false,
      userKnowsPassword = true,
      passphrase = '',
      onCommitted,
    } = {}
  ) {
    const seed = seedParams(mnemonic, passphrase);
    const result = await mutate(
      'vault.import',
      {
        password_b64: b64(password),
        ...seed,
        overwrite,
        user_knows_password: userKnowsPassword,
        ...(quickUnlock ? { quick_unlock: true } : {}),
      },
      { op: 'import', password, mnemonic, passphrase, install: true, onCommitted }
    );
    return { addresses: result.addresses };
  },

  /**
   * The address an import would give (`keys.preview_import`): the main
   * wallet's, or the one at `path`. Needs no vault, and keeps nothing.
   * @returns {Promise<{address: string, path: string, isMainWallet: boolean}>}
   */
  async previewImport(mnemonic, { passphrase = '', path = null } = {}) {
    const result = await call('keys.preview_import', {
      ...seedParams(mnemonic, passphrase),
      ...(path === null ? {} : { path }),
    });
    return { address: result.address, path: result.path, isMainWallet: result.main_wallet };
  },

  /** @returns {{ addresses: { user_wallet, bee_wallet } }} */
  unlock(password) {
    watchCore();
    return call('vault.unlock', { password_b64: b64(password) });
  },

  /**
   * Runs `task` on the mutation queue: no create, import, password change
   * or delete starts until it settles, and it starts only after those
   * already queued (0013 PRF-2b, PRF-2d: quick-unlock.dat is checked
   * against the vault, used and removed under it). Unlocks, reads and quick_unlock.* stay outside
   * the queue, so `task` may call them. Never call it from inside a
   * mutation's own continuation (`onCommitted`): it would wait on itself.
   */
  whileVaultHeld(task) {
    return serialized(task);
  },

  async lock() {
    watchCore();
    locks += 1;
    await call('vault.lock');
  },

  /** Restarts the auto-lock timer if unlocked. Fire and forget. */
  touch() {
    call('vault.touch').catch(() => {});
  },

  async verifyPassword(password) {
    await call('vault.verify_password', { password_b64: b64(password) });
  },

  /** Error order as JS: no vault → … → incorrect password → weak new one. */
  async changePassword(current, next) {
    await mutate(
      'vault.change_password',
      { password_b64: b64(current), new_password_b64: b64(next) },
      { op: 'change_password', password: next, install: false }
    );
  },

  async deleteVault(password) {
    await mutate(
      'vault.delete',
      { password_b64: b64(password) },
      { op: 'delete', password, install: false }
    );
  },

  /**
   * Verifies the password, then needs the vault unlocked.
   * @returns {Promise<{mnemonic: string, passphrase: string}>}
   */
  async exportRecoveryPhrase(password) {
    return recoveryPhrase(
      await call('vault.export_mnemonic', { password_b64: b64(password) })
    );
  },

  /** @returns {string} 0x private key */
  async exportPrivateKey(password, account) {
    const result = await call('vault.export_private_key', {
      password_b64: b64(password),
      account,
    });
    return result.private_key_hex;
  },

  // ---- quick unlock (design 0013, "The re-wrap"; cored 0.17.0) ----
  //
  // The vault password in the core's key store. `enroll` is main's own
  // (`shell`), with a password main has: one it unsealed from
  // quick-unlock.dat, or one the user typed. The rest are the chrome's
  // (`chrome`), each after main's Touch ID prompt; the password never comes
  // back to main.

  /** `{ enabled, policy, available }`, from the core's view of the file. */
  quickUnlockStatus() {
    return call('quick_unlock.status', {}, 'chrome');
  },

  /** Writes the credential for this vault; the password is checked first. */
  async quickUnlockEnroll(password) {
    await call('quick_unlock.enroll', { password_b64: b64(password) });
  },

  /** Unlocks with the credential, as `unlock` answers: `{ addresses }`. */
  quickUnlock() {
    watchCore();
    return call('quick_unlock.unlock', {}, 'chrome');
  },

  /**
   * Unlocks with the credential, then exports, with no password.
   * @returns {Promise<{mnemonic: string, passphrase: string}>}
   */
  async quickExportRecoveryPhrase() {
    watchCore();
    return recoveryPhrase(await call('quick_unlock.export_mnemonic', {}, 'chrome'));
  },

  /** @returns {string} 0x private key */
  async quickExportPrivateKey(account) {
    watchCore();
    const result = await call('quick_unlock.export_private_key', { account }, 'chrome');
    return result.private_key_hex;
  },

  /** Removes the credential (both names); its key is forgotten after. */
  async quickUnlockDisable() {
    await call('quick_unlock.disable', {}, 'chrome');
  },

  /**
   * `vault-meta.json`'s methods (design 0013, "`vault-meta.json`";
   * cored 0.23.0), one per change identity-manager.js made to it before
   * PRF-6(a). The core writes the file alone, in today's text; main reads it
   * only for its synchronous lookups. `caller` is `'chrome'` for a request
   * the chrome made over IPC and null (`shell`) for main's own; the device,
   * phone and Safe methods are main's only. A write may answer `durable:
   * false` (written, not yet flushed).
   */
  accounts: {
    /** `getDerivedWallets()`: the list, its first-list default written once. */
    async list(caller = null) {
      return (await accountsCall('accounts.list', {}, caller)).wallets;
    },
    /**
     * `accounts.resolve` (freedom-core design 0013; freedom-browser #1566):
     * which account the core signs as, by `{ index }`, `{ address,
     * prefer_index? }` or `{}` (every record). The core's answer as it
     * gave it: `metadata`, `unlocked`, and `status` with `account`, or
     * `accounts` with `active_index`. wallet/account-resolve.js reads it.
     */
    async resolve(query = {}, caller = null) {
      return accountsCall('accounts.resolve', query, caller);
    },
    /** The whole file (`identity:get-vault-meta`), or null without one. */
    async meta(caller = null) {
      return (await accountsCall('accounts.meta', {}, caller)).meta;
    },
    /** `getActiveWalletIndex()`. */
    async active(caller = null) {
      return (await accountsCall('accounts.active', {}, caller)).index;
    },
    /** A mnemonic account at the core's next index, needing the vault unlocked: `{ index, name, address }`. */
    async addMnemonic(name, caller = null) {
      return (await accountsCall('accounts.add_mnemonic', named({}, name), caller)).wallet;
    },
    /**
     * A mnemonic account at a path the user chose, needing the vault
     * unlocked: `{ index, name, address, type, path }`. An invalid or
     * reserved path, and an address already in the list, are refused.
     */
    async addAtPath(name, path, caller = null) {
      return (await accountsCall('accounts.add_at_path', named({ path }, name), caller)).wallet;
    },
    /**
     * What importing an account list file's `accounts` would do
     * (freedom-browser #1037, cored 0.44.0): a row for each, the core's
     * plan; nothing written. A list the core refuses throws its code,
     * INVALID_ACCOUNT_LIST. Main's only: the file is one main read.
     */
    async previewImport(accounts) {
      return (await accountsCall('accounts.preview_import', { accounts })).rows;
    },
    /** That import, planned again over the list as it is, and written. */
    async importList(accounts) {
      return (await accountsCall('accounts.import', { accounts })).rows;
    },
    /** The address at `path`, and the name of the account that has it already, or null. */
    async previewPath(path, caller = null) {
      const { path: at, address, existing_name: existingName } = await accountsCall(
        'accounts.preview_path',
        { path },
        caller
      );
      return { path: at, address, existingName: existingName ?? null };
    },
    /** A phone record whose account the phone proved, `matched`. */
    async addRemote({ name, address }) {
      return (await accountsCall('accounts.add_remote', named({ address }, name))).wallet;
    },
    /**
     * What a device's answer showed about a `'ledger'` or `'remote'`
     * record: its check state after it (a matched record stays matched),
     * or null for no such record.
     */
    async recordAddressCheck(type, index, matched) {
      return (await accountsCall('accounts.record_address_check', { type, index, matched }))
        .address_check;
    },
    async setActive(index, caller = null) {
      await accountsCall('accounts.set_active', { index }, caller);
    },
    /** The name as given. */
    async rename(index, name, caller = null) {
      await accountsCall('accounts.rename', named({ index }, name), caller);
    },
    /**
     * Removes an account, in one request: the refusals (the main wallet, a
     * Safe's owner, and an account the Swarm feeds in `swarmReferences`
     * still name, `[{ origin, … }]` as main's feed store found them); for a
     * Safe, its open Safe approvals ended; the account's dApp grants
     * forgotten (a forget that fails refuses the removal); then the
     * record. The Swarm refusal gets back the references main passed
     * (`err.references`), as before.
     */
    async remove(index, swarmReferences = [], caller = null) {
      try {
        await accountsCall('accounts.remove', { index, swarm_references: swarmReferences }, caller);
      } catch (err) {
        if (err.code === 'SWARM_PUBLISHER_IDENTITY_WALLET_IN_USE') err.references = swarmReferences;
        throw err;
      }
    },
  },

  /**
   * The Ledger's account methods (design 0016, Accounts; LDG-3's PR 8),
   * main's own (`shell`), each one operation on the core's device lane:
   * sent through `ledgerCall`, under the device watchdog, with `onSent` and
   * `signal` the relay's (wallet/ledger/core-accounts.js opens the parent
   * from `onSent`). Both go with `requires: vault_meta`: `ledger.add`
   * writes its record through the core's accounts store, and
   * `ledger.accounts` checks the core's own unmatched records (D1), which
   * the core reads only once the store is moved, so the stream main
   * expects is the one that process sends. A refusal of the record's write
   * (`invalid_argument` with `data.code`) takes that code, as an
   * `accounts.*` request's does.
   */
  ledger: {
    /** `ledger.accounts { scheme, start, count }` → `{ accounts, mismatched }`. */
    async accounts(params, { onSent = null, signal = null } = {}) {
      return ledgerCall('ledger.accounts', params, null, { onSent, signal, requires: VAULT_META });
    },
    /** `ledger.add { scheme, index, name? }` → `{ path, address, wallet, durable? }`. */
    async add(params, { onSent = null, signal = null } = {}) {
      try {
        return await ledgerCall('ledger.add', params, null, {
          onSent,
          signal,
          requires: VAULT_META,
        });
      } catch (err) {
        if (err.code === 'invalid_argument' && typeof err.data?.code === 'string') {
          throw new VaultBackendError(err.data.code, err.message, err.data);
        }
        throw err;
      }
    },
  },

  /**
   * The pending Safe transactions, `safe-pending.json` (design 0013,
   * "Pending Safe transactions"; cored 0.23.0), which the core keeps once
   * the hello names `safe_pending` (wallet/safe/pending-store.js is main's
   * read-only copy). Main only reads it: the core writes it through its own
   * Safe steps (design 0016, `safe.*` below), and main sends no
   * `safe_pending.set` or `.clear`. Each read is main's own (`shell`: the
   * core refuses them from the chrome or a page), with `requires:
   * requiresStore('safe_pending')`, so a core that didn't take the store
   * fails it `requirement_unmet` in main, unsent. `index` is the Safe's
   * wallet index. Each takes an optional `mark` (`coreProcess()`): the
   * request then goes to that process only, and fails `core_unavailable`
   * once it has ended.
   */
  safePending: {
    /** `getPending(index)`: the entry, or null for none. */
    async get(index, mark = null) {
      return (await safePendingCall('safe_pending.get', { index }, mark)).entry;
    },
    /** `listPendingIndexes()`: the indices with an entry, in the file's key order. */
    async list(mark = null) {
      return (await safePendingCall('safe_pending.list', {}, mark)).indices;
    },
  },

  /**
   * A Safe in the core (freedom-core design 0016, API; SAFE-3's base, the
   * plan's PR 2): the 16 `safe.*` methods, the only way main runs a Safe
   * (main records a Safe with `safe.create` and the core marks it deployed
   * at `safe.deployed`: no `accounts.add_safe` or `mark_safe_deployed`
   * from main). `safe` and `owner` are
   * wallet indices, and hashes `0x` and 64 hex digits. Each method takes
   * the members the core reads (cored 0.32.0's `safe::methods`), in its
   * names, and sends only those, an optional one only when it is given: the
   * core refuses any other member, so it reads each request whole.
   * - **Callers:** `caller` is `'chrome'` (the chrome's request, relayed)
   *   or null (main's own, `shell`); `prepare` and `propose` also take a
   *   page's PageContext (a site's send), and `messageStart` takes only
   *   that. `deployed` and `executed` are main's alone.
   * - **Stores:** each goes with `requires: vault_meta` (the core reads the
   *   Safe's record), and `discard`, `propose`, `execute`, `executed` and
   *   `signOwner` with `safe_pending` too, so a core that didn't take them
   *   fails the request `requirement_unmet` in main, unsent.
   * - **Watchdogs:** the method's (core-deadlines.js): 45 s for `create`
   *   (the vault queue), 135 s for the rows that read the chain, 15 s for
   *   the board's reads and calls. `signOwner` and `messageSign` go through
   *   `ledgerCall` (`safeOwnerCall`): 135 s for vault owners, and 7 minutes
   *   and 15 s for a Ledger owner until its first `shell.ledger_apdu`, by
   *   main's own record of the owner. A Ledger owner's goes with `device`,
   *   main's binding of the SafeTx or SafeMessage (`safeDeviceCall`), and
   *   is opened in main's relay as it is sent (SAFE-3's PR 8). A phone
   *   owner's goes with `target` and keeps the vault owners' 135 s: the
   *   core answers it once the owner's phone job is open, which then has
   *   its own 5 minutes (design 0016, "Phone owners"; cored 0.35.0).
   * - **Refusals:** `invalid_argument` with `data.safe` takes the code
   *   wallet/safe/errors.js gives it (`safeError`); `create`'s with
   *   `data.code` that code, as `accounts.*`'s do.
   * - **Secrets:** `authorization`'s token and a message session's ID
   *   (`session`) are bearer secrets: never logged. The session's ID never
   *   leaves main (the SAFE-3 plan's point 7).
   */
  safe: {
    /** `{ name, owners: [index], threshold }` → `{ wallet, durable? }`, written on the vault queue. */
    create({ name, owners, threshold }, caller = null) {
      return accountsCall('safe.create', given({ name, owners, threshold }), caller);
    },
    /** `{ safe }` → `getSafeStatus`'s fields and `setup`. */
    status({ safe }, caller = null) {
      return safeCall('safe.status', { safe }, caller, VAULT_META);
    },
    /** `{ safe, fee_ack? }` → `{ send }`, `{ fee_check }` or `{ deployed: true }`. */
    deploy({ safe, fee_ack, expect = null }, caller = null) {
      return safeCall('safe.deploy', withExpect(given({ safe, fee_ack }), expect), caller, VAULT_META);
    },
    /** Main's own, after its receipt: `{ safe, hash }` → `{ deployed, verified? }`. */
    deployed({ safe, hash }) {
      return safeCall('safe.deployed', { safe, hash }, null, VAULT_META);
    },
    /** `{}` → `{ states }`, the board's (`getAllSafeSendStates`). */
    pending(caller = null) {
      return safeCall('safe.pending', {}, caller, VAULT_META);
    },
    /** `{ safe, safe_tx_hash? }` → `{ durable? }` (`cancelSafeSend`). */
    discard({ safe, safe_tx_hash }, caller = null) {
      return safeCall(
        'safe.discard',
        given({ safe, safe_tx_hash }),
        caller,
        SAFE_RECORD_AND_PENDING
      );
    },
    /**
     * `{ safe, chain_id, tx: { to, value, data } }` → `{ safe_tx,
     * safe_tx_hash, view }`; `page` is a PageContext, `'chrome'` or null.
     */
    prepare({ safe, chain_id, tx }, page = null) {
      const { to, value, data } = tx ?? {};
      return safeCall(
        'safe.prepare',
        { safe, chain_id, tx: { to, value, data } },
        page,
        VAULT_META
      );
    },
    /**
     * `{ safe, safe_tx_hash, authorization: { token, handle? }, display? }`
     * → the board's state: a site's under `page` with its handle (only to a
     * core that took the hello's `safe3`, `SITE_SAFE_PROPOSE`), the
     * wallet's as `shell`. The token is burnt however it ends.
     */
    propose({ safe, safe_tx_hash, authorization, display, expect = null }, page = null) {
      const { token, handle } = authorization ?? {};
      const site = page !== null && typeof page === 'object';
      return safeCall(
        'safe.propose',
        withExpect(given({ safe, safe_tx_hash, authorization: given({ token, handle }), display }), expect),
        page,
        site ? SITE_SAFE_PROPOSE : SAFE_RECORD_AND_PENDING
      );
    },
    /** `{ safe, fee_ack?, safe_tx_hash? }` → `{ send }`, `{ fee_check }` or `{ superseded }`. */
    execute({ safe, fee_ack, safe_tx_hash, expect = null }, caller = null) {
      return safeCall(
        'safe.execute',
        withExpect(given({ safe, fee_ack, safe_tx_hash }), expect),
        caller,
        SAFE_RECORD_AND_PENDING
      );
    },
    /** Main's own, after its broadcast: `{ safe, safe_tx_hash, hash }` → `{ durable? }`. */
    executed({ safe, safe_tx_hash, hash }) {
      return safeCall('safe.executed', { safe, safe_tx_hash, hash }, null, SAFE_RECORD_AND_PENDING);
    },
    /**
     * A page's Safe message, under `page` with its PageContext alone: `{
     * safe, request: { method, params }, display?, authorization: { token,
     * handle } | { standing: { paused? } } }` → `{ session, state }`.
     */
    async messageStart({ safe, request, display, authorization, expect = null }, page) {
      if (!page || page === 'chrome') {
        throw new VaultBackendError('invalid_argument', 'A Safe message is a page’s request');
      }
      const { method, params } = request ?? {};
      return safeCall(
        'safe.message_start',
        withExpect(
          given({
            safe,
            request: { method, params },
            display,
            authorization: messageAuthorization(authorization),
          }),
          expect
        ),
        page,
        VAULT_META
      );
    },
    /**
     * `{ safe, session, owner?, target? }` → the state; `owner` signs, or
     * the vault owners' sweep. `device`: a Ledger owner's binding
     * (`safeDeviceCall`). `target`: a phone owner's, the webContents id main
     * relays its job to; the answer is then `{ phone: { job, expires_in_ms,
     * request } }` (cored 0.35.0; wallet/safe/phone-owners.js).
     */
    messageSign({ safe, session, owner, target, expect = null }, { caller = null, onSent = null, signal = null, device = null } = {}) {
      const params = withExpect(given({ safe, session, owner, target }), expect);
      if (device) return safeDeviceCall('safe.message_sign', params, caller, device, VAULT_META);
      return safeOwnerCall('safe.message_sign', params, caller, {
        onSent,
        signal,
        requires: VAULT_META,
      });
    },
    /** `{ safe, session }` → the state, or null. */
    messageState({ safe, session }, caller = null) {
      return safeCall('safe.message_state', { safe, session }, caller, VAULT_META);
    },
    /** `{ safe, session }` → `{}`. */
    messageCancel({ safe, session }, caller = null) {
      return safeCall('safe.message_cancel', { safe, session }, caller, VAULT_META);
    },
    /** `{ safe, session }` → `{ signature }`, the owners' joined. */
    messageComplete({ safe, session }, caller = null) {
      return safeCall('safe.message_complete', { safe, session }, caller, VAULT_META);
    },
    /**
     * `{ safe, owner?, safe_tx_hash?, target? }` → the board's state: a
     * proposed SafeTx signed by `owner`, or by the vault owners' sweep.
     * `device`: a Ledger owner's binding (`safeDeviceCall`). `target`: a
     * phone owner's, the webContents id main relays its job to; the answer
     * is then `{ phone: { job, expires_in_ms, request } }` (cored 0.35.0;
     * wallet/safe/phone-owners.js).
     */
    signOwner({ safe, owner, safe_tx_hash, target, expect = null }, { caller = null, onSent = null, signal = null, device = null } = {}) {
      const params = withExpect(given({ safe, owner, safe_tx_hash, target }), expect);
      if (device) return safeDeviceCall('safe.sign_owner', params, caller, device, SAFE_RECORD_AND_PENDING);
      return safeOwnerCall('safe.sign_owner', params, caller, {
        onSent,
        signal,
        requires: SAFE_RECORD_AND_PENDING,
      });
    },
  },

  /** Public data only; needs the vault unlocked. */
  addresses({ accounts = [], publishers = [] } = {}) {
    return call('keys.addresses', { accounts, publishers });
  },

  /**
   * Signing in the core (freedom-core design 0002). `key` is a reference:
   * `{ kind: 'account', index }` here; Swarm adds `bee_wallet` and
   * `publisher`; design 0016 adds a Ledger's, `{ kind: 'ledger', index,
   * path, address }`, which signs on the core's device lane through main's
   * relay (`deviceCall`; LDG-3). Inputs are
   * already in the core's wire form.
   */
  sign: {
    /**
     * `options`: `{ authorization, page, expect? }`, the confirmation the
     * core checks, the PageContext of a page's request and the signer it
     * expects (`signed`); for a Ledger key
     * also `deviceCall`'s `beforeSign`, `hashOnlySurface` and `signal`.
     * @returns {{ raw: string, hash: string, rule?: object }} `rule`: what
     *   became of a flagged `dapp-send`'s "Always allow" (design 0012)
     */
    transaction(key, tx, options = {}) {
      return signCall('sign.transaction', signed({ key, tx }, options), options);
    },
    /** @param {Uint8Array} bytes @returns {string} 65-byte signature, v 27/28 */
    async message(key, bytes, options = {}) {
      const message = '0x' + Buffer.from(bytes).toString('hex');
      return (await signCall('sign.message', signed({ key, message }, options), options)).signature;
    },
    /**
     * Signs only if the data's digest is `expectedHash`, the hash the user
     * confirmed (or, for main's own typed data, the one main just hashed);
     * any other is refused before a key is touched (freedom-core #88).
     * `options.primaryType` and `options.chainId` are what the core was told
     * beside the data when its token was minted (`typedDataView`): the view
     * the token binds is built again from them.
     * @param {{domain, types, message}} typedData
     * @param {string} expectedHash - 0x and 64 hex digits
     */
    async typedData(key, typedData, expectedHash, options = {}) {
      const params = { key, typed_data: typedData, expected_hash: expectedHash };
      if (options.primaryType !== undefined) params.primary_type = options.primaryType;
      if (options.chainId !== undefined) params.chain_id = options.chainId;
      return (await signCall('sign.typed_data', signed(params, options), options)).signature;
    },
  },

  /**
   * Design 0012's approval tokens (cored 0.14.0, APR-3), which main mints
   * and spends through the core instead of in JS: a wallet kind from main
   * itself (`shell`), a page kind under `page` with the request's
   * PageContext. The token is a bearer secret: never logged.
   */
  approval: {
    /** `{ kind, account?, payload, handle?, fee_ack?, phone? }` → `{ token, expires_in_ms, hash?, view?, fee_check? }` */
    issue(params, page = null) {
      return call('approval.issue', params, page);
    },
    /** `{ token, kind, account?, payload, handle? }` → `{ bound, safe? }`. */
    spend(params, page = null) {
      return call('approval.spend', params, page);
    },
    /** Burns a token whatever it was: `{}` for one spent or unknown too. */
    discard(token) {
      return call('approval.discard', { token });
    },
    /** Ends a Safe approval: `{}` whatever it was. */
    end(safe, page = null) {
      return call('approval.end', { safe }, page);
    },
    /**
     * Whether a site's standing rule would answer a page's request (always
     * under `page`): `{ request, chain_id?, paused? }` → `{ covered, reason? }`.
     * Advice: `sign.*` decides again under `{ standing }`.
     */
    check(params, page) {
      return call('approval.check', params, page);
    },
    /**
     * The permission files' write methods (design 0012, API), for a file in
     * the hello's `grant_moved`: `dapp` from APB-2 (wallet/dapp-permissions.js),
     * `swarm` and `radicle` from APB-3, and `x402`'s revokes from X402-2
     * (core/grants.js). `caller` is a page's PageContext (its own key),
     * `'chrome'` (a narrowing from the chrome's settings) or null (`shell`,
     * main's own: an account deleted, a manifest's projection).
     */
    /** `{ store, change }` → `{ grant, durable? }` */
    grant(params, caller = null) {
      return call('approval.grant', params, caller);
    },
    /** `{ store, key, what }` → `{ revoked, durable? }` */
    revoke(params, caller = null) {
      return call('approval.revoke', params, caller);
    },
    /** A page's last use: `{ store, chain_id? }` → `{ durable? }`, always under `page` */
    touch(params, page) {
      return call('approval.touch', params, page);
    },
    /**
     * A page's Radicle COB write its "always allow writes" rule would answer
     * (cored 0.16.0, design 0012 "A page's Radicle write"), always under
     * `page`, for its own key: `{ key }` → `{ covered, reason? }`. A decision,
     * not advice: a covered write is counted in R-6, and main forwards it.
     */
    radicleWrite(params, page) {
      return call('approval.radicle_write', params, page);
    },
    /** `{ wallet_index }` → `{ keys, durable? }`, main's own */
    forgetAccount(walletIndex) {
      return call('approval.forget_account', { wallet_index: walletIndex });
    },
    /** `{ store, key? }` → `{ records }`, the store as the core holds it */
    grants(params) {
      return call('approval.grants', params);
    },
  },

  /**
   * x402's payments (cored 0.18.0, design 0012 "x402"; X402-2), main's own
   * (`shell`): the core checks the `x402-payment` token or a cap, charges the
   * cap before it signs, builds the payment byte for byte as `@x402/evm`
   * builds it and signs it with the account's vault key, or, for a Ledger or
   * phone account (`device`, cored 0.19.0), gives the typed data its device
   * signs and checks that signature at `settle`; a Ledger's payment made
   * with `now_s` (cored 0.30.0) it signs on its device lane instead, at
   * `settleOnLedger`.
   */
  x402: {
    /**
     * `{ account, device?: { kind, address }, now_s?, detection: { tab, id,
     * url }, requirements, authorization: { token } | { cap: { agent,
     * attributable } }, accept_index?, grant? }` → `{ payload, reservation,
     * accept_index, charged, grant?, durable? }`, or with `device` `{
     * device: { typed_data, hash }, reservation, accept_index, charged,
     * durable? }`. `now_s` (cored 0.30.0, design 0016's D2) only with a
     * Ledger's `device`: main's clock, which the authorization's times
     * are built on. The payload is a signed authorization: never logged.
     */
    authorize({ expect = null, ...params }) {
      return call('x402.authorize', withExpect(params, expect));
    },
    /**
     * `{ reservation, outcome: 'withheld' | 'sent' }` → `{ refunded, durable? }`;
     * `{ reservation, signature }` (a device's, cored 0.19.0) →
     * `{ payload, charged, grant?, durable? }`, the payload JSON text with
     * the device's signature in it (never logged).
     */
    settle(params) {
      return call('x402.settle', params);
    },
    /**
     * A Ledger payment's `{ reservation, typed_data }` (design 0016, "x402
     * from a Ledger account", D2; cored 0.30.0) → `{ payload, charged,
     * grant?, durable? }`: main's own rebuild of the authorization, which
     * the core signs on its device lane. It drives the device, so it goes
     * through `ledgerCall`, under the device watchdog; `onSent` and
     * `signal` are the client's, for main's relay (x402/caps.js
     * `settleTypedData`). The payload is a signed authorization: never
     * logged.
     */
    settleOnLedger(params, { onSent = null, signal = null } = {}) {
      return ledgerCall('x402.settle', params, null, { onSent, signal });
    },
    /**
     * A cap's narrowing (cored 0.19.0), the chrome's or main's own:
     * `{ key, cap: { chain_id, asset }, cap_amount?, window_seconds? }` →
     * `{ cap, durable? }`. Anything not strictly narrower is `forbidden`.
     */
    update(params, caller = 'chrome') {
      return call('x402.update', params, caller);
    },
  },

  /**
   * The intent journal, `wallet-intents.jsonl` (freedom-core design 0013,
   * "The intent journal"; PRF-6(b)), which the core keeps once the hello
   * names `intents` (wallet/intent-store.js is main's adapter). Members are
   * snake_case, the reference's argument names otherwise; each answer holds
   * the reference's return value as it is (its views' camelCase keys
   * included). Every write that appends a line carries main's `run`
   * (intent-store.js's `RUN_ID`), which the core writes on the line;
   * `void` and `retire` carry `lock: true`, main's word that it holds the
   * account's reservation lock (until 0012's APR-6).
   */
  intents: {
    /** `{ run, chain_id, sender, nonce, hash, raw, via, intent_id?, context? }` → `{ intent }` */
    commit(params) {
      return intentsCall('intents.commit', params);
    },
    /** `{ run, intent_id, hash? }` → `{ handoff: { handoffId, hash, raw } }` */
    handoff(params) {
      return intentsCall('intents.handoff', params);
    },
    /** `{ run, intent_id, handoff_id, outcome, source?, reason_class? }` → `{ intent }` (null for an unknown intent) */
    outcome(params) {
      return intentsCall('intents.outcome', params);
    },
    /** `{ run, intent_id, label, hash?, block, hashes? }` → `{ intent }` */
    settle(params) {
      return intentsCall('intents.settle', params);
    },
    /** `{ run, intent_id, lock }` → `{ intent }` */
    void(params) {
      return intentsCall('intents.void', params);
    },
    /** `{ run, intent_id, block, hashes, lock }` → `{ intent }` */
    retire(params) {
      return intentsCall('intents.retire', params);
    },
    /** `{ run, intent_id, bracket?, unread_since? }` → `{ intent }` */
    track(params) {
      return intentsCall('intents.track', params);
    },
    /** `{ intent_id }` → `{ withdrawn }`: no line, so no `run` */
    withdrawOrigin(params) {
      return intentsCall('intents.withdraw_origin', params);
    },
    /** `{}` → `{}` */
    compact() {
      return intentsCall('intents.compact', {});
    },
    /** `{ intent_id }` → `{ intent }`, null for none */
    get(params) {
      return intentsCall('intents.get', params);
    },
    /** `{ key }` → `{ intent }`, the held intent with that key or null */
    byKey(params) {
      return intentsCall('intents.by_key', params);
    },
    /** `{}` → `{ intents }`, the held ones by account and nonce */
    held() {
      return intentsCall('intents.held', {});
    },
    /**
     * The core's own bounded reads of the held intents (freedom-core #700,
     * cored 0.48.0), each answer within one frame whatever an intent holds:
     * `{ limit?, cursor? }` → `{ intents, next }`, a page of summaries in
     * `held`'s order, `next` the cursor of the page after it or null.
     */
    heldPage(params = {}) {
      return intentsCall('intents.held_page', params);
    },
    /**
     * `{ intent_id, offset? }` → `{ fields, data, offset, next }`: the latest
     * transaction's fields as a summary gives them, and its calldata from
     * byte `offset`, at most 256 KiB of it, `next` the byte after it or
     * null. `data` is arbitrary calldata (a Safe owner's signatures among
     * it): never logged.
     */
    fields(params) {
      return intentsCall('intents.fields', params);
    },
    /** `{ intent_id, limit?, cursor? }` → `{ hashes, count, next }`: the hash history, oldest first, a page; each `{ hash, via, at }` */
    hashes(params) {
      return intentsCall('intents.hashes', params);
    },
    /** `{}` → `{ intents }` */
    list() {
      return intentsCall('intents.list', {});
    },
    /** `{ chain_id, sender }` → `{ nonces }`, ascending */
    heldNonces(params) {
      return intentsCall('intents.held_nonces', params);
    },
    /** `{}` → `{ usage: { file, owed, budget, limit } }`; the first request loads the store */
    usage() {
      return intentsCall('intents.usage', {});
    },
    /** `{ intent_id, run }` → `{ refusal }`, null when a void of that run would pass (lock aside) */
    voidRefusal(params) {
      return intentsCall('intents.void_refusal', params);
    },
  },

  /**
   * The payment history, `payment-history.sqlite` (design 0013, "Payment
   * history"; cored 0.23.0), which the core keeps once the hello names
   * `payments` (payment-history.js is its client). Each is one function of
   * the module before PRF-6(c), answered as it answered: a record (camelCase,
   * `metadata` parsed) or null, a list of them, a count. `caller` is
   * `'chrome'` for a read or clear the chrome made over IPC and null
   * (`shell`) for main's own; the writes and the repoll's methods are main's
   * only.
   */
  payments: {
    /** `append(entry)`: the record written. */
    async append(entry) {
      return (await paymentsCall('payments.append', { entry })).payment;
    },
    /** `update(id, patch)`: the record, or null when no row has `id`. */
    async update(id, patch) {
      return (await paymentsCall('payments.update', { id, patch })).payment;
    },
    async markConfirmed(id, receipt) {
      return (await paymentsCall('payments.mark_confirmed', { id, receipt })).payment;
    },
    async markFailed(id, info) {
      return (await paymentsCall('payments.mark_failed', { id, info })).payment;
    },
    /** Only a row still pending, read and written in one step: null otherwise. */
    async markDropped(id) {
      return (await paymentsCall('payments.mark_dropped', { id })).payment;
    },
    /**
     * The repoll's sighting of a dropped transaction on a row still pending:
     * `metadata.txDroppedSeenAt` set to `seenAt`, or removed for null.
     */
    async setDroppedSeen(id, seenAt) {
      await paymentsCall('payments.set_dropped_seen', { id, seen_at: seenAt });
    },
    /** The repoll's rows: every pending one, oldest first, as SQLite holds it (snake_case, `metadata` its text). */
    async pending() {
      return (await paymentsCall('payments.pending', {})).payments;
    },
    async getRecent(filters, caller = null) {
      return (await paymentsCall('payments.get_recent', { filters }, caller)).payments;
    },
    async getById(id, caller = null) {
      return (await paymentsCall('payments.get_by_id', { id }, caller)).payment;
    },
    async getCount(filters, caller = null) {
      return (await paymentsCall('payments.get_count', { filters }, caller)).count;
    },
    /** Every row deleted: how many. */
    async clear(caller = null) {
      return (await paymentsCall('payments.clear', {}, caller)).removed;
    },
  },

  /**
   * The RPC API keys (freedom-core design 0013, "RPC API keys"; PRF-6(e)),
   * which the core keeps once the hello names `rpc_api_keys`
   * (wallet/rpc-manager.js). Each request goes with `requires`, so a core
   * that didn't take the store (0.22.0) fails it `requirement_unmet` in
   * main, unsent. `caller` is `'chrome'` (the settings page's, relayed) or
   * null (`shell`, main's own).
   */
  secrets: {
    /** `{}` → `{ keys: [{ id, api_key }] }`, `shell` only. Never logged. */
    rpcApiKeys() {
      return call('secrets.rpc_api_keys', {}, null, RPC_KEYS);
    },
    /** `{}` → `{ providers: [{ id, present }] }`, never a key */
    rpcApiKeyStatus(caller = null) {
      return call('secrets.rpc_api_key_status', {}, caller, RPC_KEYS);
    },
    /** `{ id, api_key }` → `{ providers, durable? }`: replaces the provider's key */
    setRpcApiKey(params, caller = null) {
      return call('secrets.set_rpc_api_key', params, caller, RPC_KEYS);
    },
    /** `{ id }` → `{ providers, durable? }` */
    removeRpcApiKey(params, caller = null) {
      return call('secrets.remove_rpc_api_key', params, caller, RPC_KEYS);
    },
  },

  /**
   * Phone jobs (freedom-core design 0012, PHN-1; cored 0.18.0), which main's
   * bridge relays to the chrome's openlv session (wallet/remote/bridge.js).
   * The core makes each job from a checked authorization, for the
   * webContents main names as `target`, and checks the phone's answer.
   */
  phone: {
    /**
     * `{ account, address, method, payload, target, authorization? }` →
     * `{ job, expires_in_ms, request: { method, params } }`, under `page`
     * with the request's PageContext, or as main's own (`shell`).
     */
    job({ expect = null, ...params }, page = null) {
      return call('phone.job', withExpect(params, expect), page);
    },
    /** `{ job, sender }` → `{}`: the job marked possibly sent. `sender` is the IPC sender's id, never the message's. */
    sent(params) {
      return call('phone.sent', params, 'chrome');
    },
    /**
     * `{ job, sender, result | error }` → the core's outcome. The chrome's
     * answer goes as `chrome`; main's own timeout as `shell` (`caller` null).
     */
    result(params, caller = 'chrome') {
      return call('phone.result', params, caller);
    },
  },

  /**
   * The core process answering main's requests now, as an opaque mark, or
   * null while none does. What a process keeps only in its memory (design
   * 0012's Safe approvals) ends with it: the next process doesn't know it,
   * and a request still on its way to it fails once it has exited.
   */
  coreProcess() {
    const core = getCoreClient();
    const gen = core?.current ?? null;
    return core && gen && core.serves(gen) ? Object.freeze({ core, gen }) : null;
  },

  /**
   * Whether the process `mark` names (`coreProcess()`) has ended since: it
   * exited, or main stopped its client. Null (none answered then) counts as
   * ended, and anything else that isn't a mark doesn't.
   */
  coreProcessEnded(mark) {
    if (mark === null) return true;
    if (!mark?.core || !mark.gen) return false;
    return mark.gen.exited === true || getCoreClient() !== mark.core;
  },

  /**
   * EIP-712 digest with the core's strict rules, and the core's view of
   * exactly what it signs (freedom-core design 0002, #88): ethers'
   * getPayload, with `ignored`, `named_type` and `chain` reports. Public,
   * works while locked. A view too large for one reply is refused.
   *
   * @param {{domain, types, message}} typedData
   * @param {{primaryType?: *, chainId?: number}} [options] - `primaryType`
   *   as the dApp sent it, whatever its JSON type, only when it sent one:
   *   the type hashed and shown, its tree alone (cored 0.40.0; a value
   *   that isn't a string naming a type of the data is refused); `chainId`,
   *   the dApp's active chain, which changes nothing hashed.
   * @returns {Promise<{hash: string, view: object}>}
   */
  typedDataView(typedData, options = {}) {
    const params = { typed_data: typedData };
    // `null` is a value (the core refuses it); only an absent one names none.
    if (options.primaryType !== undefined) {
      params.primary_type = options.primaryType;
    }
    if (Number.isSafeInteger(options.chainId) && options.chainId >= 0) {
      params.chain_id = String(options.chainId);
    }
    return call('typed_data.hash', params);
  },

  /** EIP-712 digest with the core's strict rules; public, works while locked. */
  async typedDataHash(typedData) {
    return (await vaultBackend.typedDataView(typedData)).hash;
  },

  /**
   * The Radicle node key, sealed by the core to the freedom-radicled
   * process's `recipient` (its X25519 public key for this start, base64, as
   * `rad.hello` gave it; freedom-core design 0008, "The sealed release"):
   * `{ enc, ciphertext }`, base64, which main passes on in `rad.identity`
   * and never opens. Main never sees the key. Errors keep the core's codes:
   * `no_vault` (the only answer that leads to a throwaway key), and
   * `vault_locked` while locked, or when a lock came before the reply was
   * handed to the core's writer (the start's boundary).
   */
  async sealRadicleKey(recipient) {
    const { enc, ciphertext } = await call('nodes.seal_radicle_key', { recipient });
    return { enc, ciphertext };
  },

  /**
   * Calls `listener(name, data)` on the core's `vault.unlocked` and
   * `vault.locked` events; returns its unsubscribe. With no core client,
   * nothing is subscribed: `status()` then fails `core_unavailable`.
   */
  onVaultEvent(listener) {
    const core = getCoreClient();
    if (!core) return () => {};
    const onEvent = (name, data) => {
      if (name === 'vault.unlocked' || name === 'vault.locked') listener(name, data);
    };
    core.on('event', onEvent);
    return () => core.removeListener('event', onEvent);
  },

  /**
   * Bee's keystore password handed to antd (freedom-core design 0013, "At
   * each Ant start"; cored 0.38.0): the core writes it to a new 0600 file
   * in the hand-off directory and answers that file's path, which main
   * passes as antd's `--password-file`; the password never enters main.
   * `dataDir` is the hello's Bee root (`--node-root bee=`), `run` main's run
   * id in the intent journal's form. Errors keep the core's codes:
   * `not_found` when the keystore has no entry, `key_store_unavailable`
   * (`data.reason`), `key_store_cancelled`, `storage`. The answer starts a
   * lease that holds Bee identity writes off until `beeHandoffDone`.
   * @returns {Promise<string>} the hand-off's path
   */
  async beeHandoff(dataDir, run) {
    const { handoff } = await call('nodes.bee_handoff', { data_dir: dataDir, run });
    return handoff;
  },

  /** The core's hand-off at `handoff` removed, its lease ended
   * (`nodes.bee_handoff_done`); one already gone is success. */
  async beeHandoffDone(handoff) {
    await call('nodes.bee_handoff_done', { handoff });
  },

  /**
   * #946's password adopted into the core's entry for the keystore as it is
   * now (freedom-core design 0013, "#946's seal, read by the core"; cored
   * 0.38.0): `{ fromConfig: true }` has the core read config.yaml's
   * `password:` line itself, so that password never enters main;
   * `{ record, password }` is the seal file's text and the password main
   * opened its ciphertext to, sent as `password_b64`. Resolves once the
   * keystore has an entry (adopted, or already there); nothing adopted is
   * `not_found` with `data.reason` (PRF-7h's calls), and the key store's
   * errors keep their codes.
   */
  async adoptBeePassword(dataDir, form) {
    const params = form?.fromConfig
      ? { data_dir: dataDir, from_config: true }
      : { data_dir: dataDir, record: form.record, password_b64: wipedB64(form.password) };
    await call('nodes.adopt_bee_password', params);
  },

  /**
   * Calls `listener(hello)` at each start of the core after this one (its
   * `ready`); returns its unsubscribe. With no core client, nothing is
   * subscribed.
   */
  onCoreReady(listener) {
    const core = getCoreClient();
    if (!core) return () => {};
    core.on('ready', listener);
    return () => core.removeListener('ready', listener);
  },

  /**
   * Writes a node identity through the core's journal. `spec` is
   * `{ node: 'bee', data_dir, api_port, p2p_port, run }` or
   * `{ node: 'radicle', home, alias, custody: 'sealed', wipe? }` (no key
   * file; any is removed: freedom-core design 0008, "The switch" and
   * "Identity changes"). A lost reply, or a success whose state is unknown
   * (`lostReply`), is resolved with `nodes.op_status`.
   */
  async writeNodeIdentity(spec, opId) {
    try {
      return await call('nodes.write_identity', { op_id: opId, ...spec });
    } catch (err) {
      if (!lostReply(err)) throw err;
      let status;
      try {
        await client().whenReady();
        ({ status } = await call('nodes.op_status', { op_id: opId }));
      } catch {
        throw err; // outcome unknown
      }
      // Never committed: the caller's node may already be wiped.
      if (status === 'not_committed') throw err;
      // installed, pending_recovery or corrupt; only the status is known.
      return { status, reconciled: true };
    }
  },
};

module.exports = {
  vaultBackend,
  VaultBackendError,
  // For tests.
  _internal: {
    call,
    ledgerCall,
    deviceCall,
    ledgerOwner,
    wordsFor,
    reset() {
      locks = 0;
      watchedClient = null;
      pending = null;
      queue = Promise.resolve();
      keepSettled(null);
    },
    hasPending: () => pending !== null,
  },
};

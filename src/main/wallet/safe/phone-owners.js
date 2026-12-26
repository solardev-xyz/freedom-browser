/**
 * A Safe's phone owner signing through the core (freedom-core design 0016,
 * "Phone owners", and 0012's "A Safe owner's job"; cored 0.35.0; the
 * phone-owners plan's P1). core-sends.js routes a phone owner's signature
 * of a pending SafeTx here, and core-messages.js one of a page's
 * SafeMessage, by main's own record of the owner (a phone's, `remote`).
 *
 * - **The step opens the job.** `safe.sign_owner` or `safe.message_sign`
 *   goes with `target`, the webContents id of the phone panel main relays
 *   to (remote/bridge.js `phoneTarget`; freedom-core design 0012, "The
 *   phone panel (PHN-3)"). After its checks and the Safe's
 *   verified reads the core opens a phone job of 0012's, bound to the
 *   SafeTx's or SafeMessage's hash and fc-safe's typed data, and answers `{
 *   phone: { job, expires_in_ms, request } }`. An owner that signed already
 *   is answered the state, which passes straight through.
 * - **Main's binding, before the phone is asked** (`beforeRelay`, as for a
 *   Ledger owner): the relayed request must be `eth_signTypedData_v4` with
 *   exactly two params, the first the selected phone owner's address (main's
 *   record's, compared as 20 bytes), the second typed data equal to main's
 *   own: the same types (the primary type's fields and `EIP712Domain`'s
 *   two, in order), the Safe main's record names on chain 100, the primary
 *   type, and each value (addresses as 20 bytes, integers as integers,
 *   bytes as bytes), with ethers' hash of it the one main holds. A SafeTx's
 *   typed data is main's own for the pending entry's fields
 *   (ledger/apdu-binding.js `safeTxTypedData`), which main's approval
 *   record must bind (approval-records.js); with no record the step is
 *   SAFE_APPROVAL_NEEDED before `safe.sign_owner` is sent, and the board
 *   confirms the SafeTx again (core-sends.js `confirmAgain`). A
 *   SafeMessage's is main's own for the page's request it holds with the
 *   session (`safeMessageTypedData`), whose hash must be the session's. On
 *   any difference main ends the job as its own (REMOTE_USER_CANCELLED)
 *   before a byte leaves main, so a faulty core can't put another
 *   SafeTx or SafeMessage on the phone. The request then goes as the core
 *   gave it, never main's rebuilt one.
 * - **The relay** is the bridge's (`relayPhoneJob`), with Gnosis's EIP-3085
 *   descriptor, so the phone's wallet is switched to Gnosis first (a
 *   refused switch ends the job, nothing signed; deviation
 *   `phone-owner-chain`). The core checks the phone's signature, adds it to
 *   the entry or the session, and answers `{ state }`, the board's or the
 *   session's: what this step resolves. Its refusals keep the Safe's codes
 *   (SAFE_DISCARDED, SAFE_NOT_PROPOSED, SAFE_APPROVAL_NEEDED,
 *   SAFE_STORE_FULL); the phone's are the REMOTE_* codes.
 * - **The address check** (#1078): a `{ state }` reports the phone record
 *   checked, and the core's `wrong_account` (REMOTE_WRONG_ACCOUNT) that it
 *   answered from another account, as a phone account's signer does.
 * - **The hold:** the caller holds the Safe's step through the phone's
 *   wait, as the core holds the Safe until the job settles (an answer,
 *   main's end, or its 5 minutes); every other step answers SAFE_BUSY
 *   meanwhile. A page's Safe message cancelled while its phone waits ends
 *   main's relay first (`endRelay`), then the cancel goes.
 *
 * The openlv session runs in the window's phone panel, a view main owns
 * (PHN-3), so the chrome never holds the request or the phone's answer.
 * Nothing passes the job's id to a renderer beyond the bridge's own `jobId`
 * to the panel, and nothing here logs it.
 */

const { TypedDataEncoder } = require('ethers');
const { codedError, coreSafeCode, SAFE_APPROVAL_NEEDED, SAFE_DISCARDED, SAFE_UNSUPPORTED } = require('./errors');
const records = require('./approval-records');
const { pendingFacts, recordBinds, safeAddressOf } = require('./ledger-owners');
const { safeMessageDigest, safeMessageTypedData, safeTxTypedData } = require('../ledger/apdu-binding');
const { canonicalAddress } = require('../account-resolve');

const UNAVAILABLE = "This phone account can't sign for a multi-owner account here";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;
const UINT = /^uint(?:[1-9][0-9]*)$/;
// The Safe's domain as the core's request carries its type (ethers'
// getPayload: fc-safe's `{ chainId, verifyingContract }`, in that order).
const DOMAIN_FIELDS = Object.freeze([
  Object.freeze({ name: 'chainId', type: 'uint256' }),
  Object.freeze({ name: 'verifyingContract', type: 'address' }),
]);
const TYPED_DATA_MEMBERS = Object.freeze(['types', 'domain', 'primaryType', 'message']);

function vault() {
  return require('../../core/vault-backend').vaultBackend;
}

function bridge() {
  return require('../remote/bridge');
}

function walletRecord(index) {
  const { getWalletRecord, WALLET_TYPES } = require('../../identity-manager');
  return { record: getWalletRecord(index), WALLET_TYPES };
}

const sameText = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

const pendingNotBound = () =>
  new Error("The identity core's request isn't the one approved, so the phone wasn't asked");
const messageNotBound = () =>
  new Error("The identity core's signature request isn't the page's, so the phone wasn't asked");
const discardedWhile = () =>
  codedError('The request was discarded while the signature was being made', SAFE_DISCARDED);

/** Whether wallet index `owner` is a phone's account, by main's own record of it. */
function isPhoneOwner(owner) {
  if (owner === undefined || owner === null) return false;
  const { record, WALLET_TYPES } = walletRecord(owner);
  return record?.type === WALLET_TYPES.REMOTE;
}

/**
 * The phone owner's record, its address checksummed: one that isn't a
 * phone's with an address is SAFE_UNSUPPORTED, unsent. The address in any
 * form a record may hold and the core reads (with or without `0x`, ICAP;
 * Codex's eighth look at #1566): the core's request, the relay and the
 * phone's answer name it in its `0x` form.
 */
function phoneOwner(owner) {
  const { record, WALLET_TYPES } = walletRecord(owner);
  const address = record?.type === WALLET_TYPES.REMOTE ? canonicalAddress(record.address) : null;
  if (address === null) throw codedError(UNAVAILABLE, SAFE_UNSUPPORTED);
  return { ...record, address };
}

// ---- main's binding of the relayed request ----

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `object` a plain record holding exactly `names`. */
const hasExactly = (object, names) =>
  isRecord(object) &&
  Object.keys(object).length === names.length &&
  names.every((name) => Object.hasOwn(object, name));

/** An integer as typed data carries one: a JSON integer, decimal text, or `0x` quantity text. */
function integerOf(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && (DECIMAL.test(value) || HEX_QUANTITY.test(value))) return BigInt(value);
  return null;
}

const addressOf = (value) => (typeof value === 'string' && ADDRESS.test(value) ? value.toLowerCase() : null);
const bytesOf = (value) => (typeof value === 'string' && BYTES.test(value) ? value.toLowerCase() : null);

/** A field list exactly `own`'s: each `{ name, type }`, in order. */
function sameFields(fields, own) {
  return (
    Array.isArray(fields) &&
    fields.length === own.length &&
    fields.every((field, i) => hasExactly(field, ['name', 'type']) && field.name === own[i].name && field.type === own[i].type)
  );
}

/** One value, read as its type reads it, equal to main's own. */
function sameValue(type, relayed, own) {
  let a = null;
  let b = null;
  if (type === 'address') [a, b] = [addressOf(relayed), addressOf(own)];
  else if (type === 'bytes') [a, b] = [bytesOf(relayed), bytesOf(own)];
  else if (UINT.test(type)) [a, b] = [integerOf(relayed), integerOf(own)];
  return a !== null && a === b;
}

/** The typed data param as the phone's wallet reads it: JSON text, or an object. */
function typedDataOf(param) {
  if (typeof param !== 'string') return isRecord(param) ? param : null;
  try {
    return JSON.parse(param);
  } catch {
    return null;
  }
}

/**
 * Whether the core's request binds what main holds: `eth_signTypedData_v4`
 * with exactly two params, the first `address` (20 bytes), the second
 * typed data equal to `own.typedData` (main's own, its one type under the
 * Safe's domain) and hashing, by ethers, to `own.hash`.
 *
 * @param {unknown} request - the core's `{ method, params }`, as the bridge would relay it
 * @param {{ address: string, typedData: object, hash: string }} own
 */
function bindsRequest(request, { address, typedData, hash }) {
  if (!isRecord(request) || request.method !== 'eth_signTypedData_v4') return false;
  const { params } = request;
  if (!Array.isArray(params) || params.length !== 2) return false;
  const signer = addressOf(params[0]);
  if (signer === null || signer !== addressOf(address)) return false;
  const relayed = typedDataOf(params[1]);
  if (!hasExactly(relayed, TYPED_DATA_MEMBERS)) return false;
  const [primary] = Object.keys(typedData.types);
  const fields = typedData.types[primary];
  if (relayed.primaryType !== primary) return false;
  if (!hasExactly(relayed.types, [primary, 'EIP712Domain'])) return false;
  if (!sameFields(relayed.types.EIP712Domain, DOMAIN_FIELDS) || !sameFields(relayed.types[primary], fields)) {
    return false;
  }
  const { domain, message } = relayed;
  if (!hasExactly(domain, ['chainId', 'verifyingContract'])) return false;
  if (integerOf(domain.chainId) !== BigInt(typedData.domain.chainId)) return false;
  if (!sameValue('address', domain.verifyingContract, typedData.domain.verifyingContract)) return false;
  if (!hasExactly(message, fields.map((field) => field.name))) return false;
  if (!fields.every(({ name, type }) => sameValue(type, message[name], typedData.message[name]))) return false;
  try {
    return sameText(TypedDataEncoder.hash(domain, { [primary]: relayed.types[primary] }, message), hash);
  } catch {
    return false;
  }
}

// ---- the relay ----

/** What the phone's answer showed about the record (#1078), kept as a courtesy. */
function reportAddressCheck(owner, matched) {
  const warn = (err) => {
    console.warn(`[SafePhoneOwners] Account ${owner}'s address check was not kept:`, err?.message);
  };
  try {
    const { recordRemoteAddressCheck } = require('../../identity-manager');
    Promise.resolve(recordRemoteAddressCheck(owner, matched)).catch(warn);
  } catch (err) {
    warn(err);
  }
}

/** The core's refusal of the phone's answer with the Safe's code (`invalid_argument` with `data.safe`), or null. */
function safeRefusal(err) {
  const code = coreSafeCode(err);
  return code ? codedError(err.message, code) : null;
}

const noState = () => new Error("The identity core answered no state for the phone's signature");

/**
 * The step's answer: the state (the owner signed already), or the owner's
 * phone job relayed under main's binding (`own`, `notBound`) and the core's
 * `{ state }` after it. Either state must be the step's own (`stateOf`: the
 * Safe and the SafeTx's hash, or the session's); another, or an answer
 * that is neither a job nor a state, is a faulty core's, refused: nothing
 * of it is kept or shown, and the phone's address check isn't reported
 * matched by it. `entry`, a message session's, keeps the job's id
 * meanwhile, for `endRelay`.
 */
async function relayed(answer, { panel, owner, phone, own, notBound, stateOf, entry = null }) {
  if (!isRecord(answer) || !Object.hasOwn(answer, 'phone')) {
    if (!isRecord(answer) || !stateOf(answer)) throw noState();
    return answer;
  }
  const opened = answer.phone;
  if (!isRecord(opened) || typeof opened.job !== 'string') {
    throw new Error('The identity core opened no phone job for this owner');
  }
  const { buildChainDescriptor } = require('../remote/signer');
  const { REMOTE_ERROR_CODES } = require('../remote/errors');
  if (entry) entry.phoneJob = opened.job;
  let reply;
  try {
    reply = await bridge().relayPhoneJob(opened, {
      panel,
      walletIndex: owner,
      address: phone.address,
      chain: buildChainDescriptor(records.SAFE_CHAIN_ID),
      beforeRelay: async (request) => {
        if (entry?.dead) throw discardedWhile();
        if (!bindsRequest(request, { address: phone.address, ...own })) throw notBound();
      },
      refusalOf: safeRefusal,
    });
  } catch (err) {
    if (err?.code === REMOTE_ERROR_CODES.WRONG_ACCOUNT) reportAddressCheck(owner, false);
    throw err;
  } finally {
    if (entry && entry.phoneJob === opened.job) entry.phoneJob = null;
  }
  if (!isRecord(reply?.state) || !stateOf(reply.state)) throw noState();
  reportAddressCheck(owner, true);
  return reply.state;
}

/**
 * Phone owner `owner` signs Safe `safeIndex`'s pending SafeTx `safeTxHash`
 * (the board's), through `safe.sign_owner` and the job it opens, bound to
 * the pending entry's fields under main's approval record (the module's
 * comment). Resolves the board's state. The caller holds the Safe's step.
 */
async function signPending(safeIndex, owner, safeTxHash) {
  const phone = phoneOwner(owner);
  const facts = await pendingFacts(safeIndex, safeTxHash, pendingNotBound);
  if (!recordBinds(safeIndex, facts)) {
    // Fields that aren't the core's own hash: never asked about.
    records.verify(facts);
    throw codedError('Confirm this transaction again before this phone signs it', SAFE_APPROVAL_NEEDED);
  }
  let bound;
  try {
    bound = safeTxTypedData({ safeAddress: facts.address, safeTx: facts.safeTx });
  } catch {
    throw pendingNotBound();
  }
  if (bound.hash !== facts.safeTxHash) throw pendingNotBound();
  const panel = bridge().phoneTarget();
  const answer = await vault().safe.signOwner({
    safe: safeIndex,
    owner,
    safe_tx_hash: safeTxHash,
    target: panel.contentsId,
    expect: require('./safe-accounts').expectFor(safeIndex),
  });
  return relayed(answer, {
    panel,
    owner,
    phone,
    own: { typedData: bound.typedData, hash: facts.safeTxHash },
    notBound: pendingNotBound,
    // The board's state of this Safe's SafeTx, the one the phone signed.
    stateOf: (state) => state.safeIndex === safeIndex && sameText(state.safeTxHash, facts.safeTxHash),
  });
}

/**
 * Phone owner `owner` signs the page's SafeMessage of session `entry`
 * (core-messages.js's: `{ session, hash, request }`, the page's own request
 * as main holds it), through `safe.message_sign` and the job it opens,
 * bound to main's own SafeMessage for that request. Resolves the session's
 * state. The caller holds the Safe's step.
 */
async function signMessage(safeIndex, owner, entry) {
  const phone = phoneOwner(owner);
  let bound;
  try {
    bound = safeMessageTypedData({
      safeAddress: safeAddressOf(safeIndex),
      digest: safeMessageDigest(entry.request),
    });
  } catch {
    throw messageNotBound();
  }
  if (!sameText(bound.hash, entry.hash)) throw messageNotBound();
  const panel = bridge().phoneTarget();
  const answer = await vault().safe.messageSign({
    safe: safeIndex,
    session: entry.session,
    owner,
    target: panel.contentsId,
    expect: require('./safe-accounts').expectFor(safeIndex),
  });
  return relayed(answer, {
    panel,
    owner,
    phone,
    own: { typedData: bound.typedData, hash: bound.hash },
    notBound: messageNotBound,
    // The session's state of this Safe's SafeMessage (core-messages.js
    // checks it again).
    stateOf: (state) => state.safeIndex === safeIndex && state.kind === 'message' && sameText(state.hash, bound.hash),
    entry,
  });
}

/**
 * Ends main's relay of the phone job session `entry` is waiting on, if
 * any, before its cancel goes (design 0016: main ends its relay first).
 * Resolves whether it ended one.
 */
async function endRelay(entry) {
  const job = entry?.phoneJob;
  if (typeof job !== 'string') return false;
  try {
    return await bridge().endPhoneRelay(job);
  } catch {
    return false;
  }
}

module.exports = { UNAVAILABLE, bindsRequest, endRelay, isPhoneOwner, signMessage, signPending };

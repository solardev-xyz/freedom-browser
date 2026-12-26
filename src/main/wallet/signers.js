/**
 * Signer factory.
 *
 * Resolves a wallet index to a signer object so callers never touch raw
 * private keys. The account's `type` (from vault-meta, see
 * identity-manager's WALLET_TYPES) picks the backend: vault-backed
 * mnemonic accounts sign locally with a borrowed key, Ledger accounts
 * sign on the device through the identity core's device lane, whose APDUs
 * main's relay carries to the device (freedom-core design 0016, LDG-3;
 * `createCoreLedgerBackend`).
 *
 * Input normalization (0x-hex personal messages → raw bytes, JSON-string
 * typed data → object) happens once in the factory, so backends always
 * receive the same shapes. The EIP-712 payload keeps its full dApp wire
 * shape (EIP712Domain in types) because backends genuinely diverge there:
 * ethers wants the domain stripped, device backends (Ledger, phone) want
 * the canonical wire payload — both conversions live in ./signing-utils.js.
 *
 * Error contract: vault-locked errors keep their identity (check with
 * `isVaultLockedError`); hardware backends must surface user-rejection
 * distinctly so approval UIs can tell "declined on device" from failure.
 */

const { Transaction, getAddress, verifyMessage, recoverAddress } = require('ethers');

const { withVaultAccount, isValidWalletIndex } = require('./vault-access');
const { VAULT_LOCKED_MESSAGE } = require('./vault-errors');
const {
  getWalletRecord,
  recordLedgerAddressCheck,
  recordRemoteAddressCheck,
  WALLET_TYPES,
} = require('../identity-manager');
const { vaultBackend } = require('../core/vault-backend');
const { LEDGER_ERROR_CODES, createLedgerError, fromCoreError } = require('./ledger/errors');
const { currentHashOnlySurface } = require('./ledger/hash-only-warning');
const { createRemoteBackend } = require('./remote/signer');
const {
  normalizeMessage,
  normalizeTypedData,
  toCoreTypedData,
  toCoreTransaction,
  typedDataViewOptions,
  assertBoundedTypeGraph,
  buildTransaction,
} = require('./signing-utils');
const {
  signingAuthorization,
  confirmationError,
} = require('./signing-confirmation');
const { assertSignableMessage } = require('../../shared/personal-message');

/**
 * @typedef {Object} Signer
 * @property {() => Promise<string>} getAddress
 *   Checksummed address of the account (cached after first resolution).
 * @property {(tx: object) => Promise<string>} signTransaction
 *   Complete unsigned tx (nonce, gas, fees, chainId — no population) →
 *   serialized signed tx.
 * @property {(message: string|Uint8Array) => Promise<string>} signMessage
 *   EIP-191 signature over raw bytes (0x-hex is pre-decoded by the factory).
 * @property {(typedData: object) => Promise<string>} signTypedData
 *   EIP-712 signature; receives the parsed full payload
 *   ({domain, types, message}, EIP712Domain in types allowed).
 * @property {(tx: object) => Promise<string>} [sendTransaction]
 *   Optional capability: sign AND broadcast through the backend's own
 *   channel, returning the tx hash. Present when the backend cannot
 *   produce a raw signed tx (phone wallets expose eth_sendTransaction
 *   only); callers must prefer it over signTransaction+broadcast.
 */

/**
 * What a vault signature sends beside its request (freedom-core design
 * 0012, API): the confirmation's `authorization`, which the core checks and
 * spends before any key is derived; for a page's request a standing rule
 * answers, `{ standing: { paused? } }`, which the core judges against the
 * site's rule; and a page's PageContext, under which a page's request is
 * sent. None from main itself. A Safe's owners sign through the core's own
 * Safe steps (design 0016, `safe.sign_owner`, `safe.message_sign`), never
 * here.
 */
function signOptions({ confirmation = null, page = null, standing = null, expect = null } = {}) {
  // The signer the request expects (wallet/approved-accounts.js `expectFor`
  // for an approval, a rule's own `send.expect` for a standing send,
  // page-core-sends.js), passed on as the caller gave it;
  // core/vault-backend.js sends it beside the authorization.
  const expecting = expect ? { expect } : {};
  if (confirmation) return { ...signingAuthorization(confirmation), ...expecting };
  if (page && standing) return { authorization: { standing: { ...standing } }, page, ...expecting };
  return { page, ...expecting };
}

/**
 * For a standing rule's typed data: what the core is told beside it, the
 * page's `primaryType` and chain (`typedDataViewOptions`), in the form a
 * minted token's payload carries them.
 */
function standingView(typedData, { standing = null, chainId } = {}) {
  if (!standing) return {};
  const options = typedDataViewOptions(typedData, chainId);
  return {
    ...(options.primaryType !== undefined ? { primary_type: options.primaryType } : {}),
    ...(options.chainId !== undefined ? { chain_id: String(options.chainId) } : {}),
  };
}

// The core's `signer_changed` in main's words (core/vault-backend.js).
const SIGNER_CHANGED_TEXT = 'The account changed while you were approving; nothing was signed. Please review it again.';

/**
 * Whether `err` is the core's refusal of the account it would sign as
 * (freedom-core #702): `signer_changed`, or an index two records name, as
 * core/vault-backend.js maps it (`ACCOUNT_AMBIGUOUS`, the core's data kept)
 * or as the core gives it (`invalid_argument` with `data.code:
 * ACCOUNT_INDEX_SHARED`). Nothing was signed, and the request is never sent
 * again: the user reviews it. It goes as it is, its code and data at the
 * top, with no "signing failed" before its words.
 */
function signerRefusal(err) {
  if (err?.code === 'signer_changed') return true;
  if (err?.code === 'ACCOUNT_AMBIGUOUS' && err.data?.code === 'ACCOUNT_INDEX_SHARED') return true;
  return err?.code === 'invalid_argument' && err.data?.code === 'ACCOUNT_INDEX_SHARED';
}

/** The core's refusal of a confirmation, in today's words, or null. */
function refusal(err) {
  const mapped = confirmationError(err);
  return mapped === err ? null : mapped;
}

function createVaultBackend(walletIndex, authorized = {}) {
  // Public and immutable for the index: the address the core answered for
  // the account it signs as, from the vault gate's own lookup
  // (withVaultAccount, `accounts.resolve`): the key's, at its index or its
  // path, never what the file stores (Codex's eighth look at #1566).
  // Locked, the vault refuses, as before.
  let address = null;
  const ownAddress = async (account) => {
    if (address === null) {
      if (account?.can_sign !== true || typeof account.address !== 'string') {
        throw Object.assign(new Error(VAULT_LOCKED_MESSAGE), { code: 'vault_locked' });
      }
      address = account.address;
    }
    return address;
  };
  // The core signs (freedom-core design 0002); main checks every result
  // with ethers before it leaves, so a core fault can't produce a signature
  // for something else or from another key.
  const mismatch = () => new Error('The identity core returned a signature that does not match');
  // The locked vault's, and the core's refusal of the expected signer
  // (freedom-core #702, in vault-backend.js's words), go as they are.
  const wrapped = (label, err) =>
    err?.code === 'vault_locked' || signerRefusal(err)
      ? err
      : refusal(err) || new Error(`${label}: ${err.message}`, { cause: err });
  const options = signOptions(authorized);
  // The caller's last check, whenever the caller gives one: for a signature
  // no token answers, main's own (a Safe owner's) or a standing rule's; and
  // for a token the Agent's decision minted (design 0012), which the core
  // spends under the PageContext main read as this signer was built. Either
  // way main read custody before this signer's own waits, so it is read
  // again here, last.
  const lastCheck = authorized.beforeSign || null;
  return {
    getAddress: () => withVaultAccount(walletIndex, (_key, account) => ownAddress(account)),
    // The expected address is resolved before signing: a lock right after
    // the core signs must not turn a good signature into a failure.
    signTransaction: (request) =>
      withVaultAccount(walletIndex, async (key, account) => {
        const { tx, unsigned, from } = toCoreTransaction(request);
        const expected = await ownAddress(account);
        // Wallet.signTransaction's check.
        if (from != null && getAddress(from) !== expected) {
          throw new Error('transaction from address mismatch');
        }
        if (lastCheck) await lastCheck();
        let reply;
        try {
          reply = await vaultBackend.sign.transaction(key, tx, options);
        } catch (err) {
          throw refusal(err) || err;
        }
        const { raw } = reply;
        const signed = Transaction.from(raw);
        if (signed.unsignedHash !== unsigned.unsignedHash || signed.from !== expected) {
          throw mismatch();
        }
        // What became of a flagged dApp send's "Always allow" (design 0012):
        // its reply's `rule`, the rule the core wrote as it signed (APB-2), or
        // why it wrote none, for the dispatcher to report.
        if (typeof authorized.onRule === 'function') authorized.onRule(reply.rule ?? null);
        return raw;
      }),
    signMessage: (message) =>
      withVaultAccount(walletIndex, async (key, account) => {
        // Strings sign as UTF-8, as ethers' signMessage does.
        const bytes =
          typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
        const expected = await ownAddress(account);
        if (lastCheck) await lastCheck();
        let signature;
        try {
          signature = await vaultBackend.sign.message(key, bytes, options);
        } catch (err) {
          throw wrapped('Message signing failed', err);
        }
        if (verifyMessage(bytes, signature) !== expected) throw mismatch();
        return signature;
      }),
    signTypedData: (typedData, { expectedHash } = {}) =>
      withVaultAccount(walletIndex, async (key, account) => {
        const data = toCoreTypedData(typedData);
        const expected = await ownAddress(account);
        let digest;
        try {
          // The digest the core signs only if the data hashes to it
          // (freedom-core #88): the hash the user confirmed, or, for
          // main's own typed data (SafeTx, SafeMessage, x402), the core's
          // own hash of it, taken now. The core's bounded encoder, not
          // ethers' (whose type walk is exponential on some graphs).
          digest = expectedHash ?? (await vaultBackend.typedDataHash(data));
        } catch (err) {
          throw wrapped('Typed data signing failed', err);
        }
        // After the core's hash, right before the signature.
        if (lastCheck) await lastCheck();
        let signature;
        try {
          // The view a typed-data token binds is made again from what the
          // core was told beside the data when it was minted; a standing
          // rule's is the page's view, on the page's chain, which the core
          // judges for warnings as it did for `approval.check`.
          const bound = authorized.confirmation?.payload ?? standingView(typedData, authorized);
          signature = await vaultBackend.sign.typedData(key, data, digest, {
            ...options,
            ...(bound.primary_type !== undefined ? { primaryType: bound.primary_type } : {}),
            ...(bound.chain_id !== undefined ? { chainId: bound.chain_id } : {}),
          });
        } catch (err) {
          throw wrapped('Typed data signing failed', err);
        }
        if (recoverAddress(digest, signature) !== expected) throw mismatch();
        return signature;
      }),
  };
}

/**
 * A Ledger account (freedom-core design 0016, "Accounts", "Approvals:
 * enforced"; LDG-3's PR 7): the identity core signs with the Ledger key `{ kind:
 * 'ledger', index, path, address }`, the path and address main's record's
 * (the core refuses a key that isn't its record's), on its device lane,
 * through main's relay (vault-backend.js `deviceCall`). It is treated as a
 * vault account is:
 * - **The authorization** goes to `sign.*` itself (`signOptions`): a
 *   confirmation's token, which the core spends as it is presented, before
 *   the first APDU (a page's `{ device }` token under `page` with its
 *   PageContext, page-devices.js; the plan's point 10); a standing rule's
 *   `{ standing }` under `page`, which skips the browser's prompt, never
 *   the device's; main's own, none. A Safe's Ledger owner signs through
 *   the core's `safe.sign_owner` or `safe.message_sign` (SAFE-3's PR 8,
 *   safe/ledger-owners.js), never here.
 *   Nothing is spent through `approval.spend` first.
 * - **`beforeSign`**, the caller's last check, is held by the relay before
 *   the first APDU after `B0 01` (point 7): after the lane's queue, the
 *   device's open and the address check. Its refusal reaches the caller
 *   as it is, and nothing is signed.
 * - **The device's failures** are the core's `device_failed` with its
 *   `LEDGER_*` code, shown with ledger/errors.js's text.
 * - **The address check** (point 8): the core's `sign.*` checks the record's
 *   address on the device first but doesn't keep the result, so main keeps
 *   it (`keepAddressCheck`): `matched` after a good signature, `mismatched`
 *   on LEDGER_WRONG_DEVICE.
 * - **Every result is checked again** here before it leaves, as a vault
 *   signature is (the core already recovered the device's): a transaction's
 *   unsigned hash and sender, a message's EIP-191 signer, typed data's
 *   signer over the confirmed digest. Anything else is LEDGER_BAD_SIGNATURE.
 * - **The hash-only warning** (Q23; LDG-3's PR 11): the relay holds the
 *   device's `6D00` until it is on screen. The caller's `hashOnlySurface`
 *   when it gives one; otherwise the one its request's target names
 *   (ledger/hash-only-warning.js `currentHashOnlySurface`: the approvals
 *   document's waiting state for the approval it waits on, or the chrome's
 *   notice over its tab), captured as the signer is asked, inside the
 *   caller's entry point.
 * - `signal` (main's own cancel, PR 10) goes to the relay when the caller
 *   gives it.
 * - `aroundDevice(ask)`, when the caller gives it, runs the device's
 *   request (`ask()`) and returns its reply: a wallet send waits its turn on
 *   the Ledger there, and holds its window's approvals panel while the
 *   device signs (wallet-ipc.js `ledgerTurn`).
 * - **The user's Cancel** (`signal`, LDG-3's PR 10 and its point 5): once it
 *   aborts, the core is told and the relay lets go of the device at once
 *   (vault-backend.js `deviceCall`), and the call fails LEDGER_CANCELLED,
 *   whatever the core then answers: a signature whose reply came in after
 *   the Cancel is dropped too, so nothing signed leaves after it (a send
 *   releases its nonce, nonce-reservations.js).
 */
function createCoreLedgerBackend(walletIndex, record, authorized = {}) {
  const key = { kind: 'ledger', index: walletIndex, path: record.path, address: record.address };
  const options = signOptions(authorized);
  const badSignature = () => createLedgerError(LEDGER_ERROR_CODES.BAD_SIGNATURE);
  const ownAddress = () => getAddress(record.address);
  const keep = (matched) => keepAddressCheck(recordLedgerAddressCheck, walletIndex, matched);
  /**
   * One signature through the core: `sign(device)` gets the device's
   * options (the caller's last check wrapped, so its refusal is told apart
   * from the core's errors, the hash-only surface and the signal) and
   * returns the core's reply; `check(reply)` returns the result, or null
   * (or throws) for one that isn't the request's; `after(reply)` runs once
   * it passed.
   */
  const viaCore = async (sign, check, after = null) => {
    let refused = null;
    const device = {
      ...(typeof authorized.beforeSign === 'function'
        ? {
            beforeSign: async () => {
              try {
                await authorized.beforeSign();
              } catch (err) {
                refused = { err };
                throw err;
              }
            },
          }
        : {}),
      hashOnlySurface:
        typeof authorized.hashOnlySurface === 'function' ? authorized.hashOnlySurface : currentHashOnlySurface(),
      ...(authorized.signal ? { signal: authorized.signal } : {}),
    };
    // The user's Cancel: its own error, whatever came of the request after.
    const cancelled = () => authorized.signal?.aborted === true;
    // The device's request itself, run inside the caller's `aroundDevice`
    // when it gives one (a wallet send's turn on the Ledger, wallet-ipc.js).
    const ask = () => sign({ ...options, ...device });
    let reply;
    try {
      reply = await (typeof authorized.aroundDevice === 'function' ? authorized.aroundDevice(ask) : ask());
    } catch (err) {
      if (refused) throw refused.err;
      if (cancelled()) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
      const failure = fromCoreError(err);
      if (failure) {
        if (failure.code === LEDGER_ERROR_CODES.WRONG_DEVICE) keep(false);
        throw failure;
      }
      throw refusal(err) || err;
    }
    if (cancelled()) throw createLedgerError(LEDGER_ERROR_CODES.CANCELLED);
    let result;
    try {
      result = check(reply);
    } catch (err) {
      throw badSignature(err);
    }
    if (result === null) throw badSignature();
    keep(true);
    after?.(reply);
    return result;
  };
  return {
    getAddress: async () => record.address,
    signTransaction: async (request) => {
      const { tx, unsigned, from } = toCoreTransaction(request);
      const expected = ownAddress();
      // Wallet.signTransaction's check, as a vault account's.
      if (from != null && getAddress(from) !== expected) {
        throw new Error('transaction from address mismatch');
      }
      return viaCore(
        (device) => vaultBackend.sign.transaction(key, tx, device),
        (reply) => {
          const signed = Transaction.from(reply.raw);
          if (signed.unsignedHash !== unsigned.unsignedHash || signed.from !== expected) return null;
          return reply.raw;
        },
        // What became of a flagged dApp send's "Always allow" (design
        // 0012): the core writes it once the device's signature passed its
        // checks, as it does a vault send's.
        (reply) => {
          if (typeof authorized.onRule === 'function') authorized.onRule(reply.rule ?? null);
        }
      );
    },
    signMessage: async (message) => {
      // Strings sign as UTF-8, as ethers' signMessage does.
      const bytes = typeof message === 'string' ? Buffer.from(message, 'utf8') : Buffer.from(message);
      const expected = ownAddress();
      return viaCore(
        (device) => vaultBackend.sign.message(key, bytes, device),
        (signature) => (verifyMessage(bytes, signature) === expected ? signature : null)
      );
    },
    signTypedData: async (typedData, { expectedHash } = {}) => {
      const data = toCoreTypedData(typedData);
      const expected = ownAddress();
      // The digest the core signs only if the data hashes to it (#88): the
      // hash the user confirmed, or, for main's own typed data (SafeTx,
      // SafeMessage, x402), the core's own hash of it, taken now.
      const digest = expectedHash ?? (await vaultBackend.typedDataHash(data));
      // The view a typed-data token binds, made again from what the core
      // was told beside the data when it was minted; a standing rule's is
      // the page's.
      const bound = authorized.confirmation?.payload ?? standingView(typedData, authorized);
      return viaCore(
        (device) =>
          vaultBackend.sign.typedData(key, data, digest, {
            ...device,
            ...(bound.primary_type !== undefined ? { primaryType: bound.primary_type } : {}),
            ...(bound.chain_id !== undefined ? { chainId: bound.chain_id } : {}),
          }),
        (signature) => (recoverAddress(digest, signature) === expected ? signature : null)
      );
    },
  };
}

/**
 * A phone send no token binds (a standing rule's, main's own), as the core
 * reads `sign.transaction`'s `tx` with no nonce (design 0012, PHN-1): the
 * phone picks its own gas, fees and nonce, so a fee or gas limit main
 * quoted none for is named as zero. The core relays only `to`, `value`,
 * `data` and the chain.
 */
function phoneJobTx({
  to,
  value,
  data,
  chainId,
  gasLimit,
  maxFeePerGas,
  maxPriorityFeePerGas,
  gasPrice,
}) {
  const { tx } = toCoreTransaction(
    buildTransaction({
      to,
      value: value ?? 0,
      data,
      chainId,
      nonce: 0,
      gasLimit: gasLimit ?? 0,
      ...(gasPrice != null && maxFeePerGas == null
        ? { gasPrice }
        : { maxFeePerGas: maxFeePerGas ?? 0, maxPriorityFeePerGas: maxPriorityFeePerGas ?? 0 }),
    })
  );
  delete tx.nonce;
  return tx;
}

/**
 * Build a signer for the given wallet index.
 *
 * Construction is cheap and does not touch the vault; each method borrows
 * the key per call, so a locked vault fails at signing time with
 * `VAULT_LOCKED_MESSAGE` (same behaviour callers relied on before). The
 * address is memoized after the first successful resolution — it is public
 * and immutable for a given index, and callers like the send flow need it
 * (for the nonce) right before signing.
 *
 * A signer for a confirmed request carries its confirmation (freedom-core
 * design 0012, APB-1): a vault account's signature presents it to the core,
 * which spends it there, and so does a Ledger's, to `sign.*` with the
 * Ledger key (design 0016, `createCoreLedgerBackend`); a phone's opens a
 * core job (`phone.job`, PHN-1/PHN-2) with it, and the core checks the
 * phone's answer against what the job bound. Nothing is spent through
 * `approval.spend` here first. A page's request a site's standing rule
 * answers carries the page's PageContext and `{ standing }`, so it is sent
 * under `page`, never as main's own: a vault signature, a Ledger's and a
 * phone job are judged by the core against the site's rule.
 *
 * `beforeSign`, the caller's last check, is awaited whenever the caller
 * gives one: a page's standing rule read again, with custody, for a
 * signature no token answers (a device's, and a vault's under `{ standing
 * }`, whose PageContext main read before the signer's own waits) or main's
 * own (a Safe owner's); and the Agent's decision read again (design 0012:
 * its tab, its document, its name) for the token it minted, on any
 * account, whose PageContext main read as the signer was built. It is
 * awaited after every other wait of the signer's, right before the device
 * is asked or the core signs, and throws to refuse: nothing is signed, and
 * the caller hears its own error. For a Ledger the relay holds the first
 * APDU after `B0 01` for it, after the lane's queue, the device's open and
 * the address check (core/ledger-relay.js); for a phone the bridge awaits
 * it once the core opened the job, right before the request goes to the
 * chrome.
 *
 * @param {number} walletIndex
 * A Safe's owners sign through the core's own Safe steps (design 0016:
 * `safe.sign_owner`, `safe.message_sign`), and its executor with the
 * core's `executor-send` token as a confirmation.
 *
 * @param {{confirmation?: object, page?: object, standing?: {paused?: boolean},
 *   chainId?: number, onRule?: (rule: object|null) => void,
 *   beforeSign?: () => Promise<void>,
 *   hashOnlySurface?: Function, signal?: AbortSignal,
 *   aroundDevice?: (ask: () => Promise<object>) => Promise<object>}} [authorized]
 *   the confirmation (`signing-confirmation.js`), or a page's PageContext
 *   with, for a rule's answer, `standing` and the page's chain (typed
 *   data's view); `onRule` hears a vault send's `rule` reply (and a
 *   Ledger's, and a phone job's). `hashOnlySurface`
 *   `signal` and `aroundDevice` are a Ledger's: the hash-only warning's
 *   surface (core/ledger-relay.js), main's own cancel, and what runs
 *   around the device's request
 * @returns {Signer}
 */
/**
 * What a device's answer showed about its record, kept by the identity core
 * (`accounts.record_address_check`) without holding up the signature: a
 * failure is logged, and the next answer is kept again.
 */
function keepAddressCheck(record, walletIndex, matched) {
  const warn = (err) => {
    console.warn(`[Signers] Account ${walletIndex}'s address check was not kept:`, err?.message);
  };
  try {
    Promise.resolve(record(walletIndex, matched)).catch(warn);
  } catch (err) {
    warn(err);
  }
}

async function getSigner(walletIndex, authorized = {}) {
  if (!isValidWalletIndex(walletIndex)) {
    throw new Error('Invalid wallet index');
  }

  // The account the core signs as at this index (`accounts.resolve`,
  // freedom-browser #1566, option B): main reads no metadata to decide.
  // Two records at the index, a device account gone, a Safe, or any other
  // record signing would refuse is refused here, before a backend is
  // chosen; a vault account the lock alone stops goes on, so the flow
  // offers the unlock when the core asks for it.
  // A Safe's owners sign only through the core's own Safe steps
  // (`safe.sign_owner`, `safe.message_sign`; design 0016): no signer here
  // takes a Safe approval, so none signs a SafeTx or SafeMessage as one,
  // whatever the account.
  if (authorized?.safe !== undefined) {
    throw new Error("A Safe's owners sign through the Safe's own steps");
  }
  const resolve = require('./account-resolve');
  const { account } = await resolve.resolveIndex(walletIndex);
  const refused = resolve.signingRefusal(account);
  if (refused) throw refused;
  const type = resolve.typeOf(account);
  // A vault signer expected (a rule's `send.expect`, freedom-core #702) is
  // signed by the vault or not at all: an index the core now answers with a
  // device (its route changed since the request was checked) is the account
  // changed, refused as the core refuses it, nothing asked of the device.
  if (authorized?.expect?.kind === 'vault' && type !== WALLET_TYPES.MNEMONIC) {
    throw Object.assign(new Error(SIGNER_CHANGED_TEXT), { code: 'signer_changed', data: { index: walletIndex } });
  }
  // A device's own details (a Ledger's path, a phone's check) as the list
  // shows them, its address the core's: the core checks both again as it
  // signs (`ledger_record`, `address`).
  const record =
    type === WALLET_TYPES.LEDGER || type === WALLET_TYPES.REMOTE
      ? { ...(getWalletRecord(walletIndex) || {}), index: walletIndex, type, address: account.recorded_address ?? account.address }
      : null;
  let backend;
  // The core signs, and checks and spends the authorization as it does: a
  // vault account's signature, and a Ledger's (design 0016), whose last
  // check the relay holds before the device is asked
  // (`createCoreLedgerBackend`). A phone's signature is an identity core
  // job (design 0012, PHN-2): the core checks and spends its authorization
  // as it opens the job, as `sign.*` would, and runs nothing here first.
  let coreSigned = false;
  let phoneJob = false;
  if (type === WALLET_TYPES.LEDGER) {
    backend = createCoreLedgerBackend(walletIndex, record, authorized || {});
    coreSigned = true;
  } else if (type === WALLET_TYPES.REMOTE) {
    backend = createRemoteBackend(record, {
      // What the phone's answer showed about the record (#1078): kept on
      // it, so a record added before the phone check gets checked.
      onAddressCheck: (matched) => keepAddressCheck(recordRemoteAddressCheck, walletIndex, matched),
    });
    phoneJob = true;
  } else {
    backend = createVaultBackend(walletIndex, authorized);
    coreSigned = true;
  }
  // A phone job's authorization and PageContext (`signOptions`, as a vault
  // signature presents them), `payload` the `sign.*` params without the
  // key, and the caller's last check, which the bridge awaits once the core
  // opened the job, right before the request goes to the chrome.
  const jobOf = (payload) =>
    phoneJob
      ? {
          ...signOptions(authorized),
          payload,
          ...(authorized?.beforeSign ? { beforeSign: authorized.beforeSign } : {}),
        }
      : undefined;

  let address = null;
  const signer = {
    // The backend chosen: main's record type for the account the core
    // answered (`mnemonic`, `ledger`, `remote`).
    kind: type ?? WALLET_TYPES.MNEMONIC,
    getAddress: async () => {
      if (address === null) {
        address = await backend.getAddress();
      }
      return address;
    },
    signTransaction: async (tx) => backend.signTransaction(tx),
    // async: a malformed input rejects like any other signing failure.
    signMessage: async (message) => {
      // One gate for every backend: malformed hex would sign a truncated
      // prefix, and an empty message signs the same bytes for every site.
      assertSignableMessage(message);
      const normalized = normalizeMessage(message);
      return backend.signMessage(normalized, jobOf(authorized?.confirmation?.payload));
    },
    /**
     * `expectedHash`: the hash the user confirmed (#88). The core refuses a
     * vault signature over anything else, and a Ledger's (the core signs
     * it on its device lane). A phone signs what it shows, so for one the
     * core hashes and checks every request first, main's own typed data
     * (SafeTx, SafeMessage, x402) included: data the core refuses, or a request
     * that changed after its confirmation, fails before the phone is asked,
     * and nothing is signed.
     */
    signTypedData: async (typedData, { expectedHash } = {}) => {
      const normalized = normalizeTypedData(typedData);
      // Every backend: the Ledger and phone ones walk the types with ethers.
      assertBoundedTypeGraph(normalized?.types);
      if (coreSigned) {
        return backend.signTypedData(normalized, { expectedHash });
      }
      // A phone's job carries the data as the core takes it, with the view a
      // token was minted with (or a standing rule's, the page's).
      const bound = authorized?.confirmation?.payload ?? {
        typed_data: toCoreTypedData(normalized),
        ...standingView(normalized, authorized),
      };
      // The core's hash of the type the job signs: the bound primary type's
      // tree when the request named one (cored 0.40.0), else the single
      // root's, as the core's phone job hashes it.
      const { hash } = await vaultBackend.typedDataView(toCoreTypedData(normalized), {
        primaryType: bound.primary_type,
      });
      if (expectedHash !== undefined && hash !== expectedHash) {
        throw new Error('The typed data changed after it was confirmed');
      }
      // `digest`: the hash a device's signature must recover over (#1063):
      // the one the user confirmed, or the core's own for main's typed
      // data, never one rebuilt from what the device was sent.
      return backend.signTypedData(normalized, {
        expectedHash,
        digest: hash,
        job: jobOf({
          typed_data: bound.typed_data,
          ...(bound.primary_type !== undefined ? { primary_type: bound.primary_type } : {}),
          ...(bound.chain_id !== undefined ? { chain_id: bound.chain_id } : {}),
        }),
      });
    },
  };
  // Optional capability: backends that sign AND broadcast through their
  // own channel (phone wallets only expose eth_sendTransaction). Callers
  // probe for it — see transaction-service's signAndSendTransaction.
  if (typeof backend.sendTransaction === 'function') {
    signer.sendTransaction = async (tx) => {
      // The transaction a token bound, exactly; or the send as main has it,
      // in the core's form (`phoneJobTx`). The core's reply says what became
      // of a flagged dApp send's "Always allow" (`rule`), only once its
      // transaction showed and matched.
      const bound = authorized?.confirmation?.payload?.tx;
      const sent = await backend.sendTransaction(tx, jobOf({ tx: bound ?? phoneJobTx(tx) }));
      if (phoneJob && typeof authorized?.onRule === 'function')
        authorized.onRule(sent?.rule ?? null);
      return sent;
    };
  }
  return signer;
}

module.exports = { getSigner };

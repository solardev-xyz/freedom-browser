/**
 * Remote-signer error mapping.
 *
 * Remote (phone) signing fails in ways the renderer must distinguish to
 * drive the QR/waiting UX: nobody scanned in time, the user dismissed the
 * dialog in the browser, the phone's wallet rejected the request, or the
 * phone answered from a different account than the one on record. Stable
 * REMOTE_* codes mirror the LEDGER_* registry (see ../ledger/errors.js)
 * so approval UIs handle both hardware families the same way.
 *
 * One code is not a failure: OUTCOME_UNKNOWN. A phone signs and broadcasts
 * a payment itself, so once the request has reached it, a lost or unreadable
 * answer leaves the payment possibly sent (freedom-core design 0005,
 * "Retrying an intent"). It is shown as unknown, never as failed, and the
 * user checks the phone's wallet before paying again.
 */

const REMOTE_ERROR_CODES = {
  TIMEOUT: 'REMOTE_TIMEOUT',
  USER_CANCELLED: 'REMOTE_USER_CANCELLED',
  USER_REJECTED: 'REMOTE_USER_REJECTED',
  WRONG_ACCOUNT: 'REMOTE_WRONG_ACCOUNT',
  WRONG_TRANSACTION: 'REMOTE_WRONG_TRANSACTION',
  BAD_RESPONSE: 'REMOTE_BAD_RESPONSE',
  NO_UI: 'REMOTE_NO_UI',
  UNSUPPORTED: 'REMOTE_UNSUPPORTED',
  // Adding an account: ADDRESS_UNPROVEN, an address the phone didn't
  // answer to the window's latest connect job (freedom-core design 0012,
  // "One scan"). ADDRESS_MISMATCH was #1078's add-time check, which the
  // pinned reference identity-manager.js still raises.
  ADDRESS_MISMATCH: 'REMOTE_ADDRESS_MISMATCH',
  ADDRESS_UNPROVEN: 'REMOTE_ADDRESS_UNPROVEN',
  // An account no phone has yet shown to hold.
  ACCOUNT_UNCHECKED: 'REMOTE_ACCOUNT_UNCHECKED',
  // The identity core holds as many phone jobs as it can: nothing went to
  // the phone (design 0012, PHN-1's `busy`).
  BUSY: 'REMOTE_BUSY',
  UNKNOWN: 'REMOTE_UNKNOWN',
  OUTCOME_UNKNOWN: 'REMOTE_OUTCOME_UNKNOWN',
};

const MESSAGES = {
  [REMOTE_ERROR_CODES.TIMEOUT]: 'Your phone did not respond in time. Try again with a new QR code.',
  [REMOTE_ERROR_CODES.USER_CANCELLED]: 'Request cancelled.',
  [REMOTE_ERROR_CODES.USER_REJECTED]: 'Request rejected on your phone.',
  [REMOTE_ERROR_CODES.WRONG_ACCOUNT]:
    'Your phone answered from a different account than this wallet. Select the right account on your phone and try again.',
  [REMOTE_ERROR_CODES.WRONG_TRANSACTION]:
    "Your phone sent another transaction, not the one you confirmed: its recipient, amount, data or network differs. " +
    "Check your phone's wallet.",
  [REMOTE_ERROR_CODES.BAD_RESPONSE]: 'Your phone sent an invalid response. Try again.',
  [REMOTE_ERROR_CODES.NO_UI]: 'No browser window available to show the signing QR code.',
  [REMOTE_ERROR_CODES.UNSUPPORTED]: 'This request type is not supported by phone accounts.',
  [REMOTE_ERROR_CODES.ADDRESS_MISMATCH]:
    "Your phone answered from a different account than the one you picked. The account wasn't added.",
  [REMOTE_ERROR_CODES.ADDRESS_UNPROVEN]:
    "This account wasn't added: your phone hasn't shared it in this window in the last 10 minutes. Connect your phone again, then pick the account.",
  [REMOTE_ERROR_CODES.ACCOUNT_UNCHECKED]:
    "This phone account hasn't been checked on your phone yet. Open its Wallet Settings and choose Check on Phone, then try again.",
  [REMOTE_ERROR_CODES.BUSY]: 'Too many phone requests are waiting. Finish one on your phone, then try again.',
  [REMOTE_ERROR_CODES.UNKNOWN]: 'Phone signing failed. Try again.',
  [REMOTE_ERROR_CODES.OUTCOME_UNKNOWN]:
    "No answer came back from your phone, so it's unknown whether this payment was sent. " +
    "Check your phone's wallet before you try again.",
};

/**
 * Mint an error from the code registry.
 *
 * @param {string} code - One of REMOTE_ERROR_CODES
 * @param {string} [message] - Override the registry message (e.g. to
 *   surface the phone wallet's own error text).
 * @returns {Error & {code: string}}
 */
function createRemoteError(code, message) {
  const err = new Error(message || MESSAGES[code] || MESSAGES[REMOTE_ERROR_CODES.UNKNOWN]);
  err.code = code;
  return err;
}

// EIP-1193 provider error codes a phone wallet may return.
const RPC_CODE_TO_CODE = {
  4001: REMOTE_ERROR_CODES.USER_REJECTED, // user rejected request
  4100: REMOTE_ERROR_CODES.WRONG_ACCOUNT, // unauthorized account
  4200: REMOTE_ERROR_CODES.UNSUPPORTED, // unsupported method
};

/**
 * Map a JSON-RPC error object returned by the phone wallet
 * (`{code, message}`) into a stable REMOTE_* error.
 *
 * @param {{code?: number, message?: string}|unknown} rpcError
 * @returns {Error & {code: string}}
 */
function mapRemoteRpcError(rpcError) {
  const rpcCode = rpcError && typeof rpcError === 'object' ? rpcError.code : undefined;
  const code = RPC_CODE_TO_CODE[rpcCode] || REMOTE_ERROR_CODES.UNKNOWN;
  const phoneMessage =
    rpcError && typeof rpcError === 'object' && typeof rpcError.message === 'string'
      ? rpcError.message
      : undefined;
  // User rejection keeps our neutral message; other failures surface the
  // phone wallet's own text since it names the actual problem.
  return createRemoteError(code, code === REMOTE_ERROR_CODES.USER_REJECTED ? undefined : phoneMessage);
}

/**
 * The phone's answer to a payment that reached it couldn't be read: the
 * payment may have been sent all the same.
 */
const UNREADABLE_ANSWER =
  "Your phone's answer couldn't be read, so it's unknown whether this payment was sent. " +
  "Check your phone's wallet before you try again.";

// Refusals that are only ever produced without the phone acting on the
// request: it never reached a phone (NO_UI), or the phone wallet declined
// it (EIP-1193 4001/4100/4200). Nothing was broadcast by *that* attempt.
const UNSENT_CODES = new Set([
  REMOTE_ERROR_CODES.NO_UI,
  REMOTE_ERROR_CODES.USER_REJECTED,
  REMOTE_ERROR_CODES.WRONG_ACCOUNT,
  REMOTE_ERROR_CODES.UNSUPPORTED,
]);

/**
 * Whether a failed eth_sendTransaction provably broadcast nothing: any
 * bridge failure before the request was delivered to the phone, or a
 * definitive refusal when no *other* attempt of the same job reached the
 * phone. A "New code" retry re-sends a request under the same job, so a
 * refusal on attempt 2 would say nothing about attempt 1 (the broker
 * mints no new code for a payment once its request went, and the bridge
 * reports `otherAttemptDelivered` accordingly). A timeout, cancel, bad
 * response, unknown error or OUTCOME_UNKNOWN after delivery stays
 * uncertain too, and so does a payment whose reported transaction the
 * core saw and refused (`phoneSent`). Fails closed: a refusal without the
 * bridge's explicit `otherAttemptDelivered === false` is not proof.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isRemoteSendProvablyUnsent(err) {
  if (!err || typeof err.code !== 'string' || !err.code.startsWith('REMOTE_')) return false;
  // The phone reported a transaction the core saw and refused (another
  // sender, recipient, amount, data or chain): something was sent.
  if (err.phoneSent === true) return false;
  if (err.requestDelivered === false) return true;
  return UNSENT_CODES.has(err.code) && err.otherAttemptDelivered === false;
}

module.exports = {
  REMOTE_ERROR_CODES,
  UNREADABLE_ANSWER,
  createRemoteError,
  mapRemoteRpcError,
  isRemoteSendProvablyUnsent,
};

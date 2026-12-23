/**
 * ESM mirror of src/shared/personal-message.js. The shared file is CommonJS
 * and cannot be require()d by the renderer; keep both implementations in
 * sync and run personal-message.test.js, which asserts parity across
 * processes.
 */

const HEX_MESSAGE = /^0x(?:[0-9a-fA-F]{2})*$/;

/** EIP-1193 / JSON-RPC "invalid params": a refused message is the caller's input. */
const INVALID_PARAMS = -32602;

function invalidMessage(text) {
  const err = new Error(text);
  err.code = INVALID_PARAMS;
  return err;
}

/** True when the message is a hex-encoded byte string, not plain text. */
export function isHexMessage(message) {
  return typeof message === 'string' && message.startsWith('0x');
}

/**
 * Refuse messages whose signed bytes would be ambiguous or empty.
 *
 * @param {string|Uint8Array|ArrayBuffer|null|undefined} message
 * @returns {string|Uint8Array|ArrayBuffer} the same value, unchanged
 * @throws {Error} code -32602, for empty messages, malformed 0x hex and
 *   values that are neither text nor bytes
 */
export function assertSignableMessage(message) {
  if (message === null || message === undefined) {
    throw invalidMessage('Message is required');
  }
  if (typeof message === 'string') {
    if (message.length === 0) {
      throw invalidMessage('Empty messages cannot be signed');
    }
    if (isHexMessage(message)) {
      if (!HEX_MESSAGE.test(message)) {
        throw invalidMessage(
          'Invalid hex message: expected 0x followed by an even number of hex digits'
        );
      }
      if (message === '0x') {
        throw invalidMessage('Empty messages cannot be signed');
      }
    }
    return message;
  }
  if (ArrayBuffer.isView(message) || message instanceof ArrayBuffer) {
    if (message.byteLength === 0) {
      throw invalidMessage('Empty messages cannot be signed');
    }
    return message;
  }
  // A number, object or boolean has no bytes to sign: refused as the
  // caller's input rather than failing later inside a signer (#1585).
  throw invalidMessage('Message must be text or 0x-prefixed hex');
}

/**
 * The same rule for a message a page sent with personal_sign. A page speaks
 * JSON-RPC, where the message is a string (text, or 0x hex for bytes); bytes
 * a page posts as a Uint8Array are refused here rather than shown as
 * something else in the approval dialog. Renderer-only: main's signer also
 * signs bytes for Freedom's own callers.
 *
 * @throws {Error} code -32602, as assertSignableMessage
 */
export function assertPageSignableMessage(message) {
  if (message !== null && message !== undefined && typeof message !== 'string') {
    throw invalidMessage('Message must be text or 0x-prefixed hex');
  }
  return assertSignableMessage(message);
}

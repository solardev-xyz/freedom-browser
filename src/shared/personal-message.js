/**
 * Canonical personal_sign message validation.
 *
 * A dApp may send a message as plain UTF-8 text or as 0x-prefixed hex for
 * raw bytes. Buffer.from(hex, 'hex') silently truncates at the first invalid
 * nibble, so a malformed hex string can show one thing in the approval dialog
 * and sign another. This module is the single rule for both processes:
 * main uses it before handing bytes to any signer, the renderer uses its ESM
 * mirror before showing an approval (src/renderer/lib/wallet/personal-message.js).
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
function isHexMessage(message) {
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
function assertSignableMessage(message) {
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

module.exports = { HEX_MESSAGE, isHexMessage, assertSignableMessage };

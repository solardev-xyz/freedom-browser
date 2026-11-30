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
 * @throws {Error} code -32602, for empty messages and malformed 0x hex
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
  }
  return message;
}

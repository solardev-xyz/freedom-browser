/**
 * The JSON text of a file main reads that a person may have saved by hand.
 *
 * A leading byte-order mark is dropped: a file saved as UTF-8 with one
 * (Windows PowerShell 5's `Set-Content -Encoding UTF8`, some Windows
 * editors) holds the same JSON, and JSON.parse refuses the U+FEFF that
 * Node's UTF-8 decoding leaves at its start. Anything else that isn't JSON
 * throws JSON.parse's SyntaxError, as before.
 */
function parseJsonText(text) {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

module.exports = { parseJsonText };

'use strict';

/**
 * What a node's answer says of its chequebook, one reading for both routes
 * that report it (Codex rounds 27 and 28 on #1571):
 *
 *   - 'present': a valid address that isn't the zero address;
 *   - 'absent': the node said it has none, in its route's own form. Ant
 *     v0.5.81's deposit route answers a node with no book with a successful
 *     view whose `chequebook` is an explicit null (chainreader.rs
 *     deposit_view(None, wallet)); its address route answers the zero
 *     address (chain.rs);
 *   - 'unknown': anything else (the field missing, malformed, unread).
 *
 * `route` is 'deposit' for `GET /v0/settlement/deposit`'s `chequebook`, or
 * 'address' for `GET /chequebook/address`'s `chequebookAddress`. Every
 * surface reads the state this gives (publish-setup-service.js `account`,
 * browsing-credit-service.js), never a derivation of its own.
 */
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;

function chequebookStateOf(value, route = 'address') {
  if (route === 'deposit' && value === null) return 'absent';
  if (typeof value !== 'string' || !ADDRESS.test(value)) return 'unknown';
  return ZERO.test(value) ? 'absent' : 'present';
}

module.exports = { chequebookStateOf };

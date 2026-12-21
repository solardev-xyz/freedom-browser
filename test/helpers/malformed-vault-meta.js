/**
 * The malformed vault-meta.json shapes Codex raised on #1566, as file text,
 * for the paths that sign, send, mint, remove or label an approval to be
 * tested against, each as the identity core reads it (`accounts.resolve`,
 * accounts-resolve-core.js): main follows the core's answer. Each entry is
 * `[label, text, duplicate, setAside]`. `sender` is the account the path
 * looks for:
 * - `setAside`: a shape the core doesn't read (a record that isn't an
 *   object or has no integer index, a list that isn't an array): it sets
 *   the file aside, and every question answers "can't read the accounts".
 * - `duplicate`: the sender is at an index another record also claims.
 * - Otherwise no record holds the sender's address as the core reads
 *   addresses, so the core answers none (`absent`).
 */

const { unreadableShape } = require('./accounts-resolve-core');

const BOB = '0x4444444444444444444444444444444444444444';

function malformedShapes(sender) {
  const main = { index: 0, name: 'Main Wallet' };
  return [
    ['a lone null row', { derivedWallets: [null] }],
    ['a top-level empty object', {}],
    ['a derivedWallets object', { derivedWallets: {} }],
    ['an empty object row', { derivedWallets: [{}] }],
    ['a list row', { derivedWallets: [[]] }],
    ["the core's default main row, no address and no fallback", { derivedWallets: [{ ...main, address: null }] }],
    ['an empty userWallet', { addresses: { userWallet: '' }, derivedWallets: [main] }],
    ['addresses not an object', { addresses: 'x', derivedWallets: [main] }],
    ['an address held in a list', { derivedWallets: [{ index: 0, name: 'Sender', address: [sender] }] }],
    [
      'duplicate indexes',
      {
        derivedWallets: [
          { index: 1, name: 'Bob', address: BOB },
          { index: 1, name: 'Sender', address: sender },
        ],
      },
    ],
  ].map(([label, meta]) => [label, JSON.stringify(meta), label === 'duplicate indexes', unreadableShape(meta) !== null]);
}

module.exports = { malformedShapes, BOB };

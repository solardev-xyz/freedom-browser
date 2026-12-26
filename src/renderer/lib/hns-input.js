// What a typed `hns://` address asks for (#1478). Only the Beta switch in
// Settings → Advanced puts this in the address bar's way.
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const RESERVED_NAMES = new Set([
  // Special-use and local-network names.
  'alt',
  'arpa',
  'example',
  'invalid',
  'localhost',
  'local',
  'onion',
  'test',
  'corp',
  'home',
  'mail',
  'internal',
  'intranet',
  'lan',
  'localdomain',
  'private',
  'i2p',
  // Freedom's own names and protocols.
  'eth',
  'box',
  'wei',
  'gwei',
  'tez',
  'ens',
  'wns',
  'gns',
  'freedom',
  'hns',
  'bzz',
  'ipfs',
  'ipns',
  'rad',
  'web3',
]);

/**
 * Sort address-bar input:
 *  - `unhandled`: not a Handshake address, handled as if this didn't exist;
 *  - `invalid`: meant as one, but not one Freedom opens. It must not reach a
 *    search engine or another app either;
 *  - `name`: one Handshake name, lowercase.
 *
 * Names with a dot are `invalid` for now: `hns://site.com` can only be told
 * from the ordinary site.com with a list of the ordinary endings.
 */
export function inspectHnsInput(input) {
  if (typeof input !== 'string') return { kind: 'unhandled' };
  const match = /^\s*hns:\/\/([^/?#\s]*)\/?\s*$/i.exec(input);
  if (match) {
    const name = match[1].toLowerCase();
    return LABEL.test(name) && !RESERVED_NAMES.has(name)
      ? { kind: 'name', name }
      : { kind: 'invalid' };
  }
  // A damaged prefix (`hns:/x`, `hns//x`, a hidden character inside it) was
  // still meant as an address. `HNS/USD` and `hns: what is this` are searches.
  const compact = input.replace(/[\s\p{Cc}\p{Cf}]/gu, '');
  const prose = /^\s*hns:\s+[^\s/\\]/i.test(input);
  const isAddress = !prose && /^hns(?::|[/\\]{2})/i.test(compact);
  return { kind: isAddress ? 'invalid' : 'unhandled' };
}

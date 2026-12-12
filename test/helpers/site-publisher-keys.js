/**
 * A site's own publisher key (#1155, #1164; freedom-core #667), derived as
 * the core derives it: the Swarm provider SWIP's recipe,
 * m/44'/73406'/{a}'/{b}'/{c}'/{n}', where a, b and c are the first three
 * big-endian 32-bit words of SHA-256("swarm-provider/publisher-key/v1\n" +
 * the site's permission key), each with its top bit cleared, and n the
 * site's identity number; from the phrase's BIP-39 seed. Main derives no
 * keys (the core's vault does), so only the tests that stand in for the
 * vault need it: the reference modules' `getSitePublisherAddress`, which
 * main's #1164 read from identity-manager.js. Held to keys.json's
 * `sitePublisherKeys` (site-publisher-keys.test.js).
 */

const { createHash } = require('crypto');
const { HDNodeWallet, Mnemonic } = require('ethers');

const DOMAIN = 'swarm-provider/publisher-key/v1\n';

/** The path of `site`'s publisher key number `index`. */
function sitePublisherPath(site, index) {
  if (!Number.isInteger(index) || index < 0 || index > 0x7fffffff) {
    throw new Error('Site key index must be an integer from 0 to 2^31 - 1');
  }
  const digest = createHash('sha256')
    .update(DOMAIN + site, 'utf8')
    .digest();
  const words = [0, 4, 8].map((offset) => `${digest.readUInt32BE(offset) & 0x7fffffff}'`);
  return `m/44'/73406'/${words.join('/')}/${index}'`;
}

// phrase -> its BIP-39 seed's root node: the seed's key stretch once.
const roots = new Map();

function rootOf(phrase) {
  if (!roots.has(phrase))
    roots.set(phrase, HDNodeWallet.fromSeed(Mnemonic.fromPhrase(phrase).computeSeed()));
  return roots.get(phrase);
}

/** The checksummed address of `site`'s publisher key number `index` under `phrase`. */
function sitePublisherAddress(phrase, site, index) {
  return rootOf(phrase).derivePath(sitePublisherPath(site, index)).address;
}

module.exports = { sitePublisherAddress, sitePublisherPath };

/**
 * The DNS half of opening a Handshake name on IPFS (#1478): the TXT question
 * put to a DNS-over-HTTPS resolver, the check of its reply, and the DNSLink
 * record taken from it. Pure: no network, no Electron (hns-resolver.js has
 * both).
 *
 * A name's link can sit at `_dnslink.<name>` or at `<name>`, so both are asked
 * and both replies have to be conclusive. A reply that is cut short, malformed,
 * unauthenticated or an error code is a failed lookup, never "no record".
 *
 * The AD flag is required, but it is the resolver's own statement that it
 * checked DNSSEC. Nothing here checks a signature or a Handshake proof, which
 * is why the result is called resolver-attested and never verified.
 */

const MAX_REPLY_BYTES = 8192;
// No answer is held longer than this, whatever its TTL says.
const MAX_LIFETIME_SECONDS = 300;

const TYPE_CNAME = 5;
const TYPE_SOA = 6;
const TYPE_TXT = 16;
const TYPE_OPT = 41;
const CLASS_IN = 1;
const RCODE_NXDOMAIN = 3;
const RCODE_REFUSED = 5;

const REASON = Object.freeze({
  UNAVAILABLE: 'unavailable',
  REFUSED: 'refused',
  INVALID: 'invalid',
  UNCONFIRMED: 'unconfirmed',
  MISSING: 'missing',
  UNSUPPORTED: 'unsupported',
  CONFLICT: 'conflict',
  EXPIRED: 'expired',
});

class HnsLookupError extends Error {
  constructor(reason) {
    super(`Handshake lookup failed: ${reason}`);
    this.name = 'HnsLookupError';
    this.reason = reason;
  }
}

const fail = (reason) => {
  throw new HnsLookupError(reason);
};
const check = (ok) => {
  if (!ok) fail(REASON.INVALID);
};

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const isHnsName = (name) => typeof name === 'string' && LABEL.test(name);

// CIDv1 in lowercase base32, sha2-256, raw or dag-pb: the two forms a DNSLink
// for a website uses. The character classes after the prefix and at the end
// hold the bits that must be zero.
const CID = /^baf(?:krei|ybei)[a-h][a-z2-7]{50}[aeimquy4]$/;

const linkOwners = (name) => [`_dnslink.${name}`, name];

/** RFC 8484 query: ID 0 (so a shared cache can answer), RD, AD, one TXT question. */
function encodeQuery(owner) {
  const labels = owner
    .split('.')
    .flatMap((label) => [Buffer.from([label.length]), Buffer.from(label, 'latin1')]);
  return Buffer.concat([
    Buffer.from([0, 0, 0x01, 0x20, 0, 1, 0, 0, 0, 0, 0, 0]),
    ...labels,
    Buffer.from([0, 0, TYPE_TXT, 0, CLASS_IN]),
  ]);
}

class Reader {
  constructor(buffer) {
    this.buffer = buffer;
    this.offset = 0;
  }

  get left() {
    return this.buffer.length - this.offset;
  }

  bytes(length) {
    check(length <= this.left);
    this.offset += length;
    return this.buffer.subarray(this.offset - length, this.offset);
  }

  u8() {
    return this.bytes(1)[0];
  }

  u16() {
    return this.bytes(2).readUInt16BE(0);
  }

  u32() {
    return this.bytes(4).readUInt32BE(0);
  }

  // Past an encoded name, without following a pointer.
  skipName() {
    for (;;) {
      const length = this.u8();
      if (length === 0) return;
      if (length >= 192) {
        this.u8();
        return;
      }
      check(length <= 63);
      this.bytes(length);
    }
  }
}

/**
 * Read an answer's owner name, which has to be the question's own: a record for
 * any other name makes the reply invalid. `suffixes` maps the offsets where a
 * suffix of the question is known to start, so a pointer is looked up there and
 * never followed.
 */
function readOwner(reader, question, suffixes) {
  let expected = 0;
  for (;;) {
    const { offset } = reader;
    const length = reader.u8();
    if (length >= 192) {
      check(suffixes.get(((length & 63) << 8) | reader.u8()) === expected);
      suffixes.set(offset, expected);
      return;
    }
    check(length === question[expected]);
    suffixes.set(offset, expected);
    if (length === 0) return;
    expected += 1;
    check(reader.bytes(length).equals(question.subarray(expected, expected + length)));
    expected += length;
  }
}

function readTxt(data) {
  const reader = new Reader(data);
  check(reader.left > 0);
  let text = '';
  while (reader.left > 0) text += reader.bytes(reader.u8()).toString('latin1');
  return text;
}

/**
 * Check a reply to `encodeQuery(owner)` and return its DNSLink records.
 *
 * @param {string} owner - the name asked about
 * @param {Buffer} wire - the reply's bytes
 * @param {number} ageSeconds - the HTTP `Age` a cache on the way reported
 * @returns {{ links: string[], lifetimeSeconds: number }}
 */
function parseReply(owner, wire, ageSeconds = 0) {
  check(wire.length >= 12 && wire.length <= MAX_REPLY_BYTES);
  const question = encodeQuery(owner).subarray(12);
  const reader = new Reader(wire);

  check(reader.u16() === 0);
  const flags = reader.u16();
  // A response to a plain query, whole (TC clear), with the reserved bit and
  // CD clear.
  check((flags & 0xfa50) === 0x8000);
  check(reader.u16() === 1);
  const answers = reader.u16();
  const authority = reader.u16();
  const additional = reader.u16();
  check(reader.bytes(question.length).equals(question));

  const rcode = flags & 15;
  if (rcode === RCODE_REFUSED) fail(REASON.REFUSED);
  if (rcode !== 0 && rcode !== RCODE_NXDOMAIN) fail(REASON.UNAVAILABLE);
  if (!(flags & 0x20)) fail(REASON.UNCONFIRMED);
  check(rcode === 0 || answers === 0);

  let lifetimeSeconds = MAX_LIFETIME_SECONDS;
  const limitLifetime = (ttl) => {
    check(ttl <= 0x7fffffff);
    if (ttl <= ageSeconds) fail(REASON.EXPIRED);
    lifetimeSeconds = Math.min(lifetimeSeconds, ttl - ageSeconds);
  };

  const suffixes = new Map();
  for (let index = 0; ; index += 1 + question[index]) {
    suffixes.set(12 + index, index);
    if (question[index] === 0) break;
  }

  const links = [];
  for (let i = 0; i < answers; i += 1) {
    readOwner(reader, question, suffixes);
    const type = reader.u16();
    // DNSLink can be delegated with an alias. Freedom doesn't follow one yet.
    if (type === TYPE_CNAME) fail(REASON.UNSUPPORTED);
    check(type === TYPE_TXT && reader.u16() === CLASS_IN);
    // The shortest lifetime covers the whole set, records that are no link included.
    limitLifetime(reader.u32());
    const text = readTxt(reader.bytes(reader.u16()));
    if (text.startsWith('dnslink=')) links.push(text);
  }

  let denial = false;
  for (let i = 0; i < authority + additional; i += 1) {
    reader.skipName();
    const type = reader.u16();
    const klass = reader.u16();
    const ttl = reader.u32();
    // The top byte extends the reply code (RFC 6891).
    if (type === TYPE_OPT) check(ttl >>> 24 === 0);
    const data = reader.bytes(reader.u16());
    if (answers === 0 && i < authority && type === TYPE_SOA) {
      // RFC 2308: how long "no record here" holds.
      check(!denial && klass === CLASS_IN);
      denial = true;
      const soa = new Reader(data);
      soa.skipName();
      soa.skipName();
      check(soa.left === 20);
      soa.bytes(16);
      limitLifetime(ttl);
      limitLifetime(soa.u32());
    }
  }
  check(reader.left === 0);
  if (answers === 0 && !denial) fail(REASON.UNCONFIRMED);
  return { links, lifetimeSeconds };
}

/**
 * The one IPFS content ID a name's records agree on. A name can link to other
 * networks too (`dnslink=/bzz/…`), and the DNSLink spec has clients ignore the
 * ones they don't support.
 */
function selectCid(links) {
  if (links.length === 0) fail(REASON.MISSING);
  const prefix = 'dnslink=/ipfs/';
  const targets = new Set(links.filter((link) => link.startsWith(prefix)));
  if (targets.size > 1) fail(REASON.CONFLICT);
  const cid = [...targets].join('').slice(prefix.length);
  if (!CID.test(cid)) fail(REASON.UNSUPPORTED);
  return cid;
}

module.exports = {
  HnsLookupError,
  MAX_REPLY_BYTES,
  REASON,
  encodeQuery,
  isHnsName,
  linkOwners,
  parseReply,
  selectCid,
};

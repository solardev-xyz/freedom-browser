const {
  HnsLookupError,
  encodeQuery,
  isHnsName,
  linkOwners,
  parseReply,
  selectCid,
} = require('./hns-dnslink');

const NAME = 'sample';
const OWNER = `_dnslink.${NAME}`;
const RAW = 'bafkreiafamzsp5bapvbpmqgich7rdidmw4k7qj2p7247e54re6egincuuy';
const DAG = 'bafybeifld3uybj6azujisdnxu6cm7mombldpbt3au4g33nwnqx7dsgjrta';
const LINK = `dnslink=/ipfs/${DAG}`;

const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u32 = (n) => Buffer.concat([u16(n >>> 16), u16(n & 0xffff)]);
const wireName = (name) =>
  Buffer.concat([
    ...name.split('.').flatMap((l) => [Buffer.from([l.length]), Buffer.from(l, 'latin1')]),
    Buffer.from([0]),
  ]);
const record = (name, type, ttl, data, klass = 1) =>
  Buffer.concat([name, u16(type), u16(klass), u32(ttl), u16(data.length), data]);
const POINTER = Buffer.from([0xc0, 12]);
const txt = (text, { ttl = 60, name = POINTER, type = 16, klass = 1 } = {}) => {
  const bytes = Buffer.from(text, 'latin1');
  const parts = [];
  for (let i = 0; i === 0 || i < bytes.length; i += 255) {
    const part = bytes.subarray(i, i + 255);
    parts.push(Buffer.from([part.length]), part);
  }
  return record(name, type, ttl, Buffer.concat(parts), klass);
};
const soa = ({ ttl = 60, minimum = 60 } = {}) =>
  record(
    Buffer.from([0]),
    6,
    ttl,
    Buffer.concat([wireName('ns.sample'), wireName('hm.sample'), Buffer.alloc(16), u32(minimum)])
  );
// 0x81a0: a response, recursion desired and available, authenticated data.
const reply = ({ owner = OWNER, flags = 0x81a0, answers = [], authority = [], extra = [] } = {}) =>
  Buffer.concat([
    u16(0),
    u16(flags),
    u16(1),
    u16(answers.length),
    u16(authority.length),
    u16(extra.length),
    encodeQuery(owner).subarray(12),
    ...answers,
    ...authority,
    ...extra,
  ]);

const reasonOf = (fn) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HnsLookupError);
    return err.reason;
  }
  return null;
};
const reasonFor = (options, age) => reasonOf(() => parseReply(OWNER, reply(options), age));

test('accepts one plain name only', () => {
  for (const name of ['a', 'sample', '8s28', 'xn--ls8h', 'a'.repeat(63)]) {
    expect(isHnsName(name)).toBe(true);
  }
  for (const name of ['', 'a.b', 'A', '-a', 'a-', '_dnslink', 'a b', 'é', 'a'.repeat(64), null]) {
    expect(isHnsName(name)).toBe(false);
  }
  expect(linkOwners(NAME)).toEqual([OWNER, NAME]);
});

test('asks one TXT question with ID 0, recursion and authenticated data', () => {
  expect(encodeQuery(OWNER).toString('hex')).toBe(
    '000001200001000000000000' + '085f646e736c696e6b' + '0673616d706c65' + '0000100001'
  );
});

describe('parseReply', () => {
  test('returns the links and the shortest lifetime of the whole set', () => {
    const answers = [txt(LINK, { ttl: 90 }), txt('unrelated', { ttl: 40 })];
    expect(parseReply(OWNER, reply({ answers }))).toEqual({ links: [LINK], lifetimeSeconds: 40 });
    expect(parseReply(OWNER, reply({ answers }), 30).lifetimeSeconds).toBe(10);
    const long = reply({ answers: [txt(LINK, { ttl: 86400 })] });
    expect(parseReply(OWNER, long).lifetimeSeconds).toBe(300);
  });

  test('joins the strings of one record', () => {
    const data = Buffer.concat([
      Buffer.from([8]),
      Buffer.from('dnslink='),
      Buffer.from([LINK.length - 8]),
      Buffer.from(LINK.slice(8)),
    ]);
    const answers = [record(POINTER, 16, 60, data)];
    expect(parseReply(OWNER, reply({ answers })).links).toEqual([LINK]);
  });

  test('reads an owner name spelled out, or ending in a pointer', () => {
    const tail = Buffer.concat([
      Buffer.from([8]),
      Buffer.from('_dnslink'),
      Buffer.from([0xc0, 21]),
    ]);
    for (const name of [wireName(OWNER), tail]) {
      expect(parseReply(OWNER, reply({ answers: [txt(LINK, { name })] })).links).toEqual([LINK]);
    }
  });

  test('takes "no record" only from an authenticated denial', () => {
    const authority = [soa({ ttl: 50, minimum: 20 })];
    const none = { links: [], lifetimeSeconds: 20 };
    expect(parseReply(OWNER, reply({ authority }))).toEqual(none);
    expect(parseReply(OWNER, reply({ flags: 0x81a3, authority }))).toEqual(none);
    expect(reasonFor({})).toBe('unconfirmed');
    expect(reasonFor({ flags: 0x81a3 })).toBe('unconfirmed');
    expect(reasonFor({ flags: 0x8183, authority })).toBe('unconfirmed');
    expect(reasonFor({ authority: [soa({ minimum: 0x80000000 })] })).toBe('invalid');
  });

  test('never reads a failure as an answer', () => {
    const answers = [txt(LINK)];
    expect(reasonFor({ answers, flags: 0x8180 })).toBe('unconfirmed'); // AD clear
    expect(reasonFor({ flags: 0x81a2 })).toBe('unavailable'); // SERVFAIL
    expect(reasonFor({ flags: 0x81a5 })).toBe('refused');
    expect(reasonFor({ answers, flags: 0x81a3 })).toBe('invalid'); // NXDOMAIN with an answer
    expect(reasonFor({ answers, flags: 0x83a0 })).toBe('invalid'); // truncated
    expect(reasonFor({ answers, flags: 0x01a0 })).toBe('invalid'); // a query
    expect(reasonFor({ answers, flags: 0x81b0 })).toBe('invalid'); // checking disabled
    expect(reasonFor({ answers: [txt(LINK, { ttl: 0 })] })).toBe('expired');
    expect(reasonFor({ answers }, 60)).toBe('expired');
    expect(reasonFor({ answers: [txt(LINK, { ttl: 0x80000000 })] })).toBe('invalid');
    // BADVERS sits in the OPT record's extended reply code.
    const opt = record(Buffer.from([0]), 41, 0x01000000, Buffer.alloc(0), 1232);
    expect(reasonFor({ answers, extra: [opt] })).toBe('invalid');
  });

  test('refuses records for another name, type or class', () => {
    for (const bad of [
      txt(LINK, { name: wireName('other') }),
      txt(LINK, { name: Buffer.from([0xc0, 13]) }),
      txt(LINK, { name: Buffer.from([0xc0, 0xff]) }),
      txt(LINK, { type: 1 }),
      txt(LINK, { klass: 3 }),
      record(POINTER, 16, 60, Buffer.alloc(0)),
      record(POINTER, 16, 60, Buffer.from([9, 65])),
    ]) {
      expect(reasonFor({ answers: [bad] })).toBe('invalid');
    }
    const other = reply({ owner: NAME, answers: [txt(LINK)] });
    expect(reasonOf(() => parseReply(OWNER, other))).toBe('invalid');
  });

  test('says that an alias is not supported, rather than that the reply is broken', () => {
    const alias = record(POINTER, 5, 60, wireName('_dnslink.other'));
    const target = txt(LINK, { name: wireName('_dnslink.other') });
    expect(reasonFor({ answers: [alias, target] })).toBe('unsupported');
  });

  test('refuses a reply that is cut short, padded or too large', () => {
    const whole = reply({ answers: [txt(LINK)] });
    for (let length = 0; length < whole.length; length += 1) {
      expect(reasonOf(() => parseReply(OWNER, whole.subarray(0, length)))).toBe('invalid');
    }
    const padded = Buffer.concat([whole, Buffer.from([0])]);
    expect(reasonOf(() => parseReply(OWNER, padded))).toBe('invalid');
    expect(reasonOf(() => parseReply(OWNER, Buffer.alloc(8193)))).toBe('invalid');
  });
});

describe('selectCid', () => {
  test('takes the one content ID the records agree on', () => {
    expect(selectCid([LINK, LINK])).toBe(DAG);
    expect(selectCid([`dnslink=/ipfs/${RAW}`])).toBe(RAW);
    // Links to other networks can sit beside it.
    expect(selectCid([`dnslink=/bzz/${'a'.repeat(64)}`, 'dnslink=/ipns/x', LINK])).toBe(DAG);
  });

  test('says why there is none', () => {
    expect(reasonOf(() => selectCid([]))).toBe('missing');
    expect(reasonOf(() => selectCid([LINK, `dnslink=/ipfs/${RAW}`]))).toBe('conflict');
    for (const target of [
      '/ipns/sample.example',
      `/ipfs/${DAG}/docs`,
      `/ipfs/${DAG.toUpperCase()}`,
      `/ipfs/${DAG.slice(0, -1)}b`,
      '/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
      '/bzz/' + 'a'.repeat(64),
      '/ipfs/',
      '/ipfs/\xe9',
      `/ipfs/ ${DAG}`,
      '',
    ]) {
      expect(reasonOf(() => selectCid([`dnslink=${target}`]))).toBe('unsupported');
    }
  });
});

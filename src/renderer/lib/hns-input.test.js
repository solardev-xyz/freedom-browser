import { inspectHnsInput } from './hns-input.js';

const kindOf = (input) => inspectHnsInput(input).kind;

test('takes one Handshake name, in any case, with or without a trailing slash', () => {
  for (const input of ['hns://sample', 'HNS://Sample/', '  hns://sample  ']) {
    expect(inspectHnsInput(input)).toEqual({ kind: 'name', name: 'sample' });
  }
  for (const name of ['8s28', 'a', 'xn--ls8h', 'a'.repeat(63)]) {
    expect(inspectHnsInput(`hns://${name}`)).toEqual({ kind: 'name', name });
  }
});

test('leaves everything else in the address bar alone', () => {
  for (const input of [
    null,
    42,
    '',
    'sample',
    'hns search',
    'HNS/USD price',
    'hns/year',
    'hns: what is handshake',
    'https://example.com/?q=hns://sample',
    'ipns://sample',
    'hnsx://sample',
  ]) {
    expect(kindOf(input)).toBe('unhandled');
  }
});

test('an address it does not open is still an address', () => {
  for (const input of [
    'hns:',
    'hns://',
    'hns:sample',
    'hns:/sample',
    'hns//sample',
    'hns: //sample',
    'hns:\\\\sample',
    'h\u{e0001}ns://sample',
    'hns://sam\u200bple',
    'hns://site.com',
    'hns://sample/path',
    'hns://sample?q',
    'hns://sample:443',
    'hns://user@sample',
    'hns://sam ple',
    'hns://-sample',
    'hns://sämple',
    `hns://${'a'.repeat(64)}`,
  ]) {
    expect(inspectHnsInput(input)).toEqual({ kind: 'invalid' });
  }
});

test('never takes a special-use or local name, or one of Freedom’s own', () => {
  for (const name of ['localhost', 'onion', 'local', 'internal', 'lan', 'eth', 'box', 'ipfs']) {
    expect(kindOf(`hns://${name}`)).toBe('invalid');
    expect(kindOf(`hns://${name.toUpperCase()}/`)).toBe('invalid');
  }
});

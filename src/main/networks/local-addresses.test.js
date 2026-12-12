const {
  LookupsExhausted,
  boundLookups,
  isLocalHostname,
  resolvesToLocalAddress,
} = require('./local-addresses');

const local = (url) => isLocalHostname(new URL(url).hostname);
const resolves = (hostname, lookup, signal) => resolvesToLocalAddress(hostname, { lookup, signal });

describe("the local-address checks of a redirect's target", () => {
  test.each([
    'https://127.0.0.1/',
    'https://127.1/',
    'https://[::1]/',
    'https://localhost./',
    'https://localhost/',
    'https://wallet.localhost/',
    'https://0.0.0.0/',
    'https://[::]/',
    'https://[::7f00:1]/',
    'https://10.0.0.1/',
    'https://172.16.5.4/',
    'https://192.168.1.1/',
    'https://169.254.169.254/',
    'https://100.64.0.1/',
    'https://[fd00::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://[2002:7f00:1::1]/',
    'https://[2002:c0a8:101::1]/',
    'https://[64:ff9b::7f00:1]/',
    'https://[64:ff9b:1::a00:1]/',
    'https://[::ffff:0:7f00:1]/',
    'https://[fec0::1]/',
    'https://[ff02::1]/',
    'https://198.18.0.1/',
    'https://224.0.0.251/',
    'https://255.255.255.255/',
    // Canonical forms of the shorthand hosts.
    'https://0x7f.1/',
    'https://2130706433/',
    'https://[::127.0.0.1]/',
  ])('%s is local', (url) => {
    expect(local(url)).toBe(true);
  });

  test.each([
    'https://gnosisscan.io',
    'https://8.8.8.8',
    'https://172.32.0.1',
    'https://[2001:db8::1]',
    'https://[::ffff:8.8.8.8]',
    'https://[2002:808:808::1]',
    'https://[64:ff9b::808:808]',
    'https://198.20.0.1',
    'https://notlocalhost',
  ])('%s is not', (url) => {
    expect(local(url)).toBe(false);
  });

  test.each([
    ['loopback', [{ address: '127.0.0.1', family: 4 }]],
    [
      'a LAN address among public ones',
      [
        { address: '104.18.12.34', family: 4 },
        { address: '192.168.1.10', family: 4 },
      ],
    ],
    ['IPv6 loopback', [{ address: '::1', family: 6 }]],
  ])('a DNS name that resolves to %s is local', async (_label, answer) => {
    const lookup = jest.fn(async () => answer);
    expect(await resolves('127.0.0.1.nip.io', lookup)).toBe(true);
    expect(lookup).toHaveBeenCalledWith('127.0.0.1.nip.io', { all: true, verbatim: true });
  });

  test('one that resolves to a public address is not, and an address is not looked up', async () => {
    const lookup = jest.fn(async () => [{ address: '104.18.12.34', family: 4 }]);
    expect(await resolves('gnosisscan.io', lookup)).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await resolves('192.168.1.1', lookup)).toBe(true);
    expect(await resolves('8.8.8.8', lookup)).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test("a lookup that fails throws its error, and one cut short by its signal doesn't hang", async () => {
    const failed = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    await expect(resolves('nowhere.example', async () => Promise.reject(failed))).rejects.toBe(
      failed
    );
    await expect(resolves('empty.example', async () => [])).rejects.toThrow('no address');
    const controller = new AbortController();
    const hung = resolves('slow.example', () => new Promise(() => {}), controller.signal);
    controller.abort();
    await expect(hung).rejects.toThrow('aborted');
    const exhausted = resolves('busy.example', async () => {
      throw new LookupsExhausted();
    });
    await expect(exhausted).rejects.toBeInstanceOf(LookupsExhausted);
  });

  // Review of #692 (security, N1): the resolver can't cancel a lookup, so
  // one given up on keeps its slot until it settles.
  test('lookups still outstanding are bounded, given up on or not', async () => {
    const settle = [];
    const lookup = jest.fn(
      () =>
        new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        })
    );
    const bounded = boundLookups(lookup, 2);
    const first = bounded('a.example', { all: true });
    const second = bounded('b.example', { all: true });
    await expect(bounded('c.example', { all: true })).rejects.toBeInstanceOf(LookupsExhausted);
    await Promise.resolve();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(bounded.outstanding()).toBe(2);
    // Settled, either way, a slot is free again.
    settle[0].resolve([{ address: '104.18.12.34', family: 4 }]);
    settle[1].reject(new Error('ENOTFOUND'));
    await first;
    await second.catch(() => {});
    await Promise.resolve();
    expect(bounded.outstanding()).toBe(0);
    const throwing = boundLookups(() => {
      throw new Error('sync');
    }, 1);
    await expect(throwing('d.example')).rejects.toThrow('sync');
    expect(throwing.outstanding()).toBe(0);
  });
});

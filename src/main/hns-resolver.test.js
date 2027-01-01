const mockHandlers = {};
jest.mock('electron', () => ({
  app: { getPath: () => '/tmp', on: jest.fn() },
  net: { request: jest.fn() },
  session: { defaultSession: {} },
  BrowserWindow: { fromWebContents: jest.fn() },
  ipcMain: {
    handle: (channel, handler) => {
      mockHandlers[channel] = handler;
    },
  },
}));
jest.mock('./logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('./private/private-windows', () => ({ classifyWebContents: jest.fn(() => 'public') }));

const log = require('./logger');
const { classifyWebContents } = require('./private/private-windows');
const { HnsLookupError, encodeQuery } = require('./hns-dnslink');
const { lookUpHnsContent, normalizeHnsResolver, registerHnsIpc } = require('./hns-resolver');

const RESOLVER = 'https://resolver.example/dns-query';
const CID = 'bafybeifld3uybj6azujisdnxu6cm7mombldpbt3au4g33nwnqx7dsgjrta';

// One TXT answer, or an authenticated "no record" when there is no text.
function wireReply(owner, text) {
  const question = encodeQuery(owner).subarray(12);
  const u16 = (n) => [n >> 8, n & 255];
  const head = (answers, authority) => [0, 0, 0x81, 0xa0, 0, 1, 0, answers, 0, authority, 0, 0];
  if (text) {
    const data = [text.length, ...Buffer.from(text)];
    const answer = [0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60, ...u16(data.length), ...data];
    return Buffer.from([...head(1, 0), ...question, ...answer]);
  }
  const soa = [0, 0, ...new Array(19).fill(0), 45];
  return Buffer.from([
    ...head(0, 1),
    ...question,
    ...[0, 0, 6, 0, 1, 0, 0, 0, 60],
    ...u16(soa.length),
    ...soa,
  ]);
}
const respond = (body, { status = 200, headers = {} } = {}) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'application/dns-message', ...headers },
  });
const link = `dnslink=/ipfs/${CID}`;
const answering = (override) =>
  jest.fn(async (url) => {
    const owner = ['_dnslink.sample', 'sample'].find(
      (name) => new URL(url).searchParams.get('dns') === encodeQuery(name).toString('base64url')
    );
    const custom = override?.(owner);
    return custom || respond(wireReply(owner, owner === 'sample' ? null : link));
  });
const reasonOf = (promise) =>
  promise.then(
    () => null,
    (err) => {
      expect(err).toBeInstanceOf(HnsLookupError);
      return err.reason;
    }
  );

beforeEach(() => {
  classifyWebContents.mockReturnValue('public');
});

test('takes a resolver on the internet over https, or one on this computer', () => {
  for (const url of [
    RESOLVER,
    'https://resolver.example:8443/dns-query',
    'http://127.0.0.1:8053/dns-query',
    'http://localhost:8053/dns-query',
    'https://[::1]:8053/q',
  ]) {
    expect(normalizeHnsResolver(` ${url} `)).toBe(url);
  }
  for (const url of [
    null,
    '',
    'resolver.example/dns-query',
    'http://resolver.example/dns-query',
    'https://resolver.example',
    'https://resolver.example/',
    'https://user@resolver.example/dns-query',
    'https://resolver.example/dns-query?token=x',
    'https://resolver.example/dns-query{?dns}',
    'https://resolver.example/dns-query#x',
    'https://192.168.1.2/dns-query',
    'https://router/dns-query',
    'https://router.local/dns-query',
    'https://[fd00::1]/dns-query',
    'https://hidden.onion/dns-query',
    'https://hidden.onion../dns-query',
    'https://résolveur.example/dns-query',
    `https://resolver.example/${'a'.repeat(512)}`,
  ]) {
    expect(normalizeHnsResolver(url)).toBeNull();
  }
});

describe('lookUpHnsContent', () => {
  test('asks both places at the one resolver, without following a redirect', async () => {
    const fetchImpl = answering();
    await expect(lookUpHnsContent('sample', RESOLVER, { fetchImpl })).resolves.toEqual({
      cid: CID,
      lifetimeSeconds: 45,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(url.startsWith(`${RESOLVER}?dns=`)).toBe(true);
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { Accept: 'application/dns-message' },
      });
    }
  });

  test.each([
    ['a refused request', () => respond(null, { status: 403 }), 'refused'],
    ['too many requests', () => respond(null, { status: 429 }), 'refused'],
    ['a server error', () => respond(null, { status: 502 }), 'unavailable'],
    ['a web page', () => respond('<p>', { headers: { 'content-type': 'text/html' } }), 'invalid'],
    ['an oversized body', () => respond(Buffer.alloc(9000)), 'invalid'],
    [
      'a stale cached reply',
      () => respond(wireReply('sample'), { headers: { age: '60' } }),
      'expired',
    ],
    ['a broken age', () => respond(wireReply('sample'), { headers: { age: '-1' } }), 'invalid'],
    ['two links that disagree', () => respond(wireReply('sample', 'dnslink=/ipfs/x')), 'conflict'],
  ])('one good answer does not hide %s', async (_what, second, reason) => {
    const fetchImpl = answering((owner) => (owner === 'sample' ? second() : null));
    expect(await reasonOf(lookUpHnsContent('sample', RESOLVER, { fetchImpl }))).toBe(reason);
  });

  test('a dropped connection is an unknown, and ends the other question', async () => {
    let signal;
    const fetchImpl = jest.fn((url, init) => {
      if (fetchImpl.mock.calls.length > 1) return Promise.reject(new TypeError('redirect refused'));
      signal = init.signal;
      return new Promise(() => {});
    });
    const reason = await reasonOf(lookUpHnsContent('sample', RESOLVER, { fetchImpl }));
    expect(reason).toBe('unavailable');
    expect(signal.aborted).toBe(true);
  });

  test('gives up on a resolver that does not answer', async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      const pending = reasonOf(lookUpHnsContent('sample', RESOLVER, { fetchImpl }));
      jest.advanceTimersByTime(10_000);
      expect(await pending).toBe('unavailable');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the hns:resolve channel', () => {
  const settings = { enableHandshake: true, handshakeResolver: RESOLVER };
  const call = (name, { stored = settings, lookUp = jest.fn() } = {}) => {
    registerHnsIpc({ loadSettings: () => stored, lookUp });
    return mockHandlers['hns:resolve']({ sender: {} }, { name });
  };

  test('answers with the content ID and the resolver that gave it', async () => {
    const lookUp = jest.fn(async () => ({ cid: CID, lifetimeSeconds: 45 }));
    await expect(call('sample', { lookUp })).resolves.toEqual({
      type: 'ok',
      cid: CID,
      resolver: 'resolver.example',
      lifetimeSeconds: 45,
    });
    expect(lookUp).toHaveBeenCalledWith('sample', RESOLVER);
  });

  test('looks nothing up while off, without a resolver, or for anything but a name', async () => {
    const lookUp = jest.fn();
    const refused = (name, stored) => call(name, { stored, lookUp }).then((r) => r.reason);
    expect(await refused('sample', { ...settings, enableHandshake: false })).toBe('off');
    expect(await refused('sample', { ...settings, enableHandshake: 'yes' })).toBe('off');
    expect(await refused('sample', { ...settings, handshakeResolver: '' })).toBe('no-resolver');
    expect(await refused('sample', { ...settings, handshakeResolver: 'http://a.example/q' })).toBe(
      'no-resolver'
    );
    for (const name of ['a.b', 'Sample', '', undefined, {}]) {
      expect(await refused(name)).toBe('invalid');
    }
    expect(lookUp).not.toHaveBeenCalled();
  });

  test.each(['private', 'unknown'])('looks nothing up for a %s window', async (kind) => {
    classifyWebContents.mockReturnValue(kind);
    const lookUp = jest.fn();
    await expect(call('sample', { lookUp })).resolves.toEqual({ type: 'error', reason: 'private' });
    expect(lookUp).not.toHaveBeenCalled();
  });

  test('passes on why a lookup failed, and logs nothing', async () => {
    const failing = (err) => call('sample', { lookUp: jest.fn().mockRejectedValue(err) });
    expect((await failing(new HnsLookupError('missing'))).reason).toBe('missing');
    expect((await failing(new Error('boom'))).reason).toBe('unavailable');
    for (const level of Object.values(log)) expect(level).not.toHaveBeenCalled();
  });
});

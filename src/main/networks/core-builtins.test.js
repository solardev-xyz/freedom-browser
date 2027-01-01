// Unit tests for main's copy of the core's built-in chains and tokens
// (core-builtins.js; freedom-core #784): what an answer must be, when it is
// read, and who waits for it. A fake client stands in for the core; the real
// one answers in core-builtins.integration.test.js.

const { EventEmitter } = require('events');
const { CORE_BUILTINS, coreBuiltinsAnswer } = require('../../../test/helpers/core-builtins');

let builtins;

/** A client whose `request` answers `answers` in turn (an Error rejects). */
function fakeClient(...answers) {
  const client = new EventEmitter();
  client.request = jest.fn(async () => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  });
  return client;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  jest.resetModules();
  builtins = require('./core-builtins');
});

describe('adopt', () => {
  test("the core's answer becomes main's copy, in the registries' shapes", () => {
    expect(builtins.adopt(CORE_BUILTINS)).toBe(true);
    expect(Object.keys(builtins.chains())).toEqual(['1', '100', '8453']);
    expect(builtins.chains()['100']).toEqual({
      chainId: 100,
      chainIdHex: '0x64',
      name: 'Gnosis Chain',
      nativeSymbol: 'xDAI',
      nativeCurrency: { name: 'xDAI', symbol: 'xDAI', decimals: 18 },
      blockExplorer: 'https://gnosisscan.io',
    });
    const tokens = builtins.tokens();
    // Each chain's native currency, then every token, keyed as the registry keys them.
    expect(Object.keys(tokens)).toHaveLength(3 + CORE_BUILTINS.tokens.length);
    expect(tokens['8453:native']).toEqual({ chainId: 8453, address: null, symbol: 'ETH', name: 'Ether', decimals: 18 });
    expect(tokens['100:0xddafbb505ad214d7b80b1f830fccc89b60fb7a83']).toEqual({
      chainId: 100,
      address: '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83',
      symbol: 'USDC',
      name: 'USD//C on xDai',
      decimals: 6,
    });
  });

  test('the same answer again changes nothing, and tells no one', () => {
    const listener = jest.fn();
    builtins.onChange(listener);
    expect(builtins.adopt(CORE_BUILTINS)).toBe(true);
    expect(builtins.adopt(coreBuiltinsAnswer())).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('a listener that throws stops no other', () => {
    const second = jest.fn();
    builtins.onChange(() => {
      throw new Error('boom');
    });
    builtins.onChange(second);
    builtins.adopt(CORE_BUILTINS);
    expect(second).toHaveBeenCalledTimes(1);
  });

  const broken = {
    'no chains': (a) => delete a.chains,
    'tokens not a list': (a) => (a.tokens = {}),
    'a chain ID that is a string': (a) => (a.chains[0].chain_id = '1'),
    'a chain ID of zero': (a) => (a.chains[0].chain_id = 0),
    'a chain ID past 2^53': (a) => (a.chains[0].chain_id = 2 ** 53),
    'a chain twice': (a) => a.chains.push({ ...a.chains[0] }),
    'a chain without a name': (a) => (a.chains[0].name = ''),
    'native decimals past 36': (a) => (a.chains[0].native.decimals = 37),
    'an explorer over http': (a) => (a.chains[0].explorer = 'http://etherscan.io'),
    'an explorer with a path': (a) => (a.chains[0].explorer = 'https://etherscan.io/x'),
    'an explorer with a trailing slash': (a) => (a.chains[0].explorer = 'https://etherscan.io/'),
    'a token on a chain not listed': (a) => (a.tokens[0].chain_id = 5),
    'a short address': (a) => (a.tokens[0].address = a.tokens[0].address.slice(0, 41)),
    'an address that is not hex': (a) => (a.tokens[0].address = `0x${'g'.repeat(40)}`),
    'a token twice, in another case': (a) => a.tokens.push({ ...a.tokens[0], address: a.tokens[0].address.toLowerCase() }),
    'decimals not an integer': (a) => (a.tokens[0].decimals = 6.5),
    'negative decimals': (a) => (a.tokens[0].decimals = -1),
    'a symbol that is not a string': (a) => (a.tokens[0].symbol = 1),
    'a name too long': (a) => (a.tokens[0].name = 'x'.repeat(65)),
  };

  test.each(Object.keys(broken))('an answer with %s is refused whole, the copy kept', (name) => {
    builtins.adopt(CORE_BUILTINS);
    const before = builtins.tokens();
    const answer = coreBuiltinsAnswer();
    broken[name](answer);
    expect(builtins.adopt(answer)).toBe(false);
    expect(builtins.tokens()).toEqual(before);
  });

  test('a refused first answer leaves no copy', () => {
    expect(builtins.adopt(null)).toBe(false);
    expect(builtins.chains()).toEqual({});
    expect(builtins.tokens()).toEqual({});
  });

  test("a copy changed outside can't change main's", () => {
    builtins.adopt(CORE_BUILTINS);
    builtins.chains()['1'] = null;
    delete builtins.tokens()['1:native'];
    expect(builtins.chains()['1']).toMatchObject({ name: 'Ethereum' });
    expect(builtins.tokens()['1:native']).toMatchObject({ symbol: 'ETH' });
  });
});

describe('attachCore and whenRead', () => {
  test('without a core nothing is waited for', async () => {
    await expect(builtins.whenRead()).resolves.toBeUndefined();
  });

  test("each start of the core is read as `shell`; whenRead waits for the first answer", async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    let read = false;
    const waiting = builtins.whenRead().then(() => (read = true));
    await tick();
    expect(read).toBe(false);
    client.emit('ready');
    await waiting;
    expect(client.request).toHaveBeenCalledWith('builtins.list', {}, { caller: 'shell' });
    expect(builtins.chains()['1']).toMatchObject({ name: 'Ethereum' });
    // Later waits go on at once; a later start is read again.
    await builtins.whenRead();
    client.emit('ready');
    await tick();
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  test('a read that fails ends the waits, without a copy, and the next start reads again', async () => {
    const refused = Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    const client = fakeClient(refused, coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = builtins.whenRead();
    client.emit('ready');
    await waiting;
    expect(builtins.chains()).toEqual({});
    const listener = jest.fn();
    builtins.onChange(listener);
    client.emit('ready');
    await tick();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(builtins.chains()['100']).toMatchObject({ name: 'Gnosis Chain' });
  });

  test('a read that fails later keeps the copy', async () => {
    const client = fakeClient(coreBuiltinsAnswer(), new Error('gone'));
    builtins.attachCore(client);
    client.emit('ready');
    await tick();
    client.emit('ready');
    await tick();
    expect(builtins.chains()['1']).toMatchObject({ name: 'Ethereum' });
  });

  test('a core that gives up ends the waits, and no later wait waits', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = builtins.whenRead();
    client.emit('failed', 'gave up');
    await waiting;
    await builtins.whenRead();
    expect(client.request).not.toHaveBeenCalled();
  });

  test('a wait is bounded', async () => {
    jest.useFakeTimers();
    try {
      builtins.attachCore(fakeClient(coreBuiltinsAnswer()));
      let done = false;
      builtins.whenRead({ timeoutMs: 1000 }).then(() => (done = true));
      await jest.advanceTimersByTimeAsync(999);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the same client again is attached once', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    builtins.attachCore(client);
    client.emit('ready');
    await tick();
    expect(client.request).toHaveBeenCalledTimes(1);
  });
});

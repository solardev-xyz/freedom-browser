// Unit tests for main's copy of the core's built-in chains and tokens
// (core-builtins.js; freedom-core #784): what an answer must be, how each
// start of the core is read, and what waits for it. A fake client stands in
// for the core; the real one answers in core-builtins.integration.test.js.

const { EventEmitter } = require('events');
const { CORE_BUILTINS, coreBuiltinsAnswer } = require('../../../test/helpers/core-builtins');

let builtins;

const HELLO = { capabilities: ['vault.status', 'builtins.list', 'fragments'] };
const OLD_HELLO = { capabilities: ['vault.status', 'fragments'] };

/** A client whose `request` answers `answers` in turn (an Error rejects);
 * `start(hello)` is a start of its core, `exit()` its end. */
function fakeClient(...answers) {
  const client = new EventEmitter();
  client.request = jest.fn(async () => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return next;
  });
  let number = 0;
  client.start = (hello = HELLO) => {
    number += 1;
    client.current = { number };
    client.emit('ready', hello);
  };
  client.exit = () => client.emit('exit', {});
  return client;
}

const failure = (code) => Object.assign(new Error(code), { code });
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** How a promise settled, without waiting for it. */
const outcome = (promise) => {
  const seen = { status: 'pending' };
  promise.then(
    () => (seen.status = 'ready'),
    (err) => Object.assign(seen, { status: 'failed', code: err.code, message: err.message })
  );
  return seen;
};

beforeEach(() => {
  jest.resetModules();
  builtins = require('./core-builtins');
});

afterEach(() => {
  jest.useRealTimers();
});

describe('adopt', () => {
  test("the core's answer becomes main's copy, in the registries' shapes", () => {
    expect(builtins.adopt(CORE_BUILTINS)).toBe(true);
    expect(builtins.hasList()).toBe(true);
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
    expect(builtins.adopt(coreBuiltinsAnswer())).toBe(true);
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
    'an empty list': (a) => {
      a.chains = [];
      a.tokens = [];
    },
    'no Ethereum, whose policy naming reads': (a) => {
      a.chains = a.chains.filter((c) => c.chain_id !== 1);
      a.tokens = a.tokens.filter((t) => t.chain_id !== 1);
    },
    'Ethereum alone, without Gnosis Chain': (a) => {
      a.chains = a.chains.filter((c) => c.chain_id === 1);
      a.tokens = a.tokens.filter((t) => t.chain_id === 1);
    },
    'tokens not a list': (a) => (a.tokens = {}),
    'a chain ID that is a string': (a) => (a.chains[1].chain_id = '100'),
    'a chain ID of zero': (a) => (a.chains[1].chain_id = 0),
    'a chain ID past 2^53': (a) => (a.chains[1].chain_id = 2 ** 53),
    'a chain twice': (a) => a.chains.push({ ...a.chains[0] }),
    'a chain without a name': (a) => (a.chains[0].name = ''),
    'native decimals past 36': (a) => (a.chains[0].native.decimals = 37),
    // Until the wallet carries other native decimals (freedom-browser
    // #1665; Codex on freedom-browser #1663, D3).
    'a native currency of 6 decimals': (a) => (a.chains[1].native.decimals = 6),
    'a native currency of 0 decimals': (a) => (a.chains[2].native.decimals = 0),
    'an explorer over http': (a) => (a.chains[0].explorer = 'http://etherscan.io'),
    'an explorer with a path': (a) => (a.chains[0].explorer = 'https://etherscan.io/x'),
    'an explorer with a trailing slash': (a) => (a.chains[0].explorer = 'https://etherscan.io/'),
    'an explorer with a fragment': (a) => (a.chains[0].explorer = 'https://etherscan.io#x'),
    'an explorer with credentials': (a) => (a.chains[0].explorer = 'https://u:p@etherscan.io'),
    'a token on a chain not listed': (a) => (a.tokens[0].chain_id = 5),
    'a short address': (a) => (a.tokens[0].address = a.tokens[0].address.slice(0, 41)),
    'an address that is not hex': (a) => (a.tokens[0].address = `0x${'g'.repeat(40)}`),
    'an address in lower case': (a) => (a.tokens[0].address = a.tokens[0].address.toLowerCase()),
    // USDC's `0xA0b8…` with its first letter's case flipped.
    'an address with one letter of its checksum wrong': (a) => (a.tokens[0].address = '0xa0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'),
    'a token twice': (a) => a.tokens.push({ ...a.tokens[0] }),
    'decimals not an integer': (a) => (a.tokens[0].decimals = 6.5),
    'negative decimals': (a) => (a.tokens[0].decimals = -1),
    'a symbol that is not a string': (a) => (a.tokens[0].symbol = 1),
    'a name too long': (a) => (a.tokens[0].name = 'x'.repeat(65)),
  };

  test.each(Object.keys(broken))('an answer with %s is refused whole, and a good copy kept', (name) => {
    builtins.adopt(CORE_BUILTINS);
    const before = { chains: builtins.chains(), tokens: builtins.tokens() };
    const listener = jest.fn();
    builtins.onChange(listener);
    const answer = coreBuiltinsAnswer();
    broken[name](answer);
    expect(builtins.adopt(answer)).toBe(false);
    expect({ chains: builtins.chains(), tokens: builtins.tokens() }).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
  });

  test('a refused first answer leaves no copy', () => {
    expect(builtins.adopt(null)).toBe(false);
    expect(builtins.hasList()).toBe(false);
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

describe('each start of the core', () => {
  test('without a core, main’s copy decides', async () => {
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unavailable' });
    builtins.adopt(CORE_BUILTINS);
    await expect(builtins.ready()).resolves.toBeUndefined();
  });

  test('is read as `shell`, and ready once it answers a valid list', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    await tick();
    expect(waiting.status).toBe('pending');
    client.start();
    await tick();
    expect(waiting.status).toBe('ready');
    expect(client.request).toHaveBeenCalledWith('builtins.list', {}, { caller: 'shell' });
    expect(builtins.chains()['1']).toMatchObject({ name: 'Ethereum' });
    await expect(builtins.ready()).resolves.toBeUndefined();
  });

  test('a restart is read again, and its configuration waits for it, a copy in hand or not', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    client.start();
    await tick();
    client.exit();
    const between = outcome(builtins.ready());
    await tick();
    expect(between.status).toBe('pending');
    client.request.mockImplementationOnce(() => new Promise(() => {}));
    client.start();
    await tick();
    // The new start's read hasn't answered: the copy from before doesn't stand for it.
    expect(between.status).toBe('pending');
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  test("a core too old to name `builtins.list` isn't asked, and fails with a clear error", async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    client.start(OLD_HELLO);
    await tick();
    expect(client.request).not.toHaveBeenCalled();
    expect(waiting).toMatchObject({ status: 'failed', code: 'builtins_unsupported' });
    expect(waiting.message).toMatch(/too old/);
    // Later waits fail at once, not after another wait.
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unsupported' });
    expect(builtins.hasList()).toBe(false);
  });

  test('a core that names it but refuses it (unknown_method) fails as too old, with no retry', async () => {
    const client = fakeClient(failure('unknown_method'));
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    client.start();
    await tick();
    expect(waiting).toMatchObject({ status: 'failed', code: 'builtins_unsupported' });
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  test('an invalid answer fails the start, and never replaces a good copy', async () => {
    const bad = coreBuiltinsAnswer();
    bad.chains = [];
    bad.tokens = [];
    const client = fakeClient(coreBuiltinsAnswer(), bad);
    builtins.attachCore(client);
    client.start();
    await tick();
    const good = builtins.tokens();
    client.exit();
    client.start();
    await tick();
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_invalid' });
    expect(builtins.tokens()).toEqual(good);
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  test('a read that fails is tried again, after 1, 2, 4, 8 and 16 s, then the start fails, visibly', async () => {
    jest.useFakeTimers();
    const client = fakeClient(failure('timeout'));
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    client.start();
    for (const delay of builtins.RETRY_DELAYS_MS) {
      await jest.advanceTimersByTimeAsync(0);
      expect(waiting.status).toBe('pending');
      await jest.advanceTimersByTimeAsync(delay);
    }
    await jest.advanceTimersByTimeAsync(0);
    expect(client.request).toHaveBeenCalledTimes(1 + builtins.RETRY_DELAYS_MS.length);
    expect(waiting).toMatchObject({ status: 'failed', code: 'builtins_unavailable' });
    expect(waiting.message).toMatch(/couldn't read/);
  });

  test('a failed start goes on reading on the same core, once for everyone, and its list configures what waited', async () => {
    jest.useFakeTimers();
    const client = fakeClient(...Array(1 + builtins.RETRY_DELAYS_MS.length).fill(failure('timeout')), coreBuiltinsAnswer());
    builtins.attachCore(client);
    const listener = jest.fn();
    builtins.onChange(listener);
    client.start();
    const gen = client.current;
    await jest.advanceTimersByTimeAsync(builtins.RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    // Failed: every wait fails at once, however many ask.
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unavailable' });
    await expect(builtins.readyFor(gen)).rejects.toMatchObject({ code: 'builtins_unavailable' });
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unavailable' });
    const reads = client.request.mock.calls.length;
    // One read goes on after 30 s, not one per wait.
    await jest.advanceTimersByTimeAsync(builtins.RETRY_LATER_MS);
    expect(client.request).toHaveBeenCalledTimes(reads + 1);
    await expect(builtins.readyFor(gen)).resolves.toBeUndefined();
    await expect(builtins.ready()).resolves.toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('a failed start with a copy in hand from before still tells the listeners when it recovers', async () => {
    jest.useFakeTimers();
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    client.start();
    await jest.advanceTimersByTimeAsync(0);
    const listener = jest.fn();
    builtins.onChange(listener);
    client.exit();
    client.request.mockReset();
    let calls = 0;
    client.request.mockImplementation(async () => {
      calls += 1;
      if (calls <= 1 + builtins.RETRY_DELAYS_MS.length) throw failure('timeout');
      return coreBuiltinsAnswer();
    });
    client.start();
    await jest.advanceTimersByTimeAsync(builtins.RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    await expect(builtins.readyFor(client.current)).rejects.toMatchObject({ code: 'builtins_unavailable' });
    await jest.advanceTimersByTimeAsync(builtins.RETRY_LATER_MS);
    await expect(builtins.readyFor(client.current)).resolves.toBeUndefined();
    // The same list as before, but what waited for this start goes now.
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // Codex on freedom-browser #1663 (A7): good, then a restart that fails,
  // then one that answers the same list: the listeners hear the recovery.
  test('a start that is ready after another failed tells the listeners, even with the same list', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    client.start();
    await tick();
    const listener = jest.fn();
    builtins.onChange(listener);
    client.exit();
    client.start(OLD_HELLO);
    await tick();
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unsupported' });
    client.exit();
    client.start();
    await tick();
    await expect(builtins.ready()).resolves.toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('incompatible and invalid answers stay failed: no later read', async () => {
    jest.useFakeTimers();
    const bad = coreBuiltinsAnswer();
    bad.tokens[0].address = bad.tokens[0].address.toLowerCase();
    for (const [answer, code] of [
      [failure('unknown_method'), 'builtins_unsupported'],
      [bad, 'builtins_invalid'],
    ]) {
      const client = fakeClient(answer);
      builtins._reset();
      builtins.attachCore(client);
      client.start();
      await jest.advanceTimersByTimeAsync(0);
      await expect(builtins.ready()).rejects.toMatchObject({ code });
      await jest.advanceTimersByTimeAsync(10 * builtins.RETRY_LATER_MS);
      expect(client.request).toHaveBeenCalledTimes(1);
    }
  });

  test("readyFor answers for its own start only: a restart's, whatever the copy; an ended one's fails", async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    client.start();
    const first = client.current;
    await tick();
    await expect(builtins.readyFor(first)).resolves.toBeUndefined();
    client.exit();
    client.request.mockImplementationOnce(() => new Promise(() => {}));
    client.start();
    await expect(builtins.readyFor(first)).rejects.toMatchObject({ code: 'builtins_unavailable' });
    const second = outcome(builtins.readyFor(client.current));
    await tick();
    expect(second.status).toBe('pending');
    // Its start ending fails its wait; a wait for whichever is current goes on.
    const current = outcome(builtins.ready());
    client.exit();
    await tick();
    expect(second).toMatchObject({ status: 'failed', code: 'builtins_unavailable' });
    expect(current.status).toBe('pending');
  });

  test('a retry that answers makes the start ready', async () => {
    jest.useFakeTimers();
    const client = fakeClient(failure('busy'), failure('timeout'), coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    client.start();
    await jest.advanceTimersByTimeAsync(1000 + 2000);
    expect(waiting.status).toBe('ready');
    expect(client.request).toHaveBeenCalledTimes(3);
  });

  test('a retry due after the start ended goes to no one', async () => {
    jest.useFakeTimers();
    const client = fakeClient(failure('timeout'));
    builtins.attachCore(client);
    client.start();
    await jest.advanceTimersByTimeAsync(0);
    client.exit();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  test('a core that gives up fails the waits, and later ones at once', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    const waiting = outcome(builtins.ready());
    client.emit('failed', 'gave up');
    await tick();
    expect(waiting).toMatchObject({ status: 'failed', code: 'builtins_unavailable' });
    await expect(builtins.ready()).rejects.toMatchObject({ code: 'builtins_unavailable' });
  });

  test('a wait with no start coming is bounded', async () => {
    jest.useFakeTimers();
    builtins.attachCore(fakeClient(coreBuiltinsAnswer()));
    const waiting = outcome(builtins.ready({ timeoutMs: 1000 }));
    await jest.advanceTimersByTimeAsync(999);
    expect(waiting.status).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    expect(waiting).toMatchObject({ status: 'failed', code: 'builtins_unavailable' });
  });

  test('the same client again is attached once', async () => {
    const client = fakeClient(coreBuiltinsAnswer());
    builtins.attachCore(client);
    builtins.attachCore(client);
    client.start();
    await tick();
    expect(client.request).toHaveBeenCalledTimes(1);
  });
});

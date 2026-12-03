/**
 * Main's `shell.keystore` executor (freedom-core design 0013, PRF-2 and
 * PRF-7j): the request's form on each OS, DPAPI's blob (taken only for a
 * Windows unattended open, on stdin, never in argv), the helper's argv,
 * stdin and environment, its deadlines, one run at a time, and the answer
 * relayed as received within 4 KiB. The helpers here are stand-in scripts:
 * the real one, against a temporary macOS keychain, the private bus's
 * Secret Service on Linux, and DPAPI on Windows, is
 * keystore.integration.test.js's.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: spawnProcess } = require('child_process');

const { JsonText, ShellError, scrubbedEnv } = require('./service-client');
const {
  DEADLINES_MS,
  KEYSTORE_PLATFORMS,
  LINUX_BUS_ENV,
  MAX_ANSWER_BYTES,
  MAX_BLOB_BYTES,
  answerLine,
  blobOf,
  checkRequest,
  createHelperRunner,
  hasKeystoreBackend,
  helperArgs,
  helperEnv,
  registerKeystoreShell,
} = require('./keystore-shell');

const posix = process.platform === 'win32' ? describe.skip : describe;

const ITEM = '00112233445566778899aabbccddeeff';
const REPLY_KEY = Buffer.alloc(32, 7).toString('base64');
const SEALED_KEY = Buffer.alloc(80, 9).toString('base64');
// A DPAPI blob's size for a 32-byte key with no description: a few hundred
// bytes (0013, "The bound is 1 KiB").
const BLOB = Buffer.from(Array.from({ length: 230 }, (_, i) => (i * 37 + 11) % 256));
const SEALED = BLOB.toString('base64');
const PLATFORMS = ['darwin', 'linux', 'win32'];

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ShellError);
    return error.code;
  }
  return null;
}

async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('resolved');
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('the request, as the core sends it', () => {
  const good = {
    create: { op: 'create', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
    open: {
      op: 'open',
      policy: 'unattended',
      item: ITEM,
      reply_key: REPLY_KEY,
      reason: 'quick_unlock',
    },
    openExport: {
      op: 'open',
      policy: 'unattended',
      item: ITEM,
      reply_key: REPLY_KEY,
      reason: 'export',
    },
    openNoReason: { op: 'open', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
    presence: {
      op: 'open',
      policy: 'user_presence',
      item: ITEM,
      reply_key: REPLY_KEY,
      reason: 'quick_unlock',
    },
    forget: { op: 'forget', policy: 'user_presence', item: ITEM },
  };

  /** `params` as the core sends it on `platform`: a Windows unattended
   * open carries DPAPI's blob. */
  const on = (platform, params) =>
    platform === 'win32' &&
    params?.op === 'open' &&
    params?.policy === 'unattended' &&
    !Object.hasOwn(params, 'sealed')
      ? { ...params, sealed: SEALED }
      : params;

  test.each(PLATFORMS.flatMap((platform) => Object.keys(good).map((name) => [platform, name])))(
    '%s: %s is in form',
    (platform, name) => {
      const params = on(platform, good[name]);
      const request = checkRequest(params, platform);
      expect(request).toEqual({
        op: params.op,
        policy: params.policy,
        item: params.item,
        replyKey: params.reply_key,
        reason: params.reason,
        blob: params.sealed === undefined ? undefined : BLOB,
      });
      // Only the Windows unattended opens carry it.
      expect(request.blob !== undefined).toBe(
        platform === 'win32' && params.op === 'open' && params.policy === 'unattended'
      );
    }
  );

  const lastBitsSet = `${REPLY_KEY.slice(0, 42)}B=`;
  const refused = [
    ['null params', null],
    ['an array', []],
    ['a string', 'create'],
    ['an unknown member', { ...good.forget, serves: 1 }],
    [
      '__proto__ as a member',
      JSON.parse(`{"op":"forget","policy":"unattended","item":"${ITEM}","__proto__":{}}`),
    ],
    ['no op', { policy: 'unattended', item: ITEM }],
    ['an unknown op', { ...good.forget, op: 'delete' }],
    ["an op that isn't a string", { ...good.forget, op: ['forget'] }],
    ['no policy', { op: 'forget', item: ITEM }],
    ['an unknown policy', { ...good.forget, policy: 'biometry' }],
    ['no item', { op: 'forget', policy: 'unattended' }],
    ['an uppercase item', { ...good.forget, item: ITEM.toUpperCase() }],
    ['a short item', { ...good.forget, item: ITEM.slice(1) }],
    ['a long item', { ...good.forget, item: `${ITEM}0` }],
    ['an item with a newline', { ...good.forget, item: `${ITEM}\n` }],
    ["an item that isn't a string", { ...good.forget, item: 1 }],
    ['sealed as null', { ...good.forget, sealed: null }],
    ['a create without reply_key', { op: 'create', policy: 'unattended', item: ITEM }],
    [
      'an open without reply_key',
      { op: 'open', policy: 'unattended', item: ITEM, reason: 'export' },
    ],
    ['a forget with reply_key', { ...good.forget, reply_key: REPLY_KEY }],
    ['reply_key as null', { ...good.create, reply_key: null }],
    [
      'reply_key of 31 bytes',
      { ...good.create, reply_key: Buffer.alloc(31, 7).toString('base64') },
    ],
    [
      'reply_key of 33 bytes',
      { ...good.create, reply_key: Buffer.alloc(33, 7).toString('base64') },
    ],
    ['reply_key unpadded', { ...good.create, reply_key: REPLY_KEY.slice(0, 43) }],
    ['reply_key not canonical', { ...good.create, reply_key: lastBitsSet }],
    ['reply_key in URL-safe base64', { ...good.create, reply_key: `-${REPLY_KEY.slice(1)}` }],
    ['reply_key with a space', { ...good.create, reply_key: ` ${REPLY_KEY.slice(1)}` }],
    ['a reason on a create', { ...good.create, reason: 'export' }],
    ['a reason on a forget', { ...good.forget, reason: 'quick_unlock' }],
    ['an unknown reason', { ...good.open, reason: 'login' }],
    ['a reason as null', { ...good.open, reason: null }],
    ['a user_presence open without a reason', { ...good.presence, reason: undefined }],
  ];

  test.each(
    PLATFORMS.flatMap((platform) => refused.map(([name, params]) => [platform, name, params]))
  )('%s: %s is invalid_argument', (platform, _, params) => {
    expect(codeOf(() => checkRequest(on(platform, params), platform))).toBe('invalid_argument');
  });

  test('the non-canonical reply_key decodes to 32 bytes: only the round trip refuses it', () => {
    expect(Buffer.from(lastBitsSet, 'base64')).toHaveLength(32);
  });
});

describe("DPAPI's blob: an unattended open's on Windows, and no other request's", () => {
  const open = {
    op: 'open',
    policy: 'unattended',
    item: ITEM,
    reply_key: REPLY_KEY,
    reason: 'quick_unlock',
  };
  const b64 = (length, fill = 7) => Buffer.alloc(length, fill).toString('base64');

  test.each([
    ['1 byte', b64(1), 1],
    ['2 bytes (one =)', b64(2), 2],
    ['3 bytes (no =)', b64(3), 3],
    ['a few hundred bytes', SEALED, BLOB.length],
    ['1,024 bytes, the bound', b64(MAX_BLOB_BYTES), MAX_BLOB_BYTES],
  ])('Windows: %s is taken, decoded', (_, sealed, length) => {
    const request = checkRequest({ ...open, sealed }, 'win32');
    expect(request.blob).toEqual(Buffer.from(sealed, 'base64'));
    expect(request.blob).toHaveLength(length);
  });

  test('the bound is 1,024 bytes decoded', () => {
    expect(MAX_BLOB_BYTES).toBe(1024);
  });

  const noBlob = [
    ['missing', undefined],
    ['null', null],
    ['a number', 1024],
    ['an array', [SEALED]],
    ['an object', { sealed: SEALED }],
    ['empty (0 bytes)', ''],
    ['1,025 bytes', b64(MAX_BLOB_BYTES + 1)],
    ['1,026 bytes', b64(MAX_BLOB_BYTES + 2)],
    ['far past the bound', b64(64 * 1024)],
    ['unpadded', b64(1).replace(/=+$/, '')],
    ['padded once too often', `${b64(1)}=`],
    ['trailing bits set', 'AR=='],
    ['in URL-safe base64', Buffer.from([0xfb, 0xff, 0xfe]).toString('base64url')],
    ['with a newline', `${SEALED}\n`],
    ['wrapped with a newline', `${SEALED.slice(0, 76)}\n${SEALED.slice(76)}`],
    ['with a space', ` ${SEALED}`],
    ['with = in the middle', `AQ==${SEALED}`],
    ['with a character outside base64', `${SEALED.slice(0, -4)}!AAA`],
    ['non-ASCII', `${SEALED.slice(0, -4)}éAAA`],
  ];

  test.each(noBlob)('Windows: an unattended open with a blob %s is refused', (_, sealed) => {
    const params = sealed === undefined ? open : { ...open, sealed };
    expect(codeOf(() => checkRequest(params, 'win32'))).toBe('invalid_argument');
  });

  test.each(noBlob.filter(([, sealed]) => typeof sealed === 'string'))(
    'blobOf: %s is no blob',
    (_, sealed) => {
      expect(blobOf(sealed)).toBeNull();
    }
  );

  test("the refused texts would decode: only the form's checks refuse them", () => {
    // Node's decoder takes what the core refuses; the form is checked first.
    expect(Buffer.from('AR==', 'base64')).toHaveLength(1);
    expect(Buffer.from(`${SEALED}\n`, 'base64')).toEqual(BLOB);
    expect(Buffer.from(b64(1).replace(/=+$/, ''), 'base64')).toHaveLength(1);
    expect(Buffer.from(b64(MAX_BLOB_BYTES + 1), 'base64')).toHaveLength(MAX_BLOB_BYTES + 1);
  });

  const others = {
    create: { op: 'create', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
    'create (user_presence)': {
      op: 'create',
      policy: 'user_presence',
      item: ITEM,
      reply_key: REPLY_KEY,
    },
    forget: { op: 'forget', policy: 'unattended', item: ITEM },
    'forget (user_presence)': { op: 'forget', policy: 'user_presence', item: ITEM },
    'a user_presence open': { ...open, policy: 'user_presence' },
  };

  test.each(Object.entries(others))(
    'Windows: %s carrying a blob in form is refused; without one it is in form',
    (_, params) => {
      expect(codeOf(() => checkRequest({ ...params, sealed: SEALED }, 'win32'))).toBe(
        'invalid_argument'
      );
      expect(checkRequest(params, 'win32').blob).toBeUndefined();
    }
  );

  test.each(
    ['darwin', 'linux'].flatMap((platform) =>
      Object.entries({ 'an unattended open': open, ...others }).map(([name, params]) => [
        platform,
        name,
        params,
      ])
    )
  )(
    '%s: %s carrying a blob in form is refused; without one it is in form',
    (platform, _, params) => {
      expect(codeOf(() => checkRequest({ ...params, sealed: SEALED }, platform))).toBe(
        'invalid_argument'
      );
      expect(checkRequest(params, platform).blob).toBeUndefined();
    }
  );

  test('the executor refuses them before any helper runs, on its own platform', async () => {
    const signal = new AbortController().signal;
    const handlerOn = (platform) => {
      const client = { handle: jest.fn() };
      const runner = { run: jest.fn(async () => '{"ok":true}') };
      expect(registerKeystoreShell(client, { runner, platform })).toBe(true);
      return { handler: client.handle.mock.calls[0][1], runner };
    };

    const win = handlerOn('win32');
    for (const params of [
      open,
      { ...open, sealed: b64(MAX_BLOB_BYTES + 1) },
      { ...open, sealed: 'not base64!' },
      { ...others.create, sealed: SEALED },
      { ...others.forget, sealed: SEALED },
    ]) {
      await expect(win.handler(params, { signal })).rejects.toMatchObject({
        code: 'invalid_argument',
      });
    }
    expect(win.runner.run).not.toHaveBeenCalled();
    await win.handler({ ...open, sealed: SEALED }, { signal });
    expect(win.runner.run).toHaveBeenCalledWith(
      expect.objectContaining({ op: 'open', item: ITEM, blob: BLOB }),
      { signal, fromArrival: true }
    );

    for (const platform of ['darwin', 'linux']) {
      const other = handlerOn(platform);
      await expect(other.handler({ ...open, sealed: SEALED }, { signal })).rejects.toMatchObject({
        code: 'invalid_argument',
      });
      expect(other.runner.run).not.toHaveBeenCalled();
      await other.handler(open, { signal });
      expect(other.runner.run).toHaveBeenCalledTimes(1);
    }
  });
});

describe("the helper's argv", () => {
  test("each op, in the helper contract's order", () => {
    expect(
      helperArgs(checkRequest({ op: 'forget', policy: 'unattended', item: ITEM }, 'darwin'))
    ).toEqual(['keystore', '--op', 'forget', '--policy', 'unattended', '--item', ITEM]);
    expect(
      helperArgs(
        checkRequest(
          { op: 'create', policy: 'user_presence', item: ITEM, reply_key: REPLY_KEY },
          'darwin'
        )
      )
    ).toEqual([
      'keystore',
      '--op',
      'create',
      '--policy',
      'user_presence',
      '--item',
      ITEM,
      '--reply-key',
      REPLY_KEY,
    ]);
    expect(
      helperArgs(
        checkRequest(
          {
            op: 'open',
            policy: 'unattended',
            item: ITEM,
            reply_key: REPLY_KEY,
            reason: 'export',
          },
          'darwin'
        )
      )
    ).toEqual([
      'keystore',
      '--op',
      'open',
      '--policy',
      'unattended',
      '--item',
      ITEM,
      '--reply-key',
      REPLY_KEY,
      '--reason',
      'export',
    ]);
  });

  test("a Windows open's blob is never in argv: the same argv as without it", () => {
    const params = {
      op: 'open',
      policy: 'unattended',
      item: ITEM,
      reply_key: REPLY_KEY,
      reason: 'quick_unlock',
    };
    const request = checkRequest({ ...params, sealed: SEALED }, 'win32');
    expect(request.blob).toEqual(BLOB);
    const args = helperArgs(request);
    expect(args).toEqual(helperArgs({ ...request, blob: undefined }));
    expect(args).toEqual([
      'keystore',
      '--op',
      'open',
      '--policy',
      'unattended',
      '--item',
      ITEM,
      '--reply-key',
      REPLY_KEY,
      '--reason',
      'quick_unlock',
    ]);
    const joined = args.join(' ');
    expect(joined).not.toContain(SEALED);
    expect(joined).not.toContain(SEALED.slice(0, 16));
    expect(joined).not.toContain(BLOB.toString('hex').slice(0, 16));
  });
});

describe('the answer line', () => {
  const line = (text) => answerLine(Buffer.from(text, 'latin1'));

  test('one printable-ASCII JSON object and its newline', () => {
    expect(line('{"ok":true}\n')).toBe('{"ok":true}');
    expect(line('{ "ok" : false, "error":"backend" }\n')).toBe(
      '{ "ok" : false, "error":"backend" }'
    );
    const longest = `{"ok":true,"key":"${'A'.repeat(MAX_ANSWER_BYTES - 20)}"}`;
    expect(longest).toHaveLength(MAX_ANSWER_BYTES);
    expect(line(`${longest}\n`)).toBe(longest);
  });

  test.each([
    ['nothing', ''],
    ['an empty line', '\n'],
    ['no newline', '{"ok":true}'],
    ['two lines', '{"ok":true}\n{"ok":true}\n'],
    ['bytes after the line', '{"ok":true}\nx'],
    ['a carriage return', '{"ok":true}\r\n'],
    ['a tab', '{"ok":\ttrue}\n'],
    ['a byte past ASCII', '{"ok":true,"reason":"\xe9"}\n'],
    ['not JSON', 'ok\n'],
    ['a JSON array', '[{"ok":true}]\n'],
    ['JSON null', 'null\n'],
    ['a JSON string', '"ok"\n'],
    ['one byte past 4 KiB', `{"ok":true,"key":"${'A'.repeat(MAX_ANSWER_BYTES - 19)}"}\n`],
  ])('%s is no answer', (_, text) => {
    expect(line(text)).toBeNull();
  });
});

describe('where the executor runs', () => {
  test('macOS, Linux and Windows: where the helper has a key store (cored 0.37.0)', () => {
    expect([...KEYSTORE_PLATFORMS].sort()).toEqual(['darwin', 'linux', 'win32']);
    for (const platform of PLATFORMS) expect(hasKeystoreBackend(platform)).toBe(true);
    for (const platform of ['freebsd', 'openbsd', 'aix', 'android']) {
      expect(hasKeystoreBackend(platform)).toBe(false);
    }
  });

  test("quick unlock's own platforms stay macOS's", () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'quick-unlock.js'), 'utf8');
    expect(source).toContain("const KEY_STORE_PLATFORMS = new Set(['darwin']);");
  });

  test.each(PLATFORMS)('%s registers shell.keystore', (platform) => {
    const client = { handle: jest.fn() };
    const runner = { run: jest.fn() };
    expect(registerKeystoreShell(client, { runner, platform })).toBe(true);
    expect(client.handle.mock.calls.map(([method]) => method)).toEqual(['shell.keystore']);
    expect(runner.run).not.toHaveBeenCalled();
  });

  test.each(['freebsd', 'openbsd'])(
    '%s registers none, so the core is answered unknown_method',
    (platform) => {
      const client = { handle: jest.fn() };
      const runner = { run: jest.fn() };
      expect(registerKeystoreShell(client, { runner, platform })).toBe(false);
      expect(client.handle).not.toHaveBeenCalled();
      expect(runner.run).not.toHaveBeenCalled();
    }
  );

  test('macOS registers it; a request out of form runs no helper', async () => {
    const client = { handle: jest.fn() };
    const runner = { run: jest.fn(async () => '{"ok":true}') };
    expect(registerKeystoreShell(client, { runner, platform: 'darwin' })).toBe(true);
    expect(client.handle).toHaveBeenCalledTimes(1);
    const [method, handler] = client.handle.mock.calls[0];
    expect(method).toBe('shell.keystore');

    const signal = new AbortController().signal;
    await expect(
      handler({ op: 'forget', policy: 'unattended', item: ITEM, sealed: 'AAAA' }, { signal })
    ).rejects.toMatchObject({ code: 'invalid_argument' });
    expect(runner.run).not.toHaveBeenCalled();

    const result = await handler({ op: 'forget', policy: 'unattended', item: ITEM }, { signal });
    expect(result).toBeInstanceOf(JsonText);
    expect(result.parts).toEqual(['{"ok":true}']);
    expect(runner.run).toHaveBeenCalledWith(
      {
        op: 'forget',
        policy: 'unattended',
        item: ITEM,
        replyKey: undefined,
        reason: undefined,
        blob: undefined,
      },
      { signal, fromArrival: true }
    );
  });
});

describe("the helper's environment", () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/home/u',
    LANG: 'C.UTF-8',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    SSH_AUTH_SOCK: '/tmp/agent',
    FREEDOM_TEST_NOT_FOR_THE_HELPER: 'secret',
  };

  test('Linux: the cleared one and the session bus the Secret Service is on', () => {
    expect([...LINUX_BUS_ENV]).toEqual(['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']);
    expect(helperEnv(env, 'linux')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      LANG: 'C.UTF-8',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
    });
    // Neither set: nothing added.
    const { DBUS_SESSION_BUS_ADDRESS: _bus, XDG_RUNTIME_DIR: _run, ...noBus } = env;
    expect(helperEnv(noBus, 'linux')).toEqual(scrubbedEnv(noBus));
  });

  test.each(['darwin', 'win32'])('%s: the cleared one alone', (platform) => {
    expect(helperEnv(env, platform)).toEqual(scrubbedEnv(env));
    expect(helperEnv(env, platform)).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS');
  });

  test("other services' environment doesn't change: scrubbedEnv names no bus", () => {
    expect(scrubbedEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/home/u', LANG: 'C.UTF-8' });
  });
});

describe('the deadlines', () => {
  test('60 s for create and open, 10 s for forget', () => {
    expect(DEADLINES_MS).toEqual({ create: 60_000, open: 60_000, forget: 10_000 });
  });

  test("the runner's default deadlines are those", async () => {
    jest.useFakeTimers();
    try {
      const kills = [];
      const spawn = () => {
        const { EventEmitter } = require('events');
        const child = new EventEmitter();
        child.pid = 1;
        child.stdout = new EventEmitter();
        child.kill = (signal) => {
          kills.push(signal);
          setImmediate(() => child.emit('close', null, signal));
        };
        return child;
      };
      const runner = createHelperRunner({ command: 'x', spawn });
      const forget = runner.run({ op: 'forget', policy: 'unattended', item: ITEM });
      const settledForget = forget.catch((error) => error);
      await jest.advanceTimersByTimeAsync(9_999);
      expect(kills).toEqual([]);
      await jest.advanceTimersByTimeAsync(2);
      expect(kills).toEqual(['SIGKILL']);
      expect(await settledForget).toMatchObject({ code: 'timeout' });

      for (const op of ['create', 'open']) {
        kills.length = 0;
        const run = runner.run({ op, policy: 'unattended', item: ITEM, replyKey: REPLY_KEY });
        const settled = run.catch((error) => error);
        await jest.advanceTimersByTimeAsync(59_999);
        expect(kills).toEqual([]);
        await jest.advanceTimersByTimeAsync(2);
        expect(kills).toEqual(['SIGKILL']);
        expect(await settled).toMatchObject({ code: 'timeout' });
      }
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the queue, on fake timers', () => {
  const forget = { op: 'forget', policy: 'unattended', item: ITEM };
  const create = { op: 'create', policy: 'unattended', item: ITEM, replyKey: REPLY_KEY };

  /** A runner whose helpers run until they are killed, and what happened. */
  function heldRunner() {
    const { EventEmitter } = require('events');
    const spawned = [];
    const killed = [];
    const spawn = (_, args) => {
      const child = new EventEmitter();
      child.pid = spawned.length + 1;
      child.stdout = new EventEmitter();
      child.kill = () => {
        killed.push({ pid: child.pid, at: Date.now() });
        // Closed on a later turn, as a killed child is (a promise job:
        // fake timers leave those alone).
        Promise.resolve().then(() => child.emit('close', null, 'SIGKILL'));
      };
      spawned.push({ op: args[2], at: Date.now() });
      return child;
    };
    return { runner: createHelperRunner({ command: 'x', spawn }), spawned, killed };
  }

  /** `promise`'s outcome so far: `{ state, code, at }`. */
  function watch(promise) {
    const seen = { state: 'pending' };
    promise.then(
      () => Object.assign(seen, { state: 'resolved', at: Date.now() }),
      (error) => Object.assign(seen, { state: 'rejected', code: error.code, at: Date.now() })
    );
    return seen;
  }

  beforeEach(() => jest.useFakeTimers({ now: 0 }));
  afterEach(() => jest.useRealTimers());

  test('a core forget queued behind two drain forgets answers timeout at its own 10 s, while the second still runs, and never runs', async () => {
    const { runner, spawned, killed } = heldRunner();
    const drain1 = watch(runner.run(forget));
    const drain2 = watch(runner.run(forget));
    await jest.advanceTimersByTimeAsync(1_000);
    const core = watch(runner.run(forget, { fromArrival: true }));

    // The first drain forget is killed at its 10 s; the second starts then.
    await jest.advanceTimersByTimeAsync(9_000);
    expect(drain1).toMatchObject({ state: 'rejected', code: 'timeout' });
    expect(spawned.map((run) => run.at)).toEqual([0, 10_000]);
    await jest.advanceTimersByTimeAsync(999);
    expect(core.state).toBe('pending');

    // The core's 10 s from its arrival: answered then, the helper still
    // held by the second drain forget.
    await jest.advanceTimersByTimeAsync(1);
    expect(core).toEqual({ state: 'rejected', code: 'timeout', at: 11_000 });
    expect(drain2.state).toBe('pending');
    expect(killed).toHaveLength(1);

    // The second runs its whole 10 s; the core's forget never runs after it.
    await jest.advanceTimersByTimeAsync(9_000);
    expect(drain2).toMatchObject({ state: 'rejected', code: 'timeout', at: 20_000 });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(spawned).toHaveLength(2);

    // The queue is free: the next call starts at once.
    const later = watch(runner.run(forget));
    await jest.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(later).toMatchObject({ state: 'rejected', code: 'timeout' });
  });

  test("an executor request that gets its turn runs for what's left of its deadline; a drain forget for its whole 10 s", async () => {
    const { runner, spawned, killed } = heldRunner();
    const drain1 = watch(runner.run(forget));
    const core = watch(runner.run(create, { fromArrival: true }));
    const drain2 = watch(runner.run(forget));

    await jest.advanceTimersByTimeAsync(10_000);
    expect(drain1).toMatchObject({ state: 'rejected', code: 'timeout' });
    expect(spawned).toEqual([
      { op: 'forget', at: 0 },
      { op: 'create', at: 10_000 },
    ]);
    // Killed at 60 s from its arrival, not from its start.
    await jest.advanceTimersByTimeAsync(49_999);
    expect(core.state).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    expect(killed.map((kill) => kill.at)).toEqual([10_000, 60_000]);
    await jest.advanceTimersByTimeAsync(0);
    expect(core).toMatchObject({ state: 'rejected', code: 'timeout' });

    // The drain's forget waited 60 s, and still gets its 10 s.
    expect(spawned[2]).toEqual({ op: 'forget', at: 60_000 });
    await jest.advanceTimersByTimeAsync(9_999);
    expect(drain2.state).toBe('pending');
    await jest.advanceTimersByTimeAsync(1);
    await jest.advanceTimersByTimeAsync(0);
    expect(drain2).toMatchObject({ state: 'rejected', code: 'timeout', at: 70_000 });
  });

  test('a waiting call cancelled answers at once, and never runs', async () => {
    const { runner, spawned } = heldRunner();
    const first = watch(runner.run(forget));
    const waiting = new AbortController();
    const second = watch(runner.run(forget, { signal: waiting.signal, fromArrival: true }));
    await jest.advanceTimersByTimeAsync(100);
    waiting.abort();
    await jest.advanceTimersByTimeAsync(0);
    expect(second).toEqual({ state: 'rejected', code: 'cancelled', at: 100 });
    expect(first.state).toBe('pending');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(spawned).toHaveLength(1);
  });
});

posix('the helper run, with stand-in helpers', () => {
  let dir;
  let secretBefore;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keystore-shell-'));
    secretBefore = process.env.FREEDOM_TEST_NOT_FOR_THE_HELPER;
    process.env.FREEDOM_TEST_NOT_FOR_THE_HELPER = 'secret';
  });

  afterEach(() => {
    if (secretBefore === undefined) delete process.env.FREEDOM_TEST_NOT_FOR_THE_HELPER;
    else process.env.FREEDOM_TEST_NOT_FOR_THE_HELPER = secretBefore;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in helper: `body` runs after it logs its pid, argv, stdin and
   * environment to `<name>.log`, one JSON line per run. */
  function helper(name, body) {
    const file = path.join(dir, name);
    const log = `${file}.log`;
    fs.writeFileSync(
      file,
      [
        `#!${process.execPath}`,
        "const fs = require('fs');",
        'const stat = fs.fstatSync(0);',
        "const devNull = fs.statSync('/dev/null');",
        'const input = fs.readFileSync(0);',
        "const stdin = { nullDevice: stat.isCharacterDevice() && stat.rdev === devNull.rdev, bytes: input.length, hex: input.toString('hex') };",
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env: process.env, stdin, at: Date.now() }) + '\\n');`,
        'const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);',
        body,
      ].join('\n'),
      { mode: 0o755 }
    );
    return {
      command: file,
      runs: () =>
        fs.existsSync(log)
          ? fs
              .readFileSync(log, 'utf8')
              .trim()
              .split('\n')
              .map((l) => JSON.parse(l))
          : [],
    };
  }

  const forget = { op: 'forget', policy: 'unattended', item: ITEM };
  const create = { op: 'create', policy: 'unattended', item: ITEM, replyKey: REPLY_KEY };

  test('argv only: stdin is the null device, and the environment the cleared one', async () => {
    const stand = helper('h', 'process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({ command: stand.command });
    for (const request of [create, { ...create, op: 'open', reason: 'quick_unlock' }, forget]) {
      await expect(runner.run(request)).resolves.toBe('{"ok":true}');
    }
    const runs = stand.runs();
    expect(runs.map((run) => run.argv)).toEqual(
      [create, { ...create, op: 'open', reason: 'quick_unlock' }, forget].map(helperArgs)
    );
    for (const run of runs) {
      expect(run.stdin).toEqual({ nullDevice: true, bytes: 0, hex: '' });
      expect(run.env.FREEDOM_TEST_NOT_FOR_THE_HELPER).toBeUndefined();
      // What the OS adds to every process: a shell's `_`, and macOS's
      // `__CF_USER_TEXT_ENCODING`, set at the child's own start.
      const allowed = [...Object.keys(helperEnv()), '_', '__CF_USER_TEXT_ENCODING'];
      expect(Object.keys(run.env).filter((key) => !allowed.includes(key))).toEqual([]);
    }
  });

  test("a Windows open's blob: a pipe carrying its bytes, then closed, and never in argv", async () => {
    const stand = helper('h', 'process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({ command: stand.command });
    const request = checkRequest(
      {
        op: 'open',
        policy: 'unattended',
        item: ITEM,
        reply_key: REPLY_KEY,
        reason: 'quick_unlock',
        sealed: SEALED,
      },
      'win32'
    );
    await expect(runner.run(request)).resolves.toBe('{"ok":true}');
    const [run] = stand.runs();
    // Read to its end: the pipe was closed after the blob.
    expect(run.stdin).toEqual({ nullDevice: false, bytes: BLOB.length, hex: BLOB.toString('hex') });
    expect(run.argv).toEqual(helperArgs(request));
    expect(run.argv.join(' ')).not.toContain(SEALED.slice(0, 16));
  });

  test("Linux: the helper gets the session bus of main's environment", async () => {
    const stand = helper('h', 'process.stdout.write(\'{"ok":true}\\n\');');
    const env = {
      ...process.env,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/test-bus',
      XDG_RUNTIME_DIR: '/nonexistent/run',
    };
    const runOn = (platform) =>
      createHelperRunner({ command: stand.command, env: () => helperEnv(env, platform) }).run(
        forget
      );
    await runOn('linux');
    await runOn('darwin');
    const [linux, darwin] = stand.runs();
    expect(linux.env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/nonexistent/test-bus');
    expect(linux.env.XDG_RUNTIME_DIR).toBe('/nonexistent/run');
    expect(darwin.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(darwin.env.XDG_RUNTIME_DIR).toBeUndefined();
  });

  test('the answer is relayed as received, byte for byte, through the executor', async () => {
    // Members in an order the core's own writer doesn't use, and a space:
    // main doesn't rewrite what it relays.
    const answer = `{"key": "${SEALED_KEY}","ok":true}`;
    const stand = helper('h', `process.stdout.write(${JSON.stringify(`${answer}\n`)});`);
    const client = { handle: jest.fn() };
    registerKeystoreShell(client, {
      runner: createHelperRunner({ command: stand.command }),
      platform: 'darwin',
    });
    const handler = client.handle.mock.calls[0][1];
    const result = await handler(
      { op: 'create', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
      { signal: new AbortController().signal }
    );
    expect(result).toBeInstanceOf(JsonText);
    const out = Buffer.alloc(result.length);
    expect(result.writeInto(out, 0)).toBe(answer.length);
    expect(out.toString('latin1')).toBe(answer);
  });

  test("a Windows create's answer, its new blob beside the key, is relayed as received", async () => {
    // The core binds the blob's SHA-256 in the seal's AD: main relays the
    // line as the helper wrote it, blob and all.
    const answer = `{"sealed":"${SEALED}", "ok":true,"key":"${SEALED_KEY}"}`;
    const stand = helper('h', `process.stdout.write(${JSON.stringify(`${answer}\n`)});`);
    const client = { handle: jest.fn() };
    registerKeystoreShell(client, {
      runner: createHelperRunner({ command: stand.command }),
      platform: 'win32',
    });
    const handler = client.handle.mock.calls[0][1];
    const result = await handler(
      { op: 'create', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
      { signal: new AbortController().signal }
    );
    const out = Buffer.alloc(result.length);
    expect(result.writeInto(out, 0)).toBe(answer.length);
    expect(out.toString('latin1')).toBe(answer);
    // The create took no blob in: stdin was the null device.
    expect(stand.runs()[0].stdin).toEqual({ nullDevice: true, bytes: 0, hex: '' });
  });

  test('4 KiB is relayed; one byte more is too_large', async () => {
    const at = `{"ok":true,"key":"${'A'.repeat(MAX_ANSWER_BYTES - 20)}"}`;
    const past = `{"ok":true,"key":"${'A'.repeat(MAX_ANSWER_BYTES - 19)}"}`;
    const fits = helper('fits', `process.stdout.write(${JSON.stringify(`${at}\n`)});`);
    const over = helper('over', `process.stdout.write(${JSON.stringify(`${past}\n`)});`);
    await expect(createHelperRunner({ command: fits.command }).run(create)).resolves.toBe(at);
    expect(
      await rejection(createHelperRunner({ command: over.command }).run(create))
    ).toMatchObject({
      code: 'too_large',
    });
  });

  test('a helper that keeps writing is killed at once, without waiting for its deadline', async () => {
    const stand = helper(
      'flood',
      "const chunk = 'A'.repeat(1024); (function more() { process.stdout.write(chunk, more); })();"
    );
    const runner = createHelperRunner({ command: stand.command });
    const started = Date.now();
    expect(await rejection(runner.run(forget))).toMatchObject({ code: 'too_large' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(isAlive(stand.runs()[0].pid)).toBe(false);
  });

  test.each([
    ['no line', ''],
    ['a line cut short', 'process.stdout.write(\'{"ok":tr\');'],
    ['a line with no newline', 'process.stdout.write(\'{"ok":true}\');'],
    ['two lines', 'process.stdout.write(\'{"ok":true}\\n{"ok":true}\\n\');'],
    ['not JSON', "process.stdout.write('ok\\n');"],
    ['a byte past ASCII', "process.stdout.write(Buffer.from('7b226f6b223a22e9227d0a', 'hex'));"],
  ])('%s is internal: the core reads it as Backend', async (_, body) => {
    const stand = helper('h', body);
    expect(
      await rejection(createHelperRunner({ command: stand.command }).run(forget))
    ).toMatchObject({
      code: 'internal',
    });
  });

  test("the exit status isn't read: a line and exit 3 is the line", async () => {
    const stand = helper(
      'h',
      'process.stdout.write(\'{"ok":false,"error":"not_found"}\\n\'); process.exit(3);'
    );
    await expect(createHelperRunner({ command: stand.command }).run(forget)).resolves.toBe(
      '{"ok":false,"error":"not_found"}'
    );
  });

  test('a helper past its deadline is killed, and the answer is timeout', async () => {
    const stand = helper('held', 'sleep(30_000); process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({
      command: stand.command,
      deadlines: { ...DEADLINES_MS, forget: 500 },
    });
    const started = Date.now();
    expect(await rejection(runner.run(forget))).toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(isAlive(stand.runs()[0].pid)).toBe(false);
  });

  test('each op has its own deadline', async () => {
    const stand = helper('slow', 'sleep(800); process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({
      command: stand.command,
      deadlines: { create: 10_000, open: 10_000, forget: 300 },
    });
    await expect(runner.run(create)).resolves.toBe('{"ok":true}');
    expect(await rejection(runner.run(forget))).toMatchObject({ code: 'timeout' });
  });

  test('one helper at a time', async () => {
    const stand = helper(
      'h',
      `sleep(300); fs.appendFileSync(${JSON.stringify(path.join(dir, 'ends'))}, Date.now() + '\\n'); process.stdout.write('{"ok":true}\\n');`
    );
    const runner = createHelperRunner({ command: stand.command });
    await Promise.all([runner.run(forget), runner.run(forget), runner.run(create)]);
    const starts = stand.runs().map((run) => run.at);
    const ends = fs.readFileSync(path.join(dir, 'ends'), 'utf8').trim().split('\n').map(Number);
    expect(starts).toHaveLength(3);
    for (let i = 1; i < 3; i += 1) expect(starts[i]).toBeGreaterThanOrEqual(ends[i - 1]);
  });

  test("an executor request's deadline counts its wait in the queue; the drain's starts with its run", async () => {
    const held = helper('held', 'sleep(3_000); process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({
      command: held.command,
      deadlines: { create: 10_000, open: 10_000, forget: 500 },
    });
    const first = runner.run(create);
    let firstDone = false;
    first.then(() => {
      firstDone = true;
    });
    const arrived = Date.now();
    const queued = runner.run(forget, { fromArrival: true });
    // Its 500 ms runs out while the first holds the helper: answered then,
    // not once the first is done, and no run of its own.
    expect(await rejection(queued)).toMatchObject({ code: 'timeout' });
    expect(Date.now() - arrived).toBeGreaterThanOrEqual(450);
    expect(firstDone).toBe(false);
    await expect(first).resolves.toBe('{"ok":true}');
    expect(held.runs()).toHaveLength(1);

    const fast = helper('fast', 'process.stdout.write(\'{"ok":true}\\n\');');
    let calls = 0;
    const both = createHelperRunner({
      command: () => (calls++ === 0 ? held.command : fast.command),
      deadlines: { create: 10_000, open: 10_000, forget: 1_000 },
    });
    const one = both.run(create);
    const drained = both.run(forget);
    await one;
    await expect(drained).resolves.toBe('{"ok":true}');
  }, 20_000);

  test('cancelled while it runs: killed; while it waits, or before: never started', async () => {
    const stand = helper('held', 'sleep(30_000); process.stdout.write(\'{"ok":true}\\n\');');
    const runner = createHelperRunner({ command: stand.command });
    const running = new AbortController();
    const waiting = new AbortController();
    const first = runner.run(create, { signal: running.signal });
    const second = runner.run(forget, { signal: waiting.signal });
    while (stand.runs().length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    waiting.abort();
    // Answered at once, while the first still runs.
    expect(await rejection(second)).toMatchObject({ code: 'cancelled' });
    expect(isAlive(stand.runs()[0].pid)).toBe(true);
    running.abort();
    expect(await rejection(first)).toMatchObject({ code: 'cancelled' });
    const aborted = new AbortController();
    aborted.abort();
    expect(await rejection(runner.run(forget, { signal: aborted.signal }))).toMatchObject({
      code: 'cancelled',
    });
    expect(stand.runs()).toHaveLength(1);
    expect(isAlive(stand.runs()[0].pid)).toBe(false);
  });

  test('a missing binary is internal', async () => {
    const runner = createHelperRunner({ command: path.join(dir, 'missing') });
    expect(await rejection(runner.run(forget))).toMatchObject({ code: 'internal' });
  });
});

describe("DPAPI's blob on stdin, on every OS (Node's own spawn, a script as the helper)", () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keystore-stdin-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /** A helper script run by this Node: it logs its argv and what stdin
   * carried, then runs `body`. */
  function script(body) {
    const file = path.join(dir, `helper-${fs.readdirSync(dir).length}.js`);
    const log = `${file}.log`;
    fs.writeFileSync(
      file,
      ["const fs = require('fs');", `const log = ${JSON.stringify(log)};`, body].join('\n')
    );
    return {
      runner: createHelperRunner({
        command: file,
        spawn: (command, args, options) =>
          spawnProcess(process.execPath, [command, ...args], options),
      }),
      runs: () =>
        fs.existsSync(log)
          ? fs
              .readFileSync(log, 'utf8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line))
          : [],
    };
  }

  // stdin read as a stream to its end: the portable way, a pipe on Windows
  // included.
  const READS = [
    'const chunks = [];',
    "process.stdin.on('data', (chunk) => chunks.push(chunk));",
    "process.stdin.on('end', () => {",
    '  const input = Buffer.concat(chunks);',
    "  fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hex: input.toString('hex') }) + '\\n');",
    '  process.stdout.write(\'{"ok":true}\\n\');',
    '});',
  ].join('\n');

  const open = {
    op: 'open',
    policy: 'unattended',
    item: ITEM,
    reply_key: REPLY_KEY,
    reason: 'quick_unlock',
  };

  test('the blob, byte for byte, and nothing for every other call', async () => {
    const helper = script(READS);
    const withBlob = checkRequest({ ...open, sealed: SEALED }, 'win32');
    const largest = checkRequest(
      { ...open, sealed: Buffer.alloc(MAX_BLOB_BYTES, 0xa5).toString('base64') },
      'win32'
    );
    const others = [
      checkRequest(
        { op: 'create', policy: 'unattended', item: ITEM, reply_key: REPLY_KEY },
        'win32'
      ),
      checkRequest({ op: 'forget', policy: 'unattended', item: ITEM }, 'win32'),
      checkRequest(open, 'linux'),
    ];
    for (const request of [withBlob, largest, ...others]) {
      await expect(helper.runner.run(request)).resolves.toBe('{"ok":true}');
    }
    const runs = helper.runs();
    expect(runs.map((run) => run.hex)).toEqual([
      BLOB.toString('hex'),
      Buffer.alloc(MAX_BLOB_BYTES, 0xa5).toString('hex'),
      '',
      '',
      '',
    ]);
    expect(runs.map((run) => run.argv)).toEqual(
      [withBlob, largest, ...others].map((request) => helperArgs(request))
    );
    for (const run of runs) expect(run.argv.join(' ')).not.toContain(SEALED.slice(0, 16));
  });

  test("a helper that answers without reading stdin: its answer, and main doesn't fail on the closed pipe", async () => {
    const helper = script(
      [
        "fs.appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), hex: '' }) + '\\n');",
        'process.stdout.write(\'{"ok":false,"error":"backend","reason":"bad_request"}\\n\');',
        'process.exit(0);',
      ].join('\n')
    );
    const request = checkRequest(
      { ...open, sealed: Buffer.alloc(MAX_BLOB_BYTES, 1).toString('base64') },
      'win32'
    );
    for (let i = 0; i < 5; i += 1) {
      await expect(helper.runner.run(request)).resolves.toBe(
        '{"ok":false,"error":"backend","reason":"bad_request"}'
      );
    }
    expect(helper.runs()).toHaveLength(5);
  });
});

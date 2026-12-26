const { ShellError } = require('./core-client');
const {
  registerNamingVerified,
  runVerified,
  MAX_PER_VERIFIER,
  MAX_REPLY_BYTES,
  ENVELOPE_BYTES,
} = require('./naming-verified');
const { encodeJsonFrame } = require('./frame');

const ADDRESS = '0x' + 'ab'.repeat(20);
const GEN = { generations: { lifecycle: 3 } };

function setUp(adapters = {}) {
  const handlers = new Map();
  const client = { handle: (method, fn) => handlers.set(method, fn) };
  const config = { generations: { ens: 1, tezos: 1, lifecycle: 3 } };
  const all = {
    myotisCall: jest.fn(async () => ({ status: 'ok', resultHex: '0x01' })),
    myotisStatus: jest.fn(() => ({ optimisticBlockNumber: 21_000_000 })),
    ...adapters,
  };
  const { running } = registerNamingVerified(client, config, { adapters: all });
  const call = (params, signal = new AbortController().signal) =>
    Promise.resolve().then(() => handlers.get('shell.verified')({ ...GEN, ...params }, { signal }));
  return { call, adapters: all, running, config };
}

/** The one operation there is, as the tests below run it. */
const CALL = { myotis: 'call', to: ADDRESS, data: '0x' };

/** An adapter call that waits until released. */
function held() {
  const releases = [];
  const fn = jest.fn(
    () =>
      new Promise((resolve, reject) => {
        releases.push({ resolve, reject });
      })
  );
  return { fn, releases };
}

const tick = () => new Promise(setImmediate);

/**
 * Rejections of a read as the real myotis-process makes them, on a fake
 * child and fake timers (as myotis-process.test.js runs it): one that waited
 * out its time in the queue, one dispatched whose caller's wait ran out,
 * and one still pending when Myotis stopped.
 */
async function myotisProcessRejections() {
  const { EventEmitter } = require('events');
  let MyotisProcess;
  const child = new EventEmitter();
  child.send = jest.fn((_message, cb) => cb?.(null));
  child.kill = jest.fn();
  child.unref = jest.fn();
  child.stdout = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = jest.fn();
  jest.isolateModules(() => {
    jest.doMock('child_process', () => ({ fork: jest.fn(() => child) }));
    jest.doMock('fs', () => ({
      existsSync: () => true,
      accessSync: jest.fn(),
      mkdirSync: jest.fn(),
      constants: { X_OK: 1 },
    }));
    ({ MyotisProcess } = require('../myotis/myotis-process'));
  });
  // The mocks are for that load only.
  jest.dontMock('child_process');
  jest.dontMock('fs');
  jest.useFakeTimers();
  try {
    const processClient = new MyotisProcess({
      addonPath: '/addon.node',
      network: 'mainnet',
      dataDir: '/data',
      onStatus: jest.fn(),
      onUnavailable: jest.fn(),
      onExit: jest.fn(),
    });
    const line = (type) =>
      Buffer.from(`${JSON.stringify({ type, generation: processClient.generation })}\n`);
    child.stdout.emit('data', line('owned'));
    child.emit('message', { type: 'started', generation: processClient.generation, ok: true });
    const caught = (promise) =>
      promise.then(
        () => null,
        (err) => err
      );
    // One read at a time: the first is dispatched, the second waits behind it.
    const dispatched = caught(processClient.request('call'));
    const queued = caught(processClient.request('call', [], 10));
    jest.advanceTimersByTime(10);
    const queueDeadline = await queued;
    jest.advanceTimersByTime(10_000);
    const callerDeadline = await dispatched;
    const pending = caught(processClient.request('call'));
    processClient.stop();
    const stopped = await pending;
    return { queueDeadline, callerDeadline, stopped };
  } finally {
    jest.clearAllTimers();
    jest.useRealTimers();
  }
}

describe('shell.verified', () => {
  test('a Myotis call answers its result and the optimistic block read after it', async () => {
    const order = [];
    const { call, adapters } = setUp({
      myotisCall: jest.fn(async () => {
        order.push('call');
        return { status: 'ok', resultHex: '0x0a' };
      }),
      myotisStatus: jest.fn(() => {
        order.push('status');
        return { optimisticBlockNumber: 7 };
      }),
    });
    expect(await call({ myotis: 'call', to: ADDRESS, data: '0x1234' })).toEqual({
      result_hex: '0x0a',
      optimistic_block_number: 7,
    });
    expect(adapters.myotisCall).toHaveBeenCalledWith({
      to: ADDRESS,
      data: '0x1234',
      block: 'latest',
    });
    expect(order).toEqual(['call', 'status']);
  });

  test("a Myotis call that isn't ok with data is an error; no status is a null block", async () => {
    for (const rec of [
      { status: 'revert' },
      { status: 'revert', dataHex: '0x08c379a0', error: 'x' },
      { status: 'ok' },
      { status: 'ok', resultHex: '0x01', error: 'x' },
      { status: 'error' },
      null,
    ]) {
      const { call } = setUp({ myotisCall: jest.fn(async () => rec) });
      expect(await call({ myotis: 'call', to: ADDRESS, data: '0x' })).toEqual({ failure: 'error' });
    }
    const { call } = setUp({ myotisStatus: jest.fn(() => null) });
    expect(await call({ myotis: 'call', to: ADDRESS, data: '0x' })).toEqual({
      result_hex: '0x01',
      optimistic_block_number: null,
    });
  });

  // Colibri 3.0.3 runs a lookup's eth_call on contract code from a public
  // RPC, unchecked against the proven code hash, so one of those RPCs could
  // choose the answer (#1076). A core that still asks for a Colibri
  // operation is refused, as for anything malformed, and no adapter runs.
  test('Colibri operations are refused: Colibri verifies no name (#1076)', async () => {
    const forged = {
      colibriResolve: jest.fn(async () => ({ resolvedData: '0x02', resolverAddress: ADDRESS })),
      colibriReverse: jest.fn(async () => ({ name: 'forged.eth' })),
    };
    const { call, adapters, running } = setUp(forged);
    for (const op of [
      ...['ur', 'name_nft', 'name_nft_reverse'].map((resolver) => ({
        colibri: 'resolve',
        name: 'alice.wei',
        call_data: '0xabcd',
        resolver,
      })),
      { colibri: 'reverse', address: ADDRESS, coin_type: 60 },
    ]) {
      await expect(call(op)).rejects.toMatchObject({ code: 'refused' });
    }
    expect(forged.colibriResolve).not.toHaveBeenCalled();
    expect(forged.colibriReverse).not.toHaveBeenCalled();
    expect(adapters.myotisCall).not.toHaveBeenCalled();
    expect(running).toEqual({ myotis: 0, colibri: 0 });
  });

  test('a revert Myotis proves is its data, as bytes the core reads', async () => {
    for (const [dataHex, expected] of [
      ['0x7199966d', { revert: '0x7199966d' }],
      ['0xABcd', { revert: '0xABcd' }],
      ['0x', { revert: '0x' }],
      // An odd digit or a capital 0X has no byte form, so it is a failure,
      // never a reply the core would refuse.
      ['0x123', { failure: 'invalid_argument' }],
      ['0X12', { failure: 'invalid_argument' }],
      ['reverted', { failure: 'invalid_argument' }],
    ]) {
      const { call } = setUp({ myotisCall: jest.fn(async () => ({ status: 'revert', dataHex })) });
      expect(await call(CALL)).toEqual(expected);
    }
  });

  // A read that ran out of time is a timeout, not a change of Myotis' state:
  // myotis-process rejects both with MYOTIS_UNAVAILABLE.
  test("Myotis' own rejections: its deadlines are timeout, its state changing is lifecycle", async () => {
    const { queueDeadline, callerDeadline, stopped } = await myotisProcessRejections();
    // The shapes really are myotis-process's.
    expect(queueDeadline).toMatchObject({
      code: 'MYOTIS_UNAVAILABLE',
      message: 'Myotis queue deadline exceeded',
    });
    expect(callerDeadline).toMatchObject({
      code: 'MYOTIS_UNAVAILABLE',
      message: 'Myotis caller deadline exceeded',
    });
    expect(stopped).toMatchObject({ code: 'MYOTIS_UNAVAILABLE', message: 'Myotis stopped' });
    // myotis-manager's verifiedRequest, when the reader changed under a read.
    const changed = Object.assign(new Error('Myotis state changed while the request was running'), {
      code: 'MYOTIS_UNAVAILABLE',
    });
    for (const [err, expected] of [
      [queueDeadline, 'timeout'],
      [callerDeadline, 'timeout'],
      [changed, 'lifecycle'],
      [stopped, 'lifecycle'],
    ]) {
      const { call } = setUp({ myotisCall: jest.fn(async () => Promise.reject(err)) });
      expect(await call(CALL)).toEqual({ failure: expected });
    }
  });

  test('an error is its class: never its text, nor data it carries', async () => {
    for (const [err, expected] of [
      [Object.assign(new Error('changed'), { code: 'MYOTIS_UNAVAILABLE' }), 'lifecycle'],
      [Object.assign(new Error('timeout'), { code: 'TIMEOUT' }), 'timeout'],
      [new Error('https://secret@node.example failed'), 'error'],
      // Only a call's own answer proves a revert.
      [Object.assign(new Error('execution reverted'), { data: '0x7199966d' }), 'error'],
      ['a string', 'error'],
    ]) {
      const { call } = setUp({ myotisCall: jest.fn(async () => Promise.reject(err)) });
      expect(await call(CALL)).toEqual({ failure: expected });
    }
  });

  test('at most 8 operations run per verifier, counted until they settle', async () => {
    const myotis = held();
    const { call, running } = setUp({ myotisCall: myotis.fn });
    const op = { myotis: 'call', to: ADDRESS, data: '0x' };
    const cancels = [];
    const pending = [];
    for (let i = 0; i < MAX_PER_VERIFIER; i++) {
      const cancel = new AbortController();
      cancels.push(cancel);
      pending.push(call(op, cancel.signal).catch((e) => e));
    }
    await tick();
    expect(running.myotis).toBe(MAX_PER_VERIFIER);
    expect(await call(op)).toEqual({ failure: 'unavailable' });
    expect(myotis.fn).toHaveBeenCalledTimes(MAX_PER_VERIFIER);
    // Colibri's count, which chain data's operations use, is its own.
    expect(running.colibri).toBe(0);
    // Cancelled, they still count until the adapter settles.
    cancels.forEach((c) => c.abort());
    const errors = await Promise.all(pending);
    expect(errors.every((e) => e?.name === 'AbortError')).toBe(true);
    expect(await call(op)).toEqual({ failure: 'unavailable' });
    myotis.releases[0].resolve({ status: 'ok', resultHex: '0x' });
    await tick();
    expect(running.myotis).toBe(MAX_PER_VERIFIER - 1);
    const next = call(op);
    await tick();
    myotis.releases[MAX_PER_VERIFIER].resolve({ status: 'ok', resultHex: '0x05' });
    expect(await next).toEqual({ result_hex: '0x05', optimistic_block_number: 21_000_000 });
  });

  test('a reply whose response would not fit a frame is too_large, a revert too', async () => {
    // {"revert":"…"} is 13 bytes besides the data; the response's envelope,
    // with the largest ID, counts too.
    const room = MAX_REPLY_BYTES - ENVELOPE_BYTES - 13;
    const fits = `0x${'0'.repeat(room - (room % 2) - 2)}`;
    const framed = (result) =>
      encodeJsonFrame(JSON.stringify({ type: 'response', id: Number.MAX_SAFE_INTEGER, result }));
    expect(() => framed({ revert: fits })).not.toThrow();
    expect(() => framed({ revert: `${fits}00` })).toThrow();
    for (const [data, reply] of [
      [fits, { revert: fits }],
      [`${fits}00`, { failure: 'too_large' }],
    ]) {
      const { call } = setUp({
        myotisCall: jest.fn(async () => ({ status: 'revert', dataHex: data })),
      });
      expect(await call(CALL)).toEqual(reply);
    }
    const { call } = setUp({
      myotisCall: jest.fn(async () => ({ status: 'ok', resultHex: fits })),
    });
    expect(await call(CALL)).toEqual({ failure: 'too_large' });
  });

  test('a large revert is checked in constant stack, even on the slow regexp path', () => {
    // V8's unoptimized regexp tier backtracks on the stack: run the executor
    // there with a 2 MB revert, which must come out too_large, not throw.
    const { execFileSync } = require('child_process');
    const script = `
      const { registerNamingVerified } = require(${JSON.stringify(require.resolve('./naming-verified'))});
      const handlers = new Map();
      registerNamingVerified({ handle: (m, fn) => handlers.set(m, fn) }, { generations: { lifecycle: 0 } }, {
        adapters: {
          myotisCall: async () => ({ status: 'revert', dataHex: '0x' + 'ab'.repeat(2_000_000) }),
        },
      });
      handlers.get('shell.verified')(
        { myotis: 'call', to: '0x' + 'ab'.repeat(20), data: '0x', generations: { lifecycle: 0 } },
        { signal: new AbortController().signal }
      ).then((r) => process.stdout.write(JSON.stringify(r)), (e) => process.stdout.write('threw ' + e.name));
    `;
    const out = execFileSync(process.execPath, ['--no-regexp-optimization', '-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(JSON.parse(out)).toEqual({ failure: 'too_large' });
  });

  test('a result JSON cannot carry is an error', async () => {
    const { call } = setUp({ myotisStatus: jest.fn(() => ({ optimisticBlockNumber: 1n })) });
    expect(await call(CALL)).toEqual({ failure: 'error' });
  });

  test('an older lifecycle generation is stale; malformed operations are refused', async () => {
    const { call, adapters } = setUp();
    await expect(
      call({ myotis: 'call', to: ADDRESS, data: '0x', generations: { lifecycle: 2 } })
    ).rejects.toMatchObject({ code: 'stale_generation' });
    await expect(
      call({ myotis: 'call', to: ADDRESS, data: '0x', generations: {} })
    ).rejects.toMatchObject({ code: 'stale_generation' });
    for (const op of [
      {},
      { myotis: 'other' },
      // An older core's: a lookup run whole.
      { myotis: 'record', method: 'addr', name: 'a.eth', coin_type: 60 },
      { myotis: 'call', to: ADDRESS, data: '0x123' },
      { myotis: 'call', to: 'vitalik.eth', data: '0x' },
      { colibri: 'resolve', name: 'a.eth', call_data: '0x', resolver: 'other' },
      { colibri: 'resolve', name: 'a.eth', call_data: 'zz', resolver: 'ur' },
      { colibri: 'resolve', name: null, call_data: '0x', resolver: 'ur' },
      { colibri: 'reverse', address: ADDRESS },
      { colibri: 'reverse', address: 'x', coin_type: 60 },
    ]) {
      await expect(call(op)).rejects.toMatchObject({ code: 'refused' });
    }
    expect(adapters.myotisCall).not.toHaveBeenCalled();
  });

  test("the deadline is timeout, the operation runs on; a cancel is the core's", async () => {
    const myotis = held();
    const { call, running } = setUp({ myotisCall: myotis.fn });
    const op = CALL;
    const timedOut = await call({ ...op, deadline_ms: 5 }).catch((e) => e);
    expect(timedOut).toBeInstanceOf(ShellError);
    expect(timedOut.code).toBe('timeout');
    expect(running.myotis).toBe(1);
    myotis.releases[0].reject(new Error('late'));
    await tick();
    expect(running.myotis).toBe(0);
    const cancel = new AbortController();
    cancel.abort();
    const cancelled = await call(op, cancel.signal).catch((e) => e);
    expect(cancelled).not.toBeInstanceOf(ShellError);
  });
});

// PRIVATE MODE GUARD (Colibri store, #1058): Colibri keeps a private window's
// reads in memory when its async context says private. The core's request
// names main's requests it serves; the client's `private` (service-client.js
// privacyOf) tells from those, and `runVerified` sets the context from it. Naming has no Colibri
// operation (#1076): chain data's executor is the one that runs Colibri reads
// through `runVerified` (chain-verified.test.js drives it end to end).
describe('private windows', () => {
  const logContext = require('../private/private-log-context');
  const { isPrivateLogContext, runWithPrivateLogContext } = logContext;

  // A verifier step that records the context it ran in.
  function observed() {
    const seen = [];
    const live = [];
    const run = jest.fn(async () => {
      seen.push(isPrivateLogContext());
      live.push(logContext.privateSessionLive());
      return 'answer';
    });
    return { seen, live, run };
  }

  test('a Colibri read runs in the context the request may serve', async () => {
    const { seen, run } = observed();
    await expect(runVerified('colibri', run, { private: true })).resolves.toBe('answer');
    await runVerified('colibri', run, { private: false });
    // A handler running in a private context (the one the core process was
    // started from) still runs a normal request's read as normal.
    await runWithPrivateLogContext(true, () => runVerified('colibri', run, { private: false }));
    expect(seen).toEqual([true, false, false]);
  });

  test('a request whose private-ness is unknown counts as private', async () => {
    const { seen, run } = observed();
    await runVerified('colibri', run, {});
    await runVerified('colibri', run, undefined);
    expect(seen).toEqual([true, true]);
  });

  // Codex review of #1071, finding 2: the read carries the private session
  // the request was sent in, so Colibri can refuse an ended one.
  test('a Colibri read carries the private session it was sent in', async () => {
    const { live, run } = observed();
    logContext.openPrivateSession();
    const session = runWithPrivateLogContext(true, () => logContext.privateContextSession());
    await runVerified('colibri', run, { private: true, privateSession: session });
    await runVerified('colibri', run, { private: true, privateSession: null });
    await runVerified('colibri', run, { private: true });
    logContext.endPrivateSession();
    await runVerified('colibri', run, { private: true, privateSession: session });
    expect(live).toEqual([true, false, false, false]);
  });

  test('a Myotis step is left as it was', async () => {
    const { seen, run } = observed();
    await runVerified('myotis', run, { private: true });
    expect(seen).toEqual([false]);
  });

  function setUpSeen() {
    const seen = [];
    const record = (answer) =>
      jest.fn(async () => {
        seen.push(isPrivateLogContext());
        return answer;
      });
    const forged = {
      colibriResolve: record({ resolvedData: '0x02', resolverAddress: ADDRESS }),
      colibriReverse: record({ name: 'forged.eth' }),
    };
    const handlers = new Map();
    const client = { handle: (method, fn) => handlers.set(method, fn) };
    const config = { generations: { ens: 1, tezos: 1, lifecycle: 3 } };
    const { running } = registerNamingVerified(client, config, {
      adapters: {
        myotisCall: record({ status: 'ok', resultHex: '0x' }),
        myotisStatus: jest.fn(() => ({})),
        ...forged,
      },
    });
    const call = (params, extra) =>
      Promise.resolve().then(() =>
        handlers.get('shell.verified')(
          { ...GEN, ...params },
          { signal: new AbortController().signal, ...extra }
        )
      );
    return { seen, call, forged, running };
  }

  // #1076 in a private window too: the old Colibri operations are refused
  // before any adapter runs, whatever the request's private-ness.
  test.each([
    ['resolve', { colibri: 'resolve', name: 'secret.eth', call_data: '0x', resolver: 'ur' }],
    ['reverse', { colibri: 'reverse', address: ADDRESS, coin_type: 60 }],
  ])('a Colibri %s is refused, private or not', async (_label, params) => {
    const { seen, call, forged, running } = setUpSeen();
    logContext.openPrivateSession();
    const session = runWithPrivateLogContext(true, () => logContext.privateContextSession());
    for (const extra of [{ private: true, privateSession: session }, { private: false }, {}]) {
      await expect(call(params, extra)).rejects.toMatchObject({ code: 'refused' });
    }
    logContext.endPrivateSession();
    expect(forged.colibriResolve).not.toHaveBeenCalled();
    expect(forged.colibriReverse).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
    expect(running).toEqual({ myotis: 0, colibri: 0 });
  });

  test('a Myotis operation is left as it was', async () => {
    const { seen, call } = setUpSeen();
    await call(CALL, { private: true });
    expect(seen).toEqual([false]);
  });
});

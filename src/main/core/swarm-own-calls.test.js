/**
 * Main's own Swarm node methods on the core's backend
 * (core/swarm-own-calls.js; freedom-core design 0015, "Methods main
 * calls", "Main's own node methods' params", D5 and D13; the SWM-6 to SWM-9
 * plan's PR 8.3):
 * - **the params** `swarm.publish` goes with, in the vectors' wire form: a
 *   `data` part of at most 64 KiB inline, every other part streamed from
 *   main's held bytes or a picked file, `pin: true`, `deferred`, `history`;
 * - **a picked folder** walked as the JS backend walked it (a copy of its
 *   walk kept as the reference), its paths joined with `/`;
 * - **the answer** read strictly: the result, the service's error as an
 *   Error with its members, anything else `internal`; `swarm.publish`'s,
 *   `swarm.stamps`' and `swarm.upload_status`' results exactly the core's
 *   shapes, a member missing, one more or one of another type `internal`;
 * - **one frame:** a `swarm.publish` whose params pass the request frame,
 *   measured as the client frames it with the widest ID;
 * - **the row's writes** (core PR K2): the core's `history_insert` for a
 *   publish with history is a `HistoryInsertError`; `history_update`, the
 *   history's text with no code (0.33.0's form), or `history_insert`
 *   without history is the error it was;
 * - **the request:** its watchdog, its pool, its parent opened in the
 *   executor from `onSent` (row, params, backend, signal, deadline,
 *   parts) and closed at its end, the result's charge released once read.
 */

jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const { CoreError } = require('./core-client');
const { MAX_ID, MAX_PAYLOAD, encodeFrame } = require('./frame');
const { writeTyped } = require('./swarm-typed');
const {
  HISTORY_FAILED_MESSAGE,
  HISTORY_INSERT,
  HISTORY_UPDATE,
  HistoryInsertError,
  createSwarmOwnCalls,
  publishFits,
  publishParams,
  readOwnAnswer,
  requestBytes,
  walkDirectory,
} = require('./swarm-own-calls');
const { swarmVectors } = require('../../../test/helpers/swarm-vectors');

/**
 * The JS backend's freedom://publish walk of a folder, copied from its Swarm
 * client (13.2.0's `makeCollectionFromFS`,
 * `dist/cjs/utils/collection.node.js`): the order and sizes main's own walk
 * keeps.
 */
async function referenceCollectionFromFS(dir) {
  async function buildCollectionRelative(relativePath) {
    const dirname = path.join(dir, relativePath);
    const entries = await fs.promises.opendir(dirname);
    let collection = [];
    for await (const entry of entries) {
      const fullPath = path.join(dir, relativePath, entry.name);
      const entryPath = path.join(relativePath, entry.name);
      if (entry.isFile()) {
        collection.push({
          path: entryPath,
          size: (await fs.promises.stat(fullPath)).size,
          fsPath: fullPath,
        });
      } else if (entry.isDirectory()) {
        collection = [...(await buildCollectionRelative(entryPath)), ...collection];
      }
    }
    return collection;
  }
  return buildCollectionRelative('');
}

const KIB = 1024;
const REFERENCE = 'ab'.repeat(32);
const BATCH = 'c3'.repeat(32);

/** A typed answer as the core writes it (D5). */
const typed = (value) => writeTyped(value);
const resultOf = (value) => ({ result_typed: typed(value) });
const errorOf = (value) => ({ error_typed: typed(value) });

/** A `swarm.stamps` batch as the core gives it (shell_stamps.rs `batch_value`). */
const A_BATCH = Object.freeze({
  batchID: BATCH,
  utilization: 0,
  usable: true,
  label: 'freedom',
  depth: 22,
  amount: '100000000000',
  bucketDepth: 16,
  blockNumber: 1000,
  immutableFlag: true,
  usage: 0,
  usageText: '0%',
  size: 7070000000,
  remainingSize: 7070000000,
  theoreticalSize: 17179869184,
  duration: 2000,
  exists: true,
  propagating: false,
  batchTTL: 2000,
});
/** `swarm.upload_status`'s result as the core gives it (replies.rs `normalize_tag`). */
const A_TAG = Object.freeze({
  tagUid: 101,
  reference: REFERENCE,
  split: 10,
  seen: 0,
  stored: 10,
  sent: 5,
  synced: 10,
  progress: 50,
  done: true,
});
const BATCH_RAW = ['exists', 'propagating', 'batchTTL'];
/** A value of another type than `value`'s. */
const otherType = (value) => (typeof value === 'string' ? 1 : 'x');
const without = (object, key) => {
  const { [key]: _gone, ...rest } = object;
  return rest;
};
const INTERNAL = expect.objectContaining({ name: 'CoreError', code: 'internal' });

describe("swarm.publish's params", () => {
  test('text of at most 64 KiB goes inline; past it, as a part main holds', () => {
    const text = Buffer.from('hello');
    expect(publishParams({ kind: 'data', parts: [{ bytes: text }], deferred: false })).toEqual({
      params: {
        kind: 'data',
        parts: [{ bytes: 5, base64: 'aGVsbG8=' }],
        pin: true,
        deferred: false,
      },
      sources: new Map(),
    });
    const at = Buffer.alloc(64 * KIB, 1);
    expect(
      publishParams({ kind: 'data', parts: [{ bytes: at }], deferred: false }).params.parts
    ).toEqual([{ bytes: 64 * KIB, base64: at.toString('base64') }]);
    const past = new Uint8Array(64 * KIB + 1);
    const { params, sources } = publishParams({
      kind: 'data',
      parts: [{ bytes: past }],
      name: 'draft.md',
      contentType: 'text/markdown',
      encrypt: true,
      batch: BATCH,
      deferred: false,
      history: { type: 'data', name: 'Text' },
    });
    expect(params).toEqual({
      kind: 'data',
      parts: [{ bytes: 64 * KIB + 1, part: 0 }],
      name: 'draft.md',
      content_type: 'text/markdown',
      encrypt: true,
      batch: BATCH,
      pin: true,
      deferred: false,
      history: { type: 'data', name: 'Text' },
    });
    // The held bytes themselves, never a copy.
    expect(sources.get(0)).toBe(past);
  });

  test("a picked file streams from its path, at the size main gave it; a collection's every part streams, numbered in order", () => {
    const file = path.join(os.tmpdir(), 'notes.txt');
    expect(
      publishParams({
        kind: 'file',
        parts: [{ file, size: 9 }],
        name: 'notes.txt',
        deferred: true,
        history: { type: 'file', name: 'notes.txt' },
      })
    ).toEqual({
      params: {
        kind: 'file',
        parts: [{ bytes: 9, part: 0 }],
        name: 'notes.txt',
        pin: true,
        deferred: true,
        history: { type: 'file', name: 'notes.txt' },
      },
      sources: new Map([[0, { path: file, bytes: 9 }]]),
    });
    const held = Buffer.from('x');
    const { params, sources } = publishParams({
      kind: 'collection',
      parts: [
        { path: 'index.html', file, size: 13 },
        { path: 'a/b.txt', bytes: held },
      ],
      deferred: true,
      history: { type: 'directory', name: 'site' },
    });
    expect(params).toEqual({
      kind: 'collection',
      parts: [
        { path: 'index.html', bytes: 13, part: 0 },
        { path: 'a/b.txt', bytes: 1, part: 1 },
      ],
      pin: true,
      deferred: true,
      history: { type: 'directory', name: 'site' },
    });
    expect(sources).toEqual(
      new Map([
        [0, { path: file, bytes: 13 }],
        [1, held],
      ])
    );
  });

  test("encrypt goes only when true; a part that is neither held nor a picked file is main's bug", () => {
    expect(
      publishParams({
        kind: 'data',
        parts: [{ bytes: Buffer.alloc(1) }],
        encrypt: false,
        deferred: false,
      }).params
    ).not.toHaveProperty('encrypt');
    for (const part of [
      {},
      { file: 'relative.txt', size: 1 },
      { file: '/a', size: -1 },
      { bytes: 'text' },
    ]) {
      expect(() =>
        publishParams({ kind: 'file', parts: [part], name: 'x', deferred: true })
      ).toThrow(TypeError);
    }
    expect(() => publishParams({ kind: 'tar', parts: [], deferred: true })).toThrow(TypeError);
    expect(() => publishParams({ kind: 'data', parts: [] })).toThrow(TypeError);
  });
});

describe('a picked folder, walked as the JS backend walked it', () => {
  let dir;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-'));
    const write = (rel, text) => {
      const file = path.join(dir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    write('index.html', '<h1>site</h1>');
    write('style.css', 'body{}');
    write('assets/app.js', 'run()');
    write('assets/img/logo.svg', '<svg/>');
    write('docs/a.txt', 'a');
    write('z.txt', 'zz');
    fs.mkdirSync(path.join(dir, 'empty'));
    if (process.platform !== 'win32')
      fs.symlinkSync(path.join(dir, 'z.txt'), path.join(dir, 'link.txt'));
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("its files in the reference walk's order with its sizes, each path joined with '/', a symlink left out", async () => {
    const walked = await walkDirectory(dir);
    const reference = await referenceCollectionFromFS(dir);
    expect(walked.map(({ path: p, size }) => ({ path: p, size }))).toEqual(
      reference.map(({ path: p, size }) => ({ path: p.split(path.sep).join('/'), size }))
    );
    expect(walked.map((entry) => entry.file)).toEqual(reference.map((entry) => entry.fsPath));
    expect(walked.map((entry) => entry.path).sort()).toEqual(
      [
        'assets/app.js',
        'assets/img/logo.svg',
        'docs/a.txt',
        'index.html',
        'style.css',
        'z.txt',
      ].sort()
    );
  });

  test("a folder it can't read throws the fs error, naming the path", async () => {
    await expect(walkDirectory(path.join(dir, 'missing'))).rejects.toMatchObject({
      code: 'ENOENT',
      syscall: 'opendir',
    });
  });
});

describe('the answer, read strictly', () => {
  test("a result is the service's; swarm.publish's is exactly { reference, tag_uid, batch, bytes }", () => {
    const published = { reference: REFERENCE, tag_uid: 7, batch: BATCH, bytes: 5 };
    expect(readOwnAnswer('swarm.publish', resultOf(published))).toEqual(published);
    expect(readOwnAnswer('swarm.publish', resultOf({ ...published, tag_uid: null }))).toEqual({
      ...published,
      tag_uid: null,
    });
    expect(readOwnAnswer('swarm.stamps', resultOf([A_BATCH]))).toEqual([A_BATCH]);
    for (const odd of [
      { ...published, reference: 'AB'.repeat(32) },
      { ...published, reference: 'ab' },
      { ...published, extra: 1 },
      { ...published, bytes: -1 },
      { ...published, tag_uid: '7' },
    ]) {
      expect(() => readOwnAnswer('swarm.publish', resultOf(odd))).toThrow(
        expect.objectContaining({ name: 'CoreError', code: 'internal' })
      );
    }
  });

  test("an error is the service's, with the members its callers read", () => {
    const capacity = { uploadBytes: 5, requiredBytes: 8, largestRemainingBytes: 0 };
    let thrown;
    try {
      readOwnAnswer(
        'swarm.publish',
        errorOf({ message: 'No usable postage batch', code: 'POSTAGE_UNAVAILABLE', capacity })
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(CoreError);
    expect(thrown).toMatchObject({
      message: 'No usable postage batch',
      code: 'POSTAGE_UNAVAILABLE',
      capacity,
    });
    expect(() =>
      readOwnAnswer('swarm.upload_status', errorOf({ message: 'Not Found', status: 404 }))
    ).toThrow(expect.objectContaining({ message: 'Not Found', status: 404 }));
  });

  test("a thrown capacity is exactly the core's: three finite byte counts, at least 0", () => {
    const thrownBy = (capacity) => {
      try {
        readOwnAnswer('swarm.publish', errorOf({ message: 'No room', code: 'POSTAGE_CAPACITY_INSUFFICIENT', capacity }));
      } catch (err) {
        return err;
      }
      return null;
    };
    // A room that isn't a whole number of bytes, and 0, as the core gives them.
    for (const capacity of [
      { uploadBytes: 100000, requiredBytes: 150000, largestRemainingBytes: 40890.5 },
      { uploadBytes: 0, requiredBytes: 0, largestRemainingBytes: 0 },
    ]) {
      const err = thrownBy(capacity);
      expect(err).not.toBeInstanceOf(CoreError);
      expect(err.capacity).toEqual(capacity);
      expect(Object.keys(err.capacity)).toEqual(['uploadBytes', 'requiredBytes', 'largestRemainingBytes']);
    }
    const valid = { uploadBytes: 5, requiredBytes: 8, largestRemainingBytes: 0 };
    for (const capacity of [
      { uploadBytes: 5, requiredBytes: 8 },
      {},
      { ...valid, extra: 1 },
      { ...valid, largestRemainingBytes: Infinity },
      { ...valid, requiredBytes: NaN },
      { ...valid, uploadBytes: -1 },
      { ...valid, uploadBytes: '5' },
      { ...valid, requiredBytes: 8n },
      { ...valid, largestRemainingBytes: null },
      [5, 8, 0],
      null,
    ]) {
      expect(thrownBy(capacity)).toEqual(expect.objectContaining({ name: 'CoreError', code: 'internal' }));
    }
  });

  test("anything else is the core's fault: internal", () => {
    for (const odd of [
      null,
      [],
      {},
      { result: {} },
      { result_typed: typed(1), error_typed: typed({ message: 'x' }) },
      { result_typed: { nonsense: true } },
      errorOf({ text: 'x' }),
      errorOf({ message: 1 }),
      errorOf({ message: 'x', code: 1 }),
      errorOf({ message: 'x', status: 1.5 }),
      errorOf({ message: 'x', capacity: 3 }),
      errorOf('x'),
    ]) {
      expect(() => readOwnAnswer('swarm.stamps', odd)).toThrow(
        expect.objectContaining({ name: 'CoreError', code: 'internal' })
      );
    }
  });

  test("swarm.stamps' batches are exactly the core's: a member missing, one more, or one of another type is internal", () => {
    const list = (batch) => readOwnAnswer('swarm.stamps', resultOf([batch]), {});
    const one = (batch) => readOwnAnswer('swarm.stamps', resultOf(batch), { id: BATCH });
    // The node's own members are there only where it sent them.
    const bare = BATCH_RAW.reduce(without, A_BATCH);
    for (const batch of [A_BATCH, bare, without(A_BATCH, 'propagating')]) {
      expect(list(batch)).toEqual([batch]);
      expect(one(batch)).toEqual(batch);
    }
    expect(readOwnAnswer('swarm.stamps', resultOf([]))).toEqual([]);
    expect(readOwnAnswer('swarm.stamps', resultOf([A_BATCH, bare]))).toEqual([A_BATCH, bare]);
    const odd = [
      {},
      { ...A_BATCH, extra: 1 },
      { ...A_BATCH, batchID: BATCH.toUpperCase() },
      { ...A_BATCH, batchID: 'c3' },
      { ...A_BATCH, amount: '1e21' },
      { ...A_BATCH, size: undefined },
      { ...A_BATCH, depth: 22n },
    ];
    for (const key of Object.keys(A_BATCH)) {
      if (!BATCH_RAW.includes(key)) odd.push(without(A_BATCH, key));
      odd.push({ ...A_BATCH, [key]: otherType(A_BATCH[key]) }, { ...A_BATCH, [key]: null });
    }
    for (const batch of odd) {
      expect(() => list(batch)).toThrow(INTERNAL);
      expect(() => one(batch)).toThrow(INTERNAL);
    }
    // A list for an id, one batch for the list, a hole, anything else.
    const hole = { array: [{ hole: true }] };
    for (const [answer, params] of [
      [resultOf([A_BATCH]), { id: BATCH }],
      [resultOf(A_BATCH), {}],
      [{ result_typed: hole }, {}],
      [resultOf([A_BATCH, null]), {}],
      [resultOf(null), {}],
      [resultOf({ stamps: [A_BATCH] }), {}],
    ]) {
      expect(() => readOwnAnswer('swarm.stamps', answer, params)).toThrow(INTERNAL);
    }
  });

  test("swarm.upload_status' result is exactly normalizeTag's: a member missing, one more, or one of another type is internal", () => {
    const read = (tag) => readOwnAnswer('swarm.upload_status', resultOf(tag), { tag_uid: 101 });
    const plain = without(A_TAG, 'reference');
    const encrypted = { ...A_TAG, reference: 'ef'.repeat(64) };
    for (const tag of [A_TAG, plain, encrypted]) expect(read(tag)).toEqual(tag);
    const odd = [
      {},
      { ...A_TAG, extra: 1 },
      { ...A_TAG, reference: REFERENCE.toUpperCase() },
      { ...A_TAG, reference: 'ab'.repeat(48) },
      { ...A_TAG, reference: undefined },
      { ...A_TAG, progress: 50n },
      [A_TAG],
      null,
    ];
    for (const key of Object.keys(A_TAG)) {
      if (key !== 'reference') odd.push(without(A_TAG, key));
      odd.push({ ...A_TAG, [key]: otherType(A_TAG[key]) }, { ...A_TAG, [key]: null });
    }
    for (const tag of odd) expect(() => read(tag)).toThrow(INTERNAL);
  });

  const vectors = swarmVectors('swarm.json');
  (vectors ? test : test.skip)(
    "the core's recorded swarm.stamps and swarm.upload_status answers read as the reference's",
    () => {
      const cases = vectors.shell.filter((c) =>
        ['swarm.stamps', 'swarm.upload_status'].includes(c.method)
      );
      expect(cases.length).toBeGreaterThanOrEqual(9);
      // The reference's batches, without the node's own members the core adds.
      const mapped = (batch) => BATCH_RAW.reduce(without, batch);
      for (const c of cases) {
        const [step] = c.steps;
        let read;
        try {
          const result = readOwnAnswer(c.method, step.answer, step.params);
          if (c.method === 'swarm.upload_status') read = { result };
          else read = { result: Array.isArray(result) ? result.map(mapped) : mapped(result) };
        } catch (err) {
          read = { error: err.message, internal: err instanceof CoreError };
        }
        const expected = step.reference.error
          ? { error: step.reference.error.message, internal: false }
          : { result: step.reference.result };
        expect({ id: c.id, read }).toEqual({ id: c.id, read: expected });
      }
    }
  );
});

describe("a publish's request in one frame", () => {
  test('measured as the client frames it, with the widest ID', () => {
    const { params } = publishParams({
      kind: 'collection',
      parts: [{ path: 'é/index.html', file: path.join(os.tmpdir(), 'index.html'), size: 3 }],
      deferred: true,
      history: { type: 'directory', name: 'site' },
    });
    const framed = encodeFrame({
      type: 'request',
      id: MAX_ID,
      method: 'swarm.publish',
      params,
      context: { caller: 'shell' },
    });
    // The frame's five bytes of length and kind, then the payload.
    expect(requestBytes('swarm.publish', params)).toBe(framed.length - 5);
  });

  test('a folder fits up to the frame, and from a byte past it is refused, whatever ID it would get', () => {
    const spec = (name) => ({
      kind: 'collection',
      parts: [{ path: 'index.html', file: path.join(os.tmpdir(), 'index.html'), size: 3 }],
      deferred: true,
      history: { type: 'directory', name },
    });
    const bytes = (name) => requestBytes('swarm.publish', publishParams(spec(name)).params);
    const name = 'n'.repeat(MAX_PAYLOAD - bytes(''));
    expect(bytes(name)).toBe(MAX_PAYLOAD);
    expect(publishFits(spec(name))).toBe(true);
    expect(publishFits(spec(`${name}n`))).toBe(false);
    // With ID 1 it would still have gone: the bound is the widest ID's.
    const { params } = publishParams(spec(`${name}n`));
    const small = encodeFrame({
      type: 'request',
      id: 1,
      method: 'swarm.publish',
      params,
      context: { caller: 'shell' },
    });
    expect(small.length - 5).toBeLessThanOrEqual(MAX_PAYLOAD);
  });

  test("26,200 empty files f0 to f26199 pass the frame (Codex's case)", () => {
    const parts = Array.from({ length: 26_200 }, (_, i) => ({
      path: `f${i}`,
      file: path.join(os.tmpdir(), 'many', `f${i}`),
      size: 0,
    }));
    const spec = {
      kind: 'collection',
      parts,
      deferred: true,
      history: { type: 'directory', name: 'many' },
    };
    expect(requestBytes('swarm.publish', publishParams(spec).params)).toBeGreaterThan(MAX_PAYLOAD);
    expect(publishFits(spec)).toBe(false);
    expect(publishFits({ ...spec, parts: parts.slice(0, 20_000) })).toBe(true);
  });
});

describe('the request and its parent', () => {
  function harness({
    answer = resultOf({ reference: REFERENCE, tag_uid: 1, batch: BATCH, bytes: 5 }),
    open,
  } = {}) {
    const seen = { requests: [], opened: [], closed: 0, released: 0 };
    const client = {
      request: jest.fn(async (method, params, context, options) => {
        seen.requests.push({ method, params, context, options });
        options.onSent(41, 3);
        if (options.signal.aborted) throw new CoreError('cancelled', 'cancelled');
        return {
          result: typeof answer === 'function' ? answer(method, params) : answer,
          release: () => {
            seen.released += 1;
          },
        };
      }),
    };
    const shell = {
      open: jest.fn((sent, capture) => {
        if (open) open(sent, capture);
        seen.opened.push({ sent, capture });
        return {
          close: () => {
            seen.closed += 1;
          },
        };
      }),
    };
    const backend = { url: 'http://127.0.0.1:1633', request: jest.fn() };
    const pool = { take: jest.fn(), release: jest.fn() };
    const calls = createSwarmOwnCalls({
      coreClient: () => client,
      swarmShell: () => shell,
      nodeBackend: () => backend,
      pool,
      now: () => 1_000,
    });
    return { calls, seen, backend, pool };
  }

  test('swarm.publish: shell, its idle watchdog, the pool; its parent with its row, params, backend, signal, no deadline and its parts; closed and released at its end', async () => {
    const { calls, seen, backend, pool } = harness();
    const file = path.join(os.tmpdir(), 'notes.txt');
    const signal = new AbortController().signal;
    const result = await calls.publish(
      { kind: 'file', parts: [{ file, size: 9 }], name: 'notes.txt', deferred: true },
      { signal }
    );
    expect(result).toEqual({ reference: REFERENCE, tag_uid: 1, batch: BATCH, bytes: 5 });
    const [request] = seen.requests;
    expect(request.method).toBe('swarm.publish');
    expect(request.context).toEqual({ caller: 'shell' });
    expect(request.options).toMatchObject({ idleWatchdogMs: 75_000, pool });
    expect(request.options).not.toHaveProperty('watchdogMs');
    const [{ sent, capture }] = seen.opened;
    expect(sent).toEqual({ generation: 3, id: 41 });
    expect(capture).toEqual({
      row: 'swarm.publish:data,file',
      params: request.params,
      backend,
      signal: request.options.signal,
      deadlineAt: null,
      parts: new Map([[0, { path: file, bytes: 9 }]]),
    });
    expect(seen.closed).toBe(1);
    expect(seen.released).toBe(1);
  });

  test('swarm.stamps and swarm.upload_status: their hang watchdog, and the parent their 300 s deadline', async () => {
    const { calls, seen } = harness({
      answer: (method, params) => {
        if (method === 'swarm.upload_status') return resultOf(A_TAG);
        return resultOf(params.id ? A_BATCH : []);
      },
    });
    expect(await calls.stamps()).toEqual([]);
    expect(seen.requests[0]).toMatchObject({ method: 'swarm.stamps', params: {} });
    expect(seen.requests[0].options).toMatchObject({ watchdogMs: 315_000 });
    expect(seen.opened[0].capture).toMatchObject({
      row: 'swarm.stamps',
      deadlineAt: 301_000,
      parts: null,
    });
    expect(await calls.stamps({ id: BATCH })).toEqual(A_BATCH);
    expect(seen.requests[1].params).toEqual({ id: BATCH });
    expect(await calls.uploadStatus(9)).toEqual(A_TAG);
    expect(seen.requests[2]).toMatchObject({
      method: 'swarm.upload_status',
      params: { tag_uid: 9 },
    });
    expect(seen.opened[2].capture.row).toBe('swarm.upload_status');
    expect(seen.closed).toBe(3);
    expect(seen.released).toBe(3);
  });

  test("a parent that can't be opened ends the request, which throws internal", async () => {
    const { calls, seen } = harness({
      open: () => {
        throw new TypeError('part 0 has no source of its length');
      },
    });
    await expect(calls.stamps()).rejects.toMatchObject({ name: 'CoreError', code: 'internal' });
    expect(seen.requests[0].options.signal.aborted).toBe(true);
  });

  test("the service's error is thrown, released once read; no core is core_unavailable", async () => {
    const { calls, seen } = harness({ answer: errorOf({ message: 'Not Found', status: 404 }) });
    await expect(calls.uploadStatus(104)).rejects.toMatchObject({
      message: 'Not Found',
      status: 404,
    });
    expect(seen.released).toBe(1);
    const none = createSwarmOwnCalls({ coreClient: () => null, swarmShell: () => null });
    await expect(none.stamps()).rejects.toMatchObject({ code: 'core_unavailable' });
    await expect(none.call('swarm.nothing', {})).rejects.toThrow(TypeError);
  });

  test("a malformed swarm.stamps or swarm.upload_status result is the core's fault, released once read", async () => {
    // Codex's cases: a list of one empty object; an empty object.
    const { calls, seen } = harness({
      answer: (method) => resultOf(method === 'swarm.stamps' ? [{}] : {}),
    });
    await expect(calls.stamps()).rejects.toThrow(INTERNAL);
    await expect(calls.uploadStatus(9)).rejects.toThrow(INTERNAL);
    expect(seen.released).toBe(2);
  });

  describe("the core's history-store error for a publish with history", () => {
    const spec = {
      kind: 'data',
      parts: [{ bytes: new Uint8Array([1]) }],
      deferred: false,
      history: { type: 'data', name: 'Text' },
    };
    const failed = (code) =>
      errorOf({ message: HISTORY_FAILED_MESSAGE, ...(code !== undefined && { code }) });

    test('history_insert: the row was never inserted, a HistoryInsertError', async () => {
      expect(HISTORY_INSERT).toBe('history_insert');
      const { calls, seen } = harness({ answer: failed(HISTORY_INSERT) });
      const thrown = await calls.publish(spec).catch((err) => err);
      expect(thrown).toBeInstanceOf(HistoryInsertError);
      expect(thrown).not.toBeInstanceOf(CoreError);
      expect(thrown.message).toBe('The publish history could not be read or written');
      expect(thrown.code).toBe('history_insert');
      expect(seen.released).toBe(1);
    });

    test('history_update, no code, another code, or history_insert without history: the error it was', async () => {
      expect(HISTORY_UPDATE).toBe('history_update');
      for (const [answer, publish, code] of [
        // A later write of the row, after the core's retry.
        [failed(HISTORY_UPDATE), spec, 'history_update'],
        // 0.33.0's form, the text alone: no longer the insert's.
        [failed(), spec, undefined],
        [failed('X'), spec, 'X'],
        [failed(HISTORY_INSERT), without(spec, 'history'), 'history_insert'],
      ]) {
        const { calls } = harness({ answer });
        const thrown = await calls.publish(publish).catch((err) => err);
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(HistoryInsertError);
        expect(thrown).not.toBeInstanceOf(CoreError);
        expect(thrown.message).toBe(HISTORY_FAILED_MESSAGE);
        expect(thrown.code).toBe(code);
      }
      // A malformed answer is the core's fault.
      const { calls } = harness({ answer: { result_typed: { nonsense: true } } });
      await expect(calls.publish(spec)).rejects.toThrow(INTERNAL);
    });
  });
});

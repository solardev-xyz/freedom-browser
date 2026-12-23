/**
 * The agent's Swarm calls on the core's backend (swarm-agent-core.js;
 * freedom-core design 0015, "Methods main calls"; the SWM-6 to SWM-9
 * plan's PR 8.4), against a scripted core client and executor: the params
 * each call sends as `shell`, the parent it opens from `onSent` (its row,
 * params, parts, transport, deadline), its watchdog, the answer read from
 * the typed form, what the core threw thrown with its fields, and the
 * result's charge released. The requests are core/swarm-own-calls.js's
 * (PR 8.3), so a result of `swarm.publish`, `swarm.stamps` or
 * `swarm.upload_status` not exactly in the core's shape, and a parent main
 * can't open, are `CoreError` `internal`. The batch choice over the core's
 * list keeps the deleted JS backend's (swarm-service.js `selectBestBatch`):
 * for each list of batches as the core normalizes them, it picks the batch
 * that one picked, or throws its error, as recorded.
 */

jest.mock('../service-registry', () => ({
  MODE: { BUNDLED: 'bundled', EXTERNAL: 'external', REUSED: 'reused' },
  getAntApiUrl: () => null,
  getService: () => ({ mode: 'bundled' }),
}));
jest.mock('../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { CoreError } = require('../core/service-client');
const { idleWatchdogMs, watchdogMs } = require('../core/core-deadlines');
const { writeTyped } = require('../core/swarm-typed');
const { IDENTITY_CHANGED_MESSAGE, chooseBatch, createAgentSwarmCore, topicHex } = require('./swarm-agent-core');

const BATCH = 'a1'.repeat(32);
const REFERENCE = 'b2'.repeat(32);
const OWNER = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const OTHER = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
// swarm.feed's `owner`: 40 lowercase hex, no 0x (cored 0.34.0).
const OWNER_HEX = OWNER.slice(2).toLowerCase();
const NOW = 1_000_000;

const typed = (value) => ({ result_typed: writeTyped(value) });
const thrown = (value) => ({ error_typed: writeTyped(value) });

/**
 * The agent's calls over a scripted client and executor: `answer(method,
 * params)` gives the core's answer (or throws the protocol's error).
 */
function harness(answer, { owner = OWNER, open = null } = {}) {
  const sent = [];
  const opened = [];
  const released = [];
  const closed = [];
  const backend = { url: 'http://127.0.0.1:1633', request: () => {} };
  const client = {
    request: jest.fn(async (method, params, context, options) => {
      sent.push({ method, params, context, options });
      options.onSent?.(9, 2);
      const result = await answer(method, params, options);
      return { result, release: () => released.push(method) };
    }),
  };
  const shell = {
    open: jest.fn((ids, capture) => {
      if (open) open(ids, capture);
      opened.push({ ids, capture });
      return { close: () => closed.push(ids.id) };
    }),
  };
  const core = createAgentSwarmCore({
    coreClient: () => client,
    swarmShell: () => shell,
    nodeBackend: () => backend,
    beeWalletAddress: async () => owner,
    pool: { held: 0 },
    now: () => NOW,
  });
  return { core, client, shell, sent, opened, released, closed, backend };
}

const UPLOAD = { reference: REFERENCE, tag_uid: 7, batch: BATCH, bytes: 5 };

describe('swarm.publish without history', () => {
  test('text up to 64 KiB goes inline, pinned, not deferred, with its type and the given batch', async () => {
    const h = harness(async () => typed(UPLOAD));
    const result = await h.core.publishData('hello', { contentType: 'text/plain', batchId: BATCH });
    expect(h.sent).toHaveLength(1);
    const [{ method, params, context, options }] = h.sent;
    expect(method).toBe('swarm.publish');
    expect(context).toEqual({ caller: 'shell' });
    expect(params).toEqual({
      kind: 'data',
      parts: [{ bytes: 5, base64: Buffer.from('hello').toString('base64') }],
      content_type: 'text/plain',
      batch: BATCH,
      pin: true,
      deferred: false,
    });
    // An idle method: its idle watchdog, no total one, no deadline.
    expect(options.idleWatchdogMs).toBe(idleWatchdogMs('swarm.publish'));
    expect(options.watchdogMs).toBeUndefined();
    expect(options.pool).toBeDefined();
    expect(h.opened).toEqual([
      {
        ids: { generation: 2, id: 9 },
        capture: {
          row: 'swarm.publish:data,file',
          params,
          backend: h.backend,
          signal: options.signal,
          deadlineAt: null,
          // Inline: no part to stream.
          parts: new Map(),
          // The agent's collections keep `parts`: no list.
          entries: null,
        },
      },
    ]);
    expect(h.closed).toEqual([9]);
    expect(h.released).toEqual(['swarm.publish']);
    // normalizeUploadResult's.
    expect(result).toEqual({
      reference: REFERENCE,
      bzzUrl: `bzz://${REFERENCE}`,
      tagUid: 7,
      batchIdUsed: BATCH,
      bytesSize: 5,
    });
  });

  test('a file past 64 KiB is a part the core pulls; a draft asks for encryption; a tag of 0 is none', async () => {
    const h = harness(async () => typed({ ...UPLOAD, reference: REFERENCE.repeat(2), tag_uid: null, bytes: 70_000 }));
    const bytes = Buffer.alloc(70_000, 1);
    const result = await h.core.publishData(bytes, { name: 'photo.jpg', contentType: 'image/jpeg', batchId: BATCH, encrypt: true });
    expect(h.sent[0].params).toEqual({
      kind: 'data',
      parts: [{ bytes: 70_000, part: 0 }],
      name: 'photo.jpg',
      content_type: 'image/jpeg',
      encrypt: true,
      batch: BATCH,
      pin: true,
      deferred: false,
    });
    const { parts } = h.opened[0].capture;
    expect([...parts.keys()]).toEqual([0]);
    expect(parts.get(0)).toBe(bytes);
    expect(result).toMatchObject({ reference: REFERENCE.repeat(2), tagUid: null, bytesSize: 70_000 });
  });

  test('no batch, no name, no type: left to the core, as publishData leaves them to its defaults', async () => {
    const h = harness(async () => typed(UPLOAD));
    await h.core.publishData('é', {});
    expect(h.sent[0].params).toEqual({
      kind: 'data',
      parts: [{ bytes: 2, base64: Buffer.from('é', 'utf8').toString('base64') }],
      pin: true,
      deferred: false,
    });
  });

  test('a collection: a part per file, in order, deferred, with its index document', async () => {
    const h = harness(async () => typed({ ...UPLOAD, bytes: 9 }));
    const files = [
      { path: 'index.html', bytes: Buffer.from('<p>') },
      { path: 'assets/app.js', bytes: new Uint8Array([1, 2, 3, 4, 5, 6]) },
    ];
    await h.core.publishCollection(files, { indexDocument: 'index.html', batchId: BATCH, encrypt: true });
    expect(h.sent[0].params).toEqual({
      kind: 'collection',
      parts: [
        { path: 'index.html', bytes: 3, part: 0 },
        { path: 'assets/app.js', bytes: 6, part: 1 },
      ],
      index_document: 'index.html',
      encrypt: true,
      batch: BATCH,
      pin: true,
      deferred: true,
    });
    expect(h.opened[0].capture.row).toBe('swarm.publish:collection');
    // At most 100 files (managed-workspace-source-reader.js): `parts`, no list.
    expect(h.opened[0].capture.entries).toBeNull();
    expect([...h.opened[0].capture.parts.entries()]).toEqual([
      [0, files[0].bytes],
      [1, files[1].bytes],
    ]);
  });

  test("what the core threw is thrown with the fields the agent reads; the charge goes back", async () => {
    const capacity = { uploadBytes: 10, requiredBytes: 15, largestRemainingBytes: 4 };
    const h = harness(async () =>
      thrown({ message: 'No postage batch has enough capacity', code: 'POSTAGE_CAPACITY_INSUFFICIENT', capacity })
    );
    const err = await h.core.publishData('x', {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(CoreError);
    expect(err).toMatchObject({ message: 'No postage batch has enough capacity', code: 'POSTAGE_CAPACITY_INSUFFICIENT', capacity });
    expect(h.released).toEqual(['swarm.publish']);
    const node = harness(async () => thrown({ message: 'Bad Request: {"code":400}', status: 400 }));
    await expect(node.core.publishData('x', {})).rejects.toMatchObject({ message: 'Bad Request: {"code":400}', status: 400 });
  });

  test("an answer in another form, or a result not exactly the core's, is the core's fault", async () => {
    const { tag_uid: _tag, ...noTag } = UPLOAD;
    for (const answer of [
      { result: 1 },
      { result_typed: writeTyped(1), error_typed: writeTyped({ message: 'x' }) },
      thrown({ message: 'x', extra: 1 }),
      thrown({ message: 'x', status: '400' }),
      thrown({ message: 'x', capacity: 5 }),
      thrown({ message: 'x', capacity: { uploadBytes: 1 } }),
      thrown({ message: 'x', capacity: { uploadBytes: 10, requiredBytes: 15, largestRemainingBytes: 4, extra: 1 } }),
      thrown({ message: 'x', capacity: { uploadBytes: 10, requiredBytes: 15, largestRemainingBytes: Infinity } }),
      typed({ ...UPLOAD, bytes: '5' }),
      { result_typed: { nonsense: true } },
      // swarm-own-calls.js's strict reader: one member more, one missing,
      // a reference that isn't 64 or 128 lowercase hex, a size below 0.
      typed({ ...UPLOAD, extra: 1 }),
      typed(noTag),
      typed({ ...UPLOAD, reference: REFERENCE.toUpperCase() }),
      typed({ ...UPLOAD, reference: REFERENCE.slice(2) }),
      typed({ ...UPLOAD, bytes: -1 }),
    ]) {
      const h = harness(async () => answer);
      const err = await h.core.publishData('x', {}).catch((e) => e);
      expect(err).toBeInstanceOf(CoreError);
      expect(err.code).toBe('internal');
      expect(h.released).toEqual(['swarm.publish']);
    }
  });

  test('without the core nothing is sent; a parent main cannot open ends the request', async () => {
    const none = createAgentSwarmCore({ coreClient: () => null, swarmShell: () => null });
    await expect(none.publishData('x', {})).rejects.toMatchObject({ code: 'core_unavailable' });
    let signal = null;
    const h = harness(
      async (_m, _p, options) => {
        signal = options.signal;
        throw new CoreError('cancelled', 'cancelled');
      },
      {
        open: () => {
          throw new TypeError('part 0 has no source of its length');
        },
      }
    );
    // swarm-own-calls.js's: the core's calls failing main, `internal`.
    await expect(h.core.publishData('x', {})).rejects.toMatchObject({
      name: 'CoreError',
      code: 'internal',
      message: "The request couldn't be opened for the identity core's calls",
    });
    expect(signal.aborted).toBe(true);
  });

  test('the protocol’s own errors are the client’s', async () => {
    const h = harness(async () => {
      throw new CoreError('busy', 'busy');
    });
    await expect(h.core.publishData('x', {})).rejects.toMatchObject({ name: 'CoreError', code: 'busy' });
  });
});

describe('swarm.upload_status and swarm.stamps', () => {
  test('a tag: normalizeTag’s object, under the swarm deadline, within 10 s', async () => {
    const tag = { tagUid: 7, reference: REFERENCE, split: 4, seen: 0, stored: 4, sent: 4, synced: 4, progress: 100, done: true };
    const h = harness(async () => typed(tag));
    expect(await h.core.getUploadStatus(7)).toEqual(tag);
    const [{ method, params, options }] = h.sent;
    expect([method, params]).toEqual(['swarm.upload_status', { tag_uid: 7 }]);
    expect(options.watchdogMs).toBe(watchdogMs('swarm.upload_status'));
    expect(options.idleWatchdogMs).toBeUndefined();
    expect(h.opened[0].capture).toMatchObject({ row: 'swarm.upload_status', deadlineAt: NOW + 300_000, parts: null });
    expect(options.signal.aborted).toBe(false);
  });

  /**
   * A batch as the core's `swarm.stamps` gives it (fc-swarm-provider
   * `batch_value`), `fundedBy` on every one (freedom-core #685): null, no
   * site added it.
   */
  const coreBatch = (fields = {}) => ({
    batchID: BATCH,
    utilization: 0,
    usable: true,
    label: '',
    depth: 22,
    amount: '100000000000',
    bucketDepth: 16,
    blockNumber: 1000,
    immutableFlag: true,
    usage: 0,
    usageText: '0%',
    size: 100,
    remainingSize: 100,
    theoreticalSize: 100,
    duration: 5,
    exists: true,
    batchTTL: 5,
    fundedBy: null,
    ...fields,
  });

  // Round 37: what the agent's reads show of the node's list goes to the
  // setup service as they answer (list-observer.js): one batch as itself,
  // the whole list as a list; a failed read as failed.
  test("the agent's batch reads go to the setup service's observations", async () => {
    const observer = require('../swarm/list-observer');
    const seen = [];
    observer.setListObserver({ begin: () => 'token', record: (token, stamps) => seen.push(['list', token, stamps]), recordBatch: (token, id, stamp) => seen.push(['batch', token, id, stamp]) });
    try {
      const batch = coreBatch();
      await harness(async () => typed(batch)).core.getStamp(BATCH);
      const list = [coreBatch({ duration: 9 })];
      await harness(async () => typed(list)).core.selectBestBatch(10);
      expect(seen).toEqual([['batch', 'token', BATCH, batch], ['list', 'token', list]]);
    } finally {
      observer.setListObserver(null);
    }
  });

  test('one batch: swarm.stamps { id }', async () => {
    const batch = coreBatch();
    const h = harness(async () => typed(batch));
    expect(await h.core.getStamp(BATCH)).toEqual(batch);
    expect(h.sent[0].params).toEqual({ id: BATCH });
    expect(h.opened[0].capture.row).toBe('swarm.stamps');
  });

  test("a batch, a list or a tag not exactly in the core's shape is the core's fault", async () => {
    const { duration: _duration, ...noDuration } = coreBatch();
    const tag = { tagUid: 7, split: 4, seen: 0, stored: 4, sent: 4, synced: 4, progress: 100, done: true };
    const { done: _done, ...notDone } = tag;
    const cases = [
      ['getStamp', () => typed(noDuration), (core) => core.getStamp(BATCH)],
      ['getStamp', () => typed(coreBatch({ remainingSize: '100' })), (core) => core.getStamp(BATCH)],
      ['getStamp', () => typed(coreBatch({ batchID: BATCH.toUpperCase() })), (core) => core.getStamp(BATCH)],
      ['selectBestBatch', () => typed([coreBatch(), { batchID: BATCH }]), (core) => core.selectBestBatch(10)],
      ['selectBestBatch', () => typed(coreBatch()), (core) => core.selectBestBatch(10)],
      ['getUploadStatus', () => typed(notDone), (core) => core.getUploadStatus(7)],
      ['getUploadStatus', () => typed({ ...tag, extra: 1 }), (core) => core.getUploadStatus(7)],
    ];
    for (const [, answer, run] of cases) {
      const h = harness(async () => answer());
      await expect(run(h.core)).rejects.toMatchObject({ name: 'CoreError', code: 'internal' });
      expect(h.released).toHaveLength(1);
    }
    const listed = harness(async () => typed([coreBatch({ duration: 9 }), coreBatch({ batchID: 'c3'.repeat(32) })]));
    expect(await listed.core.selectBestBatch(10)).toBe(BATCH);
  });
});

describe('swarm.feed under the Bee wallet key', () => {
  const TOPIC = 'freedom-agent/stable-address/my-site';

  test('the topic is keccak256 of its UTF-8, the Swarm topic hash; create, update with min_index, read', async () => {
    expect(topicHex(TOPIC)).toBe('c5d14588050ac9ce8339ac232899892ee8c96954f54cff0a20966f3e2d8a96bf');
    expect(topicHex('tópic😀')).toBe('3dffac9ec07aee277c021487eb82095ab4cf60430aefcc0329bb01ef29fd4e5e');
    const answers = {
      create: { topic: topicHex(TOPIC), owner: OWNER, manifestReference: REFERENCE, bzzUrl: `bzz://${REFERENCE}` },
      update: { index: 3 },
      read: { exists: true, index: 3 },
    };
    const h = harness(async (_m, params) => typed(answers[params.op]));
    const signer = { owner: OWNER };
    expect(await h.core.createFeed(signer, TOPIC, BATCH)).toEqual(answers.create);
    expect(await h.core.updateFeed(signer, TOPIC, REFERENCE, BATCH, { minIndex: 3 })).toEqual({ index: 3 });
    expect(await h.core.updateFeed(signer, TOPIC, REFERENCE, undefined, { minIndex: 0 })).toEqual({ index: 3 });
    expect(await h.core.readFeedState(OWNER.toLowerCase(), TOPIC)).toEqual({ exists: true, index: 3 });
    const key = { kind: 'bee_wallet' };
    const topic = topicHex(TOPIC);
    const owner = OWNER_HEX;
    expect(h.sent.map((s) => s.params)).toEqual([
      { op: 'create', key, owner, topic, batch: BATCH },
      { op: 'update', key, owner, topic, reference: REFERENCE, min_index: 3, batch: BATCH },
      { op: 'update', key, owner, topic, reference: REFERENCE },
      { op: 'read', key, owner, topic },
    ]);
    expect(h.opened.map((o) => o.capture.row)).toEqual([
      'swarm.feed:create',
      'swarm.feed:update',
      'swarm.feed:update',
      'swarm.feed:read',
    ]);
    expect(h.sent.every((s) => s.options.watchdogMs === watchdogMs('swarm.feed'))).toBe(true);
  });

  test('the signer is the Bee wallet’s owner; a locked vault is refused with swarm-signer’s text', async () => {
    const h = harness(async () => typed({}));
    expect(await h.core.feedSigner()).toEqual({ address: OWNER, signer: { owner: OWNER } });
    const locked = harness(async () => thrown({ message: 'Vault is locked' }), { owner: null });
    await expect(locked.core.feedSigner()).rejects.toThrow('Vault is locked');
    // The core reads the vault itself: its refusal, the same text.
    await expect(locked.core.updateFeed({ owner: OWNER }, TOPIC, REFERENCE)).rejects.toThrow('Vault is locked');
    expect(locked.sent.map((s) => s.params.owner)).toEqual([OWNER_HEX]);
  });

  test('each op names the owner it was given, not the vault’s now; the core’s owner_changed is the controller’s identity-changed text', async () => {
    const OWNER_CHANGED = { message: "The Bee wallet this feed request names is no longer the vault's", code: 'owner_changed' };
    // The vault's Bee wallet is OTHER now; the signer the controller froze is OWNER's.
    const h = harness(async () => thrown(OWNER_CHANGED), { owner: OTHER });
    expect(IDENTITY_CHANGED_MESSAGE).toBe('Your Swarm identity changed after approval, so the stable address was not updated');
    for (const run of [
      () => h.core.updateFeed({ owner: OWNER }, TOPIC, REFERENCE, BATCH),
      () => h.core.createFeed({ owner: OWNER }, TOPIC, BATCH),
      () => h.core.readFeedState(OWNER.toLowerCase(), TOPIC),
    ]) {
      const err = await run().catch((e) => e);
      expect(err).not.toBeInstanceOf(CoreError);
      expect(err.message).toBe(IDENTITY_CHANGED_MESSAGE);
      expect(err.cause).toMatchObject(OWNER_CHANGED);
    }
    expect(h.sent.map((s) => [s.params.op, s.params.owner])).toEqual([
      ['update', OWNER_HEX],
      ['create', OWNER_HEX],
      ['read', OWNER_HEX],
    ]);
    // Another error of the core's, and the protocol's own, as they are.
    const other = harness(async () => thrown({ message: 'Not Found', status: 404 }));
    await expect(other.core.readFeedState(OWNER, TOPIC)).rejects.toMatchObject({ message: 'Not Found', status: 404 });
    const busy = harness(async () => {
      throw new CoreError('owner_changed', 'not the service’s');
    });
    await expect(busy.core.updateFeed({ owner: OWNER }, TOPIC, REFERENCE)).rejects.toMatchObject({ name: 'CoreError' });
    // A manifest the core made for another owner than the one named.
    const moved = harness(async () =>
      typed({ topic: topicHex(TOPIC), owner: OTHER, manifestReference: REFERENCE, bzzUrl: `bzz://${REFERENCE}` })
    );
    await expect(moved.core.createFeed({ owner: OWNER }, TOPIC, BATCH)).rejects.toThrow(IDENTITY_CHANGED_MESSAGE);
  });
});

describe("the batch choice over the core's list is the JS backend's", () => {
  // An empty batch's room in bytes, at depth 22 and at depth 17.
  const DEPTH_22 = 7_070_000_000;
  const DEPTH_17 = 40_890;
  /**
   * A batch as the core's `swarm.stamps {}` gives it, the members the choice
   * reads: its room in bytes and its time left in seconds, beside the node's
   * own `exists`, `propagating` and `batchTTL`.
   */
  const batch = (id, fields = {}) => ({
    batchID: id.repeat(32),
    usable: true,
    immutableFlag: true,
    remainingSize: DEPTH_22,
    duration: 864000,
    exists: true,
    batchTTL: 864000,
    ...fields,
  });
  const ttl = (seconds) => ({ duration: seconds, batchTTL: seconds });

  // Codex round 31: a countdown the node doesn't confirm ranks as none: the
  // ten-year placeholder never outranks a real lifetime, and a failed price
  // read's -1 (duration clamped to 1) is still chosen when it is the only
  // batch with room.
  test('a batch with no confirmed countdown ranks below any real lifetime', () => {
    const placeholder = batch('aa', { amount: '0', duration: 315_360_000, batchTTL: 315_360_000 });
    const failedPrice = batch('bb', { amount: '100000000000', duration: 1, batchTTL: -1 });
    const real = batch('cc', { amount: '100000000000', ...ttl(3600) });
    expect(chooseBatch([placeholder, real], 1000)).toBe(real.batchID);
    expect(chooseBatch([failedPrice, real], 1000)).toBe(real.batchID);
    expect(chooseBatch([failedPrice], 1000)).toBe(failedPrice.batchID);
  });

  // What the deleted JS backend's choice (swarm-service.js `selectBestBatch`)
  // answered for each list, with `requireCapacity` and without:
  // a batch ID, null, or its error. The core's choice must answer the same;
  // its words state what was measured, never a purchase (round 36).
  const NONE = {
    message: 'No eligible listed postage batch is usable now.',
    code: 'POSTAGE_UNAVAILABLE',
    capacity: { uploadBytes: 1000, requiredBytes: 1500, largestRemainingBytes: 0 },
  };
  const NO_ROOM = {
    message: 'No eligible listed postage batch has 1.5× room for this upload.',
    code: 'POSTAGE_CAPACITY_INSUFFICIENT',
    capacity: { uploadBytes: 4_000_000, requiredBytes: 6_000_000, largestRemainingBytes: 40890 },
  };
  const id = (hex) => ({ value: hex.repeat(32) });
  const cases = [
    ['the usable batch with room and the longest time', [batch('a1', ttl(100)), batch('b2', ttl(900)), batch('c3', ttl(500))], 1000, id('b2'), id('b2')],
    ['the first of equal times', [batch('a1'), batch('b2')], 1000, id('a1'), id('a1')],
    ['room for 1.5 times the upload only', [batch('a1', { remainingSize: DEPTH_17, ...ttl(900) }), batch('b2', ttl(100))], 4_000_000, id('b2'), id('b2')],
    ['a propagating batch when no usable one has room', [batch('a1', { remainingSize: DEPTH_17 }), batch('b2', { usable: false, propagating: true, ...ttl(50) })], 4_000_000, id('b2'), id('b2')],
    ['never one the node says won’t become usable', [batch('a1', { usable: false, propagating: false })], 1000, { error: NONE }, { value: null }],
    ['none usable', [batch('a1', { usable: false })], 1000, { error: NONE }, { value: null }],
    ['usable, without room: one empty at depth 17, one full', [batch('a1', { remainingSize: DEPTH_17 }), batch('b2', { remainingSize: 0 })], 4_000_000, { error: NO_ROOM }, { value: null }],
    ['no batch at all', [], 1000, { error: NONE }, { value: null }],
  ];
  test.each(cases)('%s', (_name, batches, bytes, withCapacity, without) => {
    for (const [requireCapacity, expected] of [[true, withCapacity], [false, without]]) {
      const core = (() => {
        try {
          return { value: chooseBatch(batches, bytes, { requireCapacity }) };
        } catch (error) {
          return { error: { message: error.message, code: error.code, capacity: error.capacity } };
        }
      })();
      expect(core).toEqual(expected);
    }
  });
});

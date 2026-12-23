/**
 * Pinned uploads and moving them onto another batch (#1406,
 * freedom-hq/ant#348): the list joins Ant's pins, its per-batch stamp counts
 * and the publish history; a move checks its batch and uploads, then
 * re-uploads one upload after another, and stops on an answer that would
 * fail the rest too.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ipcHandlers = {};
const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'restamp-test-'));
// The profile folder; a test makes the lookup fail.
const mockGetPath = jest.fn(() => mockUserData);
jest.mock('electron', () => ({
  app: { getPath: (...args) => mockGetPath(...args) },
  ipcMain: {
    handle: (channel, handler) => {
      ipcHandlers[channel] = handler;
    },
  },
}));

jest.mock('electron-log', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockEntries = jest.fn(() => []);
// The core's history (publish-history.js's coreOps), answered asynchronously.
jest.mock('./publish-history', () => ({
  coreOps: { getEntries: async () => mockEntries() },
}));

const mockApi = {
  getPins: jest.fn(),
  getAddresses: jest.fn(),
  getStampCoverage: jest.fn(),
  getStamps: jest.fn(),
  createTag: jest.fn(),
  getTag: jest.fn(),
  reuploadPinned: jest.fn(),
};
jest.mock('./ant-storage-api', () => {
  const actual = jest.requireActual('./ant-storage-api');
  return {
    getPins: (...args) => mockApi.getPins(...args),
    getAddresses: (...args) => mockApi.getAddresses(...args),
    getStampCoverage: (...args) => mockApi.getStampCoverage(...args),
    getStamps: (...args) => mockApi.getStamps(...args),
    createTag: (...args) => mockApi.createTag(...args),
    getTag: (...args) => mockApi.getTag(...args),
    reuploadPinned: (...args) => mockApi.reuploadPinned(...args),
    isStorageRouteMissing: actual.isStorageRouteMissing,
    describeAntError: actual.describeAntError,
  };
});

jest.mock('../service-registry', () => ({
  getAntApiUrl: () => 'http://127.0.0.1:1633',
}));

const service = require('./restamp-service');

const REF_A = 'a'.repeat(64);
const REF_B = 'b'.repeat(64);
const REF_C = 'c'.repeat(64);
const BATCH_OLD = '1'.repeat(64);
const BATCH_NEW = '2'.repeat(64);
const NODE_BUNDLED = 'e'.repeat(64);
const NODE_EXTERNAL = 'f'.repeat(64);

const ok = (data, status = 200) => ({ ok: true, status, data, message: null });
const fail = (status, message = null) => ({
  ok: false,
  status,
  data: message ? { message } : null,
  message,
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const MARKS_FILE = path.join(mockUserData, 'swarm-unconfirmed-moves.json');

afterAll(() => {
  fs.rmSync(mockUserData, { recursive: true, force: true });
});

beforeEach(() => {
  jest.clearAllMocks();
  Object.values(mockApi).forEach((mock) => mock.mockReset());
  fs.rmSync(MARKS_FILE, { force: true });
  service._resetForTest();
  mockGetPath.mockImplementation(() => mockUserData);
  mockEntries.mockReturnValue([]);
  mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
  mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_BUNDLED }));
  mockApi.getStamps.mockResolvedValue(
    ok({
      stamps: [
        { batchID: BATCH_NEW, usable: true },
        { batchID: BATCH_OLD, usable: true },
      ],
    })
  );
  mockApi.createTag.mockResolvedValue(ok({ uid: 7 }, 201));
  mockApi.getTag.mockResolvedValue(ok({ uid: 7, split: 538, sent: 120, synced: 120 }));
});

describe('listPinnedUploads', () => {
  test('joins the pins, their stamp counts and the publish history', async () => {
    mockApi.getPins.mockResolvedValue(
      ok({ references: [REF_A.toUpperCase(), REF_B, REF_A, 'not-a-ref'] })
    );
    mockApi.getStampCoverage.mockImplementation(async (ref) =>
      ref === REF_A
        ? ok({
            chunks: 9,
            batches: [
              { batchID: BATCH_OLD, chunks: 9 },
              { batchID: BATCH_NEW, chunks: 0 },
            ],
            unstamped: 0,
          })
        : ok({ chunks: 538, batches: [], unstamped: 538 })
    );
    mockEntries.mockReturnValue([
      {
        reference: REF_B,
        name: 'site-old',
        status: 'completed',
        batchIdUsed: '0x' + BATCH_OLD,
        completedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        reference: REF_B,
        name: 'site',
        status: 'completed',
        batchIdUsed: BATCH_OLD.toUpperCase(),
        completedAt: '2026-12-01T00:00:00.000Z',
      },
      { reference: REF_A, name: 'failed try', status: 'failed', batchIdUsed: BATCH_NEW },
    ]);

    const result = await service.listPinnedUploads();
    expect(result.supported).toBe(true);
    expect(result.uploads).toEqual([
      {
        reference: REF_A,
        name: null,
        publishedWith: null,
        publishedAt: null,
        chunks: 9,
        unstamped: 0,
        // A batch that stamps none of it is left out.
        batches: [{ batchId: BATCH_OLD, chunks: 9 }],
        undelivered: [],
      },
      {
        reference: REF_B,
        name: 'site',
        publishedWith: BATCH_OLD,
        publishedAt: '2026-12-01T00:00:00.000Z',
        chunks: 538,
        unstamped: 538,
        batches: [],
        undelivered: [],
      },
    ]);
    expect(mockApi.getStampCoverage).toHaveBeenCalledTimes(2);
  });

  test('an upload whose count failed is listed without one', async () => {
    mockApi.getStampCoverage.mockImplementation(async (ref) =>
      ref === REF_A
        ? fail(500, 'stamps check failed: walk')
        : ok({ chunks: 1, batches: [], unstamped: 1 })
    );
    const { uploads } = await service.listPinnedUploads();
    expect(uploads[0]).toMatchObject({ reference: REF_A, chunks: null, unstamped: null });
    expect(uploads[1]).toMatchObject({ reference: REF_B, chunks: 1, unstamped: 1 });
  });

  test('a node without the stamp counts lists nothing', async () => {
    // Bee answers an unknown route with a bare 404.
    mockApi.getStampCoverage.mockResolvedValue(fail(404, 'Not Found'));
    await expect(service.listPinnedUploads()).resolves.toEqual({ supported: false, uploads: [] });
  });

  test('a failed pin list is an error', async () => {
    mockApi.getPins.mockResolvedValue({ ok: false, status: 0, notSent: true });
    await expect(service.listPinnedUploads()).rejects.toThrow('The Swarm node is not running.');
  });

  test('a failed pin list says what the read got, not what a purchase would mean (#1520)', async () => {
    mockApi.getPins.mockResolvedValueOnce(fail(504));
    await expect(service.listPinnedUploads()).rejects.toThrow(
      'The Swarm node did not give the list of your uploads (HTTP 504). Try again.'
    );
    mockApi.getPins.mockResolvedValueOnce(fail(501, 'not implemented'));
    await expect(service.listPinnedUploads()).rejects.toThrow(
      'The Swarm node did not give the list of your uploads (HTTP 501). Try again.'
    );
    mockApi.getPins.mockResolvedValueOnce(fail(500, 'Internal error.'));
    await expect(service.listPinnedUploads()).rejects.toThrow(
      'The Swarm node did not give the list of your uploads (HTTP 500). Try again.'
    );
    mockApi.getPins.mockResolvedValueOnce({ ok: false, status: 0, timedOut: true });
    await expect(service.listPinnedUploads()).rejects.toThrow(
      'The Swarm node did not answer in time.'
    );
    mockApi.getStamps.mockResolvedValueOnce(fail(503));
    await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW })).resolves.toEqual({
      ok: false,
      error: 'The Swarm node did not give its batches (HTTP 503). Try again.',
    });
  });

  test('an answer that is no pin list is an error, not "nothing pinned" (#1520)', async () => {
    for (const data of [{}, null, { references: 'x' }]) {
      mockApi.getPins.mockResolvedValueOnce(ok(data));
      await expect(service.listPinnedUploads()).rejects.toThrow(
        "The Swarm node's list of your uploads could not be read."
      );
    }
    expect(mockApi.getStampCoverage).not.toHaveBeenCalled();
  });

  test('a history that cannot be read leaves the uploads unnamed', async () => {
    mockEntries.mockImplementation(() => {
      throw new Error('database locked');
    });
    mockApi.getStampCoverage.mockResolvedValue(ok({ chunks: 1, batches: [], unstamped: 1 }));
    const { uploads } = await service.listPinnedUploads();
    expect(uploads.map((u) => u.name)).toEqual([null, null]);
  });
});

// Round 37: the move check's list goes to the setup service as it answers
// (list-observer.js).
test("the move check's list read is forwarded to the setup service", async () => {
  const observer = require('./list-observer');
  const seen = [];
  observer.setListObserver({ begin: () => 'token', record: (token, stamps) => seen.push([token, stamps]), recordBatch: () => {} });
  try {
    const stamps = [{ batchID: BATCH_NEW, usable: true }];
    mockApi.getStamps.mockResolvedValueOnce({ ok: true, status: 200, data: { stamps } });
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    expect(seen[0]).toEqual(['token', stamps]);
  } finally {
    observer.setListObserver(null);
  }
});

describe('startMove', () => {
  test.each([
    ['no batch', { references: [REF_A] }, 'Pick a batch to move them to.'],
    ['no uploads', { references: [], batchId: BATCH_NEW }, 'Nothing to move.'],
    [
      'a malformed reference',
      { references: [REF_A, 'xyz'], batchId: BATCH_NEW },
      'Nothing to move.',
    ],
    [
      'more uploads than one move takes (#1522)',
      {
        references: Array.from({ length: 1001 }, (_, i) => i.toString(16).padStart(64, '0')),
        batchId: BATCH_NEW,
      },
      'A move takes at most 1000 uploads.',
    ],
  ])('refuses %s', async (_label, request, error) => {
    await expect(service.startMove(request)).resolves.toEqual({ ok: false, error });
    expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
  });

  test('refuses a move from a list read before another move started (#1522)', async () => {
    mockApi.reuploadPinned.mockResolvedValue(ok({ code: 200, message: 'OK' }));
    // Read before any move: 0. Then move 1 runs (in another window, say).
    await expect(
      service.startMove({ references: [REF_A], batchId: BATCH_NEW, seenMove: 0 })
    ).resolves.toMatchObject({ ok: true });
    await flush();
    await expect(
      service.startMove({ references: [REF_B], batchId: BATCH_NEW, seenMove: 0 })
    ).resolves.toEqual({
      ok: false,
      stale: true,
      error: 'This list is out of date. Cancel to see which uploads still need moving.',
    });
    // Read while a move ran: -1 never matches.
    await expect(
      service.startMove({ references: [REF_B], batchId: BATCH_NEW, seenMove: -1 })
    ).resolves.toMatchObject({ ok: false, stale: true });
    // Read after move 1: it goes.
    await expect(
      service.startMove({ references: [REF_B], batchId: BATCH_NEW, seenMove: 1 })
    ).resolves.toMatchObject({ ok: true });
    await flush();
    expect(mockApi.reuploadPinned).toHaveBeenCalledTimes(2);
  });

  // Codex round 27: on its fresh read, by the picker's own rule.
  test('refuses a batch whose fullest bucket is full, of either kind, on its fresh read', async () => {
    for (const immutableFlag of [true, false]) {
      mockApi.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_NEW, usable: true, immutableFlag, utilization: 16, depth: 20, bucketDepth: 16 }] }));
      await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW })).resolves.toEqual({
        ok: false,
        error: 'That batch has no room left. Pick another one.',
        batchesChanged: true,
      });
    }
    expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
  });

  // Codex round 31: a batch whose countdown the node no longer confirms on
  // this fresh read (the ten-year placeholder, or a failed price read's -1)
  // takes no move.
  test("refuses a batch whose countdown the fresh read doesn't confirm", async () => {
    for (const unconfirmed of [{ amount: '0', batchTTL: 315_360_000 }, { amount: '100000000000', exists: true, batchTTL: -1 }]) {
      mockApi.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_NEW, usable: true, immutableFlag: true, utilization: 0, depth: 20, bucketDepth: 16, ...unconfirmed }] }));
      await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW })).resolves.toEqual({
        ok: false,
        error: "Your node can't confirm that batch's time remaining just now. Pick another one.",
        batchesChanged: true,
      });
    }
    expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
  });

  // Codex round 32: leaving an expiring batch, the target must outlast it on
  // this fresh read, both lifetimes known (the source extended since).
  test('refuses a target that no longer outlasts the batch the uploads leave', async () => {
    const target = { batchID: BATCH_NEW, usable: true, immutableFlag: true, utilization: 0, depth: 20, bucketDepth: 16, amount: '100000000000', exists: true, batchTTL: 10 * 86400 };
    const source = { batchID: 'e'.repeat(64), usable: true, immutableFlag: true, utilization: 0, depth: 20, bucketDepth: 16, amount: '100000000000', exists: true };
    mockApi.getStamps.mockResolvedValue(ok({ stamps: [target, { ...source, batchTTL: 30 * 86400 }] }));
    await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW, fromBatchId: source.batchID })).resolves.toEqual({
      ok: false,
      error: 'That batch no longer lasts longer than the one these uploads are on. Pick another one.',
      batchesChanged: true,
    });
    expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
    // Still shorter-lived: the move goes.
    mockApi.getStamps.mockResolvedValue(ok({ stamps: [target, { ...source, batchTTL: 3 * 86400 }] }));
    await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW, fromBatchId: source.batchID, seenMove: 0 })).resolves.toMatchObject({ ok: true });
  });

  test('refuses a batch that is not usable, or not the node’s', async () => {
    mockApi.getStamps.mockResolvedValue(ok({ stamps: [{ batchID: BATCH_NEW, usable: false }] }));
    await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW })).resolves.toEqual({
      ok: false,
      error: 'That batch is not usable. Pick another one.',
      batchesChanged: true,
    });
    await expect(
      service.startMove({ references: [REF_A], batchId: '3'.repeat(64) })
    ).resolves.toEqual({
      ok: false,
      error: 'That batch is not usable. Pick another one.',
      batchesChanged: true,
    });
  });

  test('refuses an upload that is no longer pinned', async () => {
    await expect(
      service.startMove({ references: [REF_A, REF_C], batchId: BATCH_NEW })
    ).resolves.toEqual({
      ok: false,
      error: 'Some of these uploads are no longer on this device.',
    });
  });

  test('refuses to move when the pin list cannot be read (#1520)', async () => {
    mockApi.getPins.mockResolvedValue(ok({}));
    await expect(service.startMove({ references: [REF_A], batchId: BATCH_NEW })).resolves.toEqual({
      ok: false,
      error: "The Swarm node's list of your uploads could not be read. Try again.",
    });
    expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
  });

  test('moves each upload in turn, with a tag that reports its progress', async () => {
    let finishFirst;
    mockApi.reuploadPinned
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(ok({ code: 200, message: 'OK' }));
    mockEntries.mockReturnValue([
      { reference: REF_A, name: 'site', status: 'completed', batchIdUsed: BATCH_OLD },
    ]);

    const started = await service.startMove({
      references: [REF_A, REF_B, REF_A],
      batchId: '0x' + BATCH_NEW.toUpperCase(),
    });
    expect(started.ok).toBe(true);
    expect(started.status).toMatchObject({
      batchId: BATCH_NEW,
      finishedAt: null,
      items: [
        { reference: REF_A, name: 'site', state: 'moving', error: null },
        { reference: REF_B, name: null, state: 'waiting', error: null },
      ],
    });
    await flush();
    // The tag counts the first upload's chunks while it moves.
    expect((await service.getMoveStatus()).progress).toEqual({ split: 538, sent: 120 });
    expect(mockApi.reuploadPinned).toHaveBeenCalledWith({
      reference: REF_A,
      batchId: BATCH_NEW,
      tagUid: 7,
    });
    await expect(service.startMove({ references: [REF_B], batchId: BATCH_NEW })).resolves.toEqual({
      ok: false,
      error: 'Another move is still running.',
    });

    finishFirst(ok({ code: 200, message: 'OK' }));
    await flush();
    const status = await service.getMoveStatus();
    expect(status.items.map((i) => i.state)).toEqual(['done', 'done']);
    expect(status.finishedAt).toEqual(expect.any(Number));
    expect(status.progress).toBeNull();
    expect(mockApi.reuploadPinned).toHaveBeenCalledTimes(2);
  });

  test('an upload that failed on its own does not stop the others', async () => {
    mockApi.reuploadPinned
      .mockResolvedValueOnce(fail(500, 're-upload failed: 3 of 9 chunks not pushed'))
      .mockResolvedValueOnce(ok({ code: 200, message: 'OK' }));
    await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
    await flush();
    const status = await service.getMoveStatus();
    expect(status.items).toEqual([
      {
        reference: REF_A,
        name: null,
        state: 'failed',
        error:
          '3 of its 9 chunks were not stored again (HTTP 500). Try again.',
      },
      { reference: REF_B, name: null, state: 'done', error: null },
    ]);
  });

  test('a full batch stops the move: the rest would fail the same way', async () => {
    mockApi.reuploadPinned.mockResolvedValue(fail(402, 'batch is full'));
    await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
    await flush();
    const status = await service.getMoveStatus();
    expect(status.items.map((i) => [i.state, i.error])).toEqual([
      ['failed', 'The batch is full, or its relay takes no more uploads.'],
      ['failed', 'The batch is full, or its relay takes no more uploads.'],
    ]);
    expect(mockApi.reuploadPinned).toHaveBeenCalledTimes(1);
    // A finished move leaves room for the next.
    mockApi.reuploadPinned.mockResolvedValue(ok({ code: 200, message: 'OK' }));
    await expect(
      service.startMove({ references: [REF_B], batchId: BATCH_NEW })
    ).resolves.toMatchObject({
      ok: true,
    });
  });

  test('an issuer failure (502) stops the move too', async () => {
    mockApi.reuploadPinned.mockResolvedValue(fail(502, 'issuer failed'));
    await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
    await flush();
    const status = await service.getMoveStatus();
    expect(status.items.map((i) => [i.state, i.error])).toEqual([
      ['failed', 'The Swarm node could not stamp with this batch. Try again in a few minutes.'],
      ['failed', 'The Swarm node could not stamp with this batch. Try again in a few minutes.'],
    ]);
    expect(mockApi.reuploadPinned).toHaveBeenCalledTimes(1);
  });

  test('moves without a tag when none can be made', async () => {
    mockApi.createTag.mockResolvedValue(fail(500));
    mockApi.reuploadPinned.mockResolvedValue(ok({ code: 200, message: 'OK' }));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    expect(mockApi.reuploadPinned).toHaveBeenCalledWith({
      reference: REF_A,
      batchId: BATCH_NEW,
      tagUid: null,
    });
  });
});

// Ant counts a chunk a failed or partial PUT stamped on the new batch, though
// it may never have reached Swarm: only a successful PUT proves delivery.
describe('moves that were not confirmed', () => {
  const coverage = () =>
    mockApi.getStampCoverage.mockResolvedValue(
      ok({
        chunks: 9,
        batches: [
          { batchID: BATCH_OLD, chunks: 9 },
          { batchID: BATCH_NEW, chunks: 9 },
        ],
        unstamped: 0,
      })
    );
  const undelivered = async () =>
    Object.fromEntries(
      (await service.listPinnedUploads()).uploads.map((u) => [u.reference, u.undelivered])
    );

  test('a partial move marks the batch undelivered until a move to it succeeds', async () => {
    coverage();
    mockApi.reuploadPinned
      .mockResolvedValueOnce(fail(500, 're-upload failed: 2 of 9 chunks not pushed'))
      .mockResolvedValueOnce(ok({ code: 200, message: 'OK' }));
    await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
    await flush();
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });

    // A move of it elsewhere that fails keeps both marks.
    mockApi.reuploadPinned.mockResolvedValueOnce({ ok: false, status: 0, timedOut: true });
    await service.startMove({ references: [REF_A], batchId: BATCH_OLD });
    await flush();
    expect((await undelivered())[REF_A].sort()).toEqual([BATCH_OLD, BATCH_NEW].sort());

    // The marks survive a restart.
    service._resetForTest();
    expect((await undelivered())[REF_A].sort()).toEqual([BATCH_OLD, BATCH_NEW].sort());

    // A successful move to a batch clears that batch's mark only.
    mockApi.reuploadPinned.mockResolvedValueOnce(ok({ code: 200, message: 'OK' }));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_OLD], [REF_B]: [] });
  });

  test('an upload is marked before its PUT, so a move cut off keeps the mark', async () => {
    coverage();
    mockApi.reuploadPinned.mockImplementation(() => new Promise(() => {}));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    // The app quits here.
    service._resetForTest();
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('uploads stopped before their turn are not marked', async () => {
    coverage();
    mockApi.reuploadPinned.mockResolvedValue(fail(402, 'batch is full'));
    await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
    await flush();
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('the mark of an upload no longer pinned is dropped', async () => {
    coverage();
    mockApi.reuploadPinned.mockResolvedValue(fail(500));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
  });

  test('a pin list the node did not send whole prunes nothing (#1520)', async () => {
    coverage();
    mockApi.reuploadPinned.mockResolvedValue(fail(500));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    // No list at all: the listing fails, and the mark stays.
    mockApi.getPins.mockResolvedValueOnce(ok({}));
    await expect(service.listPinnedUploads()).rejects.toThrow('could not be read');
    // A list with an entry it can't read: the others show, the mark stays.
    mockApi.getPins.mockResolvedValueOnce(ok({ references: [REF_B, 'not-a-ref'] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test("a list read while a move ran doesn't prune that move's marks", async () => {
    coverage();
    // The old list reads the pins before REF_A is pinned, and its answer
    // comes only after a move of REF_A has failed part way.
    let answerPins;
    mockApi.getPins.mockImplementationOnce(() => new Promise((resolve) => (answerPins = resolve)));
    const oldList = service.listPinnedUploads();
    await flush();
    mockApi.reuploadPinned.mockResolvedValueOnce(
      fail(500, 're-upload failed: 1 of 9 chunks not pushed')
    );
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    answerPins(ok({ references: [REF_B] }));
    await oldList;
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test("a list read from start to answer inside one move doesn't prune its marks", async () => {
    coverage();
    // The move of REF_A has marked it and its PUT is still out when the list
    // is asked for and when it answers: no move started in between, so only
    // the move still running keeps the list from pruning REF_A's mark.
    mockApi.reuploadPinned.mockImplementation(() => new Promise(() => {}));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    mockApi.getPins.mockResolvedValueOnce(ok({ references: [REF_B] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('an unreadable record is kept aside, not written over, each under its own name', async () => {
    coverage();
    const asides = () =>
      fs
        .readdirSync(mockUserData)
        .filter((name) => name.startsWith('swarm-unconfirmed-moves.json.corrupt-'));
    fs.writeFileSync(MARKS_FILE, '{not json');
    service._resetForTest();
    expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
    expect(asides()).toHaveLength(1);
    const first = asides()[0];
    expect(fs.readFileSync(path.join(mockUserData, first), 'utf-8')).toBe('{not json');

    // A second unreadable record doesn't replace the first copy.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Number(first.split('-').pop()) + 1);
    fs.writeFileSync(MARKS_FILE, '{also not json');
    service._resetForTest();
    await undelivered();
    now.mockRestore();
    const kept = asides().map((name) => fs.readFileSync(path.join(mockUserData, name), 'utf-8'));
    expect(kept.sort()).toEqual(['{also not json', '{not json']);
    for (const name of asides()) fs.rmSync(path.join(mockUserData, name));
  });

  describe('a record that cannot be saved or read (#1521)', () => {
    const fileError = (code) => Object.assign(new Error(code), { code });
    afterEach(() => jest.restoreAllMocks());

    test('a move whose mark cannot be saved sends no PUT, and says why', async () => {
      coverage();
      jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
        throw fileError('ENOSPC');
      });
      await service.startMove({ references: [REF_A, REF_B], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      const status = await service.getMoveStatus();
      expect(status.items.map((item) => item.state)).toEqual(['failed', 'failed']);
      expect(status.items[0].error).toContain("couldn't save a record of this move");
      // Nothing counts as marked that the file doesn't hold.
      expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });

      // The retry saves its mark before its PUT, though the failed one was
      // once in memory: the record as the PUT went out.
      let atPut = null;
      mockApi.reuploadPinned.mockImplementation(async ({ reference }) => {
        try {
          atPut = JSON.parse(fs.readFileSync(MARKS_FILE, 'utf-8')).uploads[reference];
        } catch (err) {
          atPut = err;
        }
        return fail(500, 're-upload failed: 1 of 9 chunks not pushed');
      });
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).toHaveBeenCalledTimes(1);
      expect(atPut).toEqual([{ batchId: BATCH_NEW, nodes: [NODE_BUNDLED] }]);
      service._resetForTest();
      expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    });

    test('a retry saves its mark again, though it is kept, before its PUT', async () => {
      coverage();
      mockApi.reuploadPinned.mockResolvedValue(fail(500));
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      // The file goes while the mark is kept, and can't be written again.
      fs.rmSync(MARKS_FILE);
      jest.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
        throw fileError('ENOSPC');
      });
      mockApi.reuploadPinned.mockClear();
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      expect((await service.getMoveStatus()).items[0].error).toContain(
        "couldn't save a record of this move"
      );
    });

    test('a profile folder that cannot be found is no record, and no save', async () => {
      coverage();
      mockApi.reuploadPinned.mockResolvedValue(fail(500));
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      service._resetForTest();
      const lost = () => {
        throw fileError('ENOTDIR');
      };

      // Not found when the record is read: the list fails, a move sends
      // no PUT.
      mockGetPath.mockImplementation(lost);
      await expect(service.listPinnedUploads()).rejects.toThrow(
        "Freedom couldn't read its record of moves that didn't finish."
      );
      mockApi.reuploadPinned.mockClear();
      await service.startMove({ references: [REF_B], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      // It says the record couldn't be read, not that the disk is full.
      const unread = (await service.getMoveStatus()).items[0].error;
      expect(unread).toContain("couldn't read its record of moves that didn't finish");
      expect(unread).not.toContain('free space');

      // Found for the read, not for the save: no PUT, and the file keeps
      // only what it had.
      mockGetPath.mockReset();
      mockGetPath.mockImplementationOnce(() => mockUserData).mockImplementation(lost);
      await service.startMove({ references: [REF_B], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      const noFolder = (await service.getMoveStatus()).items[0].error;
      expect(noFolder).toContain("couldn't find the profile folder");
      expect(noFolder).not.toContain('free space');
      expect(Object.keys(JSON.parse(fs.readFileSync(MARKS_FILE, 'utf-8')).uploads)).toEqual([
        REF_A,
      ]);

      mockGetPath.mockImplementation(() => mockUserData);
      expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    });

    test('an unreadable record that cannot be set aside is kept, not written over', async () => {
      coverage();
      fs.writeFileSync(MARKS_FILE, '{not json');
      service._resetForTest();
      const rename = fs.renameSync;
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to, ...rest) => {
        if (String(to).includes('.corrupt-')) throw fileError('EACCES');
        return rename(from, to, ...rest);
      });
      await expect(service.listPinnedUploads()).rejects.toThrow(
        "Freedom couldn't read its record of moves that didn't finish."
      );
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      expect(fs.readFileSync(MARKS_FILE, 'utf-8')).toBe('{not json');

      // Once it can be, it is, and the record starts empty.
      spy.mockRestore();
      expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
      const asides = fs
        .readdirSync(mockUserData)
        .filter((name) => name.startsWith('swarm-unconfirmed-moves.json.corrupt-'));
      expect(asides).toHaveLength(1);
      for (const name of asides) fs.rmSync(path.join(mockUserData, name));
    });

    test('a record that cannot be read fails the list, and is read again next time', async () => {
      coverage();
      mockApi.reuploadPinned.mockResolvedValue(fail(500));
      await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
      await flush();
      service._resetForTest();

      const read = fs.readFileSync;
      const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
        if (file === MARKS_FILE) throw fileError('EIO');
        return read(file, ...rest);
      });
      await expect(service.listPinnedUploads()).rejects.toThrow(
        "Freedom couldn't read its record of moves that didn't finish."
      );
      // A move can't record its mark either, so it starts no PUT, and the
      // file keeps the mark it couldn't read.
      mockApi.reuploadPinned.mockClear();
      await service.startMove({ references: [REF_B], batchId: BATCH_NEW });
      await flush();
      expect(mockApi.reuploadPinned).not.toHaveBeenCalled();
      const error = (await service.getMoveStatus()).items[0].error;
      expect(error).toContain("couldn't read its record of moves that didn't finish");
      expect(error).not.toContain('free space');

      spy.mockRestore();
      expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    });
  });

  test('a temp file a killed save left behind is removed on the next start', async () => {
    coverage();
    const leftover = `${MARKS_FILE}.4242.tmp`;
    const unrelated = path.join(mockUserData, 'other.json.4242.tmp');
    fs.writeFileSync(leftover, '{"version":2,"uploads":{}}');
    fs.writeFileSync(unrelated, 'x');
    service._resetForTest();
    await undelivered();
    expect(fs.existsSync(leftover)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
    fs.rmSync(unrelated);
  });

  test('a mark from the version 1 record (no node) still shows, and no node prunes it', async () => {
    coverage();
    fs.writeFileSync(MARKS_FILE, JSON.stringify({ version: 1, uploads: { [REF_A]: [BATCH_NEW] } }));
    service._resetForTest();
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });
});

// The record is per profile, but the profile can point at another node and
// back: only the node a mark was stamped on speaks for it.
describe('marks across Swarm nodes', () => {
  const coverage = () =>
    mockApi.getStampCoverage.mockResolvedValue(
      ok({ chunks: 9, batches: [{ batchID: BATCH_NEW, chunks: 9 }], unstamped: 0 })
    );
  const undelivered = async () =>
    Object.fromEntries(
      (await service.listPinnedUploads()).uploads.map((u) => [u.reference, u.undelivered])
    );
  const partialMove = async () => {
    mockApi.reuploadPinned.mockResolvedValueOnce(fail(500, '2 of 9 chunks not pushed'));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
  };

  test("another node that doesn't pin the upload leaves its mark alone", async () => {
    coverage();
    await partialMove();
    // The profile now uses an external node, which pins other uploads.
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: `0x${NODE_EXTERNAL.toUpperCase()}` }));
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_C] }));
    expect(await undelivered()).toEqual({ [REF_C]: [] });
    service._resetForTest();
    // Back on the bundled node, the partial move still reads undelivered.
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_BUNDLED }));
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test("another node pinning the same upload doesn't show the mark", async () => {
    coverage();
    await partialMove();
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_EXTERNAL }));
    expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
  });

  test('a successful move on another node keeps the mark', async () => {
    coverage();
    await partialMove();
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_EXTERNAL }));
    mockApi.reuploadPinned.mockResolvedValueOnce(ok({ code: 200, message: 'OK' }));
    await service.startMove({ references: [REF_A], batchId: BATCH_NEW });
    await flush();
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_BUNDLED }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('the same node unpinning the upload drops its mark', async () => {
    coverage();
    await partialMove();
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
  });

  test('when the node cannot be told, its marks still show', async () => {
    coverage();
    await partialMove();
    // /addresses times out while /pins still lists the upload: the move's
    // retry offer must not disappear.
    mockApi.getAddresses.mockResolvedValue({ ok: false, status: 0, timedOut: true });
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    mockApi.getAddresses.mockRejectedValue(new Error('boom'));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    // A known other node doesn't show it; an unread one may be this node,
    // so it does.
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_EXTERNAL }));
    expect(await undelivered()).toEqual({ [REF_A]: [], [REF_B]: [] });
    mockApi.getAddresses.mockResolvedValue({ ok: false, status: 0, timedOut: true });
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('when the node cannot be told, nothing is pruned', async () => {
    coverage();
    await partialMove();
    mockApi.getAddresses.mockResolvedValue({ ok: false, status: 0, timedOut: true });
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    expect(await undelivered()).toEqual({ [REF_B]: [] });
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_BUNDLED }));
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });

  test('a mark made while the node could not be told shows on every node', async () => {
    coverage();
    mockApi.getAddresses.mockRejectedValue(new Error('boom'));
    await partialMove();
    // Still unread: a list without the upload doesn't drop it.
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    await undelivered();
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    mockApi.getAddresses.mockResolvedValue(ok({ overlay: NODE_EXTERNAL }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_B] }));
    await undelivered();
    mockApi.getPins.mockResolvedValue(ok({ references: [REF_A, REF_B] }));
    expect(await undelivered()).toEqual({ [REF_A]: [BATCH_NEW], [REF_B]: [] });
  });
});

describe('describeMoveError', () => {
  test.each([
    [{ ok: false, status: 0, notSent: true }, 'The Swarm node is not running.'],
    [{ ok: false, status: 0, unreachable: true }, 'Cannot reach the Swarm node.'],
    [
      { ok: false, status: 0, timedOut: true },
      'It took more than an hour. Move it again to finish; what was done is kept.',
    ],
    [fail(504), 'It took more than an hour. Move it again to finish; what was done is kept.'],
    // Never the relay's or node's own words (round 20, #1571).
    [fail(400, 'batch not allowed'), "The batch's relay or the Swarm node refused it (HTTP 400)."],
    [fail(422), 'The Swarm node cannot stamp with this batch.'],
    [fail(503), 'The Swarm node cannot stamp yet. Try again in a few minutes.'],
    [fail(502), 'The Swarm node could not stamp with this batch. Try again in a few minutes.'],
    [fail(500), 'Some of it was not stored again (HTTP 500). Try again.'],
    // A partial re-upload's counts, as numbers; never other words of it.
    [fail(500, 're-upload failed: 3 of 9 chunks not pushed; pay 0x9999'), '3 of its 9 chunks were not stored again (HTTP 500). Try again.'],
  ])('%j', (res, text) => {
    expect(service.describeMoveError(res)).toBe(text);
  });
});

describe('IPC', () => {
  test('the three channels answer from the service', async () => {
    service.registerRestampIpc();
    mockApi.getStampCoverage.mockResolvedValue(ok({ chunks: 1, batches: [], unstamped: 1 }));
    await expect(ipcHandlers['swarm:get-pinned-uploads']()).resolves.toMatchObject({
      success: true,
      supported: true,
    });
    await expect(ipcHandlers['swarm:get-move-status']()).resolves.toEqual({
      success: true,
      status: null,
    });
    await expect(ipcHandlers['swarm:move-uploads']({}, null)).resolves.toEqual({
      ok: false,
      error: 'Pick a batch to move them to.',
    });
  });

  test("a move over IPC that doesn't say which move its list was read after is out of date (#1522)", async () => {
    service.registerRestampIpc();
    await expect(
      ipcHandlers['swarm:move-uploads']({}, { references: [REF_A], batchId: BATCH_NEW })
    ).resolves.toMatchObject({ ok: false, stale: true });
    await expect(
      ipcHandlers['swarm:move-uploads'](
        {},
        { references: [REF_A], batchId: BATCH_NEW, seenMove: 0 }
      )
    ).resolves.toMatchObject({ ok: true });
  });
});

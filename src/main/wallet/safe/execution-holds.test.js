// Which pending SafeTx waits for "Try again" (execution-holds.js): main's
// durable mark, the intent journal, and an answer main couldn't get counted
// as a retry needed.

const { createExecutionHolds } = require('./execution-holds');

const HASH_A = `0x${'aa'.repeat(32)}`;
const HASH_B = `0x${'bb'.repeat(32)}`;

function setup() {
  const disk = { file: null, loadFails: false, saveFails: false, journal: new Set(), journalFails: false, saves: 0 };
  const make = () =>
    createExecutionHolds({
      store: {
        load: () => {
          if (disk.loadFails) throw new Error('EIO');
          return disk.file === null ? null : JSON.parse(disk.file);
        },
        save: (value) => {
          if (disk.saveFails) throw new Error('ENOSPC');
          disk.saves += 1;
          disk.file = JSON.stringify(value);
        },
      },
      heldExecution: async (chainId, safeTxHash) => {
        if (disk.journalFails) throw new Error('not ready');
        return disk.journal.has(`${chainId}:${safeTxHash.toLowerCase()}`) ? { intentId: 'i' } : null;
      },
      log: { warn: () => {} },
    });
  return { disk, make };
}

test('nothing marked, nothing held: no retry needed', async () => {
  const { make } = setup();
  expect(await make().needsRetry(7, HASH_A, 100)).toBeNull();
});

test('a mark is kept on disk, read back by a later run, and cleared by its own SafeTx only', async () => {
  const { disk, make } = setup();
  const holds = make();
  holds.mark(7, HASH_A.toUpperCase().replace('0X', '0x'), { code: 'needs-funds', message: 'x'.repeat(400) });
  const later = make();
  expect(await later.needsRetry(7, HASH_A, 100)).toEqual({ code: 'needs-funds', message: 'x'.repeat(300) });
  later.clear(7, HASH_B);
  expect(await later.needsRetry(7, HASH_A, 100)).not.toBeNull();
  later.clear(7, HASH_A);
  expect(await make().needsRetry(7, HASH_A, 100)).toBeNull();
  expect(JSON.parse(disk.file)).toEqual({});
});

test("another SafeTx's mark is stale: it goes when read, and asks nothing", async () => {
  const { disk, make } = setup();
  make().mark(7, HASH_A, { code: 'failed', message: null });
  expect(await make().needsRetry(7, HASH_B, 100)).toBeNull();
  expect(JSON.parse(disk.file)).toEqual({});
});

test('an unlock declined is shown as an attempt that did not run, not as a locked vault', async () => {
  const { make } = setup();
  make().mark(7, HASH_A, { code: 'locked', message: null });
  expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
});

test('an execution held in the journal needs a retry, with no mark', async () => {
  const { disk, make } = setup();
  disk.journal.add(`100:${HASH_A}`);
  expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
  expect(await make().needsRetry(7, HASH_A, 10)).toBeNull();
});

test("a file main can't read, or a journal that can't answer, is a retry needed", async () => {
  const { disk, make } = setup();
  disk.loadFails = true;
  expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
  disk.loadFails = false;
  disk.journalFails = true;
  expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
});

test("a mark main couldn't save still holds for this run", async () => {
  const { disk, make } = setup();
  const holds = make();
  disk.saveFails = true;
  holds.mark(7, HASH_A, { code: 'fee', message: null });
  expect(await holds.needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
});

test("a removed Safe's mark goes, so an account that reuses its index inherits nothing", async () => {
  const { make } = setup();
  const holds = make();
  holds.mark(7, HASH_A, { code: 'failed', message: null });
  holds.mark(8, HASH_B, { code: 'failed', message: null });
  holds.forget(7);
  const later = make();
  expect(await later.needsRetry(7, HASH_A, 100)).toBeNull();
  expect(await later.needsRetry(8, HASH_B, 100)).not.toBeNull();
});

test('a file with anything but marks keeps only the marks', async () => {
  const { disk, make } = setup();
  disk.file = JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'weird' }, x: { safeTxHash: HASH_A, code: 'failed' }, 9: { safeTxHash: HASH_B, code: 'fee' } });
  const holds = make();
  expect(await holds.needsRetry(7, HASH_A, 100)).toBeNull();
  expect(await holds.needsRetry(9, HASH_B, 100)).toEqual({ code: 'fee', message: null });
});

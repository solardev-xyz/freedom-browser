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

// Codex round 5 on #1563: kept per SafeTx. Another's mark asks nothing for
// this one and isn't touched by its read; it goes once this one's attempt
// is kept, the Safe's pending SafeTx then.
test("another SafeTx's mark asks nothing, is left by a read, and goes once this one's attempt is kept", async () => {
  const { disk, make } = setup();
  make().mark(7, HASH_A, { code: 'failed', message: null });
  const holds = make();
  expect(await holds.needsRetry(7, HASH_B, 100)).toBeNull();
  expect(Object.keys(JSON.parse(disk.file))).toEqual([`7:${HASH_A}`]);
  // A late answer on A after B is marked writes A beside B, never over it.
  holds.mark(7, HASH_B, { code: 'fee', message: null });
  holds.mark(7, HASH_A, { code: 'failed', message: null });
  expect(await make().needsRetry(7, HASH_B, 100)).toEqual({ code: 'fee', message: null });
  expect(holds.attempt(7, HASH_B)).toBe(true);
  expect(Object.keys(JSON.parse(disk.file))).toEqual([`7:${HASH_B}`]);
});

test("an earlier version's mark, kept by its Safe's index, still counts", async () => {
  const { disk, make } = setup();
  disk.file = JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'fee', message: null } });
  expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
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

// Codex round 4 on #1563: the automatic attempt is kept before it starts,
// an unreadable file is never written over, and a profile moved since keeps
// its marks.
describe('kept before the attempt, and never over an unreadable file', () => {
  test('an attempt is kept before it starts: a restart, or a refusal whose save failed, still says "Try again"', async () => {
    const { disk, make } = setup();
    const holds = make();
    expect(holds.attempt(7, HASH_A)).toBe(true);
    disk.saveFails = true;
    expect(holds.mark(7, HASH_A, { code: 'fee', message: null })).toBe(false);
    // Restarted: the refusal wasn't saved, the attempt was.
    disk.saveFails = false;
    expect(await make().needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
  });

  test("an attempt that can't be saved says so: the board starts nothing", () => {
    const { disk, make } = setup();
    disk.saveFails = true;
    expect(make().attempt(7, HASH_A)).toBe(false);
  });

  test('an unreadable file is never written over; once readable, its marks are all there', async () => {
    const { disk, make } = setup();
    make().mark(7, HASH_A, { code: 'fee', message: null });
    const before = disk.file;
    disk.loadFails = true;
    const holds = make();
    expect(await holds.needsRetry(8, HASH_B, 100)).toEqual({ code: 'failed', message: null });
    expect(holds.attempt(8, HASH_B)).toBe(false);
    expect(holds.mark(8, HASH_B, { code: 'failed', message: null })).toBe(false);
    holds.clear(7, HASH_A);
    holds.forget(7);
    expect(holds.marked(8, HASH_B)).toBe(true);
    expect(disk.file).toBe(before);
    disk.loadFails = false;
    expect(await holds.needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
    expect(await holds.needsRetry(8, HASH_B, 100)).toBeNull();
  });

  test("the mark is read again after the journal's answer: another board's mark meanwhile counts", async () => {
    const { make } = setup();
    let answer;
    const holds = createExecutionHolds({
      store: { load: () => null, save: () => {} },
      heldExecution: () => new Promise((resolve) => {
        answer = resolve;
      }),
      log: { warn: () => {} },
    });
    const asked = holds.needsRetry(7, HASH_A, 100);
    await Promise.resolve();
    holds.mark(7, HASH_A, { code: 'fee', message: null });
    answer(null);
    expect(await asked).toEqual({ code: 'fee', message: null });
    expect(make).toBeDefined();
  });
});

describe('a profile moved since keeps its marks', () => {
  const { fileStore } = require('./execution-holds');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  function roots() {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-holds-'));
    fs.mkdirSync(path.join(userData, 'freedom'));
    const primary = path.join(userData, 'freedom', 'safe-execution-holds.json');
    const legacy = path.join(userData, 'safe-execution-holds.json');
    // As lib/atomic-file.js: the text, replaced whole.
    const write = (target, text) => {
      fs.writeFileSync(target, text);
      return { durable: true };
    };
    return { userData, primary, legacy, write };
  }

  test('a mark left at the old root by a deferred move is read, moved into freedom/, and removed there', async () => {
    const { userData, primary, legacy, write } = roots();
    try {
      // Declined in the root layout, before the move could finish.
      fs.writeFileSync(legacy, JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'locked', message: null } }));
      const holds = createExecutionHolds({
        store: fileStore({ primary: () => primary, legacy: () => legacy, writeFileAtomicSync: write, log: { warn: () => {} } }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(await holds.needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });
      expect(JSON.parse(fs.readFileSync(primary, 'utf-8'))[7].safeTxHash).toBe(HASH_A);
      expect(fs.existsSync(legacy)).toBe(false);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  test("an old root's file that can't be read is unreadable; one that can't be moved stays, and still counts", async () => {
    const { userData, primary, legacy } = roots();
    try {
      fs.writeFileSync(legacy, '{ not json');
      const unreadable = createExecutionHolds({
        store: fileStore({ primary: () => primary, legacy: () => legacy, writeFileAtomicSync: () => ({ durable: true }), log: { warn: () => {} } }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(await unreadable.needsRetry(7, HASH_A, 100)).toEqual({ code: 'failed', message: null });

      fs.writeFileSync(legacy, JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'fee', message: null } }));
      const stuck = createExecutionHolds({
        store: fileStore({
          primary: () => primary,
          legacy: () => legacy,
          writeFileAtomicSync: () => {
            throw new Error('EIO');
          },
          log: { warn: () => {} },
        }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(await stuck.needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
      expect(fs.existsSync(legacy)).toBe(true);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  test('in the root layout the two are one file: nothing moves', async () => {
    const { userData, legacy, write } = roots();
    try {
      fs.writeFileSync(legacy, JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'fee', message: null } }));
      const holds = createExecutionHolds({
        store: fileStore({ primary: () => legacy, legacy: () => legacy, writeFileAtomicSync: write, log: { warn: () => {} } }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(await holds.needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
      expect(fs.existsSync(legacy)).toBe(true);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});

describe('a save not flushed is no save', () => {
  const { fileStore } = require('./execution-holds');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  test('an attempt whose write answers durable: false is not kept: the board starts nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-holds-flush-'));
    try {
      const target = path.join(dir, 'safe-execution-holds.json');
      const holds = createExecutionHolds({
        store: fileStore({
          primary: () => target,
          legacy: () => target,
          writeFileAtomicSync: (file, text) => {
            fs.writeFileSync(file, text);
            return { durable: false };
          },
          log: { warn: () => {} },
        }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(holds.attempt(7, HASH_A)).toBe(false);
      expect(holds.mark(7, HASH_A, { code: 'fee', message: null })).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a move whose new write isn't flushed keeps the old root's copy", async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-holds-move-'));
    try {
      fs.mkdirSync(path.join(userData, 'freedom'));
      const primary = path.join(userData, 'freedom', 'safe-execution-holds.json');
      const legacy = path.join(userData, 'safe-execution-holds.json');
      fs.writeFileSync(legacy, JSON.stringify({ 7: { safeTxHash: HASH_A, code: 'fee', message: null } }));
      const holds = createExecutionHolds({
        store: fileStore({
          primary: () => primary,
          legacy: () => legacy,
          writeFileAtomicSync: (file, text) => {
            fs.writeFileSync(file, text);
            return { durable: false };
          },
          log: { warn: () => {} },
        }),
        heldExecution: async () => null,
        log: { warn: () => {} },
      });
      expect(await holds.needsRetry(7, HASH_A, 100)).toEqual({ code: 'fee', message: null });
      expect(fs.existsSync(legacy)).toBe(true);
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});

// Codex round 6 on #1563: no mark is dropped to make room. The earliest
// refusal survives a 257th Safe's, and a reload with an empty journal.
test("the earliest refusal survives many other Safes' marks and a reload", async () => {
  const { make } = setup();
  const holds = make();
  holds.mark(0, HASH_A, { code: 'fee', message: null });
  for (let index = 1; index <= 256; index += 1) holds.mark(index, HASH_B, { code: 'failed', message: null });
  expect(holds.attempt(300, HASH_B)).toBe(true);
  expect(await make().needsRetry(0, HASH_A, 100)).toEqual({ code: 'fee', message: null });
});

// Codex round 7 on #1563: at 1,024 marks a new automatic attempt is
// declined, and nothing is evicted; a refusal is still written.
test('at 1,024 marks a new attempt is declined, no mark evicted, and a refusal still kept', async () => {
  const { disk, make } = setup();
  const holds = make();
  for (let index = 0; index < 1024; index += 1) holds.mark(index, HASH_A, { code: 'fee', message: null });
  expect(holds.attempt(5000, HASH_B)).toBe(false);
  expect(Object.keys(JSON.parse(disk.file))).toHaveLength(1024);
  // An attempt of a SafeTx already marked still goes (its Safe's others go).
  expect(holds.attempt(7, HASH_A)).toBe(true);
  expect(holds.mark(6000, HASH_B, { code: 'failed', message: null })).toBe(true);
  const reloaded = make();
  expect(await reloaded.needsRetry(0, HASH_A, 100)).toEqual({ code: 'fee', message: null });
  expect(await reloaded.needsRetry(6000, HASH_B, 100)).toEqual({ code: 'failed', message: null });
});

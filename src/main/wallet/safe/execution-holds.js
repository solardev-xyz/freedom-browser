'use strict';

/**
 * Which pending SafeTx waits for the user's "Try again" before its
 * execution runs again (Codex rounds 2 and 3 on #1563; approvals/safe-boards.js).
 *
 * A board executes a SafeTx at its threshold on its own only on the
 * proposal's approval, once. After an attempt that didn't land, the next
 * execution is the user's own decision, whichever board shows the SafeTx
 * next and however long after: a page's board or the wallet's, this run of
 * main or a later one. Two durable sources say so:
 *
 * - **The journal.** An execution whose signed bytes were committed
 *   (transaction-service.js, under core-sends.js's `execIntentKey`) and
 *   whose intent is still held: its bytes went to a broadcaster and failed,
 *   or may have gone. Sending them again is a resend, never automatic.
 * - **A mark** main keeps in `safe-execution-holds.json`, at the profile's
 *   Freedom root (design 0013's set B, lib/atomic-file.js), written before
 *   the automatic execution starts (`attempt`) and kept through every retry
 *   until the SafeTx executes, is discarded or is superseded: what stopped
 *   the last attempt (it failed, its fee or its unlock was declined) or
 *   just that it started. A Safe has one pending
 *   SafeTx at a time: kept per SafeTx, a late answer on one never writes
 *   over another's, and the others go once an attempt finds its own
 *   pending. A profile moved since keeps it (`fileStore`).
 *
 * `needsRetry` answers the board's error to show, or null. A file that
 * can't be read, or a journal that can't answer, counts as a retry needed:
 * an execution never runs on an answer main couldn't get, and an unreadable
 * file is never written over. An automatic execution whose mark couldn't be
 * saved doesn't start. `clear` follows an execution that landed, a discard
 * and a superseded SafeTx (a "Try again" keeps the mark until then);
 * `forget` follows the Safe's removal, so an account that later reuses its
 * index inherits nothing.
 */

const FILE = 'safe-execution-holds.json';
// The board's error codes (safe-boards.js), and `attempted`: the automatic
// execution was started, and hasn't landed (yet). The most of a message kept.
const CODES = new Set(['needs-funds', 'fee', 'locked', 'failed', 'attempted']);
const MAX_MESSAGE = 300;
// What a held execution with no mark of its own shows.
const HELD = Object.freeze({ code: 'failed', message: null });

/** What a board shows for a mark: an earlier board's unlock, or an attempt cut short, just didn't run. */
const shownOf = (mark) => (mark.code === 'locked' || mark.code === 'attempted' ? HELD : { code: mark.code, message: mark.message });

/**
 * @param {object} deps
 * @param {{ load: () => object|null, save: (holds: object) => void }} deps.store
 *   the marks, by Safe index: `load` throws when the file can't be read, and
 *   answers null when there is none.
 * @param {(chainId: number, safeTxHash: string) => Promise<object|null>} deps.heldExecution
 *   the journal's held intent for the SafeTx's execution, or null.
 * @param {Console} [deps.log]
 */
function createExecutionHolds({ store, heldExecution, log = console }) {
  // The marks as main last read or wrote them, by `${safeIndex}:${hash}`
  // (Codex round 5 on #1563: one per SafeTx, so a late answer on one never
  // writes over another's); null until read. A file that can't be read is
  // never cached as empty, and never written over: each read tries it
  // again, and until one succeeds every SafeTx needs "Try again" and
  // nothing is saved.
  let marks = null;
  const keyOf = (safeIndex, safeTxHash) => `${safeIndex}:${String(safeTxHash).toLowerCase()}`;
  // Past this many marks a new automatic attempt isn't started (the user's
  // "Try again" still is); no mark is ever dropped to make room (Codex round
  // 6 on #1563): each is a refusal some board must still honour.
  const MAX_MARKS = 1024;

  function read() {
    if (marks !== null) return marks;
    let raw;
    try {
      raw = store.load();
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't read ${FILE}; every Safe execution waits for "Try again": ${err?.message}`);
      return null;
    }
    const loaded = {};
    for (const [key, value] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (typeof value?.safeTxHash !== 'string' || !CODES.has(value.code)) continue;
      // `${index}:${hash}`, or an earlier version's bare index.
      const index = /^(0|[1-9][0-9]*)(?::0x[0-9a-fA-F]{64})?$/.exec(key)?.[1];
      if (index === undefined) continue;
      loaded[keyOf(index, value.safeTxHash)] = {
        safeTxHash: value.safeTxHash.toLowerCase(),
        code: value.code,
        message: typeof value.message === 'string' ? value.message.slice(0, MAX_MESSAGE) : null,
      };
    }
    marks = loaded;
    return marks;
  }

  /** Saved: whether the file now holds the marks, flushed (a save not flushed is no save). */
  function write() {
    try {
      store.save(marks);
      return true;
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't save ${FILE}, kept for this run: ${err?.message}`);
      return false;
    }
  }

  const markOf = (current, safeIndex, safeTxHash) => current?.[keyOf(safeIndex, safeTxHash)] ?? null;

  /**
   * Whether the SafeTx `safeTxHash` of Safe `safeIndex` (on `chainId`) waits
   * for "Try again": the board's error, or null. Its mark is read again
   * after the journal's answer, which another board may have marked
   * meanwhile. Reads only: another SafeTx's mark is never touched here.
   */
  async function needsRetry(safeIndex, safeTxHash, chainId) {
    const current = read();
    if (current === null) return HELD;
    const mark = markOf(current, safeIndex, safeTxHash);
    if (mark) return shownOf(mark);
    let held;
    try {
      held = await heldExecution(chainId, safeTxHash);
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't read the journal: ${err?.message}`);
      return HELD;
    }
    if (held) return HELD;
    const after = read();
    if (after === null) return HELD;
    const marked = markOf(after, safeIndex, safeTxHash);
    return marked ? shownOf(marked) : null;
  }

  function put(safeIndex, safeTxHash, code, message, { pruneOthers = false } = {}) {
    const current = read();
    if (current === null) return false;
    if (pruneOthers) {
      // The SafeTx just found pending is the Safe's only one: its others
      // are executed, discarded or superseded.
      for (const key of Object.keys(current)) {
        if (key.startsWith(`${safeIndex}:`) && key !== keyOf(safeIndex, safeTxHash)) delete current[key];
      }
    }
    const key = keyOf(safeIndex, safeTxHash);
    if (code === 'attempted' && !current[key] && Object.keys(current).length >= MAX_MARKS) {
      log.warn?.(`[SafeExecutionHolds] ${MAX_MARKS} marks kept: no new automatic attempt until some clear`);
      return false;
    }
    current[key] = {
      safeTxHash: String(safeTxHash).toLowerCase(),
      code,
      message: typeof message === 'string' ? message.slice(0, MAX_MESSAGE) : null,
    };
    return write();
  }

  /**
   * The automatic execution of `safeTxHash` about to start, the Safe's
   * pending SafeTx as the board just read it: kept before it starts, so it
   * is the only one, whatever happens to it (a fee or an unlock declined
   * and the save of that failing, a crash). True only once the file holds
   * it, flushed: otherwise the board doesn't start it.
   */
  function attempt(safeIndex, safeTxHash) {
    return put(safeIndex, safeTxHash, 'attempted', null, { pruneOthers: true });
  }

  /** An attempt of `safeTxHash` that didn't land, or that the user stopped: `error`, the board's. Saved: true. */
  function mark(safeIndex, safeTxHash, error) {
    return put(safeIndex, safeTxHash, CODES.has(error?.code) ? error.code : 'failed', error?.message);
  }

  /** `safeTxHash`'s mark gone (another SafeTx's stays): it executed, was discarded, or was superseded. */
  function clear(safeIndex, safeTxHash) {
    const current = read();
    if (!markOf(current, safeIndex, safeTxHash)) return;
    delete current[keyOf(safeIndex, safeTxHash)];
    write();
  }

  /** The Safe removed: whatever it marked goes. */
  function forget(safeIndex) {
    const current = read();
    if (current === null) return;
    const mine = Object.keys(current).filter((key) => key.startsWith(`${safeIndex}:`));
    if (mine.length === 0) return;
    for (const key of mine) delete current[key];
    write();
  }

  /** Whether a mark of `safeTxHash` is there now (synchronous; an unreadable file counts as one). */
  function marked(safeIndex, safeTxHash) {
    const current = read();
    return current === null || markOf(current, safeIndex, safeTxHash) !== null;
  }

  return { needsRetry, attempt, mark, clear, forget, marked };
}

/** The marks in memory only, with no journal: a test's. */
function memoryExecutionHolds({ heldExecution = async () => null } = {}) {
  let saved = null;
  return createExecutionHolds({
    store: { load: () => saved, save: (value) => { saved = JSON.parse(JSON.stringify(value)); } },
    heldExecution,
    log: { warn: () => {} },
  });
}

/**
 * The marks' file at the profile's Freedom root (`primary`), and where a
 * profile still in the root layout kept it (`legacy`, `<userData>/`, or
 * null once that is the same place). The profile move (freedom-root.js,
 * whose list is the core's `fc-profile`'s and names no file of this one)
 * leaves this file at the old root while the pending SafeTx and the journal
 * go into `freedom/`: so a read that finds none at the Freedom root takes
 * the old root's, writes it here and removes it there. A legacy file that
 * can't be read is unreadable, as the file is.
 */
function fileStore({ primary, legacy, fs = require('fs'), writeFileAtomicSync, log = console }) {
  const readJson = (target) => {
    let text;
    try {
      text = fs.readFileSync(target, 'utf-8');
    } catch (err) {
      if (err?.code === 'ENOENT') return undefined;
      throw err;
    }
    return JSON.parse(text);
  };
  // Flushed, or no save (Codex round 5 on #1563): a power loss could take
  // back a write that answers `durable: false`, so the board doesn't start
  // an attempt on it, and a move keeps the old copy.
  const save = (value) => {
    const { durable } = writeFileAtomicSync(primary(), JSON.stringify(value));
    if (!durable) throw new Error(`${FILE} saved, but not flushed to disk (durable: false)`);
  };
  return {
    load: () => {
      const here = readJson(primary());
      if (here !== undefined) return here;
      const old = legacy();
      if (!old || old === primary()) return null;
      const moved = readJson(old);
      if (moved === undefined) return null;
      try {
        save(moved);
        fs.unlinkSync(old);
      } catch (err) {
        // Read from the old root again next time: the marks hold meanwhile.
        log.warn?.(`[SafeExecutionHolds] kept ${FILE} at the profile's old root for now: ${err?.message}`);
      }
      return moved;
    },
    save,
  };
}

let shared = null;

/** The app's: the file at the Freedom root (taken from the old root once), and the intent journal. */
function getExecutionHolds() {
  if (!shared) {
    const path = require('path');
    const { getFreedomDataPath } = require('../../freedom-root');
    const { writeFileAtomicSync } = require('../../lib/atomic-file');
    const log = require('../../logger');
    shared = createExecutionHolds({
      store: fileStore({
        primary: () => getFreedomDataPath(FILE),
        legacy: () => path.join(require('electron').app.getPath('userData'), FILE),
        writeFileAtomicSync,
        log,
      }),
      heldExecution: (chainId, safeTxHash) => {
        const { execIntentKey } = require('./core-sends');
        return require('../transaction-service').heldIntentFor(execIntentKey(chainId, safeTxHash));
      },
      log,
    });
  }
  return shared;
}

/** Tests: the app's instance dropped. */
function _reset() {
  shared = null;
}

module.exports = { FILE, createExecutionHolds, memoryExecutionHolds, fileStore, getExecutionHolds, _reset };

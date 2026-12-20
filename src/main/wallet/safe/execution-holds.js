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
 *   Freedom root (design 0013's set B, lib/atomic-file.js): an attempt that
 *   failed before anything was committed, or one the user stopped (the fee
 *   or the unlock declined). One per Safe at most, since a Safe has one
 *   pending SafeTx at a time: a mark for another SafeTx than the one pending
 *   is stale (executed, discarded or replaced) and goes when it is read.
 *
 * `needsRetry` answers the board's error to show, or null. A file that
 * can't be read, or a journal that can't answer, counts as a retry needed:
 * an execution never runs on an answer main couldn't get. `clear` follows
 * the user's "Try again", an execution that landed, a discard, and a
 * SafeTx no longer pending; `forget` follows the Safe's removal, so an
 * account that later reuses its index inherits nothing.
 */

const FILE = 'safe-execution-holds.json';
// The board's error codes (safe-boards.js), and the most of a message kept.
const CODES = new Set(['needs-funds', 'fee', 'locked', 'failed']);
const MAX_MESSAGE = 300;
// What a held execution with no mark of its own shows.
const HELD = Object.freeze({ code: 'failed', message: null });

const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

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
  // The marks as main last read or wrote them; null until read. A save that
  // fails keeps them here for this run.
  let marks = null;
  let unreadable = false;

  function read() {
    if (marks !== null) return marks;
    try {
      const raw = store.load();
      marks = {};
      for (const [key, value] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
        if (!/^(?:0|[1-9][0-9]*)$/.test(key) || typeof value?.safeTxHash !== 'string' || !CODES.has(value.code)) continue;
        marks[key] = {
          safeTxHash: value.safeTxHash.toLowerCase(),
          code: value.code,
          message: typeof value.message === 'string' ? value.message.slice(0, MAX_MESSAGE) : null,
        };
      }
      unreadable = false;
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't read ${FILE}: ${err?.message}`);
      unreadable = true;
      return null;
    }
    return marks;
  }

  function write() {
    try {
      store.save(marks);
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't save ${FILE}, kept for this run: ${err?.message}`);
    }
  }

  /**
   * Whether the SafeTx `safeTxHash` of Safe `safeIndex` (on `chainId`) waits
   * for "Try again": the board's error, or null.
   */
  async function needsRetry(safeIndex, safeTxHash, chainId) {
    const current = read();
    if (current === null) return HELD;
    const mark = current[String(safeIndex)];
    if (mark && !sameHash(mark.safeTxHash, safeTxHash)) {
      delete current[String(safeIndex)];
      write();
    } else if (mark) {
      // The unlock declined in another run, or another board, says nothing
      // of the vault now: the attempt just didn't run.
      return mark.code === 'locked' ? HELD : { code: mark.code, message: mark.message };
    }
    let held;
    try {
      held = await heldExecution(chainId, safeTxHash);
    } catch (err) {
      log.warn?.(`[SafeExecutionHolds] couldn't read the journal: ${err?.message}`);
      return HELD;
    }
    return held ? HELD : null;
  }

  /** An attempt of `safeTxHash` that didn't land, or that the user stopped: `error`, the board's. */
  function mark(safeIndex, safeTxHash, error) {
    const current = read() ?? (marks = {});
    current[String(safeIndex)] = {
      safeTxHash: String(safeTxHash).toLowerCase(),
      code: CODES.has(error?.code) ? error.code : 'failed',
      message: typeof error?.message === 'string' ? error.message.slice(0, MAX_MESSAGE) : null,
    };
    write();
  }

  /** `safeTxHash`'s mark gone (another SafeTx's stays). */
  function clear(safeIndex, safeTxHash) {
    const current = read();
    if (current === null) return;
    const mark = current[String(safeIndex)];
    if (!mark || !sameHash(mark.safeTxHash, safeTxHash)) return;
    delete current[String(safeIndex)];
    write();
  }

  /** The Safe removed: whatever it marked goes. */
  function forget(safeIndex) {
    const current = read();
    if (current === null || !current[String(safeIndex)]) return;
    delete current[String(safeIndex)];
    write();
  }

  return { needsRetry, mark, clear, forget, get unreadable() { return unreadable; } };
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

let shared = null;

/** The app's: the file at the Freedom root, and the intent journal. */
function getExecutionHolds() {
  if (!shared) {
    const fs = require('fs');
    const { getFreedomDataPath } = require('../../freedom-root');
    const { writeFileAtomicSync } = require('../../lib/atomic-file');
    const log = require('../../logger');
    shared = createExecutionHolds({
      store: {
        load: () => {
          let text;
          try {
            text = fs.readFileSync(getFreedomDataPath(FILE), 'utf-8');
          } catch (err) {
            if (err?.code === 'ENOENT') return null;
            throw err;
          }
          return JSON.parse(text);
        },
        save: (value) => {
          const { durable } = writeFileAtomicSync(getFreedomDataPath(FILE), JSON.stringify(value));
          if (!durable) log.warn(`[SafeExecutionHolds] ${FILE} saved, but not flushed to disk (durable: false)`);
        },
      },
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

module.exports = { FILE, createExecutionHolds, memoryExecutionHolds, getExecutionHolds, _reset };

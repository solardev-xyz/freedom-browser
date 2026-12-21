'use strict';

/**
 * Every native dialog Freedom opens, and the windows it covers.
 *
 * Electron's `dialog` (an open or save picker, a message box, an error
 * box) is a window of the platform's own, over the browser window: its
 * page can't see it (DOM hit testing knows nothing of it), and a modal one
 * takes the window's input. What must be on screen before something else
 * happens asks here first: a Ledger's hash-only warning is reported shown
 * only while no dialog covers its window (wallet/ledger/hash-only-warning.js,
 * approvals/approvals-document.js), and is looked at again once the last
 * one closes.
 *
 * So no module but this one takes `dialog` from Electron
 * (native-dialogs.test.js holds them to it): each call goes through
 * `showOpenDialog`, `showSaveDialog`, `showMessageBox` or `showErrorBox`
 * here, with Electron's own arguments, `(parent, options)` or `(options)`.
 * A dialog with a parent covers that window until it closes; one with none
 * stands free of every window, over any of them, so it counts as covering
 * them all. A dialog Electron opens by itself, the save picker of a download
 * with no path set, is counted with `cover(windowId)` by its caller
 * (downloads/downloads-manager.js), released when it closes.
 *
 * Electron's `dialog` is read when a dialog opens, not when this module
 * loads, so a test that replaces one of its methods replaces it here too.
 */

const { EventEmitter } = require('events');

// The windows a dialog covers, by id, with how many cover each; `ALL` for
// the dialogs with no parent.
const ALL = 'all';
const open = new Map();
const events = new EventEmitter();
events.setMaxListeners(0);

function idOf(parent) {
  try {
    if (parent && typeof parent.isDestroyed === 'function' && parent.isDestroyed()) return ALL;
    return Number.isInteger(parent?.id) ? parent.id : ALL;
  } catch {
    return ALL;
  }
}

/**
 * Window `windowId` covered (`ALL`, or null: every window) until the
 * returned release is called, once; then, if nothing else covers it, the
 * ones listening hear it (`onUncovered`).
 */
function cover(windowId = ALL) {
  const key = Number.isInteger(windowId) ? windowId : ALL;
  open.set(key, (open.get(key) || 0) + 1);
  events.emit('covered', key === ALL ? null : key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (open.get(key) || 1) - 1;
    if (left > 0) {
      open.set(key, left);
      return;
    }
    open.delete(key);
    events.emit('uncovered', key === ALL ? null : key);
  };
}

/** Whether a dialog Freedom opened covers window `windowId` now. */
function covered(windowId) {
  return open.has(ALL) || (Number.isInteger(windowId) && open.has(windowId));
}

/**
 * `listener(windowId)` each time the last dialog over a window closes:
 * that window's id, or null when the last free-standing one did (any window
 * may be clear now; each still asks `covered`). Returns the unsubscribe.
 */
function onUncovered(listener) {
  events.on('uncovered', listener);
  return () => events.off('uncovered', listener);
}

/**
 * `listener(windowId)` each time a dialog opens over a window: its id, or
 * null for one with no parent (over any). Returns the unsubscribe.
 */
function onCovered(listener) {
  events.on('covered', listener);
  return () => events.off('covered', listener);
}

/** Resolves true once no dialog covers window `windowId`; false if `signal` aborts first. */
function whenUncovered(windowId, signal = null) {
  if (!covered(windowId)) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (value) => {
      off();
      signal?.removeEventListener('abort', aborted);
      resolve(value);
    };
    const off = onUncovered(() => {
      if (!covered(windowId)) done(true);
    });
    const aborted = () => done(false);
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

// Electron's arguments: `(parent, options)`, or `(options)` alone.
async function showDialog(method, first, second) {
  const { dialog } = require('electron');
  const parented = second !== undefined;
  const release = cover(parented ? idOf(first) : ALL);
  try {
    return parented ? await dialog[method](first, second) : await dialog[method](first);
  } finally {
    release();
  }
}

const showOpenDialog = (first, second) => showDialog('showOpenDialog', first, second);
const showSaveDialog = (first, second) => showDialog('showSaveDialog', first, second);
const showMessageBox = (first, second) => showDialog('showMessageBox', first, second);

/** Electron's `dialog.showErrorBox`: synchronous, and with no parent. */
function showErrorBox(title, content) {
  const { dialog } = require('electron');
  const release = cover(ALL);
  try {
    return dialog.showErrorBox(title, content);
  } finally {
    release();
  }
}

/** For tests: nothing covers anything. */
function resetForTests() {
  open.clear();
  events.removeAllListeners();
}

module.exports = {
  ALL,
  cover,
  covered,
  onCovered,
  onUncovered,
  whenUncovered,
  showOpenDialog,
  showSaveDialog,
  showMessageBox,
  showErrorBox,
  resetForTests,
};

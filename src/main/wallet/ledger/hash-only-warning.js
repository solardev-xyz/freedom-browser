'use strict';

/**
 * The hash-only warning's surfaces (freedom-core design 0016, "Typed data
 * on the device (Q23)"; the LDG-3 plan's points 12 and 19; LDG-3's PR 11).
 *
 * A Ledger that can't show typed data field by field (a Nano S) answers
 * `6D00` to the operation's first `E0 1A`, and then shows only two hashes.
 * Main's relay holds that answer (core/ledger-relay.js `hashOnlySurface`)
 * until the warning that the device shows only hashes is on screen, with
 * the two hashes main computed, so the device never asks first: the core
 * sends `E0 0C 00 00` only after main's `{ answer, hash_only: "shown" }`.
 * This module is that hook: `hashOnlySurfaceFor(target)` gives the relay a
 * function that puts the warning up for one request and resolves true
 * once it is on screen, and false when it can't be shown (no window, a
 * hidden one, a report that never comes), which the relay answers with the
 * bare `6d00`: LEDGER_UNKNOWN, nothing signed.
 *
 * **Where it shows** (0016: "in the surface that waits on the device, where
 * one is open"):
 * - **The approvals document's waiting state** (approvals-document.js
 *   `presentHashOnly`), when the document waits, in the target's window, on
 *   that very approval: a page prompt's approve (`handle`, the
 *   handle the core's `{ device }` names) or a Safe board's owner row
 *   (`handle`, the board prompt's the decision was made on, and `owner`,
 *   the owner it picked). Every identity the target names must match the
 *   waiting approval's: another approval waiting in the window (another
 *   board with the same owner, another prompt) never shows a request's
 *   warning, nor reports it on screen. A target with no handle names no
 *   approval, and gets the notice.
 * - **Otherwise the chrome's notice over the tab** (`guest`, the tab's
 *   webContents id, and `site`, both what the chrome shows): a request no
 *   surface waits on, one a standing rule approved, an x402 payment, and an
 *   approve the Agent's sheet gave. It stays until the operation ends.
 *
 * **"On screen"** (point 12): the surface reports after two
 * `requestAnimationFrame`s, with its document visible and the warning's
 * parts whole in view and on top there, and main counts a report only from
 * that window's own document or chrome, for the warning it sent last,
 * while the window is visible, not minimized and **in front**: focused,
 * with no native dialog Freedom opened over it (windows/native-dialogs.js).
 * The page can see neither: a native window over it, Freedom's own (a
 * picker, Print's settings, a page's `confirm`, the About box) or another
 * application's, takes the focus from it, and the tracker counts the
 * dialogs main opens even where the platform leaves the focus alone. A
 * warning for a window that isn't in front waits to be put up until it is;
 * a report that comes while it isn't is turned down; and each time the
 * window comes back in front (focused again, or the last dialog over it
 * closed) main sends every warning there still waiting again, under a new
 * id, for a fresh report: the surface stops looking once it has reported,
 * so it would never send another, and a report measured before is no
 * longer the one that counts. All within the relay's wait: when that ends,
 * nothing is put up or counted.
 *
 * **The target** is read where the request starts, as `request-window.js`
 * reads the window: each entry point runs its work inside
 * `withHashOnlyTarget`, which adds to what the outer one set (a page's
 * request its tab and site, page-requests.js; a page's device signature
 * the approve's handle, page-devices.js; a Safe board's owner row its
 * prompt's handle, its owner and its window, safe-boards.js; an x402
 * payment its tab, x402/sign-flow.js). The approval's identity (`handle`,
 * `owner`) comes whole from the one entry point that names it, and an
 * outer approval's never carries into another's. `currentHashOnlySurface()`
 * captures the target, with the request's window, when the signer is
 * asked: the relay calls the hook later, from the core's APDU, outside
 * every entry point.
 *
 * **Cancel** (point 19, a user decision still open; the recommended option
 * is built): the notice over a tab has a Cancel button, which cancels the
 * request (main's own cancel of the relay's parent: the core is told, and
 * the device let go). To drop it: `NOTICE_CANCEL` here, the button in the
 * chrome's notice, `cancel` in its preload, and the relay's `cancel`
 * argument to the hook.
 *
 *   ledger:hash-only-notice         main -> chrome  { id, site, domainSeparator, structHash }
 *                                                   | { id, closed: true }
 *   ledger:hash-only-notice-shown   chrome -> main  { id }: on screen
 *   ledger:hash-only-notice-cancel  chrome -> main  { id }: the user's Cancel (point 19)
 */

const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const { requestWindowId, chromeWindowIdOf } = require('../../windows/request-window');

const CHANNELS = Object.freeze({
  NOTICE: 'ledger:hash-only-notice',
  NOTICE_SHOWN: 'ledger:hash-only-notice-shown',
  NOTICE_CANCEL: 'ledger:hash-only-notice-cancel',
});

/** A hash as main's binding gives it (core/ledger-relay.js `hashText`). */
const HASH = /^0x[0-9a-f]{64}$/;
/** How often main looks whether a window is back in front, while something waits on it. */
const FRONT_POLL_MS = 250;
/** A notice's id: 16 random bytes, as 32 lowercase hex digits. */
const NOTICE_ID = /^[0-9a-f]{32}$/;
/** The members that name one approval (the approvals document's `waitsFor`). */
const IDENTITY = Object.freeze(['handle', 'owner']);
/** The most of a site's text a notice carries. */
const MAX_SITE = 300;

const storage = new AsyncLocalStorage();

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function safely(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** The members of a target this module reads, each of its type, or none. */
function cleanTarget(target) {
  const out = {};
  if (!isPlainObject(target)) return out;
  if (Number.isInteger(target.windowId)) out.windowId = target.windowId;
  if (typeof target.handle === 'string' && target.handle.length > 0) out.handle = target.handle;
  if (Number.isSafeInteger(target.owner) && target.owner >= 0) out.owner = target.owner;
  if (Number.isInteger(target.guest)) out.guest = target.guest;
  if (typeof target.site === 'string' && target.site.length > 0) out.site = target.site.slice(0, MAX_SITE);
  return out;
}

/**
 * Run `fn` with `target` added to the hash-only target its caller set:
 * `{ windowId?, handle?, owner?, guest?, site? }`. A target that names an
 * approval (`handle` or `owner` among its keys, even unset) names all of
 * it: the caller's handle and owner go, so one approval's handle never
 * pairs with another's owner.
 */
function withHashOnlyTarget(target, fn) {
  const outer = { ...(storage.getStore() || {}) };
  if (isPlainObject(target) && IDENTITY.some((key) => Object.hasOwn(target, key))) {
    for (const key of IDENTITY) delete outer[key];
  }
  return storage.run(Object.freeze({ ...outer, ...cleanTarget(target) }), fn);
}

/** The target the current operation runs with, its window the request's when it names none. */
function currentHashOnlyTarget(extra = null) {
  const target = { ...(storage.getStore() || {}), ...cleanTarget(extra) };
  if (!Number.isInteger(target.windowId)) {
    const windowId = requestWindowId();
    if (Number.isInteger(windowId)) target.windowId = windowId;
  }
  return Object.freeze(target);
}

function defaultChromeOf(windowId) {
  const { BrowserWindow } = require('electron');
  const { isChromeIndexUrl } = require('../../ipc-sender-policy');
  const win = BrowserWindow.fromId(windowId);
  if (!win || win.isDestroyed()) return null;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed() || !isChromeIndexUrl(contents.getURL())) return null;
  return contents;
}

function defaultWindowShows(windowId) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.fromId(windowId);
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
}

function defaultWindowFocused(windowId) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.fromId(windowId);
  return Boolean(win && !win.isDestroyed() && win.isFocused());
}

function defaultOnWindowFocus(listener) {
  const { app } = require('electron');
  const handler = (_event, win) => listener(Number.isInteger(win?.id) ? win.id : null);
  app.on('browser-window-focus', handler);
  return () => app.off('browser-window-focus', handler);
}

function defaultFocusedWindowId() {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.getFocusedWindow();
  if (!win || win.isDestroyed()) return null;
  return chromeWindowIdOf(win.webContents);
}

/**
 * @param {object} [deps] injected for tests; each defaults to main's own.
 * @param {() => object|null} [deps.documents] the approvals documents (`presentHashOnly`)
 * @param {(windowId: number) => object|null} [deps.chromeOf] the window's chrome webContents
 * @param {(windowId: number) => boolean} [deps.windowShows] visible, not minimized
 * @param {() => number|null} [deps.focusedWindowId] the focused chrome window
 * @param {(contents: object) => number|null} [deps.windowOfSender] a chrome sender's window
 * @param {() => string} [deps.randomId] a notice's id
 * @param {object} [deps.dialogs] the native dialogs Freedom has open
 *   (windows/native-dialogs.js: `covered`, `onUncovered`)
 * @param {(windowId: number) => boolean} [deps.windowFocused] the window has the focus
 * @param {(listener: (windowId: number|null) => void) => Function} [deps.onWindowFocus]
 *   each time a window gets the focus
 * @param {(fn: Function, ms: number) => object} [deps.every] a repeating timer
 * @param {(timer: object) => void} [deps.stopEvery]
 */
function createHashOnlyWarnings({
  documents = () => require('../../approvals/approvals-document').getApprovalsDocuments(),
  chromeOf = defaultChromeOf,
  windowShows = defaultWindowShows,
  focusedWindowId = defaultFocusedWindowId,
  windowOfSender = chromeWindowIdOf,
  randomId = () => crypto.randomBytes(16).toString('hex'),
  dialogs = require('../../windows/native-dialogs'),
  windowFocused = defaultWindowFocused,
  onWindowFocus = defaultOnWindowFocus,
  every = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
  stopEvery = (timer) => clearInterval(timer),
  log = console,
} = {}) {
  // The notices up, by id: one per operation (the core's device lane runs
  // one at a time).
  const notices = new Map();
  // Presentations waiting for their window to come in front.
  const waiters = new Set();
  // Notices whose report main turned down, the window out of front.
  const turnedDown = new Set();
  // Not every way back in front says so: a sheet over a macOS window takes
  // its focus and gives it back with no focus event. While anything waits
  // on its window, main also looks, every `FRONT_POLL_MS`.
  let poll = null;
  function lookWhileWaiting() {
    if (poll || (waiters.size === 0 && turnedDown.size === 0)) return;
    poll = every(() => {
      for (const waiter of [...waiters]) waiter(null);
      for (const notice of [...turnedDown]) {
        if (!notice.settle) turnedDown.delete(notice);
        else if (inFront(notice.windowId)) notice.again();
      }
      if (waiters.size === 0 && turnedDown.size === 0) {
        stopEvery(poll);
        poll = null;
      }
    }, FRONT_POLL_MS);
  }

  // In front: the window shows (visible, not minimized), has the focus,
  // and no native dialog Freedom opened covers it.
  const inFront = (windowId) =>
    safely(() => windowShows(windowId), false) === true &&
    !safely(() => dialogs.covered(windowId), true) &&
    safely(() => windowFocused(windowId), false) === true;

  function send(contents, payload) {
    try {
      if (!contents.isDestroyed()) contents.send(CHANNELS.NOTICE, payload);
    } catch {
      // The chrome mid-teardown: the notice goes with it, and no report comes.
    }
  }

  /** The notice over the tab, in window `windowId`'s chrome, until `signal` aborts. */
  function presentNotice(windowId, target, { domainSeparator, structHash }, signal, cancel) {
    const contents = safely(() => chromeOf(windowId), null);
    if (!contents) return Promise.resolve(false);
    return new Promise((resolve) => {
      const notice = {
        id: randomId(),
        windowId,
        contents,
        message: { site: target.site ?? null, domainSeparator, structHash },
        cancel: typeof cancel === 'function' ? cancel : null,
        reported: false,
        settle: resolve,
      };
      const settle = (value) => {
        const done = notice.settle;
        notice.settle = null;
        done?.(value);
      };
      notice.report = () => {
        notice.reported = true;
        settle(true);
      };
      notice.again = () => {
        turnedDown.delete(notice);
        notices.delete(notice.id);
        notice.id = randomId();
        notices.set(notice.id, notice);
        send(contents, { id: notice.id, ...notice.message });
      };
      notices.set(notice.id, notice);
      send(contents, { id: notice.id, ...notice.message });
      // Up until the operation ends (the relay's signal: its parent's end,
      // or main giving up on the report).
      signal.addEventListener(
        'abort',
        () => {
          notices.delete(notice.id);
          turnedDown.delete(notice);
          send(contents, { id: notice.id, closed: true });
          settle(false);
        },
        { once: true }
      );
    });
  }

  // A window may be back in front (`windowId`, or null: any): it got the
  // focus, or the last native dialog over it closed (or a free-standing
  // one did). Each notice there still waiting for its report is put up
  // again, for a fresh one; each presentation waiting for it goes on.
  function backInFront(windowId) {
    for (const notice of [...notices.values()]) {
      if (!notice.settle) continue;
      if (windowId !== null && notice.windowId !== windowId) continue;
      if (!inFront(notice.windowId)) continue;
      notice.again();
    }
    for (const waiter of [...waiters]) waiter(windowId);
  }
  safely(() => dialogs.onUncovered(backInFront));
  safely(() => onWindowFocus(backInFront));

  /** Resolves true once window `windowId` is in front; false if `signal` aborts first. */
  function whenInFront(windowId, signal) {
    if (inFront(windowId)) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (value) => {
        waiters.delete(check);
        signal.removeEventListener('abort', aborted);
        resolve(value);
      };
      const check = (changed) => {
        if ((changed === null || changed === windowId) && inFront(windowId)) done(true);
      };
      const aborted = () => done(false);
      waiters.add(check);
      signal.addEventListener('abort', aborted, { once: true });
      lookWhileWaiting();
    });
  }

  /**
   * The relay's hook for `target`: the warning up for one request, its two
   * hashes main's binding's; resolves true once it is on screen. `signal`
   * aborts when main stops waiting for the report, or when the parent
   * ends, and takes it down; `cancel` is main's own cancel of the parent.
   */
  async function present(target, { domainSeparator, structHash, signal, cancel } = {}) {
    if (!HASH.test(domainSeparator ?? '') || !HASH.test(structHash ?? '')) return false;
    if (!(signal instanceof AbortSignal) || signal.aborted) return false;
    const clean = cleanTarget(target);
    const windowId = Number.isInteger(clean.windowId) ? clean.windowId : safely(focusedWindowId, null);
    if (!Number.isInteger(windowId)) {
      log.warn?.('[Ledger] no window for the hash-only warning');
      return false;
    }
    const hashes = { domainSeparator, structHash };
    // A window not in front (another window or a native dialog has the
    // focus, or a dialog Freedom opened covers it): nothing is put up until
    // it is (within the relay's wait).
    if (!inFront(windowId)) {
      log.info?.('[Ledger] the hash-only warning waits for its window to come in front');
      if (!(await whenInFront(windowId, signal))) return false;
      if (signal.aborted) return false;
    }
    // Only a target naming its approval's handle can be shown in that
    // approval's waiting state (an owner alone is no approval's identity).
    if (clean.handle) {
      const waiting = safely(() => documents()?.presentHashOnly?.(windowId, clean, hashes, signal), null);
      if (waiting) return waiting;
    }
    return presentNotice(windowId, clean, hashes, signal, cancel);
  }

  /** The notice a chrome's report names, if it is that window's own and still up. */
  function noticeOf(event, payload) {
    if (!isPlainObject(payload) || Object.keys(payload).length !== 1 || !NOTICE_ID.test(payload.id ?? '')) {
      return null;
    }
    const notice = notices.get(payload.id);
    if (!notice) return null;
    const sender = event?.sender;
    if (!sender || sender !== notice.contents) return null;
    if (safely(() => windowOfSender(sender), null) !== notice.windowId) return null;
    return notice;
  }

  /** `ledger:hash-only-notice-shown { id }`: the notice is on screen. */
  function noticeShown(event, payload) {
    const notice = noticeOf(event, payload);
    if (!notice) return false;
    if (!inFront(notice.windowId)) {
      // Put up again, for a fresh report, once the window is back in front.
      turnedDown.add(notice);
      lookWhileWaiting();
      return false;
    }
    notice.report();
    return true;
  }

  /** `ledger:hash-only-notice-cancel { id }`: the user's Cancel (point 19). */
  function noticeCancel(event, payload) {
    const notice = noticeOf(event, payload);
    if (!notice?.cancel) return false;
    safely(() => notice.cancel());
    return true;
  }

  function register(ipcMain) {
    ipcMain.on(CHANNELS.NOTICE_SHOWN, (event, payload) => {
      noticeShown(event, payload);
    });
    ipcMain.on(CHANNELS.NOTICE_CANCEL, (event, payload) => {
      noticeCancel(event, payload);
    });
  }

  /** The relay's hook for `target` (`present`, bound to it). */
  const surfaceFor = (target) => {
    const bound = Object.freeze(cleanTarget(target));
    return (args) => present(bound, args);
  };

  /** For tests: the notices up. */
  const state = () => [...notices.values()].map((n) => ({ id: n.id, windowId: n.windowId, reported: n.reported }));

  return { present, surfaceFor, noticeShown, noticeCancel, register, state };
}

let shared = null;

function getHashOnlyWarnings() {
  if (!shared) {
    shared = createHashOnlyWarnings({ log: { warn: (...args) => require('../../logger').warn(...args) } });
  }
  return shared;
}

/** The relay's hook for an explicit target. */
function hashOnlySurfaceFor(target) {
  return getHashOnlyWarnings().surfaceFor(target);
}

/**
 * The relay's hook for the current operation's target (`withHashOnlyTarget`,
 * and the request's window), captured now, with `extra` added.
 */
function currentHashOnlySurface(extra = null) {
  return hashOnlySurfaceFor(currentHashOnlyTarget(extra));
}

/** The chrome's report and Cancel (wallet/ledger/ipc.js). */
function registerHashOnlyIpc(ipcMain) {
  getHashOnlyWarnings().register(ipcMain);
}

module.exports = {
  CHANNELS,
  createHashOnlyWarnings,
  getHashOnlyWarnings,
  withHashOnlyTarget,
  currentHashOnlyTarget,
  currentHashOnlySurface,
  hashOnlySurfaceFor,
  registerHashOnlyIpc,
};

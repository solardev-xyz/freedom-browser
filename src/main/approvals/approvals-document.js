'use strict';

/**
 * The approvals document (freedom-core design 0011, "The approvals document"
 * and "Rendering a page's data"; step APS-1), behind a flag.
 *
 * One per chrome window: a `WebContentsView` added to the window's
 * `contentView` above the chrome's own view, hidden until it has a prompt
 * to show, at the side of the content area below the toolbar, where the
 * wallet sidebar shows its prompts. The chrome can't paint over a view
 * stacked above it, and a page paints only inside its own guest.
 *
 * Its own document and preload (`renderer/approvals/approvals.html`,
 * `approvals-preload.js`), sandboxed, isolated, with no Node, no
 * `<webview>` and no preload in sub-frames. Its own in-memory partition,
 * whose `file:` handler serves the document's few files with the CSP and
 * nothing else, and whose request filter cancels everything else.
 * Navigation and popups are refused.
 *
 * With the flag on, main's page prompts (`page-prompts.js`) run between
 * main and this document:
 *
 *   page:prompt          main -> document  { handle, revision, guest, kind,
 *                                          site, view }
 *   page:prompt-hidden   main -> document  { handle }
 *   page:prompt-closed   main -> document  { handle, reason } (and to the chrome)
 *   approvals:moved      main -> document  the panel moved or was resized
 *   approvals:theme      main -> document  { theme }: Settings > Appearance
 *   approvals:ready      document -> main  its listeners are set: send what shows
 *   approvals:shown      document -> main  { handle, revision }: the prompt is on
 *                                          screen and the document's input delay
 *                                          started
 *   approvals:decide     document -> main  { handle, approve, choices }
 *                                          -> { ok } | { ok: false, reason }
 *   approvals:view-part  document -> main  { handle, revision, index }
 *                                          -> { ok, part } | { ok: false, reason }
 *   approvals:hash-only  main -> document  { handle, warning, domainSeparator,
 *                                          structHash } | { handle, warning: null }
 *   approvals:hash-only-shown
 *                        document -> main  { handle, warning }: the warning is
 *                                          on screen
 *   page:prompt-waiting  main -> document  { handle }: the approved request now
 *                                          waits on a Ledger Reject still reaches
 *   approvals:cancel     document -> main  { handle } -> { ok, notice } | { ok: false, reason }
 *
 * The last two are a Ledger's (freedom-core design 0016,
 * "Deadlines, cancel and unplugging", deviation `cancel`; LDG-3's PR 10).
 * While the panel says where to confirm, an approval for a Ledger account
 * whose device step can be cancelled (`page-requests.js` `deviceWait`)
 * keeps Reject: the document's Reject for that handle is main's cancel of
 * the device's request, and the page is answered rejected. The panel then
 * shows main's notice (point 18, wallet/ledger/errors.js) for NOTICE_MS
 * after the request is answered, unless another prompt shows first. A
 * Reject needs no input delay, as a rejection never does.
 *
 * The hash-only warning (freedom-core design 0016, "Typed data on the
 * device (Q23)"; LDG-3's PR 11): while an
 * approval waits on a Ledger (its waiting state below), main's relay may
 * hold the device's `6D00` until the warning that the device shows only
 * two hashes is on screen (`presentHashOnly`, for the approval
 * wallet/ledger/hash-only-warning.js names: a page prompt's handle, or a
 * Safe board prompt's handle and the owner it signs with; every identity
 * named must match, `waitsFor`). Main sends the two hashes with a warning
 * number of its own; the document shows them in the waiting state and
 * reports after two animation frames with the warning laid out in a
 * visible document, and main counts the report only for that warning,
 * while that same approval still waits and the panel and its window show.
 * It stays until the operation ends (`{ warning: null }`).
 *
 * A view over 256 KiB (very large transaction data, typed data or a
 * message; APS-4) doesn't go in one message: `page:prompt` then carries
 * `view: null` and `parts: { count, length }`, and the document
 * asks for each part of the view's JSON in turn, each part within 256 KiB.
 * It joins them, checks the whole against its kind's schema as it checks
 * any view, within 4 MiB, and only then shows the prompt and reports it
 * shown. So every value is still shown in full, in its scrolling box, and
 * nothing is decided on a part.
 *
 * Each `page:prompt` main sends carries a revision of its own, never used
 * again: a prompt's view can change under the same handle
 * (`page-prompts.js update()`), and the newer message can reach the
 * document after it reported, or went on reading the parts of, the view it
 * was sent before. So every report counts only for the revision main shows
 * at that moment, whether its view came whole or in parts, and a part is
 * given only for that handle and revision (`stale` for any earlier one:
 * the newer prompt is already on its way to the document, which drops what
 * it was loading and reads that one afresh).
 * A view over 4 MiB, more than any page request's view (a request is at
 * most 1 MiB, and the core's typed-data view one reply), is not
 * forwarded: the document shows its fixed error, and the prompt can only
 * be rejected.
 *
 * The chrome keeps `page:prompt-pending` and `page:prompt-closed` for the
 * badges and the count, and decides nothing. It reports where its content area starts
 * (`page:approvals-anchor { top }`), which main clamps.
 *
 * The `approvals:*` handlers accept only the window's own view: the exact
 * webContents main created, its main frame, still on the packaged file.
 * Main refuses an approval that reaches it sooner than 500 ms after the
 * document last reported the prompt shown, or after main last showed or
 * moved the panel.
 *
 * A wallet send's Ledger signing (`wallet:send-transaction` for a Ledger
 * account, wallet/wallet-ipc.js `ledgerTurn`) holds its window's panel
 * while the device's request runs, until it answers, the Cancel comes or
 * the request fails (`holdForDeviceWait`; `holdApprovalsForDeviceWait`
 * below holds the window's page deadlines with it). A prompt that comes for
 * that window meanwhile, or the one it already showed, waits off screen and
 * shows once the wait is over; a cancel's notice goes. So no prompt covers
 * the send screen's "Confirm on your Ledger" and its Cancel. The prompt
 * stays open meanwhile: it counts on its tab's badge and in the window's
 * count, and nothing decides it, since only a prompt on screen can be
 * decided; it and the prompts behind it in front keep their time
 * (page-requests.js). Something already over the sidebar when the hold
 * starts (an approval still signing on a device, which the panel says, or
 * a phone's code in the phone panel) stays: the Ledger does one request at
 * a time, and the core queues the send behind it. Then the panel, and the
 * phone panel, show a line with the send's own Cancel, "Your Ledger is
 * waiting for: Send 0.01 xDAI" (`approvals:ledger-send` to the document,
 * `approvals:ledger-cancel` back, which cancels that send through main).
 * When the phone panel comes over this panel or goes, the input delay
 * starts again (`rearm`).
 *
 * The panel stays whole and actionable: the chrome's anchor never pushes
 * it below its minimum height, the window keeps a minimum size, and a
 * prompt that still has no room for the panel (a screen smaller than that
 * minimum) is closed as rejected rather than left pending, since the
 * chrome's decision is refused.
 *
 * It always runs (0011's step after APS-5): every window has its panel,
 * and the chrome's own prompt screens no longer decide. The Safe signing
 * boards show here from APS-3b, and views over 256 KiB in parts from APS-4.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { pathToFileURL, fileURLToPath } = require('url');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', 'renderer');
const APPROVALS_DIR = path.join(RENDERER_DIR, 'approvals');
const APPROVALS_HTML = path.join(APPROVALS_DIR, 'approvals.html');
const APPROVALS_URL = pathToFileURL(APPROVALS_HTML).href;
const PRELOAD = path.join(__dirname, 'approvals-preload.js');

// No `persist:` prefix: the partition lives in memory and holds nothing.
const PARTITION = 'freedom-approvals';

// Everything the partition serves: the document, its script and styles, and
// the chrome's colour tokens, so the panel paints from the chrome's palette.
const FILES = new Map([
  [APPROVALS_HTML, 'text/html; charset=utf-8'],
  [path.join(APPROVALS_DIR, 'approvals-core.js'), 'text/javascript; charset=utf-8'],
  [path.join(APPROVALS_DIR, 'approvals-kinds.js'), 'text/javascript; charset=utf-8'],
  [path.join(APPROVALS_DIR, 'approvals.js'), 'text/javascript; charset=utf-8'],
  [path.join(APPROVALS_DIR, 'approvals.css'), 'text/css; charset=utf-8'],
  [path.join(RENDERER_DIR, 'styles', 'variables.css'), 'text/css; charset=utf-8'],
]);

// Sent with every file the partition serves. The last two make every markup
// sink (`innerHTML`, `insertAdjacentHTML`, `document.write`) throw, so a
// slip in a template fails closed.
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
].join('; ');

const RESPONSE_HEADERS = Object.freeze({
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
});

const CHANNELS = Object.freeze({
  PROMPT: 'page:prompt',
  HIDDEN: 'page:prompt-hidden',
  CLOSED: 'page:prompt-closed',
  MOVED: 'approvals:moved',
  THEME: 'approvals:theme',
  READY: 'approvals:ready',
  SHOWN: 'approvals:shown',
  DECIDE: 'approvals:decide',
  VIEW_PART: 'approvals:view-part',
  WAITING: 'page:prompt-waiting',
  CANCEL: 'approvals:cancel',
  HASH_ONLY: 'approvals:hash-only',
  HASH_ONLY_SHOWN: 'approvals:hash-only-shown',
  // A wallet send's Ledger signing in the window (main -> document
  // `{ summary }`, or `{ summary: null }` once it is over), and the
  // document's Cancel for it.
  LEDGER_SEND: 'approvals:ledger-send',
  LEDGER_CANCEL: 'approvals:ledger-cancel',
  ANCHOR: 'page:approvals-anchor',
  // main -> the chrome: the panel shows or hides, for the chrome's layout.
  PANEL_VISIBLE: 'page:panel-visible',
});

// The channels a renderer sends main here. The sender policy gives these to
// the approvals document alone (`ipc-sender-policy.js`).
const DOCUMENT_CHANNELS = Object.freeze([
  CHANNELS.READY,
  CHANNELS.SHOWN,
  CHANNELS.DECIDE,
  CHANNELS.VIEW_PART,
  CHANNELS.CANCEL,
  CHANNELS.HASH_ONLY_SHOWN,
  CHANNELS.LEDGER_CANCEL,
]);

// How long the panel keeps a cancel's notice (point 18) once the request
// it cancelled is answered, unless another prompt shows first.
const NOTICE_MS = 6000;
// While a hash-only warning's report waits for the panel to come back in
// front, how often main looks.
const FRONT_POLL_MS = 250;

// Clicks and keys do nothing for this long after a prompt appears, its
// content changes, or the panel is shown again or moves; main refuses an
// approval sooner than this after the document reported the prompt shown.
const INPUT_DELAY_MS = 500;

// The panel: the wallet sidebar's width, at the right edge of the content
// area, from the top of the content area to the bottom of the window. That
// is the sidebar's own column while it is open, so the panel covers it; the
// chrome makes room only while the sidebar is shut (tabs.js
// renderApprovalsSpace).
const PANEL_WIDTH = 320;
// Before the chrome's first report: the tab strip and the toolbar.
const DEFAULT_TOP = 85;
// However the chrome reports it, the panel starts no lower than this.
const MAX_TOP = 240;
// The least room the panel needs to show a prompt's heading, site and both
// buttons, with some of its body; however the chrome reports its anchor,
// the panel keeps this height. And its full width: the compact hash-only
// warning (its caution and two 66-character hashes) fits whole in the
// smallest panel only at that width, so a narrower panel has no room, as a
// shorter one.
const MIN_PANEL_WIDTH = 320;
const MIN_PANEL_HEIGHT = 240;
// The window's minimum size while the flag is on, so the panel always
// fits beside some content (outer size: room for a frame and title bar).
const MIN_WINDOW_SIZE = Object.freeze([480, 360]);

// The most of a view main forwards in one message (design 0011, "What a
// prompt shows").
const MAX_VIEW_BYTES = 256 * 1024;
// The most of a view main forwards in parts (APS-4): over every page
// request's view (a request is at most 1 MiB, its data shown as hex, and
// the core's typed-data view one 1 MiB reply).
const MAX_PARTED_VIEW_BYTES = 4 * 1024 * 1024;
// A part, in UTF-16 code units of the view's JSON: at most 192 KiB of
// UTF-8, so each part is within one message's 256 KiB.
const VIEW_PART_UNITS = 64 * 1024;

// Pinned, so a default change or a stray option can't weaken the renderer
// that holds the decision channel.
const WEB_PREFERENCES = Object.freeze({
  preload: PRELOAD,
  partition: PARTITION,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  navigateOnDragDrop: false,
  spellcheck: false,
  disableDialogs: true,
  safeDialogs: true,
  transparent: false,
});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safely(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** The document's own file a URL names, or null. */
function ownFile(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null;
  let file;
  try {
    file = path.resolve(fileURLToPath(url));
  } catch {
    return null;
  }
  return FILES.has(file) ? file : null;
}

/** A view's JSON in parts of `VIEW_PART_UNITS`, never splitting a surrogate pair. */
function viewParts(json) {
  const parts = [];
  for (let start = 0; start < json.length; ) {
    let end = Math.min(json.length, start + VIEW_PART_UNITS);
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts.push(json.slice(start, end));
    start = end;
  }
  return parts;
}

/**
 * How main forwards a prompt: the message (its own fields, the delivery's
 * `revision` (`send`), and the view within 256 KiB, or `view: null` and
 * `parts: { count, length }` for a view within 4 MiB), the view as main
 * shows it, and the view's JSON in parts.
 */
function promptDelivery(payload, revision = 1) {
  const message = {
    handle: payload?.handle,
    revision,
    guest: payload?.guest,
    kind: payload?.kind,
    site: { key: payload?.site?.key, label: payload?.site?.label },
    view: payload?.view,
  };
  let json;
  let bytes;
  try {
    json = JSON.stringify(message.view);
    bytes = typeof json === 'string' ? Buffer.byteLength(json, 'utf8') : 0;
  } catch {
    bytes = Infinity;
  }
  if (bytes <= MAX_VIEW_BYTES) return { message, view: message.view, parts: null };
  if (bytes <= MAX_PARTED_VIEW_BYTES) {
    const parts = viewParts(json);
    const view = message.view;
    message.view = null;
    message.parts = { count: parts.length, length: json.length };
    return { message, view, parts };
  }
  // Over 4 MiB, or not serializable: the document gets no view, shows its
  // fixed error, and the prompt can only be rejected.
  message.view = null;
  return { message, view: null, parts: null };
}

/** What main forwards of a prompt in its message (`promptDelivery`). */
function outgoingPrompt(payload, revision) {
  return promptDelivery(payload, revision).message;
}

/**
 * The panel's bounds in a window of `width` x `height`, below `top`, but
 * never so low that it is shorter than its minimum: in a short window it
 * rises over the toolbar rather than lose its buttons.
 */
function panelBounds({ width, height }, top) {
  const w = Math.max(0, Math.floor(width) || 0);
  const h = Math.max(0, Math.floor(height) || 0);
  const panelWidth = Math.min(PANEL_WIDTH, w);
  const y = Math.max(0, Math.min(clampTop(top), h - MIN_PANEL_HEIGHT));
  return { x: w - panelWidth, y, width: panelWidth, height: h - y };
}

// An approved page prompt for an account that signs on a device: the panel
// stays up, saying where to confirm, until the decision's request is
// answered, which main signs in (APS-3; the chrome's screens held their
// device label the same way). A Safe board's approval to sign with a device
// owner too, until main has that signature (APS-3b). The wallet's other
// prompts (`wallet.*`) don't: their decision is answered once the token is
// minted, and the device step comes after, with that token, on the chrome's
// screen, which says where to confirm (design 0011: "Device steps keep
// today's paths after the decision").
const DEVICES = new Set(['ledger', 'remote']);
const BOARDS = new Set(['eth.safe_message', 'eth.safe_send', 'wallet.safe_board']);
const deviceOf = (prompt, choices) => {
  if (typeof prompt?.kind !== 'string') return null;
  let type;
  if (BOARDS.has(prompt.kind)) {
    if (!isPlainObject(choices) || choices.action !== 'sign' || !Array.isArray(prompt?.view?.owners)) return null;
    type = prompt.view.owners.find((owner) => owner?.index === choices.owner && owner?.signed !== true)?.type;
  } else {
    if (prompt.kind.startsWith('wallet.')) return null;
    type = prompt?.view?.account?.type;
  }
  return typeof type === 'string' && DEVICES.has(type) ? type : null;
};

/**
 * Whether a waiting approval is the one a hash-only target names: that very
 * approval, by its handle (main's 32 random bytes, one per prompt), and a
 * Safe board's also by the owner it signs with. Every identity must match:
 * a target with no handle names no approval, and another approval waiting
 * in the window (another board with the same owner, for another Safe,
 * SafeTx or message; another prompt) never matches.
 */
const waitsFor = (waiting, target) => {
  if (!waiting || waiting.device !== 'ledger') return false;
  if (typeof target?.handle !== 'string' || waiting.handle !== target.handle) return false;
  const owner = Number.isSafeInteger(target.owner) ? target.owner : null;
  return (waiting.owner ?? null) === owner;
};

const HASH = /^0x[0-9a-f]{64}$/;

// Whether a window shows: visible, not minimized.
// Electron's `browser-window-focus` / `-blur`, as `listener(windowId)`.
function onWindowEvent(name) {
  return (listener) => {
    const { app } = require('electron');
    const handler = (_event, win) => listener(Number.isInteger(win?.id) ? win.id : null);
    app.on(name, handler);
    return () => app.off(name, handler);
  };
}
const defaultOnWindowFocus = onWindowEvent('browser-window-focus');
const defaultOnWindowBlur = onWindowEvent('browser-window-blur');

function defaultWindowShows(window) {
  return Boolean(window && !window.isDestroyed?.() && window.isVisible() && !window.isMinimized());
}

/** Whether bounds leave the panel room for a whole, actionable prompt. */
const panelFits = (bounds) =>
  Boolean(bounds) && bounds.width >= MIN_PANEL_WIDTH && bounds.height >= MIN_PANEL_HEIGHT;

function clampTop(top) {
  if (typeof top !== 'number' || !Number.isFinite(top)) return DEFAULT_TOP;
  return Math.min(MAX_TOP, Math.max(0, Math.round(top)));
}

const sameBounds = (a, b) =>
  Boolean(a && b) && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function defaultChromeWindowOf(contents) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.fromWebContents(contents);
  if (!win || win.isDestroyed() || win.webContents !== contents) return null;
  return Number.isInteger(win.id) ? win.id : null;
}

/**
 * @param {object} [options]
 * @param {() => Function} [options.WebContentsView] Electron's class.
 * @param {(partition: string) => object} [options.sessionFor]
 * @param {(windowId: number, payload: object) => Promise<object>} [options.decide]
 *   a decision for a handle of window `windowId` (`page-requests.js`
 *   `decideInWindow`), once main's own checks here have passed.
 * @param {(windowId: number, payload: object) => object} [options.cancel]
 *   Reject while a Ledger waits, for a handle window `windowId` approved
 *   (`page-requests.js` `cancelInWindow`), once main's own checks here
 *   have passed: `{ ok, notice }` or `{ ok: false, reason }`.
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @param {(contents: object) => number|null} [options.chromeWindowOf]
 * @param {(file: string) => Promise<Buffer>} [options.readFile]
 * @param {() => number} [options.now] a monotonic clock, in ms.
 * @param {(fn: Function) => void} [options.defer] runs `fn` once the
 *   current call is over.
 * @param {() => string} [options.themeSetting] Settings > Appearance:
 *   'light', 'dark' or 'system'. The setting doesn't reach
 *   `prefers-color-scheme` on every platform, so the document is told.
 * @param {(listener: (theme: string) => void) => void} [options.onThemeChange]
 * @param {(entry: object) => void} [options.onTrace]
 * @param {(window: object) => boolean} [options.windowShows] whether a
 *   window is visible and not minimized (the hash-only warning's report).
 * @param {object} [options.dialogs] the native dialogs Freedom has open
 *   (windows/native-dialogs.js: `covered`, `onUncovered`).
 * @param {(window: object) => boolean} [options.windowFocused] whether a
 *   window has the focus.
 * @param {(window: object) => boolean} [options.windowEnabled] whether a
 *   window takes input.
 * @param {(listener: (windowId: number|null) => void) => Function} [options.onWindowBlur]
 *   each time a window loses the focus.
 * @param {(listener: (windowId: number|null) => void) => Function} [options.onWindowFocus]
 *   each time a window gets the focus.
 */
function createApprovalsDocuments({
  WebContentsView = () => require('electron').WebContentsView,
  sessionFor = (partition) => require('electron').session.fromPartition(partition),
  decide = async () => ({ ok: false, reason: 'unavailable' }),
  cancel = async () => ({ ok: false, reason: 'unavailable' }),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  chromeWindowOf = defaultChromeWindowOf,
  readFile = (file) => fs.promises.readFile(file),
  now = () => performance.now(),
  defer = (fn) => queueMicrotask(fn),
  themeSetting = () => 'system',
  onThemeChange = () => {},
  onTrace = () => {},
  // A window's panel is gone while the window stays (page-requests.js
  // `panelGone`): its prompts close, and none opens there again.
  onLost = () => {},
  // The panel reports a prompt on screen, for the revision main sent last
  // (page-requests.js `promptShown`, #1599).
  onShown = () => {},
  windowShows = defaultWindowShows,
  dialogs = require('../windows/native-dialogs'),
  windowFocused = (window) => window.isFocused(),
  windowEnabled = (window) => window.isEnabled(),
  onWindowFocus = defaultOnWindowFocus,
  onWindowBlur = defaultOnWindowBlur,
  log = console,
} = {}) {
  const byWindow = new Map(); // window id -> record
  const byContents = new Map(); // the view's webContents id -> record
  // Every `page:prompt` sent is a revision of its own (APS-4).
  let lastRevision = 0;
  // Every hash-only warning sent is a number of its own.
  let lastWarning = 0;
  const preparedSessions = new WeakSet();

  const trace = (entry) => {
    try {
      onTrace(entry);
    } catch {
      // A test hook never changes what main does.
    }
  };

  // The partition: its own files with the CSP, every other request refused,
  // every permission denied, no download.
  async function serve(request) {
    const file = request?.method === 'GET' || request?.method === undefined ? ownFile(request?.url) : null;
    if (!file) {
      trace({ kind: 'request-refused', url: String(request?.url || '').slice(0, 200) });
      return new Response(null, { status: 404 });
    }
    const body = await readFile(file);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': FILES.get(file), ...RESPONSE_HEADERS },
    });
  }

  function prepareSession() {
    const ses = sessionFor(PARTITION);
    if (preparedSessions.has(ses)) return ses;
    preparedSessions.add(ses);
    ses.protocol.handle('file', (request) => serve(request));
    // Every request the partition sees is logged for the tests: a prompt's
    // data must make none (design 0011, APS-2's hostile data).
    ses.webRequest.onBeforeRequest((details, callback) => {
      const cancel = ownFile(details?.url) === null;
      trace({ kind: cancel ? 'request-refused' : 'request', url: String(details?.url || '').slice(0, 200) });
      callback({ cancel });
    });
    ses.setPermissionRequestHandler?.((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler?.(() => false);
    ses.setDevicePermissionHandler?.(() => false);
    ses.on?.('will-download', (event) => event.preventDefault());
    ses.setSpellCheckerEnabled?.(false);
    return ses;
  }

  // Navigation and popups refused, as `lockChromeWindow` refuses them for
  // the chrome. Main's own loads (`loadFile`, a reload) don't pass here.
  function lock(contents) {
    const refuse = (kind) => (event) => {
      event.preventDefault();
      trace({ kind, contents: contents.id });
    };
    contents.on('will-navigate', refuse('navigation-refused'));
    contents.on('will-frame-navigate', refuse('navigation-refused'));
    contents.on('will-redirect', refuse('navigation-refused'));
    contents.on('will-attach-webview', refuse('webview-refused'));
    contents.setWindowOpenHandler(() => {
      trace({ kind: 'popup-refused', contents: contents.id });
      return { action: 'deny' };
    });
  }

  function contentSize(record) {
    const size = safely(() => record.window.getContentSize(), null);
    return Array.isArray(size) ? { width: size[0], height: size[1] } : { width: 0, height: 0 };
  }

  function deliver(record, channel, payload) {
    if (!record.ready) return;
    try {
      if (!record.contents.isDestroyed()) record.contents.send(channel, payload);
    } catch {
      // The view mid-teardown: it closes with its window.
    }
  }

  // Restart main's input delay: the panel was shown, or moved.
  function arm(record) {
    record.armedAt = now();
  }

  // Place the panel; a move while it shows restarts the delay, in main and
  // in the document.
  function layout(record) {
    const bounds = panelBounds(contentSize(record), record.top);
    if (sameBounds(bounds, record.bounds)) return false;
    record.bounds = bounds;
    safely(() => record.view.setBounds(bounds));
    if (record.visible) {
      arm(record);
      trace({ kind: 'moved', window: record.windowId, bounds });
      deliver(record, CHANNELS.MOVED, null);
      rejectIfNoRoom(record);
    }
    return true;
  }

  /**
   * The prompt shown in a panel with no room for it (a window smaller than
   * its minimum size, on a screen smaller than that) can't be answered, and
   * the chrome's decision is refused: main closes it as rejected rather
   * than leave the page waiting.
   */
  function rejectIfNoRoom(record) {
    if (!record.shown || panelFits(record.bounds)) return;
    const handle = record.shown.handle;
    defer(() => {
      if (record.shown?.handle !== handle || panelFits(record.bounds)) return;
      trace({ kind: 'no-room', window: record.windowId, handle, bounds: { ...record.bounds } });
      Promise.resolve()
        .then(() => decide(record.windowId, { handle, approve: false }))
        .catch(() => {});
    });
  }

  // The chrome lays out around the panel (tabs.js, approvals-space.js): it
  // makes room for it, or lets it cover the wallet sidebar. It learns only
  // whether the panel is on screen, at each show and hide.
  function tellChrome(record) {
    safely(() => {
      if (!record.window.isDestroyed()) {
        record.window.webContents.send(CHANNELS.PANEL_VISIBLE, { panel: 'approvals', visible: record.visible });
      }
    });
  }

  function show(record) {
    layout(record);
    if (!record.visible) {
      record.visible = true;
      safely(() => record.view.setVisible(true));
      tellChrome(record);
    }
    arm(record);
    // The panel takes focus when it shows.
    safely(() => record.contents.focus());
    rejectIfNoRoom(record);
  }

  function hide(record) {
    if (!record.visible) return;
    record.visible = false;
    // Focus goes back to the chrome rather than to a view nobody sees.
    if (safely(() => record.contents.isFocused(), false)) safely(() => record.window.webContents.focus());
    safely(() => record.view.setVisible(false));
    tellChrome(record);
  }

  function forget(record) {
    if (byWindow.get(record.windowId) === record) byWindow.delete(record.windowId);
    if (byContents.get(record.contentsId) === record) byContents.delete(record.contentsId);
    // Nothing holds a window that has gone.
    for (const waiter of [...record.unheldWaiters]) waiter();
    // Its view gone with its window still open: off screen, so the chrome
    // gives back the room it made, and the sidebar its input.
    if (record.visible) {
      record.visible = false;
      tellChrome(record);
    }
  }

  /** The window's approvals document: created with the window, hidden. */
  function attach(window) {
    const windowId = window?.id;
    if (!Number.isInteger(windowId)) return null;
    if (byWindow.has(windowId)) return byWindow.get(windowId);
    prepareSession();
    const View = WebContentsView();
    const view = new View({ webPreferences: { ...WEB_PREFERENCES } });
    const contents = view.webContents;
    const record = {
      windowId,
      window,
      view,
      contents,
      contentsId: contents.id,
      ready: false,
      visible: false,
      shown: null,
      // The shown prompt's view as main holds it, its JSON in parts when it
      // is over one message, and the revision sent last (APS-4).
      shownView: null,
      parts: null,
      revision: 0,
      report: null,
      // `{ handle, device, owner, cancellable }` while an approval for a
      // device's account signs (`owner`: a Safe board's, the owner it signs
      // with; `cancellable` once Reject reaches its device step).
      waiting: null,
      // `{ handle, timer }`: a cancel's notice the panel keeps a moment.
      notice: null,
      // The device waits holding the panel (`holdForDeviceWait`), and the
      // prompt message that waits off screen until the last ends.
      deviceWaits: new Set(),
      // The wallet send whose Ledger signs (`holdForDeviceWait`): `{ token,
      // summary, cancel }`, its line and Cancel in the panel.
      ledgerSend: null,
      // Callers waiting for the holds to end (`whenUnheld`).
      unheldWaiters: new Set(),
      queued: null,
      // The `page:prompt` message the shown prompt came in, to queue it again.
      shownPayload: null,
      // The hash-only warning up in the waiting state: `{ handle, target,
      // warning, report }`, `target` the approval it is for (LDG-3's PR 11).
      hashOnly: null,
      armedAt: -Infinity,
      top: DEFAULT_TOP,
      bounds: null,
    };
    byWindow.set(windowId, record);
    byContents.set(record.contentsId, record);
    lock(contents);
    safely(() => view.setVisible(false));
    // Room for the panel beside some content, whatever the chrome asks for.
    safely(() => {
      const [minWidth, minHeight] = window.getMinimumSize?.() || [0, 0];
      window.setMinimumSize(Math.max(minWidth, MIN_WINDOW_SIZE[0]), Math.max(minHeight, MIN_WINDOW_SIZE[1]));
    });
    window.contentView.addChildView(view);
    layout(record);
    const relayout = () => layout(record);
    for (const event of ['resize', 'enter-full-screen', 'leave-full-screen']) window.on(event, relayout);
    // A document that has gone answers nothing until its replacement says
    // it is ready, and the prompt is sent to it again.
    contents.on('render-process-gone', () => {
      record.ready = false;
      record.report = null;
      safely(() => contents.reload());
    });
    // A committed document of its own (main's reload, or a load main didn't
    // make) is a new document: it says when it is ready. A navigation that
    // was refused never commits.
    contents.on('did-navigate', () => {
      record.ready = false;
      record.report = null;
    });
    // A hidden panel never keeps the keyboard: a view takes focus as its
    // document loads, and the chrome's keys (its shortcuts, the address
    // bar) would go to a panel nobody sees. Focus goes back to the chrome,
    // as when the panel hides.
    const releaseFocus = () => {
      if (!record.visible && safely(() => contents.isFocused(), false)) safely(() => record.window.webContents.focus());
    };
    contents.on('focus', releaseFocus);
    contents.on('did-finish-load', releaseFocus);
    window.on('focus', releaseFocus);
    contents.once('destroyed', () => {
      forget(record);
      if (!safely(() => window.isDestroyed(), true)) safely(() => onLost(windowId));
    });
    window.once('closed', () => {
      forget(record);
      safely(() => {
        if (!contents.isDestroyed()) contents.close();
      });
    });
    contents.loadFile(APPROVALS_HTML).catch((err) => {
      log.warn?.(`[approvals] the approvals document did not load: ${err?.message || err}`);
      // A panel that never loads answers nothing: its window's prompts close.
      if (!safely(() => window.isDestroyed(), true)) safely(() => onLost(windowId));
    });
    trace({ kind: 'attached', window: windowId, contents: record.contentsId });
    return record;
  }

  /**
   * A prompt message for window `windowId` (`page-requests.js` routes
   * `page:prompt`, `page:prompt-hidden` and `page:prompt-closed` here).
   * Which prompt shows is main's state, recorded before the document hears.
   */
  function send(windowId, channel, payload) {
    const record = byWindow.get(windowId);
    if (!record) return;
    const handle = payload?.handle;
    if (channel === CHANNELS.PROMPT && record.deviceWaits.size > 0) {
      // A device wait holds the panel: the prompt waits off screen.
      record.queued = payload;
      trace({ kind: 'prompt-queued', window: windowId, handle });
      return;
    }
    if (record.queued?.handle === handle && (channel === CHANNELS.HIDDEN || channel === CHANNELS.CLOSED)) {
      record.queued = null;
      trace({ kind: 'queued-dropped', window: windowId, handle, channel });
      if (channel === CHANNELS.HIDDEN) return;
    }
    if (channel === CHANNELS.PROMPT) {
      lastRevision += 1;
      const { message, view, parts } = promptDelivery(payload, lastRevision);
      record.shown = message;
      record.shownPayload = payload;
      record.shownView = view;
      record.parts = parts;
      record.revision = lastRevision;
      record.report = null;
      record.waiting = null;
      dropNotice(record);
      endHashOnly(record);
      show(record);
      trace({ kind: 'prompt', window: windowId, handle, revision: lastRevision, parts: parts ? parts.length : 0 });
      deliver(record, CHANNELS.PROMPT, message);
    } else if (channel === CHANNELS.HIDDEN) {
      if (record.shown?.handle !== handle) return;
      record.shown = null;
      record.shownPayload = null;
      record.shownView = null;
      record.parts = null;
      record.report = null;
      trace({ kind: 'hidden', window: windowId, handle });
      deliver(record, CHANNELS.HIDDEN, { handle });
      hide(record);
    } else if (channel === CHANNELS.CLOSED) {
      if (record.shown?.handle === handle) {
        record.shown = null;
        record.shownPayload = null;
        record.shownView = null;
        record.parts = null;
        record.report = null;
        // Approved for a device: the panel stays up while it signs.
        if (record.waiting?.handle !== handle) hide(record);
      }
      trace({ kind: 'closed', window: windowId, handle });
      deliver(record, CHANNELS.CLOSED, { handle, reason: payload?.reason });
    } else if (channel === CHANNELS.WAITING) {
      // The approved request's device step can be cancelled now: only for
      // the approval the panel says to confirm.
      if (!record.waiting || record.waiting.handle !== handle) return;
      record.waiting.cancellable = true;
      trace({ kind: 'waiting', window: windowId, handle });
      deliver(record, CHANNELS.WAITING, { handle });
    }
  }

  /**
   * A wallet send's device wait in window `windowId` (wallet/wallet-ipc.js,
   * for a Ledger account, while the device signs): until the returned
   * release is called, that window's panel shows no prompt. The prompt it
   * shows now, if any, goes back off screen with it, and a cancel's notice
   * goes; a prompt that comes meanwhile waits there too. When the last wait
   * is released, the prompt that waits shows, as any prompt shows (a
   * revision of its own, main's input delay started afresh). The release is
   * idempotent, and a no-op once the window has gone.
   */
  function holdForDeviceWait(windowId, { summary = null, cancel = null } = {}) {
    const record = Number.isInteger(windowId) ? byWindow.get(windowId) : null;
    if (!record) return () => {};
    const token = {};
    record.deviceWaits.add(token);
    trace({ kind: 'device-wait', window: windowId, on: true });
    if (typeof cancel === 'function') {
      record.ledgerSend = { token, summary: typeof summary === 'string' ? summary.slice(0, 200) : null, cancel };
      deliver(record, CHANNELS.LEDGER_SEND, { summary: record.ledgerSend.summary });
    }
    if (record.notice) {
      dropNotice(record);
      if (!record.shown && !record.waiting) hide(record);
    }
    if (record.shown) {
      const handle = record.shown.handle;
      record.queued = record.shownPayload;
      record.shown = null;
      record.shownPayload = null;
      record.shownView = null;
      record.parts = null;
      record.report = null;
      trace({ kind: 'prompt-queued', window: windowId, handle });
      deliver(record, CHANNELS.HIDDEN, { handle });
      if (!record.waiting && !record.notice) hide(record);
    }
    return () => {
      if (!record.deviceWaits.delete(token)) return;
      trace({ kind: 'device-wait', window: windowId, on: false });
      if (record.ledgerSend?.token === token) {
        record.ledgerSend = null;
        deliver(record, CHANNELS.LEDGER_SEND, { summary: null });
      }
      if (record.deviceWaits.size > 0) return;
      for (const waiter of [...record.unheldWaiters]) waiter();
      if (!record.queued || byWindow.get(windowId) !== record) return;
      const queued = record.queued;
      record.queued = null;
      send(windowId, CHANNELS.PROMPT, queued);
    };
  }

  /**
   * Resolves once no wallet send's Ledger holds window `windowId`'s panel
   * (`holdForDeviceWait`): at once when none does, or when the window has
   * gone. An x402 auto-payment from a device account waits here before it
   * is authorized (x402/sign-flow.js), so its deadline starts when it can
   * be signed.
   */
  function whenUnheld(windowId) {
    const record = Number.isInteger(windowId) ? byWindow.get(windowId) : null;
    if (!record || record.deviceWaits.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const waiter = () => {
        record.unheldWaiters.delete(waiter);
        resolve();
      };
      record.unheldWaiters.add(waiter);
    });
  }

  /** Whether a wallet send's Ledger holds window `windowId`'s panel now (`holdForDeviceWait`). */
  function isHeld(windowId) {
    const record = Number.isInteger(windowId) ? byWindow.get(windowId) : null;
    return Boolean(record && record.deviceWaits.size > 0);
  }

  /**
   * `approvals:ledger-cancel` from a window's own document: the Cancel on
   * its line for the wallet send whose Ledger signs, through main, as the
   * send screen's own Cancel (wallet-ipc.js `cancelSend`).
   */
  function ledgerCancelFrom(event) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.LEDGER_CANCEL, reason);
    const ledgerSend = record.ledgerSend;
    if (!ledgerSend) return { ok: false, reason: 'not-waiting' };
    trace({ kind: 'ledger-cancel', window: record.windowId });
    try {
      ledgerSend.cancel();
    } catch {
      return { ok: false, reason: 'failed' };
    }
    return { ok: true };
  }

  /**
   * Another of main's views at the panel's place (the phone panel) came on
   * top of window `windowId`'s panel (`covering` true) or went (false): the
   * prompt shown under it was out of sight, so main's input delay, and the
   * document's, start again. While it covers the panel, the panel's
   * hash-only warning isn't on screen; once it goes, the panel looks again.
   */
  function rearm(windowId, covering = null) {
    const record = byWindow.get(windowId);
    if (!record) return false;
    if (typeof covering === 'boolean') record.phoneCovers = covering;
    if (record.phoneCovers && record.hashOnly?.settle) record.hashOnly.stale = true;
    if (!record.phoneCovers) lookAgainAtHashOnly(record);
    if (!record.shown) return false;
    arm(record);
    trace({ kind: 'rearmed', window: windowId, handle: record.shown.handle });
    deliver(record, CHANNELS.MOVED, null);
    return true;
  }

  function dropNotice(record) {
    if (!record.notice) return;
    if (record.notice.timer !== null) clearTimer(record.notice.timer);
    record.notice = null;
  }

  /**
   * The device's wait for `handle` is over (its request answered): the
   * panel goes, unless it shows a prompt, or a cancel's notice for that
   * handle, which it keeps for NOTICE_MS.
   */
  function waitOver(record, handle) {
    const notice = record.notice;
    if (notice && notice.handle === handle && !record.shown) {
      notice.timer = setTimer(() => {
        if (record.notice !== notice) return;
        record.notice = null;
        if (!record.shown && !record.waiting) hide(record);
      }, NOTICE_MS);
      return;
    }
    if (!record.shown) hide(record);
  }

  /**
   * The record of the window whose approvals document sent `event`, or why
   * not: the exact webContents main created for it, its main frame, not
   * detached, still on the packaged file.
   */
  function senderOf(event) {
    let sender;
    let frame;
    try {
      sender = event?.sender;
      frame = event?.senderFrame;
    } catch {
      return { reason: 'no-sender' };
    }
    const record = Number.isInteger(sender?.id) ? byContents.get(sender.id) : null;
    if (!record || record.contents !== sender) return { reason: 'not-the-view' };
    try {
      if (sender.isDestroyed()) return { reason: 'not-the-view' };
      if (!frame || frame.detached) return { reason: 'detached' };
      if (frame !== sender.mainFrame) return { reason: 'sub-frame' };
      if (frame.url !== APPROVALS_URL) return { reason: 'navigated' };
    } catch {
      return { reason: 'detached' };
    }
    return { record };
  }

  function refused(channel, reason) {
    trace({ kind: 'sender-refused', channel, reason });
    return { ok: false, reason };
  }

  /** `approvals:ready`: the document listens now; send it what shows. */
  function ready(event) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.READY, reason);
    record.ready = true;
    record.report = null;
    trace({ kind: 'ready', window: record.windowId });
    deliver(record, CHANNELS.THEME, { theme: safely(() => themeSetting(), 'system') });
    if (record.ledgerSend) deliver(record, CHANNELS.LEDGER_SEND, { summary: record.ledgerSend.summary });
    if (record.shown) {
      arm(record);
      deliver(record, CHANNELS.PROMPT, record.shown);
    }
    return { ok: true };
  }

  /**
   * `approvals:shown { handle, revision }`: the prompt main shows is on
   * screen. Every report names the revision it rendered: one for an earlier
   * delivery under the same handle counts for nothing, whether its view came
   * whole or in parts (APS-4).
   */
  function shown(event, payload) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.SHOWN, reason);
    const handle = isPlainObject(payload) ? payload.handle : undefined;
    const revision = isPlainObject(payload) ? payload.revision : undefined;
    if (
      typeof handle !== 'string' ||
      record.shown?.handle !== handle ||
      !Number.isInteger(revision) ||
      revision !== record.revision
    ) {
      trace({ kind: 'shown-ignored', window: record.windowId, handle, revision });
      return { ok: false, reason: 'not-shown' };
    }
    record.report = { handle, at: now() };
    trace({ kind: 'shown', window: record.windowId, handle, revision: record.revision, at: record.report.at });
    safely(() => onShown(record.windowId, handle));
    return { ok: true };
  }

  /**
   * `approvals:decide { handle, approve, choices }` from a window's own
   * document, for the handle main shows it at this moment. An approval
   * counts only once 500 ms have passed since the document reported that
   * prompt shown, and since main last showed or moved the panel.
   */
  async function decideFrom(event, payload) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.DECIDE, reason);
    const out = (result) => {
      trace({ kind: 'decide', window: record.windowId, ok: result.ok === true, reason: result.reason });
      return result;
    };
    if (!isPlainObject(payload) || typeof payload.handle !== 'string' || typeof payload.approve !== 'boolean') {
      return out({ ok: false, reason: 'invalid' });
    }
    if (record.shown?.handle !== payload.handle) return out({ ok: false, reason: 'not-shown' });
    if (payload.approve) {
      const report = record.report;
      if (!report || report.handle !== payload.handle) return out({ ok: false, reason: 'not-reported' });
      const at = now();
      if (at - report.at < INPUT_DELAY_MS || at - record.armedAt < INPUT_DELAY_MS) {
        return out({ ok: false, reason: 'too-soon' });
      }
    }
    // Approved for an account that signs on a device: the panel keeps
    // saying where to confirm until the request is answered.
    const device = payload.approve ? deviceOf({ kind: record.shown.kind, view: record.shownView }, payload.choices) : null;
    if (device) {
      const owner = BOARDS.has(record.shown.kind) && Number.isSafeInteger(payload.choices?.owner) ? payload.choices.owner : null;
      record.waiting = { handle: payload.handle, device, owner };
    }
    let result;
    try {
      result = await decide(record.windowId, payload);
    } catch {
      result = { ok: false, reason: 'failed' };
    }
    if (device && record.waiting?.handle === payload.handle) {
      record.waiting = null;
      endHashOnly(record);
      waitOver(record, payload.handle);
    }
    return out(isPlainObject(result) ? result : { ok: false, reason: 'failed' });
  }

  /**
   * `approvals:cancel { handle }` from a window's own document: Reject for
   * the approval the panel says to confirm on a Ledger, once main has said
   * its device step can be cancelled (`page:prompt-waiting`). Main cancels
   * the device's request and answers the page rejected; the panel keeps
   * the notice main answers with for a moment after.
   */
  async function cancelFrom(event, payload) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.CANCEL, reason);
    const out = (result) => {
      trace({ kind: 'cancel', window: record.windowId, ok: result.ok === true, reason: result.reason });
      return result;
    };
    if (!isPlainObject(payload) || typeof payload.handle !== 'string') return out({ ok: false, reason: 'invalid' });
    const { handle } = payload;
    const waiting = record.waiting;
    if (!waiting || waiting.handle !== handle || waiting.cancellable !== true) {
      return out({ ok: false, reason: 'not-waiting' });
    }
    // Held before the request is answered, so the end of the wait keeps
    // the panel for it.
    dropNotice(record);
    const notice = { handle, timer: null };
    record.notice = notice;
    let result;
    try {
      result = await cancel(record.windowId, { handle });
    } catch {
      result = { ok: false, reason: 'failed' };
    }
    const ok = isPlainObject(result) && result.ok === true;
    if (!ok && record.notice === notice) {
      dropNotice(record);
      // The wait ended meanwhile (the device answered first): the panel
      // goes, as the end of the wait would have taken it.
      if (record.waiting?.handle !== handle && !record.shown) hide(record);
    }
    if (!ok) return out(isPlainObject(result) ? result : { ok: false, reason: 'failed' });
    return out({ ok: true, notice: typeof result.notice === 'string' ? result.notice : '' });
  }

  /**
   * `approvals:view-part { handle, revision, index }` from a window's own
   * document: one part of the view of the prompt main shows it at this
   * moment, when that view came in parts, for that very revision (APS-4).
   */
  function viewPart(event, payload) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.VIEW_PART, reason);
    if (
      !isPlainObject(payload) ||
      typeof payload.handle !== 'string' ||
      !Number.isInteger(payload.revision) ||
      !Number.isInteger(payload.index)
    ) {
      return { ok: false, reason: 'invalid' };
    }
    const { handle, revision, index } = payload;
    if (record.shown?.handle !== handle) return { ok: false, reason: 'not-shown' };
    // The prompt changed under the same handle since the document was sent
    // this revision, whether the new view came whole or in parts: nothing
    // of the new one goes to a read of the old, and the old read is dropped
    // rather than shown as the fixed error. Before asking whether the
    // current view has parts at all.
    if (revision !== record.revision) {
      trace({ kind: 'view-part-stale', window: record.windowId, handle, revision, index });
      return { ok: false, reason: 'stale' };
    }
    if (!record.parts) return { ok: false, reason: 'invalid' };
    const part = record.parts[index];
    if (typeof part !== 'string') return { ok: false, reason: 'invalid' };
    trace({ kind: 'view-part', window: record.windowId, handle, revision, index });
    return { ok: true, part };
  }

  /**
   * The hash-only warning (LDG-3's PR 11) in window `windowId`'s waiting
   * state, for the approval `target` names (`waitsFor`), until `signal`
   * aborts: resolves true once the document reports it on screen, false
   * if it ends first. Null when no such approval waits there (the caller
   * shows the chrome's notice instead).
   */
  function presentHashOnly(windowId, target, { domainSeparator, structHash } = {}, signal = null) {
    const record = byWindow.get(windowId);
    if (!record?.ready || !waitsFor(record.waiting, target)) return null;
    if (!(signal instanceof AbortSignal) || signal.aborted) return null;
    if (!HASH.test(domainSeparator ?? '') || !HASH.test(structHash ?? '')) return null;
    endHashOnly(record);
    lastWarning += 1;
    // The approval it is for, as the target named it: its report counts
    // only while that same approval waits.
    const owner = Number.isSafeInteger(target.owner) ? { owner: target.owner } : {};
    const entry = {
      handle: record.waiting.handle,
      target: Object.freeze({ handle: target.handle, ...owner }),
      warning: lastWarning,
      hashes: Object.freeze({ domainSeparator, structHash }),
      // Main's look at the panel while the warning waits (`watchFront`), and
      // whether the panel went out of front since it was sent.
      poll: null,
      stale: false,
      settle: null,
    };
    const shown = new Promise((resolve) => {
      entry.settle = resolve;
    });
    const settle = (value) => {
      const done = entry.settle;
      entry.settle = null;
      done?.(value);
    };
    entry.report = () => settle(true);
    entry.end = () => settle(false);
    record.hashOnly = entry;
    trace({ kind: 'hash-only', window: windowId, handle: entry.handle, warning: entry.warning });
    deliver(record, CHANNELS.HASH_ONLY, { handle: entry.handle, warning: entry.warning, domainSeparator, structHash });
    watchFront(record, entry);
    signal.addEventListener(
      'abort',
      () => {
        if (record.hashOnly === entry) endHashOnly(record);
        settle(false);
      },
      { once: true }
    );
    return shown;
  }

  // The panel out of front, which its own page can't see: the phone panel
  // at its place, a native dialog Freedom opened over its window
  // (windows/native-dialogs.js), or its window without the focus (a native
  // window over it, Freedom's own or another application's, normally takes
  // it) or not taking input (a platform modal may disable it instead).
  const panelCovered = (record) =>
    record.phoneCovers === true ||
    safely(() => dialogs.covered(record.windowId), true) ||
    safely(() => windowFocused(record.window), false) !== true ||
    safely(() => windowEnabled(record.window), false) !== true;
  const panelInFront = (record) =>
    record.visible && safely(() => windowShows(record.window), false) && !panelCovered(record);

  // While a warning waits for its report, main looks at the panel every
  // `FRONT_POLL_MS`: not every way out of front or back says so (a sheet
  // over a macOS window takes its focus and gives it back with no event).
  // Out of front, the warning is stale; back, it is sent again.
  function watchFront(record, entry) {
    if (entry.poll || !entry.settle) return;
    const tick = () => {
      entry.poll = null;
      if (!entry.settle || record.hashOnly !== entry) return;
      if (!panelInFront(record)) entry.stale = true;
      else if (entry.stale) lookAgainAtHashOnly(record);
      entry.poll = setTimer(tick, FRONT_POLL_MS);
    };
    entry.poll = setTimer(tick, FRONT_POLL_MS);
  }

  // The panel back in front (the phone panel went, the last dialog over
  // its window closed, its window got the focus): a warning still waiting
  // for its report is sent again, as a new warning, so the panel looks
  // again (it stops looking once it has reported) and a report measured
  // before no longer counts.
  function lookAgainAtHashOnly(record) {
    const entry = record.hashOnly;
    if (!entry?.settle || !panelInFront(record)) return;
    entry.stale = false;
    lastWarning += 1;
    entry.warning = lastWarning;
    trace({ kind: 'hash-only-again', window: record.windowId, handle: entry.handle, warning: entry.warning });
    deliver(record, CHANNELS.HASH_ONLY, { handle: entry.handle, warning: entry.warning, ...entry.hashes });
  }

  const backInFront = (windowId) => {
    for (const record of byWindow.values()) {
      if (windowId === null || record.windowId === windowId) lookAgainAtHashOnly(record);
    }
  };
  safely(() => dialogs.onUncovered(backInFront));
  safely(() => onWindowFocus(backInFront));

  // Out of front by an event (its window lost the focus, a dialog opened
  // over it): the warning there is stale.
  const outOfFront = (windowId) => {
    for (const record of byWindow.values()) {
      if (record.hashOnly?.settle && (windowId === null || record.windowId === windowId)) record.hashOnly.stale = true;
    }
  };
  safely(() => dialogs.onCovered(outOfFront));
  safely(() => onWindowBlur(outOfFront));

  // The warning up, taken down: its approval stopped waiting, another took
  // over, or its operation ended.
  function endHashOnly(record) {
    const entry = record.hashOnly;
    if (!entry) return;
    record.hashOnly = null;
    if (entry.poll) {
      clearTimer(entry.poll);
      entry.poll = null;
    }
    entry.end();
    trace({ kind: 'hash-only-ended', window: record.windowId, handle: entry.handle, warning: entry.warning });
    deliver(record, CHANNELS.HASH_ONLY, { handle: entry.handle, warning: null });
  }

  /**
   * `approvals:hash-only-shown { handle, warning }` from a window's own
   * document: the warning main sent last is on screen, while the approval
   * it was sent for still waits (`waitsFor`, every identity its target
   * named), the panel and its window show, and the panel is in front and
   * has been since the warning was sent (`panelCovered`, `stale`: such a
   * report is turned down, and asked for again once it is).
   */
  function hashOnlyShown(event, payload) {
    const { record, reason } = senderOf(event);
    if (!record) return refused(CHANNELS.HASH_ONLY_SHOWN, reason);
    const entry = record.hashOnly;
    if (
      !isPlainObject(payload) ||
      Object.keys(payload).length !== 2 ||
      !entry ||
      payload.handle !== entry.handle ||
      payload.warning !== entry.warning ||
      !waitsFor(record.waiting, entry.target)
    ) {
      trace({ kind: 'hash-only-ignored', window: record.windowId });
      return { ok: false, reason: 'not-shown' };
    }
    if (!record.visible || !safely(() => windowShows(record.window), false)) {
      trace({ kind: 'hash-only-hidden', window: record.windowId, handle: entry.handle });
      entry.stale = true;
      return { ok: false, reason: 'hidden' };
    }
    // Out of front now: what the panel measured is not what counts. Sent
    // again once the panel is back in front.
    if (panelCovered(record)) {
      trace({ kind: 'hash-only-covered', window: record.windowId, handle: entry.handle });
      entry.stale = true;
      return { ok: false, reason: 'covered' };
    }
    // In front now, but out of front since it was measured: sent again at
    // once, for a fresh measurement (the relay's wait goes on; the next
    // look may be too late).
    if (entry.stale) {
      trace({ kind: 'hash-only-covered', window: record.windowId, handle: entry.handle });
      lookAgainAtHashOnly(record);
      return { ok: false, reason: 'covered' };
    }
    trace({ kind: 'hash-only-shown', window: record.windowId, handle: entry.handle, warning: entry.warning });
    entry.report();
    return { ok: true };
  }

  /**
   * `page:approvals-anchor { top }` from a window's chrome: where its content
   * area starts. Clamped, so the panel stays beside the content, below the
   * toolbar, wherever the chrome says it is.
   */
  function anchor(event, payload) {
    const windowId = safely(() => chromeWindowOf(event?.sender), null);
    const record = Number.isInteger(windowId) ? byWindow.get(windowId) : null;
    if (!record || !isPlainObject(payload) || typeof payload.top !== 'number') return false;
    record.top = clampTop(payload.top);
    layout(record);
    // A chrome that reports its anchor has just started (or moved): it
    // learns whether the panel shows now.
    tellChrome(record);
    return true;
  }

  function register(ipcMain) {
    onThemeChange((theme) => {
      for (const record of byWindow.values()) deliver(record, CHANNELS.THEME, { theme });
    });
    ipcMain.on(CHANNELS.READY, (event) => {
      ready(event);
    });
    ipcMain.on(CHANNELS.SHOWN, (event, payload) => {
      shown(event, payload);
    });
    ipcMain.handle(CHANNELS.DECIDE, (event, payload) => decideFrom(event, payload));
    ipcMain.handle(CHANNELS.VIEW_PART, (event, payload) => viewPart(event, payload));
    ipcMain.handle(CHANNELS.CANCEL, (event, payload) => cancelFrom(event, payload));
    ipcMain.handle(CHANNELS.LEDGER_CANCEL, (event) => ledgerCancelFrom(event));
    ipcMain.on(CHANNELS.HASH_ONLY_SHOWN, (event, payload) => {
      hashOnlyShown(event, payload);
    });
    ipcMain.on(CHANNELS.ANCHOR, (event, payload) => {
      anchor(event, payload);
    });
  }

  /**
   * For the E2E's early-input probe: the prompt the window shows, sent to
   * its document again as `ready` sends it, so the document renders it
   * afresh and reports it again; main's delay starts again too.
   */
  function reshow(windowId) {
    const record = byWindow.get(windowId);
    if (!record?.ready || !record.shown) return false;
    record.report = null;
    arm(record);
    trace({ kind: 'reshow', window: windowId, handle: record.shown.handle });
    deliver(record, CHANNELS.PROMPT, record.shown);
    return true;
  }

  /** For tests and diagnostics: each window's panel. */
  function state() {
    const out = {};
    for (const [windowId, record] of byWindow) {
      out[windowId] = {
        contents: record.contentsId,
        ready: record.ready,
        visible: record.visible,
        bounds: record.bounds ? { ...record.bounds } : null,
        top: record.top,
        shown: record.shown ? record.shown.handle : null,
        parts: record.parts ? record.parts.length : 0,
        revision: record.revision,
        reported: record.report ? record.report.handle : null,
        waiting: record.waiting ? record.waiting.device : null,
        cancellable: record.waiting?.cancellable === true,
        notice: record.notice ? record.notice.handle : null,
        hashOnly: record.hashOnly ? record.hashOnly.warning : null,
        deviceWaits: record.deviceWaits.size,
        queued: record.queued ? record.queued.handle : null,
        ledgerSend: record.ledgerSend ? record.ledgerSend.summary ?? '' : null,
      };
    }
    return out;
  }

  return {
    attach,
    send,
    ready,
    shown,
    decide: decideFrom,
    cancel: cancelFrom,
    viewPart,
    anchor,
    register,
    reshow,
    state,
    serve,
    presentHashOnly,
    hashOnlyShown,
    holdForDeviceWait,
    whenUnheld,
    isHeld,
    ledgerCancel: ledgerCancelFrom,
    rearm,
  };
}

// The app's one instance, and its test hooks: inert until the E2E harness
// enables them (test-harness.js, only under FREEDOM_TEST_MODE).
const sharedHooks = {};
let shared = null;

function getApprovalsDocuments() {
  if (!shared) {
    const settings = require('../settings-store');
    shared = createApprovalsDocuments({
      // Held only by the E2E's early-input probe (`holdDecisions`), after
      // main's own checks: a click its host's latency made late is refused,
      // and probed again, rather than deciding the prompt.
      decide: (windowId, payload) =>
        sharedHooks.holdDecisions === true
          ? Promise.resolve({ ok: false, reason: 'held' })
          : require('../page/page-requests').getPageRequests().decideInWindow(windowId, payload),
      cancel: (windowId, payload) => require('../page/page-requests').getPageRequests().cancelInWindow(windowId, payload),
      onLost: (windowId) => require('../page/page-requests').getPageRequests().panelGone(windowId),
      onShown: (windowId, handle) => require('../page/page-requests').getPageRequests().promptShown(windowId, handle),
      themeSetting: () => settings.loadSettings().theme,
      onThemeChange: (listener) =>
        settings.onSettingsChanged((merged, previous) => {
          if (merged?.theme !== previous?.theme) listener(merged?.theme);
        }),
      onTrace: (entry) => sharedHooks.onTrace?.(entry),
      log: require('../logger'),
    });
  }
  return shared;
}

/** The window's approvals document (mainWindow.js). */
function attachApprovalsDocument(window) {
  return getApprovalsDocuments().attach(window);
}

/**
 * A wallet send's Ledger signing in the chrome window of `contents`: until
 * the returned release is called, that window's approvals panel shows no
 * prompt (`holdForDeviceWait`) and the deadlines of the page prompts
 * waiting in front are paused (page-requests.js). `summary` ("Send 0.01
 * xDAI") and `cancel` (the send's Cancel through main) make the line that
 * the panel, and a phone panel showing a code, show meanwhile. The
 * release is idempotent.
 */
function holdApprovalsForDeviceWait(contents, { summary = null, cancel = null } = {}) {
  const windowId = safely(() => defaultChromeWindowOf(contents), null);
  if (!Number.isInteger(windowId)) return () => {};
  const info = { summary, cancel };
  const releases = [];
  try {
    releases.push(require('../page/page-requests').getPageRequests().holdForDeviceWait(windowId, info));
  } catch {
    // No page requests yet: the panel alone.
    releases.push(safely(() => getApprovalsDocuments().holdForDeviceWait(windowId, info), () => {}));
  }
  releases.push(safely(() => require('../wallet/remote/phone-panel').getPhonePanels().ledgerSend(windowId, info), () => {}));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const release of releases) safely(() => release());
  };
}

/** Resolves once no wallet send's Ledger holds window `windowId` (`whenUnheld`). */
function whenLedgerHoldEnds(windowId) {
  // No panel made yet: no window holds one.
  if (!shared) return Promise.resolve();
  try {
    return shared.whenUnheld(windowId);
  } catch {
    return Promise.resolve();
  }
}

/**
 * Whether a wallet send's Ledger holds window `windowId` now (`isHeld`),
 * read in the caller's turn: an x402 auto-payment from a device account
 * checks it again in the very turn it is authorized (x402/sign-flow.js).
 */
function ledgerHeldNow(windowId) {
  if (!shared) return false;
  try {
    return shared.isHeld(windowId) === true;
  } catch {
    return false;
  }
}

/** The `approvals:*` handlers and the chrome's anchor. */
function registerApprovalsIpc(ipcMain = require('electron').ipcMain) {
  getApprovalsDocuments().register(ipcMain);
  return true;
}

/** Test only: what the harness exposes to specs (test-harness.js). */
function enableApprovalsTestHooks() {
  const trace = [];
  sharedHooks.onTrace = (entry) => {
    trace.push(entry);
    if (trace.length > 1000) trace.shift();
  };
  return {
    trace,
    // Refuse every decision that passes main's checks, while on.
    holdDecisions: (on) => {
      sharedHooks.holdDecisions = on === true;
    },
    reshow: (windowId) => getApprovalsDocuments().reshow(windowId),
    state: () => getApprovalsDocuments().state(),
    partition: PARTITION,
    url: APPROVALS_URL,
    csp: CSP,
  };
}

module.exports = {
  CHANNELS,
  DOCUMENT_CHANNELS,
  CSP,
  PARTITION,
  APPROVALS_HTML,
  APPROVALS_URL,
  PRELOAD,
  FILES,
  INPUT_DELAY_MS,
  PANEL_WIDTH,
  DEFAULT_TOP,
  MAX_TOP,
  MIN_PANEL_WIDTH,
  MIN_PANEL_HEIGHT,
  MIN_WINDOW_SIZE,
  MAX_VIEW_BYTES,
  MAX_PARTED_VIEW_BYTES,
  VIEW_PART_UNITS,
  NOTICE_MS,
  WEB_PREFERENCES,
  ownFile,
  outgoingPrompt,
  promptDelivery,
  viewParts,
  panelBounds,
  panelFits,
  clampTop,
  createApprovalsDocuments,
  getApprovalsDocuments,
  attachApprovalsDocument,
  registerApprovalsIpc,
  holdApprovalsForDeviceWait,
  whenLedgerHoldEnds,
  ledgerHeldNow,
  enableApprovalsTestHooks,
};

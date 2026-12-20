'use strict';

/**
 * The phone panel (freedom-core design 0012, "The phone panel (PHN-3)").
 *
 * Every phone job's openlv session, and the QR that carries it, runs here:
 * a `WebContentsView` main owns in each chrome window, out of the chrome's
 * reach. Until PHN-3 the session lived in the chrome renderer, which could
 * put a request of its own on the phone and keep the answer. The chrome
 * now never holds a signing job's, a payment's or a Safe owner's job's
 * request or answer, nor any session's URI (bridge.js relays to the panel;
 * the chrome keeps only its connect call and that call's cancel).
 *
 * - **One per window,** made the first time a job goes to it (`panelFor`)
 *   and kept until the window closes. It is added to the window's
 *   `contentView` above the chrome's view and the approvals document, and
 *   added again each time it shows, so it stays on top. Hidden while no
 *   job of its own is open.
 * - **Its document** (`renderer/phone/phone.html`, its scripts and styles,
 *   the chrome's colour tokens and `renderer/vendor/openlv.esm.js`) runs
 *   sandboxed and isolated, with no Node, no `<webview>`, no preload in
 *   sub-frames, and `backgroundThrottling: false` so a hidden or covered
 *   panel keeps its session's timers. Its preload has the panel's calls
 *   and nothing else (phone-preload.js).
 * - **Its own in-memory partition** (`freedom-phone`): the `file:` handler
 *   serves only the document's files, each with the CSP below; the request
 *   filter cancels every request but those files and a WebSocket to one of
 *   the signaling relays; every permission and download is refused.
 * - **The relays** are the three public MQTT brokers the chrome's broker
 *   probed before PHN-3, or the one `FREEDOM_OPENLV_SIGNALING` names. Main
 *   holds the list, builds the CSP's `connect-src` and the filter from it,
 *   and gives it to the document with each job. Neither the CSP nor the
 *   filter reaches WebRTC's own traffic (ICE, STUN, the peer link).
 * - **Navigation, popups and `<webview>`** are refused, as for the
 *   approvals document.
 * - **The sender check** (`senderOf`): the exact webContents main made for
 *   a window's panel, its main frame, not detached, on the packaged file.
 *   The IPC sender policy's `phone` tier admits only that file's top frame
 *   to the `phone:*` channels (ipc-sender-policy.js).
 * - **Where it shows:** the approvals panel's place, at the side of the
 *   content area below the toolbar (`panelBounds`), from the chrome's anchor
 *   (`page:approvals-anchor`), clamped as for that panel.
 * - **Which job shows** is the bridge's choice (its tiers, first in, first
 *   out), told to the document with `phone:show { jobId }`; with none, the
 *   panel hides.
 * - **While a wallet send's Ledger signs** in the window (wallet-ipc.js
 *   `ledgerTurn`), a code already up stays up, usable, and the panel shows
 *   a line with that send's own Cancel (`ledgerSend`, `phone:ledger-send`
 *   to the document, `phone:ledger-cancel` back), since it covers the send
 *   screen. A new x402 auto-payment from a phone waits for the Ledger
 *   before it is authorized (x402/sign-flow.js).
 * - **When the panel comes on top of the approvals panel or goes** (shown,
 *   hidden, or removed with its renderer), the approvals panel's input
 *   delay starts again (`onCoverChange(windowId, covering)`), since its
 *   prompt was out of sight; while it covers the panel, the panel's
 *   hash-only warning doesn't count as on screen.
 * - **Lifecycle:** messages wait until the document says it is ready
 *   (`phone:ready`). When the window closes or the panel's renderer goes,
 *   the panel is dropped and `onGone` ends its jobs at once (bridge.js
 *   `endPanelJobs`); the next job gets a new panel, with a new `target`.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

const { panelBounds, clampTop } = require('../../approvals/approvals-document');

const RENDERER_DIR = path.resolve(__dirname, '..', '..', '..', 'renderer');
const PHONE_DIR = path.join(RENDERER_DIR, 'phone');
const PHONE_HTML = path.join(PHONE_DIR, 'phone.html');
const PHONE_URL = pathToFileURL(PHONE_HTML).href;
const PRELOAD = path.join(__dirname, 'phone-preload.js');

// No `persist:` prefix: the partition lives in memory and holds nothing.
const PARTITION = 'freedom-phone';

// Everything the partition serves.
const FILES = new Map([
  [PHONE_HTML, 'text/html; charset=utf-8'],
  [path.join(PHONE_DIR, 'phone.js'), 'text/javascript; charset=utf-8'],
  [path.join(PHONE_DIR, 'phone-session.js'), 'text/javascript; charset=utf-8'],
  [path.join(PHONE_DIR, 'phone-view.js'), 'text/javascript; charset=utf-8'],
  [path.join(PHONE_DIR, 'phone.css'), 'text/css; charset=utf-8'],
  [path.join(RENDERER_DIR, 'styles', 'variables.css'), 'text/css; charset=utf-8'],
  [path.join(RENDERER_DIR, 'vendor', 'openlv.esm.js'), 'text/javascript; charset=utf-8'],
]);

// Public signaling relays, in preference order (the spec default first).
// They carry only encrypted handshake frames, and the chosen relay rides in
// the QR, so the phone joins the same one.
const SIGNALING_RELAYS = Object.freeze([
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
]);
const RELAY_ENV = 'FREEDOM_OPENLV_SIGNALING';

const CHANNELS = Object.freeze({
  READY: 'phone:ready',
  JOB: 'phone:job',
  ABORT: 'phone:abort',
  SHOW: 'phone:show',
  REQUEST_SENT: 'phone:request-sent',
  RESPONSE: 'phone:response',
  QR: 'phone:qr',
  // A wallet send's Ledger signing in the window: main -> document
  // `{ summary }` (or `{ summary: null }`), and the document's Cancel for it.
  LEDGER_SEND: 'phone:ledger-send',
  LEDGER_CANCEL: 'phone:ledger-cancel',
});

// What the document sends main. The sender policy gives these to the phone
// panel's document alone (`ipc-sender-policy.js`).
const DOCUMENT_CHANNELS = Object.freeze([
  CHANNELS.READY,
  CHANNELS.REQUEST_SENT,
  CHANNELS.RESPONSE,
  CHANNELS.QR,
  CHANNELS.LEDGER_CANCEL,
]);

// The chrome's report of where its content area starts, shared with the
// approvals document (approvals-document.js), which clamps it the same way.
const ANCHOR = 'page:approvals-anchor';
// main -> the chrome: the panel shows or hides, for the chrome's layout
// (as the approvals document's, approvals-document.js PANEL_VISIBLE).
const PANEL_VISIBLE = 'page:panel-visible';

// Pinned, so a default change or a stray option can't weaken the renderer
// that holds the phone's sessions.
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
  // A hidden or covered panel keeps its session's timers.
  backgroundThrottling: false,
});

function safely(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** A relay URL's origin (`wss://host:port`), or null for anything but ws: and wss:. */
function relayOrigin(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/** The relays main gives the panel: `FREEDOM_OPENLV_SIGNALING`'s one, or the public three. */
function relaysFrom(env = process.env) {
  const override = env?.[RELAY_ENV];
  if (typeof override === 'string' && override !== '') {
    if (relayOrigin(override)) return [override];
    try {
      require('../../logger').warn(`[phone-panel] ${RELAY_ENV} is not a ws: or wss: URL; using the public relays`);
    } catch {
      // No logger (a unit test's environment).
    }
  }
  return [...SIGNALING_RELAYS];
}

/** The CSP the partition sends with every file, for `relays`. */
function cspFor(relays) {
  const origins = [...new Set(relays.map(relayOrigin).filter(Boolean))];
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    'img-src data:',
    `connect-src ${origins.length ? origins.join(' ') : "'none'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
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

/** Whether `url` is a WebSocket to one of `relays`' origins. */
function isRelaySocket(url, relays) {
  const origin = relayOrigin(url);
  return origin !== null && relays.some((relay) => relayOrigin(relay) === origin);
}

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
 * @param {() => string[]} [options.relays] the signaling relays (`relaysFrom`).
 * @param {(file: string) => Promise<Buffer>} [options.readFile]
 * @param {(contents: object) => number|null} [options.chromeWindowOf]
 * @param {() => string} [options.themeSetting] Settings > Appearance.
 * @param {(record: object, reason: string) => void} [options.onGone] the
 *   panel was dropped (its window closed, or its renderer went): end its jobs.
 * @param {(entry: object) => void} [options.onTrace] test hook.
 */
function createPhonePanels({
  WebContentsView = () => require('electron').WebContentsView,
  sessionFor = (partition) => require('electron').session.fromPartition(partition),
  relays = () => relaysFrom(),
  readFile = (file) => fs.promises.readFile(file),
  chromeWindowOf = defaultChromeWindowOf,
  themeSetting = () => 'system',
  onGone = () => {},
  onCoverChange = () => {},
  onTrace = () => {},
  log = console,
} = {}) {
  const byWindow = new Map(); // window id -> record
  // window id -> the wallet send whose Ledger signs there: `{ token,
  // summary, cancel }` (`ledgerSend`).
  const ledgerSends = new Map();
  const byContents = new Map(); // the view's webContents id -> record
  const tops = new Map(); // window id -> the chrome's anchor, clamped
  const preparedSessions = new WeakSet();

  const trace = (entry) => {
    try {
      onTrace(entry);
    } catch {
      // A test hook never changes what main does.
    }
  };

  const currentRelays = () => {
    const list = safely(() => relays(), null);
    return Array.isArray(list) ? list.filter((relay) => relayOrigin(relay) !== null) : [];
  };

  // The partition: its own files with the CSP, a WebSocket to a relay, and
  // nothing else.
  async function serve(request) {
    const file = request?.method === 'GET' || request?.method === undefined ? ownFile(request?.url) : null;
    if (!file) {
      trace({ kind: 'request-refused', url: String(request?.url || '').slice(0, 200) });
      return new Response(null, { status: 404 });
    }
    const body = await readFile(file);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': FILES.get(file),
        'content-security-policy': cspFor(currentRelays()),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    });
  }

  /** The request filter's decision: its files and a relay's WebSocket only. */
  function allowRequest(details) {
    const url = details?.url;
    return ownFile(url) !== null || isRelaySocket(url, currentRelays());
  }

  function prepareSession() {
    const ses = sessionFor(PARTITION);
    if (preparedSessions.has(ses)) return ses;
    preparedSessions.add(ses);
    ses.protocol.handle('file', (request) => serve(request));
    ses.webRequest.onBeforeRequest((details, callback) => {
      const allowed = allowRequest(details);
      trace({ kind: allowed ? 'request' : 'request-refused', url: String(details?.url || '').slice(0, 200) });
      callback({ cancel: !allowed });
    });
    ses.setPermissionRequestHandler?.((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler?.(() => false);
    ses.setDevicePermissionHandler?.(() => false);
    ses.on?.('will-download', (event) => event.preventDefault());
    ses.setSpellCheckerEnabled?.(false);
    return ses;
  }

  // Navigation and popups refused. Main's own loads don't pass here.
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

  function layout(record) {
    const bounds = panelBounds(contentSize(record), tops.get(record.windowId));
    record.bounds = bounds;
    safely(() => record.view.setBounds(bounds));
  }

  // The chrome lays out around the panel's place (tabs.js): it learns only
  // whether this panel is on screen, at each show and hide.
  function tellChrome(record) {
    safely(() => {
      if (!record.window.isDestroyed()) {
        record.window.webContents.send(PANEL_VISIBLE, { panel: 'phone', visible: record.visible });
      }
    });
  }

  function show(record) {
    layout(record);
    // Added again: the topmost view, above the chrome's and the approvals
    // document, whatever was added since.
    safely(() => record.window.contentView.addChildView(record.view));
    if (!record.visible) {
      record.visible = true;
      safely(() => record.view.setVisible(true));
      tellChrome(record);
      safely(() => onCoverChange(record.windowId, true));
    }
  }

  function hide(record) {
    if (!record.visible) return;
    record.visible = false;
    // Focus goes back to the chrome rather than to a view nobody sees.
    if (safely(() => record.contents.isFocused(), false)) safely(() => record.window.webContents.focus());
    safely(() => record.view.setVisible(false));
    tellChrome(record);
    safely(() => onCoverChange(record.windowId, false));
  }

  /**
   * A wallet send's Ledger signing in window `windowId` (`info`: its
   * `summary` and `cancel`): the window's panel shows a line with its
   * Cancel until the returned release is called. The release is idempotent.
   */
  function ledgerSend(windowId, { summary = null, cancel = null } = {}) {
    if (!Number.isInteger(windowId) || typeof cancel !== 'function') return () => {};
    const token = {};
    const entry = { token, summary: typeof summary === 'string' ? summary.slice(0, 200) : null, cancel };
    ledgerSends.set(windowId, entry);
    const record = byWindow.get(windowId);
    if (record) send(record, CHANNELS.LEDGER_SEND, { summary: entry.summary });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (ledgerSends.get(windowId)?.token !== token) return;
      ledgerSends.delete(windowId);
      const now = byWindow.get(windowId);
      if (now) send(now, CHANNELS.LEDGER_SEND, { summary: null });
    };
  }

  /** `phone:ledger-cancel` from a window's own panel: that send's Cancel, through main. */
  function ledgerCancel(event) {
    const { record, reason } = senderOf(event);
    if (!record) {
      trace({ kind: 'sender-refused', channel: CHANNELS.LEDGER_CANCEL, reason });
      return { ok: false, reason };
    }
    const entry = ledgerSends.get(record.windowId);
    if (!entry) return { ok: false, reason: 'not-waiting' };
    trace({ kind: 'ledger-cancel', window: record.windowId });
    try {
      entry.cancel();
    } catch {
      return { ok: false, reason: 'failed' };
    }
    return { ok: true };
  }

  function deliver(record, channel, payload) {
    try {
      if (!record.contents.isDestroyed()) record.contents.send(channel, payload);
    } catch {
      // The view mid-teardown: its jobs end with it.
    }
  }

  /** `channel` to the panel, now if its document is ready, else once it is. */
  function send(record, channel, payload) {
    if (!record || record.gone) return;
    if (!record.ready) {
      record.queue.push([channel, payload]);
      return;
    }
    deliver(record, channel, payload);
  }

  /**
   * The job the panel shows (`jobId`), or none: it shows while it has one,
   * and hides without.
   */
  function setShown(record, jobId) {
    if (!record || record.gone) return;
    record.shown = typeof jobId === 'string' ? jobId : null;
    trace({ kind: 'show', window: record.windowId, job: record.shown });
    send(record, CHANNELS.SHOW, { jobId: record.shown, theme: safely(() => themeSetting(), 'system') });
    if (record.shown) show(record);
    else hide(record);
  }

  /** Drops a panel whose window closed or whose renderer went, and ends its jobs. */
  function gone(record, reason) {
    if (record.gone) return;
    record.gone = true;
    record.queue = [];
    if (byWindow.get(record.windowId) === record) byWindow.delete(record.windowId);
    if (byContents.get(record.contentsId) === record) byContents.delete(record.contentsId);
    safely(() => record.window.contentView.removeChildView(record.view));
    // Off screen now: the chrome gives back the room it made for it, and
    // the approvals panel under it, out of sight till now, starts its delay.
    if (record.visible) {
      record.visible = false;
      tellChrome(record);
      safely(() => onCoverChange(record.windowId, false));
    }
    safely(() => {
      if (!record.contents.isDestroyed()) record.contents.close();
    });
    trace({ kind: 'gone', window: record.windowId, contents: record.contentsId, reason });
    try {
      onGone(record, reason);
    } catch (err) {
      log.warn?.(`[phone-panel] ending the panel's jobs failed: ${err?.message || err}`);
    }
  }

  /** The window's panel, made now if it has none. Null for a closed window. */
  function panelFor(window) {
    const windowId = window?.id;
    if (!Number.isInteger(windowId) || safely(() => window.isDestroyed(), true)) return null;
    const existing = byWindow.get(windowId);
    if (existing) return existing;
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
      queue: [],
      visible: false,
      shown: null,
      bounds: null,
      gone: false,
    };
    byWindow.set(windowId, record);
    byContents.set(record.contentsId, record);
    // A Ledger already signing for this window: its line, once ready.
    const signing = ledgerSends.get(windowId);
    if (signing) send(record, CHANNELS.LEDGER_SEND, { summary: signing.summary });
    lock(contents);
    safely(() => view.setVisible(false));
    window.contentView.addChildView(view);
    layout(record);
    const relayout = () => {
      if (!record.gone) layout(record);
    };
    for (const event of ['resize', 'enter-full-screen', 'leave-full-screen']) window.on(event, relayout);
    // A hidden panel never keeps the keyboard.
    const releaseFocus = () => {
      if (!record.visible && safely(() => contents.isFocused(), false)) safely(() => record.window.webContents.focus());
    };
    contents.on('focus', releaseFocus);
    contents.on('did-finish-load', releaseFocus);
    // Its sessions are gone with its renderer: its jobs end, and the next
    // job gets a new panel.
    contents.on('render-process-gone', () => gone(record, 'renderer-gone'));
    contents.once('destroyed', () => gone(record, 'destroyed'));
    window.once('closed', () => gone(record, 'window-closed'));
    contents.loadFile(PHONE_HTML).catch((err) => {
      log.warn?.(`[phone-panel] the phone panel did not load: ${err?.message || err}`);
    });
    trace({ kind: 'attached', window: windowId, contents: record.contentsId });
    return record;
  }

  /**
   * The panel whose document sent `event`, or why not: the exact
   * webContents main made for it, its main frame, not detached, still on
   * the packaged file.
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
    if (!record || record.contents !== sender || record.gone) return { reason: 'not-the-panel' };
    try {
      if (sender.isDestroyed()) return { reason: 'not-the-panel' };
      if (!frame || frame.detached) return { reason: 'detached' };
      if (frame !== sender.mainFrame) return { reason: 'sub-frame' };
      if (frame.url !== PHONE_URL) return { reason: 'navigated' };
    } catch {
      return { reason: 'detached' };
    }
    return { record };
  }

  /** `phone:ready`: the document listens now; send it what waited. */
  function ready(event) {
    const { record, reason } = senderOf(event);
    if (!record) {
      trace({ kind: 'sender-refused', channel: CHANNELS.READY, reason });
      return false;
    }
    record.ready = true;
    const queued = record.queue;
    record.queue = [];
    for (const [channel, payload] of queued) deliver(record, channel, payload);
    trace({ kind: 'ready', window: record.windowId, sent: queued.length });
    return true;
  }

  /** The chrome's `page:approvals-anchor { top }`, for the panel's bounds. */
  function anchor(event, payload) {
    const windowId = safely(() => chromeWindowOf(event?.sender), null);
    if (!Number.isInteger(windowId) || typeof payload?.top !== 'number') return false;
    tops.set(windowId, clampTop(payload.top));
    const record = byWindow.get(windowId);
    if (record && !record.gone) layout(record);
    // The chrome hears whether the panel shows now, the same way whether or
    // not this window has had one.
    const visible = Boolean(record && !record.gone && record.visible);
    safely(() => event.sender.send(PANEL_VISIBLE, { panel: 'phone', visible }));
    return true;
  }

  function register(ipcMain) {
    ipcMain.on(CHANNELS.READY, (event) => {
      ready(event);
    });
    ipcMain.on(ANCHOR, (event, payload) => {
      anchor(event, payload);
    });
    ipcMain.handle(CHANNELS.LEDGER_CANCEL, (event) => ledgerCancel(event));
  }

  /** The panel of window `windowId`, or null. */
  function recordOf(windowId) {
    return byWindow.get(windowId) ?? null;
  }

  /** For tests and diagnostics: each window's panel. */
  function state() {
    const out = {};
    for (const [windowId, record] of byWindow) {
      out[windowId] = {
        contents: record.contentsId,
        ready: record.ready,
        visible: record.visible,
        shown: record.shown,
        ledgerSend: ledgerSends.has(windowId),
        bounds: record.bounds ? { ...record.bounds } : null,
      };
    }
    return out;
  }

  return {
    panelFor,
    recordOf,
    senderOf,
    send,
    setShown,
    ready,
    anchor,
    register,
    serve,
    allowRequest,
    state,
    gone,
    ledgerSend,
    ledgerCancel,
  };
}

// The app's one instance, and its test hooks.
const sharedHooks = {};
let shared = null;

function getPhonePanels() {
  if (!shared) {
    shared = createPhonePanels({
      themeSetting: () => require('../../settings-store').loadSettings().theme,
      onGone: (record, reason) => require('./bridge').endPanelJobs(record, reason),
      onCoverChange: (windowId, covering) =>
        require('../../approvals/approvals-document').getApprovalsDocuments().rearm(windowId, covering),
      onTrace: (entry) => sharedHooks.onTrace?.(entry),
      log: require('../../logger'),
    });
  }
  return shared;
}

/** Test only: put `panels` in place of the app's instance (null restores it). */
function setPhonePanelsForTests(panels) {
  shared = panels;
}

/** The `phone:ready` handler and the chrome's anchor (index.js). */
function registerPhonePanelIpc(ipcMain = require('electron').ipcMain) {
  getPhonePanels().register(ipcMain);
}

/** Test only: what the harness exposes to specs (test-harness.js). */
function enablePhonePanelTestHooks() {
  const trace = [];
  sharedHooks.onTrace = (entry) => {
    trace.push(entry);
    if (trace.length > 1000) trace.shift();
  };
  return {
    trace,
    state: () => getPhonePanels().state(),
    // Main's open phone jobs: their ids, kinds and tiers, never a request.
    jobs: () =>
      require('./bridge')
        .openJobsForTests()
        .map(({ jobId, kind, tier, windowId }) => ({ jobId, kind, tier, windowId })),
    partition: PARTITION,
    url: PHONE_URL,
    csp: () => cspFor(relaysFrom()),
  };
}

module.exports = {
  ANCHOR,
  CHANNELS,
  DOCUMENT_CHANNELS,
  FILES,
  PARTITION,
  PHONE_HTML,
  PHONE_URL,
  PRELOAD,
  RELAY_ENV,
  SIGNALING_RELAYS,
  WEB_PREFERENCES,
  cspFor,
  createPhonePanels,
  enablePhonePanelTestHooks,
  getPhonePanels,
  isRelaySocket,
  ownFile,
  registerPhonePanelIpc,
  relayOrigin,
  relaysFrom,
  setPhonePanelsForTests,
};

// The phone panel, main's side (freedom-core design 0012, "The phone panel
// (PHN-3)"): one view per chrome window, made on the first job, its pinned web
// preferences, its partition (its files with the CSP, a relay's WebSocket and
// nothing else), its refusals, its place above the chrome and the approvals
// document, the exact sender check, the ready queue, and its end with its
// window or its renderer.

const { EventEmitter } = require('events');
const path = require('path');
const { pathToFileURL } = require('url');

const {
  createPhonePanels,
  cspFor,
  isRelaySocket,
  ownFile,
  relayOrigin,
  relaysFrom,
  CHANNELS,
  FILES,
  PARTITION,
  PHONE_HTML,
  PHONE_URL,
  PRELOAD,
  SIGNALING_RELAYS,
  WEB_PREFERENCES,
} = require('./phone-panel');
const { panelBounds, DEFAULT_TOP, MAX_TOP } = require('../../approvals/approvals-document');

const RENDERER = path.resolve(__dirname, '..', '..', '..', 'renderer');

let nextContentsId = 300;

class FakeContents extends EventEmitter {
  constructor() {
    super();
    this.id = nextContentsId++;
    this.destroyed = false;
    this.focused = false;
    this.sent = [];
    this.loaded = [];
    this.mainFrame = { url: PHONE_URL, detached: false };
    this.openHandler = null;
    this.closed = false;
  }
  isDestroyed() {
    return this.destroyed;
  }
  send(channel, payload) {
    this.sent.push([channel, payload]);
  }
  focus() {
    this.focused = true;
  }
  isFocused() {
    return this.focused;
  }
  setWindowOpenHandler(handler) {
    this.openHandler = handler;
  }
  loadFile(file) {
    this.loaded.push(file);
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeView {
  constructor(options) {
    this.options = options;
    this.webContents = new FakeContents();
    this.bounds = [];
    this.visibility = [];
  }
  setBounds(bounds) {
    this.bounds.push(bounds);
  }
  setVisible(visible) {
    this.visibility.push(visible);
  }
  get visible() {
    return this.visibility.at(-1);
  }
}

class FakeWindow extends EventEmitter {
  constructor(id, size = [1200, 800]) {
    super();
    this.id = id;
    this.size = size;
    this.destroyed = false;
    // The chrome's own view first, then the approvals document's.
    this.children = ['chrome-view', 'approvals-view'];
    this.contentView = {
      addChildView: (view) => {
        // A view added again goes to the top, as Electron reorders it.
        this.children = this.children.filter((child) => child !== view);
        this.children.push(view);
      },
      removeChildView: (view) => {
        this.children = this.children.filter((child) => child !== view);
      },
    };
    this.webContents = {
      id: 500 + id,
      focused: false,
      sent: [],
      focus() {
        this.focused = true;
      },
      send(channel, payload) {
        this.sent.push([channel, payload]);
      },
    };
  }
  isDestroyed() {
    return this.destroyed;
  }
  getContentSize() {
    return this.size;
  }
}

function fakeSession() {
  const ses = new EventEmitter();
  ses.handlers = {};
  ses.protocol = { handle: (scheme, fn) => (ses.handlers[scheme] = fn) };
  ses.webRequest = { onBeforeRequest: (fn) => (ses.beforeRequest = fn) };
  ses.setPermissionRequestHandler = (fn) => (ses.permissionRequest = fn);
  ses.setPermissionCheckHandler = (fn) => (ses.permissionCheck = fn);
  ses.setDevicePermissionHandler = (fn) => (ses.devicePermission = fn);
  ses.setSpellCheckerEnabled = (enabled) => (ses.spellcheck = enabled);
  return ses;
}

function setup({ relays = [...SIGNALING_RELAYS] } = {}) {
  const ses = fakeSession();
  const partitions = [];
  const views = [];
  const trace = [];
  const gone = [];
  const covers = [];
  const panels = createPhonePanels({
    WebContentsView: () =>
      class extends FakeView {
        constructor(options) {
          super(options);
          views.push(this);
        }
      },
    sessionFor: (partition) => {
      partitions.push(partition);
      return ses;
    },
    relays: () => relays,
    readFile: async (file) => Buffer.from(`contents of ${path.basename(file)}`),
    chromeWindowOf: (contents) => (contents?.id >= 500 && contents.id < 600 ? contents.id - 500 : null),
    themeSetting: () => 'dark',
    onGone: (record, reason) => gone.push([record.windowId, reason]),
    onCoverChange: (windowId, covering) => covers.push([windowId, covering]),
    onTrace: (entry) => trace.push(entry),
    log: { warn: () => {} },
  });
  const ipc = { on: jest.fn(), handle: jest.fn() };
  panels.register(ipc);
  return { panels, ses, partitions, views, trace, gone, covers, ipc };
}

const eventFrom = (contents, senderFrame = contents.mainFrame) => ({ sender: contents, senderFrame });

describe('the panel', () => {
  test('made on the first job, one per window, with its pinned web preferences, loading its file', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    expect(env.panels.panelFor(window)).toBe(record);
    expect(env.views).toHaveLength(1);
    expect(env.views[0].options.webPreferences).toEqual({ ...WEB_PREFERENCES });
    expect(WEB_PREFERENCES).toMatchObject({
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
      backgroundThrottling: false,
    });
    expect(Object.isFrozen(WEB_PREFERENCES)).toBe(true);
    expect(PARTITION.startsWith('persist:')).toBe(false);
    expect(env.partitions).toEqual([PARTITION]);
    expect(record.contents.loaded).toEqual([PHONE_HTML]);
    // Hidden until a job of its own shows.
    expect(env.views[0].visible).toBe(false);
    // A second window gets its own.
    const other = env.panels.panelFor(new FakeWindow(2));
    expect(other).not.toBe(record);
    expect(other.contentsId).not.toBe(record.contentsId);
    // A closed window gets none.
    const closed = new FakeWindow(3);
    closed.destroyed = true;
    expect(env.panels.panelFor(closed)).toBeNull();
  });

  test('added above the chrome and the approvals document, and again on top each time it shows', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    expect(window.children).toEqual(['chrome-view', 'approvals-view', record.view]);
    // Something added since (a later view) doesn't stay above it once it shows.
    window.contentView.addChildView('a-later-view');
    env.panels.setShown(record, 'job-1');
    expect(window.children.at(-1)).toBe(record.view);
    expect(record.view.visible).toBe(true);
    env.panels.setShown(record, null);
    expect(record.view.visible).toBe(false);
  });

  test('the chrome learns when it shows and hides, at its anchor, and when its renderer goes', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const visibility = () =>
      window.webContents.sent.filter(([channel]) => channel === 'page:panel-visible').map(([, payload]) => payload);
    // Before it has a panel, the chrome's anchor hears the same as after one.
    env.panels.anchor({ sender: window.webContents }, { top: 90 });
    expect(visibility()).toEqual([{ panel: 'phone', visible: false }]);
    window.webContents.sent.length = 0;
    const record = env.panels.panelFor(window);
    expect(visibility()).toEqual([]);
    env.panels.setShown(record, 'job-1');
    env.panels.setShown(record, 'job-2');
    expect(visibility()).toEqual([{ panel: 'phone', visible: true }]);
    env.panels.anchor({ sender: window.webContents }, { top: 90 });
    expect(visibility().at(-1)).toEqual({ panel: 'phone', visible: true });
    env.panels.setShown(record, null);
    expect(visibility().at(-1)).toEqual({ panel: 'phone', visible: false });
    // Shown again, then its renderer goes: off screen, the chrome hears so.
    env.panels.setShown(record, 'job-3');
    record.contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(visibility().slice(-2)).toEqual([
      { panel: 'phone', visible: true },
      { panel: 'phone', visible: false },
    ]);
    // And once it has gone, the anchor's answer is the same as before it had one.
    env.panels.anchor({ sender: window.webContents }, { top: 90 });
    expect(visibility().at(-1)).toEqual({ panel: 'phone', visible: false });
    // Only the layout's fact goes to the chrome.
    expect(window.webContents.sent.every(([channel]) => channel === 'page:panel-visible')).toBe(true);
  });

  test("at the approvals panel's place, from the chrome's anchor, clamped", () => {
    const env = setup();
    const window = new FakeWindow(1, [1200, 800]);
    const record = env.panels.panelFor(window);
    expect(record.view.bounds.at(-1)).toEqual(panelBounds({ width: 1200, height: 800 }, DEFAULT_TOP));
    // The chrome's anchor moves it, clamped as for the approvals panel.
    expect(env.panels.anchor({ sender: window.webContents }, { top: 10_000 })).toBe(true);
    expect(record.view.bounds.at(-1)).toEqual(panelBounds({ width: 1200, height: 800 }, MAX_TOP));
    expect(record.view.bounds.at(-1).y).toBe(MAX_TOP);
    // Not the chrome: nothing moves.
    expect(env.panels.anchor({ sender: { id: 999 } }, { top: 0 })).toBe(false);
    window.size = [900, 700];
    window.emit('resize');
    expect(record.view.bounds.at(-1)).toEqual(panelBounds({ width: 900, height: 700 }, MAX_TOP));
  });

  test('navigation, popups and <webview> refused', () => {
    const env = setup();
    const record = env.panels.panelFor(new FakeWindow(1));
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      const prevented = { preventDefault: jest.fn() };
      record.contents.emit(event, prevented);
      expect(prevented.preventDefault).toHaveBeenCalled();
    }
    expect(record.contents.openHandler()).toEqual({ action: 'deny' });
  });

  test('every permission and download refused, spellcheck off', () => {
    const env = setup();
    env.panels.panelFor(new FakeWindow(1));
    const answer = jest.fn();
    env.ses.permissionRequest(null, 'media', answer);
    expect(answer).toHaveBeenCalledWith(false);
    expect(env.ses.permissionCheck()).toBe(false);
    expect(env.ses.devicePermission()).toBe(false);
    const download = { preventDefault: jest.fn() };
    env.ses.emit('will-download', download);
    expect(download.preventDefault).toHaveBeenCalled();
    expect(env.ses.spellcheck).toBe(false);
  });
});

// A wallet send's Ledger signing in the window (wallet-ipc.js `ledgerTurn`):
// a code already up stays up, usable, with the send's own Cancel on a line.
describe("the Ledger line: a wallet send's Cancel while a code covers the sidebar", () => {
  const lines = (record) => record.contents.sent.filter(([channel]) => channel === CHANNELS.LEDGER_SEND).map(([, m]) => m);

  test('a code up stays up; the panel hears the summary, and nothing once the Ledger is done', () => {
    const env = setup();
    const record = env.panels.panelFor(new FakeWindow(1));
    env.panels.ready(eventFrom(record.contents));
    env.panels.setShown(record, 'job-1');
    const cancel = jest.fn();
    const release = env.panels.ledgerSend(1, { summary: 'Send 0.01 xDAI', cancel });
    expect(record.view.visible).toBe(true);
    expect(lines(record)).toEqual([{ summary: 'Send 0.01 xDAI' }]);
    expect(env.panels.state()[1].ledgerSend).toBe(true);
    release();
    release();
    expect(lines(record)).toEqual([{ summary: 'Send 0.01 xDAI' }, { summary: null }]);
    expect(record.view.visible).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
  });

  test("its Cancel, from the window's own panel only, cancels the send through main", async () => {
    const env = setup();
    const record = env.panels.panelFor(new FakeWindow(1));
    const other = env.panels.panelFor(new FakeWindow(2));
    const cancel = jest.fn();
    const release = env.panels.ledgerSend(1, { summary: 'Send 1 xDAI', cancel });
    expect(env.panels.ledgerCancel(eventFrom(other.contents))).toEqual({ ok: false, reason: 'not-waiting' });
    expect(env.panels.ledgerCancel({ sender: { id: 501 } })).toEqual({ ok: false, reason: 'not-the-panel' });
    expect(cancel).not.toHaveBeenCalled();
    expect(env.panels.ledgerCancel(eventFrom(record.contents))).toEqual({ ok: true });
    expect(cancel).toHaveBeenCalledTimes(1);
    release();
    expect(env.panels.ledgerCancel(eventFrom(record.contents))).toEqual({ ok: false, reason: 'not-waiting' });
    // Registered for the document.
    expect(env.ipc.handle).toHaveBeenCalledWith(CHANNELS.LEDGER_CANCEL, expect.any(Function));
  });

  test('a panel made during the Ledger wait hears its line once ready', () => {
    const env = setup();
    env.panels.ledgerSend(1, { summary: 'Send 2 xDAI', cancel: () => {} });
    const record = env.panels.panelFor(new FakeWindow(1));
    expect(lines(record)).toEqual([]);
    env.panels.ready(eventFrom(record.contents));
    expect(lines(record)).toEqual([{ summary: 'Send 2 xDAI' }]);
  });

  test('the approvals panel hears each time the code comes over it or goes, a crash included', () => {
    const env = setup();
    const record = env.panels.panelFor(new FakeWindow(1));
    env.panels.setShown(record, 'job-1');
    env.panels.setShown(record, 'job-2');
    env.panels.setShown(record, null);
    expect(env.covers).toEqual([
      [1, true],
      [1, false],
    ]);
    env.panels.setShown(record, 'job-3');
    record.contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(env.covers).toEqual([
      [1, true],
      [1, false],
      [1, true],
      [1, false],
    ]);
  });
});

describe('the partition', () => {
  test('serves only its files, each with the CSP whose connect-src is the relays alone', async () => {
    const env = setup();
    env.panels.panelFor(new FakeWindow(1));
    const files = [...FILES.keys()];
    expect(files).toEqual(
      expect.arrayContaining([
        path.join(RENDERER, 'phone', 'phone.html'),
        path.join(RENDERER, 'phone', 'phone.js'),
        path.join(RENDERER, 'phone', 'phone-session.js'),
        path.join(RENDERER, 'phone', 'phone-view.js'),
        path.join(RENDERER, 'phone', 'phone.css'),
        path.join(RENDERER, 'styles', 'variables.css'),
        path.join(RENDERER, 'vendor', 'openlv.esm.js'),
      ])
    );
    for (const file of files) {
      const response = await env.ses.handlers.file({ method: 'GET', url: pathToFileURL(file).href });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toBe(cspFor(SIGNALING_RELAYS));
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }
    for (const other of [
      path.join(RENDERER, 'index.html'),
      path.join(RENDERER, 'approvals', 'approvals.html'),
      path.join(RENDERER, 'phone', '..', 'preload.js'),
      '/etc/passwd',
    ]) {
      const response = await env.ses.handlers.file({ method: 'GET', url: pathToFileURL(other).href });
      expect(response.status).toBe(404);
    }
    const posted = await env.ses.handlers.file({ method: 'POST', url: PHONE_URL });
    expect(posted.status).toBe(404);
  });

  test('the CSP: nothing but its own scripts and styles, data: images, the relays, and Trusted Types', () => {
    const csp = cspFor(SIGNALING_RELAYS);
    expect(csp).toBe(
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        'img-src data:',
        'connect-src wss://test.mosquitto.org:8081 wss://broker.emqx.io:8084 wss://broker.hivemq.com:8884',
        "form-action 'none'",
        "base-uri 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "require-trusted-types-for 'script'",
        "trusted-types 'none'",
      ].join('; ')
    );
    expect(cspFor(['ws://127.0.0.1:4000/mqtt'])).toContain('connect-src ws://127.0.0.1:4000;');
    expect(cspFor([])).toContain("connect-src 'none';");
  });

  test('the request filter cancels everything but its files and a WebSocket to a relay', () => {
    const env = setup();
    env.panels.panelFor(new FakeWindow(1));
    const decide = (url, resourceType = 'xhr') => {
      let answer;
      env.ses.beforeRequest({ url, resourceType }, (result) => (answer = result));
      return answer;
    };
    expect(decide(PHONE_URL, 'mainFrame')).toEqual({ cancel: false });
    expect(decide(pathToFileURL(path.join(RENDERER, 'vendor', 'openlv.esm.js')).href, 'script')).toEqual({ cancel: false });
    expect(decide('wss://broker.emqx.io:8084/mqtt', 'webSocket')).toEqual({ cancel: false });
    // Even where a CSP would let it through, the filter holds in the browser process.
    for (const url of [
      'https://example.com/',
      'wss://evil.example:8084/mqtt',
      'wss://broker.emqx.io:9999/mqtt',
      'ws://broker.emqx.io:8084/mqtt',
      'http://127.0.0.1:1633/bzz',
      pathToFileURL(path.join(RENDERER, 'index.html')).href,
      'data:text/html,hi',
    ]) {
      expect(decide(url)).toEqual({ cancel: true });
    }
  });

  test("the relays: FREEDOM_OPENLV_SIGNALING's one, else the public three; anything but ws:/wss: is ignored", () => {
    expect(relaysFrom({})).toEqual(SIGNALING_RELAYS);
    expect(relaysFrom({ FREEDOM_OPENLV_SIGNALING: 'ws://127.0.0.1:4000/mqtt' })).toEqual(['ws://127.0.0.1:4000/mqtt']);
    expect(relaysFrom({ FREEDOM_OPENLV_SIGNALING: 'https://relay.example/' })).toEqual(SIGNALING_RELAYS);
    expect(relaysFrom({ FREEDOM_OPENLV_SIGNALING: 'wss://user:pw@relay.example/' })).toEqual(SIGNALING_RELAYS);
    expect(relayOrigin('wss://broker.emqx.io:8084/mqtt')).toBe('wss://broker.emqx.io:8084');
    expect(isRelaySocket('wss://broker.emqx.io:8084/other', SIGNALING_RELAYS)).toBe(true);
    expect(isRelaySocket('https://broker.emqx.io:8084/mqtt', SIGNALING_RELAYS)).toBe(false);
    expect(ownFile(PHONE_URL)).toBe(PHONE_HTML);
    expect(ownFile('https://example.com/phone.html')).toBeNull();
  });
});

describe('the sender check', () => {
  test("only the window's own panel, its main frame, not detached, on the packaged file", () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    const contents = record.contents;
    expect(env.panels.senderOf(eventFrom(contents)).record).toBe(record);
    // The chrome.
    expect(env.panels.senderOf({ sender: window.webContents, senderFrame: {} })).toEqual({ reason: 'not-the-panel' });
    // A look-alike with the panel's id but another object.
    expect(env.panels.senderOf({ sender: { id: contents.id, mainFrame: contents.mainFrame } })).toEqual({ reason: 'not-the-panel' });
    // A sub-frame, a detached frame, a navigated one.
    expect(env.panels.senderOf(eventFrom(contents, { url: PHONE_URL, detached: false }))).toEqual({ reason: 'sub-frame' });
    contents.mainFrame.detached = true;
    expect(env.panels.senderOf(eventFrom(contents))).toEqual({ reason: 'detached' });
    contents.mainFrame.detached = false;
    contents.mainFrame.url = 'https://evil.example/';
    expect(env.panels.senderOf(eventFrom(contents))).toEqual({ reason: 'navigated' });
    contents.mainFrame.url = PHONE_URL;
    // Another window's panel is its own, never this one's.
    const other = env.panels.panelFor(new FakeWindow(2));
    expect(env.panels.senderOf(eventFrom(other.contents)).record).toBe(other);
  });

  test('phone:ready from anyone but the panel sends nothing', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    env.panels.send(record, CHANNELS.JOB, { jobId: 'job-1' });
    expect(env.panels.ready({ sender: window.webContents, senderFrame: {} })).toBe(false);
    expect(record.contents.sent).toEqual([]);
  });
});

describe('the ready queue and what the panel is told', () => {
  test('messages wait until the document is ready, then go in order', () => {
    const env = setup();
    const record = env.panels.panelFor(new FakeWindow(1));
    env.panels.send(record, CHANNELS.JOB, { jobId: 'job-1' });
    env.panels.setShown(record, 'job-1');
    expect(record.contents.sent).toEqual([]);
    expect(env.panels.ready(eventFrom(record.contents))).toBe(true);
    expect(record.contents.sent).toEqual([
      [CHANNELS.JOB, { jobId: 'job-1' }],
      [CHANNELS.SHOW, { jobId: 'job-1', theme: 'dark' }],
    ]);
    env.panels.send(record, CHANNELS.ABORT, { jobId: 'job-1' });
    expect(record.contents.sent.at(-1)).toEqual([CHANNELS.ABORT, { jobId: 'job-1' }]);
  });
});

describe('its end', () => {
  test('the window closing drops the panel, ends its jobs, and the next job gets a new one', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    window.emit('closed');
    expect(env.gone).toEqual([[1, 'window-closed']]);
    expect(record.contents.closed).toBe(true);
    expect(window.children).not.toContain(record.view);
    expect(env.panels.senderOf(eventFrom(record.contents))).toEqual({ reason: 'not-the-panel' });
    // Nothing more goes to it.
    env.panels.send(record, CHANNELS.JOB, { jobId: 'late' });
    expect(record.contents.sent).toEqual([]);
  });

  test('its renderer going drops it too, and the next job gets a new panel, with a new target', () => {
    const env = setup();
    const window = new FakeWindow(1);
    const record = env.panels.panelFor(window);
    record.contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(env.gone).toEqual([[1, 'renderer-gone']]);
    const next = env.panels.panelFor(window);
    expect(next).not.toBe(record);
    expect(next.contentsId).not.toBe(record.contentsId);
    // Ended once, whatever follows.
    window.emit('closed');
    expect(env.gone).toEqual([
      [1, 'renderer-gone'],
      [1, 'window-closed'],
    ]);
  });
});

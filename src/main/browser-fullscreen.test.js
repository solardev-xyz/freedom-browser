const { EventEmitter } = require('events');

let mockCursor = { x: 0, y: 0 };
jest.mock('electron', () => ({ screen: { getCursorScreenPoint: () => mockCursor } }));
// Off every test window unless a test puts it somewhere, and not on a
// Wayland session unless a test says so, whatever desktop runs the suite.
const savedEnv = { ...process.env };
beforeEach(() => {
  mockCursor = { x: 0, y: 0 };
  delete process.env.XDG_SESSION_TYPE;
  delete process.env.WAYLAND_DISPLAY;
});
afterAll(() => {
  process.env = savedEnv;
});

// Browser full screen hides the chrome (#78): the main-process half. The
// window's own enter/leave events are reported to its chrome renderer, driven
// through the real listeners the module attaches, the way Electron calls them.
// Escape is deliberately not claimed: it stays the page's (see the e2e spec).

function load() {
  let mod;
  jest.isolateModules(() => {
    mod = require('./browser-fullscreen');
  });
  return mod;
}

function chromeWindow({ fullScreen = false } = {}) {
  const win = new EventEmitter();
  let state = fullScreen;
  win.isDestroyed = () => false;
  win.isFullScreen = () => state;
  win.setFullScreen = jest.fn((next) => {
    state = next;
  });
  win.setWindowButtonVisibility = jest.fn();
  win.setWindowButtonPosition = jest.fn();
  win.getContentBounds = () => ({ x: 100, y: 50, width: 800, height: 600 });
  win.webContents = new EventEmitter();
  win.webContents.send = jest.fn();
  win.webContents.isDestroyed = () => false;
  return win;
}

describe('isWaylandSession', () => {
  test('a Linux session that says Wayland, by either variable', () => {
    const { isWaylandSession } = load();
    expect(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' })).toBe(true);
    expect(isWaylandSession('linux', { XDG_SESSION_TYPE: ' Wayland ' })).toBe(true);
    expect(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11' })).toBe(false);
    expect(isWaylandSession('linux', {})).toBe(false);
    expect(isWaylandSession('darwin', { XDG_SESSION_TYPE: 'wayland' })).toBe(false);
  });
});

describe('reporting full screen to the chrome', () => {
  test('every enter and leave is sent, whatever started it', () => {
    const win = chromeWindow();
    const mod = load();
    mod.attachFullscreenChromeSync(win);

    win.isFullScreen = () => true;
    win.emit('enter-full-screen');
    win.isFullScreen = () => false;
    win.emit('leave-full-screen');

    expect(win.webContents.send.mock.calls).toEqual([
      ['window:fullscreen-changed', true],
      ['window:fullscreen-changed', false],
    ]);
  });

  test('a reloaded chrome is told the current state', () => {
    const win = chromeWindow({ fullScreen: true });
    const mod = load();
    mod.attachFullscreenChromeSync(win);

    win.webContents.emit('did-finish-load');
    expect(win.webContents.send).toHaveBeenCalledWith('window:fullscreen-changed', true);
  });

  test('a destroyed window is not written to', () => {
    const win = chromeWindow();
    const mod = load();
    mod.attachFullscreenChromeSync(win);
    win.isDestroyed = () => true;
    win.emit('leave-full-screen');
    expect(win.webContents.send).not.toHaveBeenCalled();
  });
});

// Hide toolbars: the chrome hides as in full screen while the window stays
// a window, for recordings and streams.
describe('Hide toolbars', () => {
  const realPlatform = process.platform;
  const setPlatform = (value) => Object.defineProperty(process, 'platform', { value });
  afterEach(() => setPlatform(realPlatform));

  test('toggling reports each state to the chrome', () => {
    const win = chromeWindow();
    const mod = load();
    mod.toggleToolbarsHidden(win);
    expect(mod.isToolbarsHidden(win)).toBe(true);
    mod.toggleToolbarsHidden(win);
    expect(mod.isToolbarsHidden(win)).toBe(false);
    expect(win.webContents.send.mock.calls).toEqual([
      ['window:toolbars-hidden-changed', true, false],
      ['window:toolbars-hidden-changed', false, false],
    ]);
  });

  test('is per window', () => {
    const a = chromeWindow();
    const b = chromeWindow();
    const mod = load();
    mod.setToolbarsHidden(a, true);
    expect(mod.isToolbarsHidden(b)).toBe(false);
  });

  test('tells its listeners which window changed, until they unsubscribe', () => {
    const win = chromeWindow();
    const mod = load();
    const listener = jest.fn();
    const unsubscribe = mod.onToolbarsHiddenChanged(listener);
    mod.setToolbarsHidden(win, true);
    expect(listener).toHaveBeenCalledWith(win);
    unsubscribe();
    mod.setToolbarsHidden(win, false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('a reloaded chrome is told the hidden-toolbars state too', () => {
    const win = chromeWindow();
    const mod = load();
    mod.attachFullscreenChromeSync(win);
    mod.setToolbarsHidden(win, true);
    win.webContents.send.mockClear();
    win.webContents.emit('did-finish-load');
    expect(win.webContents.send).toHaveBeenCalledWith(
      'window:toolbars-hidden-changed',
      true,
      false
    );
  });

  test('hides the macOS traffic lights, and again after leaving full screen', () => {
    setPlatform('darwin');
    const win = chromeWindow();
    const mod = load();
    mod.attachFullscreenChromeSync(win);
    mod.setToolbarsHidden(win, true);
    expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
    win.setWindowButtonVisibility.mockClear();
    win.emit('leave-full-screen');
    expect(win.setWindowButtonVisibility).toHaveBeenCalledWith(false);
    mod.setToolbarsHidden(win, false);
    expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);
  });

  test('leaves window buttons alone off macOS', () => {
    setPlatform('linux');
    const win = chromeWindow();
    const mod = load();
    mod.setToolbarsHidden(win, true);
    expect(win.setWindowButtonVisibility).not.toHaveBeenCalled();
  });

  describe('the drag bar', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      setPlatform('darwin');
    });
    afterEach(() => jest.useRealTimers());

    const barCalls = (win) =>
      win.webContents.send.mock.calls.filter(([channel]) => channel === 'window:edge-bar-changed');

    test('reveals with the traffic lights moved into the bar, last, once it has slid down', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      expect(win.setWindowButtonPosition).toHaveBeenLastCalledWith({ x: 14, y: 8 });
      mockCursor = { x: 300, y: 52 };
      mod.revealEdgeBar(win);
      expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
      jest.advanceTimersByTime(99);
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
      jest.advanceTimersByTime(1);
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);
    });

    test('a bar that folds before it has slid down never shows the traffic lights', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 52 };
      mod.revealEdgeBar(win);
      mockCursor = { x: 300, y: 300 };
      jest.advanceTimersByTime(16);
      expect(barCalls(win).at(-1)).toEqual(['window:edge-bar-changed', false]);
      jest.advanceTimersByTime(200);
      expect(win.setWindowButtonVisibility).not.toHaveBeenCalledWith(true);
    });

    test('stays while the pointer is over it and folds the moment it leaves', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 52 };
      mod.revealEdgeBar(win);
      // A drag: the window and the pointer move together.
      jest.advanceTimersByTime(200);
      expect(barCalls(win)).toHaveLength(1);
      mockCursor = { x: 300, y: 50 + 28 };
      jest.advanceTimersByTime(16);
      expect(barCalls(win)).toEqual([
        ['window:edge-bar-changed', true],
        ['window:edge-bar-changed', false],
      ]);
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
    });

    test('folds when the pointer leaves out of the window', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 52 };
      mod.revealEdgeBar(win);
      mockCursor = { x: 300, y: 40 };
      jest.advanceTimersByTime(16);
      expect(barCalls(win).at(-1)).toEqual(['window:edge-bar-changed', false]);
    });

    test('is not revealed while the toolbars show or in full screen', () => {
      const plain = chromeWindow();
      const full = chromeWindow({ fullScreen: true });
      const mod = load();
      mod.setToolbarsHidden(full, true);
      mod.revealEdgeBar(plain);
      mod.revealEdgeBar(full);
      expect(barCalls(plain)).toHaveLength(0);
      expect(barCalls(full)).toHaveLength(0);
    });

    test('showing the toolbars again folds it and puts the traffic lights back', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 52 };
      mod.revealEdgeBar(win);
      mod.setToolbarsHidden(win, false);
      expect(barCalls(win).at(-1)).toEqual(['window:edge-bar-changed', false]);
      expect(win.setWindowButtonPosition).toHaveBeenLastCalledWith({ x: 14, y: 14 });
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);
    });
  
    test('stays up through a drag by it, wherever the cursor reads, then folds', () => {
      const win = chromeWindow();
      let position = [100, 22];
      win.getPosition = () => position;
      win.setPosition = jest.fn((x, y) => {
        position = [x, y];
      });
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 60 };
      mod.revealEdgeBar(win);
      mod.dragEdgeBar(win, 'start');
      // The cursor runs ahead of the window (or past the menu bar).
      mockCursor = { x: 420, y: 20 };
      mod.dragEdgeBar(win, 'move');
      expect(win.setPosition).toHaveBeenLastCalledWith(220, -18);
      jest.advanceTimersByTime(200);
      expect(barCalls(win)).toHaveLength(1);
      // Released with the cursor off the (stubbed, unmoved) bar: it goes.
      mod.dragEdgeBar(win, 'end');
      jest.advanceTimersByTime(16);
      expect(barCalls(win).at(-1)).toEqual(['window:edge-bar-changed', false]);
    });

    test('a drag needs the bar up, and moves nothing once ended', () => {
      const win = chromeWindow();
      win.getPosition = () => [0, 0];
      win.setPosition = jest.fn();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mod.dragEdgeBar(win, 'start');
      mod.dragEdgeBar(win, 'move');
      expect(win.setPosition).not.toHaveBeenCalled();
      mockCursor = { x: 300, y: 60 };
      mod.revealEdgeBar(win);
      mod.dragEdgeBar(win, 'start');
      mod.dragEdgeBar(win, 'end');
      mod.dragEdgeBar(win, 'move');
      expect(win.setPosition).not.toHaveBeenCalled();
    });

    test('hiding the toolbars with the cursor on the bar shows it at once', () => {
      const win = chromeWindow();
      const mod = load();
      mockCursor = { x: 880, y: 60 };
      mod.setToolbarsHidden(win, true);
      expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
      jest.advanceTimersByTime(100);
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);
    });

    test('hiding the toolbars with the cursor on the page leaves it folded', () => {
      const win = chromeWindow();
      const mod = load();
      mockCursor = { x: 300, y: 300 };
      mod.setToolbarsHidden(win, true);
      expect(barCalls(win)).toHaveLength(0);
    });
  
    test('leaving shows the lights before moving them back (macOS ignores a hidden move)', () => {
      const win = chromeWindow();
      const order = [];
      win.setWindowButtonVisibility = jest.fn((v) => order.push(`visible:${v}`));
      win.setWindowButtonPosition = jest.fn((p) => order.push(`y:${p.y}`));
      const mod = load();
      mod.setToolbarsHidden(win, true);
      order.length = 0;
      mod.setToolbarsHidden(win, false);
      expect(order).toEqual(['visible:true', 'y:14']);
    });
  
    describe('on a Wayland session', () => {
      const env = { ...process.env };
      beforeEach(() => {
        setPlatform('linux');
        process.env.XDG_SESSION_TYPE = 'wayland';
      });
      afterEach(() => {
        process.env = { ...env };
      });

      test('the chrome is told the bar is a native drag region', () => {
        const win = chromeWindow();
        const mod = load();
        mod.setToolbarsHidden(win, true);
        expect(win.webContents.send).toHaveBeenCalledWith(
          'window:toolbars-hidden-changed',
          true,
          true
        );
      });

      test('reveals on the chrome\'s ask with no cursor to read, folds on its word', () => {
        const win = chromeWindow();
        const mod = load();
        mod.setToolbarsHidden(win, true);
        // Where a Wayland client's cursor reads nothing useful.
        mockCursor = { x: 0, y: 0 };
        mod.revealEdgeBar(win);
        jest.advanceTimersByTime(500);
        expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
        mod.foldEdgeBarFromChrome(win);
        expect(barCalls(win).at(-1)).toEqual(['window:edge-bar-changed', false]);
      });

      test('a reloaded chrome starts folded, and the bar can be revealed again', () => {
        const win = chromeWindow();
        const mod = load();
        mod.attachFullscreenChromeSync(win);
        mod.setToolbarsHidden(win, true);
        mod.revealEdgeBar(win);
        expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
        // The fresh chrome thinks the bar is folded, so it never says so.
        win.webContents.emit('did-finish-load');
        win.webContents.send.mockClear();
        mod.revealEdgeBar(win);
        expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
      });

      test('never moves the window itself (setPosition does nothing there)', () => {
        const win = chromeWindow();
        win.getPosition = jest.fn(() => [0, 0]);
        win.setPosition = jest.fn();
        const mod = load();
        mod.setToolbarsHidden(win, true);
        mod.revealEdgeBar(win);
        mod.dragEdgeBar(win, 'start');
        mod.dragEdgeBar(win, 'move');
        expect(win.setPosition).not.toHaveBeenCalled();
      });
    });

    test('off Wayland the chrome cannot fold it: the cursor decides', () => {
      setPlatform('linux');
      const env = { ...process.env };
      delete process.env.XDG_SESSION_TYPE;
      delete process.env.WAYLAND_DISPLAY;
      try {
        const win = chromeWindow();
        const mod = load();
        mod.setToolbarsHidden(win, true);
        expect(win.webContents.send).toHaveBeenCalledWith(
          'window:toolbars-hidden-changed',
          true,
          false
        );
        mockCursor = { x: 300, y: 52 };
        mod.revealEdgeBar(win);
        mod.foldEdgeBarFromChrome(win);
        expect(barCalls(win)).toEqual([['window:edge-bar-changed', true]]);
      } finally {
        process.env = { ...env };
      }
    });

    test('an ask with the cursor off the bar (a stale one) reveals nothing', () => {
      const win = chromeWindow();
      const mod = load();
      mod.setToolbarsHidden(win, true);
      mockCursor = { x: 300, y: 300 };
      mod.revealEdgeBar(win);
      expect(barCalls(win)).toHaveLength(0);
    });
  });
});


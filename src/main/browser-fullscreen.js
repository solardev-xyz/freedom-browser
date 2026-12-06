/**
 * Browser full screen: the chrome steps aside for the page (#78).
 *
 * F11, View → Enter Full Screen and the hamburger menu's full-screen button
 * all call `BrowserWindow.setFullScreen()`. On its own that only makes the
 * *window* fill the screen, with the tab strip, toolbar, bookmarks bar and
 * sidebar still stacked above the page. Every browser instead hides its own
 * chrome and lets the active page have the screen, so the window's state is
 * reported to its chrome renderer, which hides itself (lib/browser-fullscreen.js).
 *
 * The report rides the window's own `enter-full-screen`/`leave-full-screen`
 * events rather than the three call sites, so every way into or out of full
 * screen is covered the same: the menu, F11 (accelerator or the renderer's
 * fallback), the toolbar button, macOS's green button and a page's own
 * Fullscreen API request. It is re-sent whenever the chrome finishes loading,
 * so a reloaded chrome starts in the right state.
 *
 * Escape is the page's, as in Chrome's and Firefox's F11 mode: only the
 * full-screen binding (F11), View → Exit Full Screen or macOS's green button
 * leave. Claiming Escape would take it from every web app that uses it (a
 * modal's close, an editor's normal mode, a game's pause menu), and a page in
 * its own Fullscreen API full screen already gets Chromium's Escape to leave
 * that one.
 */

const IPC = require('../shared/ipc-channels');

/*
 * Hide toolbars: the same chrome-hiding as full screen, but the window keeps its
 * size and place on the desktop, for showing one page in a screen recording
 * or a live stream without the tab strip, toolbar or (on macOS) the traffic
 * lights in the shot. It is per window and lasts as long as the window does;
 * nothing is saved.
 *
 * Pointing at the window's top edge reveals a thin bar (the chrome's
 * #edge-bar) to move the window by, with the traffic lights back in it.
 * Main folds it the moment the cursor leaves it, watching the cursor while
 * it is up: the traffic lights are native and sit over the bar, so the
 * chrome's own pointer events would call the bar left as the pointer reached
 * them.
 *
 * The bar moves the window itself rather than being a drag region. A native
 * drag reports neither its start nor its end, and mid-drag the window's
 * bounds trail the cursor (and macOS holds the window at the menu bar while
 * the cursor goes on), so the cursor read as off the bar and the bar folded
 * under the drag. Here the chrome says when a drag starts, moves and ends,
 * and the bar stays for exactly that long. Hiding the toolbars with the
 * cursor already where the bar goes (the toggle is there) reveals it
 * straight away.
 *
 * Wayland is the exception. A Wayland client may neither read the global
 * cursor position nor place its own window (Electron's docs: getCursorScreen
 * Point is "not supported on Wayland", setPosition is a no-op), so neither
 * the cursor watch nor the window-follows-cursor drag can work there. On a
 * Wayland session the bar is a native drag region instead, which the
 * compositor moves the window for, and the chrome, not the cursor, says when
 * it is shown and folded (Linux has no native traffic lights over the bar to
 * hide them). The chrome sees no pointer over a drag region, so it folds the
 * bar when the pointer next arrives anywhere else, the page included, rather
 * than on leaving the bar (lib/browser-fullscreen.js). Main tells the chrome which way
 * to go along with each hidden-toolbars report.
 */
const toolbarsHiddenWindows = new WeakSet();
// win -> interval watching the cursor while the bar is revealed
const revealedBars = new Map();

// Height of the chrome's #edge-bar (fullscreen.css).
const EDGE_BAR_HEIGHT = 28;
// How long the bar takes to slide down (fullscreen.css). The traffic lights
// come last, once it is in place: shown at once they would sit on the page
// above a bar still on its way.
const EDGE_BAR_SLIDE_IN_MS = 100;
// win -> timeout that shows the traffic lights once the bar has slid down
const pendingLights = new Map();
// How often the cursor is checked while the bar is up: a frame at 60 Hz, so
// folding reads as immediate.
const BAR_WATCH_MS = 16;
// win -> { cursor, x, y } where a drag by the bar started
const drags = new Map();

const isBeingDragged = (win) => drags.has(win);
// Where macOS draws the traffic lights: in the tab strip normally, and
// centred in the thinner edge bar.
const TRAFFIC_LIGHTS = { x: 14, y: 14 };
const TOOLBARS_HIDDEN_TRAFFIC_LIGHTS = { x: 14, y: 8 };

const isToolbarsHidden = (win) => toolbarsHiddenWindows.has(win);

// Read on every call rather than once, so a test can set the session.
// WAYLAND_DISPLAY as well as XDG_SESSION_TYPE, as Chromium's own Ozone
// platform pick does; under XWayland (forced X11) a drag region still moves
// the window, so erring this way costs nothing.
function isWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return false;
  const type = String(env?.XDG_SESSION_TYPE || '')
    .trim()
    .toLowerCase();
  return type === 'wayland' || Boolean(String(env?.WAYLAND_DISPLAY || '').trim());
}
const isBarRevealed = (win) => revealedBars.has(win);

function sendTo(win, channel, ...values) {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed?.()) return;
  contents.send(channel, ...values);
}

function sendFullscreenState(win) {
  if (!win || win.isDestroyed()) return;
  sendTo(win, IPC.WINDOW_FULLSCREEN_CHANGED, win.isFullScreen());
}

function sendToolbarsHiddenState(win) {
  // The second value: whether the bar is a native drag region (Wayland).
  sendTo(win, IPC.WINDOW_TOOLBARS_HIDDEN_CHANGED, isToolbarsHidden(win), isWaylandSession());
}

// macOS draws the traffic lights over the chrome's own title bar
// (titleBarStyle 'hiddenInset'). With the toolbars hidden they would sit on the page, so
// they show only while the bar is revealed, moved to fit it.
// macOS lays the lights out again only while they are showing: moved while
// hidden, they come back where they were. So they are shown before they are
// moved, and moved before they are hidden.
function applyWindowButtons(win) {
  if (process.platform !== 'darwin' || win.isDestroyed()) return;
  const visible = !isToolbarsHidden(win) || (isBarRevealed(win) && !pendingLights.has(win));
  const position = isToolbarsHidden(win) ? TOOLBARS_HIDDEN_TRAFFIC_LIGHTS : TRAFFIC_LIGHTS;
  if (visible) {
    win.setWindowButtonVisibility?.(true);
    win.setWindowButtonPosition?.(position);
  } else {
    win.setWindowButtonPosition?.(position);
    win.setWindowButtonVisibility?.(false);
  }
}

const cursorPoint = () => require('electron').screen.getCursorScreenPoint();

function cursorOverBar(win) {
  const point = cursorPoint();
  const bounds = win.getContentBounds();
  return (
    point.x >= bounds.x &&
    point.x < bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y < bounds.y + EDGE_BAR_HEIGHT
  );
}

function cancelPendingLights(win) {
  clearTimeout(pendingLights.get(win));
  pendingLights.delete(win);
}

// Show the traffic lights once the bar has slid into place.
function showLightsAfterSlide(win) {
  if (process.platform !== 'darwin') return;
  cancelPendingLights(win);
  pendingLights.set(
    win,
    setTimeout(() => {
      pendingLights.delete(win);
      if (!win.isDestroyed() && isBarRevealed(win)) applyWindowButtons(win);
    }, EDGE_BAR_SLIDE_IN_MS)
  );
}

function foldEdgeBar(win) {
  drags.delete(win);
  cancelPendingLights(win);
  if (!isBarRevealed(win)) return;
  clearInterval(revealedBars.get(win));
  revealedBars.delete(win);
  applyWindowButtons(win);
  sendTo(win, IPC.WINDOW_EDGE_BAR_CHANGED, false);
}

/** The pointer reached the top edge of a window with its toolbars hidden: show the bar. */
function revealEdgeBar(win) {
  if (!win || win.isDestroyed() || !isToolbarsHidden(win) || win.isFullScreen()) return;
  if (isBarRevealed(win)) return;
  if (isWaylandSession()) {
    // No cursor to read: the chrome's own pointer events decide.
    revealedBars.set(win, null);
    sendTo(win, IPC.WINDOW_EDGE_BAR_CHANGED, true);
    return;
  }
  // The chrome's ask can be stale: Chromium re-sends the pointer to the strip
  // under a bar that just folded. The cursor itself decides.
  if (!cursorOverBar(win)) return;
  revealedBars.set(
    win,
    setInterval(() => {
      if (win.isDestroyed()) foldEdgeBar(win);
      else if (!isBeingDragged(win) && !cursorOverBar(win)) foldEdgeBar(win);
    }, BAR_WATCH_MS)
  );
  sendTo(win, IPC.WINDOW_EDGE_BAR_CHANGED, true);
  showLightsAfterSlide(win);
}

/**
 * The pointer left the bar, as the chrome saw it. Only a Wayland session goes
 * by this; elsewhere main watches the cursor itself, since the chrome sees no
 * pointer over macOS's traffic lights and would fold the bar under them.
 */
function foldEdgeBarFromChrome(win) {
  if (!win || win.isDestroyed() || !isWaylandSession()) return;
  foldEdgeBar(win);
}

/**
 * The chrome's drag on the bar: 'start' on press, 'move' as the pointer
 * moves, 'end' on release. The window follows the cursor from where it was
 * pressed, read here rather than sent, so a page cannot steer the window.
 */
function dragEdgeBar(win, phase) {
  // On Wayland the bar is a native drag region and setPosition does nothing.
  if (!win || win.isDestroyed() || isWaylandSession()) return;
  if (phase === 'start') {
    if (!isBarRevealed(win)) return;
    const [x, y] = win.getPosition();
    drags.set(win, { cursor: cursorPoint(), x, y });
  } else if (phase === 'move') {
    const drag = drags.get(win);
    if (!drag) return;
    const point = cursorPoint();
    win.setPosition(drag.x + point.x - drag.cursor.x, drag.y + point.y - drag.cursor.y);
  } else if (phase === 'end') {
    drags.delete(win);
  }
}

// Called with the window whenever its toolbars are hidden or shown again
// (menu.js labels View → Show/Hide Toolbars for the focused window).
const toolbarsHiddenListeners = new Set();

function onToolbarsHiddenChanged(listener) {
  toolbarsHiddenListeners.add(listener);
  return () => toolbarsHiddenListeners.delete(listener);
}

function setToolbarsHidden(win, on) {
  if (!win || win.isDestroyed()) return;
  if (on) toolbarsHiddenWindows.add(win);
  else {
    foldEdgeBar(win);
    toolbarsHiddenWindows.delete(win);
  }
  applyWindowButtons(win);
  sendToolbarsHiddenState(win);
  for (const listener of toolbarsHiddenListeners) listener(win);
  if (on && !isWaylandSession() && cursorOverBar(win)) revealEdgeBar(win);
}

function toggleToolbarsHidden(win) {
  setToolbarsHidden(win, !isToolbarsHidden(win));
}

/**
 * Report a chrome window's full-screen and hidden-toolbars state to its renderer,
 * now and on every change.
 */
function attachFullscreenChromeSync(win) {
  win.on('enter-full-screen', () => {
    foldEdgeBar(win);
    sendFullscreenState(win);
  });
  win.on('leave-full-screen', () => {
    sendFullscreenState(win);
    // macOS puts the traffic lights back on its way out of full screen.
    if (isToolbarsHidden(win)) applyWindowButtons(win);
  });
  win.on('closed', () => {
    clearInterval(revealedBars.get(win));
    revealedBars.delete(win);
    drags.delete(win);
  });
  win.webContents?.on('did-finish-load', () => {
    // A fresh chrome starts with the bar folded, so main folds its own record
    // too. Otherwise a Wayland bar revealed before the reload stays revealed
    // here, every new ask returns early, and the chrome, which thinks it is
    // folded, never sends the fold that would clear it.
    foldEdgeBar(win);
    sendFullscreenState(win);
    sendToolbarsHiddenState(win);
  });
}

module.exports = {
  TRAFFIC_LIGHTS,
  attachFullscreenChromeSync,
  isToolbarsHidden,
  setToolbarsHidden,
  toggleToolbarsHidden,
  onToolbarsHiddenChanged,
  revealEdgeBar,
  foldEdgeBarFromChrome,
  dragEdgeBar,
  isWaylandSession,
};

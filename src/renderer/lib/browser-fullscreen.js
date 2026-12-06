/**
 * Browser full screen hides the chrome (#78).
 *
 * The main process reports the window's full-screen state on every change
 * (src/main/browser-fullscreen.js), whatever started it: F11, View → Enter
 * Full Screen, the hamburger menu's full-screen button, macOS's green button,
 * a page's own Fullscreen API request. While the window is full screen the
 * body carries `browser-fullscreen` and the stylesheet hides the tab strip,
 * toolbar and bookmarks bar, so the active tab's webview takes the screen.
 *
 * Nothing is closed or toggled to get there, only hidden: the bookmarks bar
 * keeps its own on/off setting and an open sidebar stays open underneath
 * (sidebar.js `setFullscreenConcealed`), so leaving full screen puts back
 * exactly what was there before.
 *
 * Escape does not leave full screen, as in Chrome's and Firefox's F11 mode:
 * it stays the page's (a modal's close, an editor's normal mode, a game's
 * pause) and the chrome's (its menus, find bar and dialogs). The full-screen
 * binding, View → Exit Full Screen and macOS's green button leave.
 *
 * The state report is listened for from the moment the chrome's script runs
 * (`listenForFullscreenChanges`), not from `initBrowserFullscreen`: main
 * re-sends the state on `did-finish-load`, which can land while the chrome's
 * async start-up is still awaiting settings, and a report with no listener
 * yet is simply lost. One that arrives early is held and applied on init.
 *
 * Hide toolbars (the hamburger menu row, View → Hide Toolbars, or its
 * shortcut) hides the chrome the same way while the window stays
 * a window, for screen recordings and live streams. Main reports it on its
 * own channel; either state puts `browser-fullscreen` on the body, so every
 * rule that hides the chrome for full screen covers it too, and hidden toolbars
 * additionally carry `browser-toolbars-hidden`. Full screen shows an exit hint
 * when it starts; hiding the toolbars shows none, as anything on screen as it starts
 * would be in the recording. Pointing at the very top edge asks main to reveal a
 * thin bar to move the window by; main also folds it, the moment the pointer
 * leaves (src/main/browser-fullscreen.js has why main does both). On a
 * Wayland session the chrome decides when it folds, from where the pointer
 * arrives next (see `initBrowserFullscreen`).
 */

import { formatAccelerator, getEffectiveAccelerator } from './shortcuts.js';

const BODY_CLASS = 'browser-fullscreen';
const TOOLBARS_HIDDEN_CLASS = 'browser-toolbars-hidden';
// Height of the #edge-sensor strip (fullscreen.css).
const TOP_EDGE_ROWS = 6;
// How long the "press … to exit" hint stays up after entering, like Chrome's.
export const EXIT_HINT_MS = 4000;

let active = false;
let fullscreen = false;
let toolbarsHidden = false;
let hintTimer = null;
let listening = false;
let applyState = null;
let applyToolbarsHidden = null;
let pendingState = null;
let pendingToolbarsHidden = null;
// Whether the edge bar is a native drag region rather than moving the
// window through main (a Wayland session; main has why).
let nativeDrag = false;

const exitHintText = (platform) => {
  const key = formatAccelerator(getEffectiveAccelerator('view.fullscreen'), platform);
  return key
    ? `Press ${key} to exit full screen`
    : 'Use View → Exit Full Screen to leave full screen';
};

const hideHint = (hint) => {
  clearTimeout(hintTimer);
  hintTimer = null;
  if (hint) hint.hidden = true;
};

const showHint = (hint, text) => {
  if (!hint) return;
  hint.textContent = text;
  hint.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hideHint(hint), EXIT_HINT_MS);
};

// The page's title alone, no app suffix; its host while it has none. Never a
// path: a file:// page has no host, so it shows nothing rather than where it
// sits on disk.
export const edgeBarTitle = (tab) => {
  const pageTitle = tab?.title?.trim();
  if (pageTitle) return pageTitle;
  try {
    return new URL(tab?.url || '').host;
  } catch {
    return '';
  }
};

export const isBrowserFullscreen = () => fullscreen;
export const isToolbarsHidden = () => toolbarsHidden;

/**
 * Start listening for the window's full-screen reports. Call as early as the
 * chrome's script runs; a report before `initBrowserFullscreen` is held.
 */
export function listenForFullscreenChanges(api = window.electronAPI) {
  if (listening || !api?.onFullscreenChanged) return;
  listening = true;
  api.onFullscreenChanged((isFullScreen) => {
    if (applyState) applyState(isFullScreen);
    else pendingState = isFullScreen;
  });
  api.onToolbarsHiddenChanged?.((isToolbarsHiddenNow, isNativeDrag) => {
    nativeDrag = isNativeDrag === true;
    if (applyToolbarsHidden) applyToolbarsHidden(isToolbarsHiddenNow);
    else pendingToolbarsHidden = isToolbarsHiddenNow;
  });
}

/**
 * @param {object} deps
 * @param {(on: boolean) => void} [deps.setSidebarConcealed]
 * @param {() => void} [deps.closeMenus] closes any chrome menu still open
 * @param {string} [deps.platform]
 * @param {(listener: (tabs: Array<{title?: string, isActive: boolean}>) => void) => void}
 *   [deps.subscribeTabs] reports the window's tabs on every change, so the
 *   bar can carry the active tab's title
 */
export function initBrowserFullscreen({
  setSidebarConcealed = () => {},
  closeMenus = () => {},
  platform = window.electronAPI?.platform,
  subscribeTabs = () => {},
} = {}) {
  const hint = document.getElementById('fullscreen-exit-hint');
  const api = window.electronAPI;
  const bar = document.getElementById('edge-bar');
  // The bar slides rather than appearing and vanishing (fullscreen.css), so
  // it is shown by a class, not by `hidden`, which would cut the slide out.
  const isRevealed = () => Boolean(bar?.classList?.contains('revealed'));
  const setRevealed = (on) => {
    bar?.classList?.toggle('revealed', on);
    if (!on) endDrag();
  };
  const revealBar = () => {
    if (toolbarsHidden && !fullscreen && bar && !isRevealed()) api?.revealEdgeBar?.();
  };
  const sensor = document.getElementById('edge-sensor');
  sensor?.addEventListener?.('mouseenter', revealBar);
  sensor?.addEventListener?.('mousemove', revealBar);
  // A frameless Linux window (tabsInTitlebar) keeps its top rows, 0-4 as
  // measured under X11, as its resize border, over the sensor. The chrome
  // gets no pointer there, only the pointer leaving the document, with no
  // element it went to and a row at the very top: that asks for the bar too.
  // Main checks the cursor itself before showing it (src/main/
  // browser-fullscreen.js), so leaving through an OS title bar reveals nothing.
  document.addEventListener?.('mouseout', (event) => {
    if (!event.relatedTarget && event.clientY >= 0 && event.clientY < TOP_EDGE_ROWS) revealBar();
  });
  // Where main cannot read the cursor (Wayland), the chrome says when the
  // pointer has left the bar. Not on the bar's own mouseleave: the bar is a
  // drag region there, which the chrome sees no pointer over, so the pointer
  // reaching it from the toggle reads as leaving, and its leaving the drag
  // region for the page fires nothing on the bar. Arriving anywhere else in
  // the chrome does fire, the page's webview included, so that folds it. A
  // pointer that leaves the window from the bar keeps it up until it comes
  // back to the page.
  document.addEventListener?.('mouseover', (event) => {
    if (nativeDrag && isRevealed() && !bar?.contains?.(event.target)) api?.foldEdgeBar?.();
  });
  api?.onEdgeBarChanged?.((revealed) => {
    setRevealed(revealed && toolbarsHidden && !fullscreen);
  });
  // The bar moves the window itself (main has why it is not a drag region).
  // The pointer is captured on press, so the drag carries on when the pointer
  // outruns the bar onto the page.
  let dragging = false;
  const onToggle = (event) => Boolean(event.target?.closest?.('.toolbars-hidden-toggle'));
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    api?.dragEdgeBar?.('end');
  };
  bar?.addEventListener?.('pointerdown', (event) => {
    if (nativeDrag || event.button !== 0 || onToggle(event)) return;
    dragging = true;
    bar.setPointerCapture?.(event.pointerId);
    api?.dragEdgeBar?.('start');
  });
  bar?.addEventListener?.('pointermove', () => {
    if (dragging) api?.dragEdgeBar?.('move');
  });
  bar?.addEventListener?.('pointerup', endDrag);
  bar?.addEventListener?.('lostpointercapture', endDrag);
  // As on a title bar: a double click zooms the window (a native drag
  // region already does that itself).
  bar?.addEventListener?.('dblclick', (event) => {
    if (!nativeDrag && !onToggle(event)) api?.maximizeWindow?.();
  });

  document
    .getElementById('edge-bar-toggle')
    ?.addEventListener?.('click', () => api?.toggleToolbarsHidden?.());

  // The bar stands in for a title bar, so it names the page as one would:
  // the active tab's own title, or its host while it has none.
  const title = document.getElementById('edge-bar-title');
  if (title) {
    subscribeTabs((tabs) => {
      const next = edgeBarTitle(tabs.find((tab) => tab.isActive));
      if (title.textContent !== next) title.textContent = next;
    });
  }

  // The chrome is hidden while either state holds.
  const conceal = (next) => {
    document.body.classList.toggle(TOOLBARS_HIDDEN_CLASS, toolbarsHidden && !fullscreen);
    if (next === active) return;
    active = next;
    document.body.classList.toggle(BODY_CLASS, active);
    setSidebarConcealed(active);
    if (active) {
      // A menu anchored to the toolbar would float over the page with
      // nothing under it once the toolbar is gone.
      closeMenus();
      // The toolbar stays in view while it holds focus (fullscreen.css), so
      // that Ctrl+L and a new tab's address bar can be typed into. Entering
      // from the address bar, or from a toolbar button, would otherwise keep
      // it on screen: let go of that focus, leaving the keyboard with the
      // chrome's document as hiding the toolbar outright used to.
      const toolbar = document.querySelector?.('.toolbar');
      const workspaceNav = document.querySelector?.('.agent-workspace-nav');
      const focused = document.activeElement;
      if (focused && focused !== document.body &&
          (toolbar?.contains?.(focused) || workspaceNav?.contains?.(focused))) {
        focused.blur?.();
      }
    } else {
      hideHint(hint);
    }
  };

  const apply = (isFullScreen) => {
    const next = isFullScreen === true;
    if (next === fullscreen) return;
    fullscreen = next;
    conceal(fullscreen || toolbarsHidden);
    if (fullscreen) showHint(hint, exitHintText(platform));
    else if (toolbarsHidden) hideHint(hint);
  };

  const setToolbarsHidden = (isToolbarsHiddenNow) => {
    const next = isToolbarsHiddenNow === true;
    bar?.classList?.toggle('native-drag', nativeDrag);
    if (next === toolbarsHidden) return;
    toolbarsHidden = next;
    if (!toolbarsHidden) setRevealed(false);
    conceal(fullscreen || toolbarsHidden);
  };

  applyState = apply;
  applyToolbarsHidden = setToolbarsHidden;
  listenForFullscreenChanges();
  if (pendingState !== null) {
    const held = pendingState;
    pendingState = null;
    apply(held);
  }
  if (pendingToolbarsHidden !== null) {
    const held = pendingToolbarsHidden;
    pendingToolbarsHidden = null;
    setToolbarsHidden(held);
  }

  return { apply, setToolbarsHidden };
}

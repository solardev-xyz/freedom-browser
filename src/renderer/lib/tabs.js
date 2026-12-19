// Tab management module
import { pushDebug } from './debug.js';
import { closeMenus } from './menus.js';
import { hideBookmarkContextMenu } from './bookmarks-ui.js';
import { showMenuBackdrop, hideMenuBackdrop } from './menu-backdrop.js';
import { setupWebviewContextMenu, notifyPageContextMenuNavigated } from './page-context-menu.js';
import {
  homeUrl,
  getInternalPageName,
  getOnchainInterstitialTarget,
  internalPages,
  isHomePageUrl,
  isNewTabPageName,
  isNewTabPageUrl,
} from './page-urls.js';
import { getPrivatePartition, isPrivateWindow, isTorWindow } from './private-mode.js';
import { approvalsLayout } from './approvals-space.js';
import { isSidebarHeld, onSidebarHoldChange } from './wallet/sidebar-hold.js';
import { setActiveWebview } from './dapp-provider.js';
import {
  notifyFindBarNavigated,
  notifyFindBarNavigationStarted,
  notifyFindBarTabClosed,
  notifyFindBarTabSwitched,
} from './find-bar.js';
import { consumeHistoryTraversal } from './history-traversal.js';
import { SHORTCUTS, matchesShortcut, matchesOwnBinding } from './shortcuts.js';
import { isModalDialogOpen } from './modal-dialog.js';
import { placePopoverAtPoint } from './popover-bounds.js';
import { onWindowDeactivated } from './window-deactivation.js';
import {
  clearLinkStatus,
  clearHoverStatus,
  showLinkStatus,
  setLinkStatusSide,
} from './link-status.js';
import { formatOnchainAppDisplayUrl } from './url-utils.js';
import { bindPageNameForLoad } from './page-name-binding.js';

const electronAPI = window.electronAPI;

// Callback for when context menu opens (to close other dropdowns like autocomplete)
let onContextMenuOpening = null;
export const setOnContextMenuOpening = (callback) => {
  onContextMenuOpening = callback;
};

// Set loading state for a specific tab (or active tab if no tabId).
export const setTabLoading = (isLoading, tabId = null) => {
  const tab = tabId
    ? tabState.tabs.find((t) => t.id === tabId)
    : tabState.tabs.find((t) => t.id === tabState.activeTabId);
  if (tab) {
    tab.isLoading = isLoading;
    if (!isLoading) clearChromeLoadHolds(tab);
    renderTabs();
  }
};

// Mark a tab as loading for a chrome-side reason (an ENS/Tezos name
// resolving, a Swarm probe in flight) until the returned release runs. Its
// guest may load nothing meanwhile, so `webview.isLoading()` can't see it;
// `releaseRoutedAwayLoad` reads the holds to leave such a spinner alone. The
// release is idempotent, so every settle path may call it. Whatever ends the
// tab's loading state (Stop, a stop that isn't swallowed) drops every hold:
// the spinner is gone, so a resolution still settling in the background no
// longer owns it, and must not keep a later release from ending one.
export const holdChromeLoad = (tabId) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return () => {};
  const token = {};
  if (!tab.chromeLoadHolds) tab.chromeLoadHolds = new Set();
  tab.chromeLoadHolds.add(token);
  return () => {
    tab.chromeLoadHolds?.delete(token);
  };
};

const clearChromeLoadHolds = (tab) => {
  tab.chromeLoadHolds?.clear();
};

const hasChromeLoadHold = (tab) => (tab.chromeLoadHolds?.size || 0) > 0;

// Update favicon for a specific tab
export const updateTabFavicon = async (tabId, pageUrl) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  // Skip for internal pages or empty URLs — internal pages that want a
  // favicon declare it via <link rel="icon"> and are picked up by the
  // page-favicon-updated webview event instead of the HTTP fetch pipeline.
  // Anchored (isInternalPageUrl), not an `/pages/` substring: the sibling
  // of the split in that handler, and with a substring test a remote
  // `https://example.com/pages/about.html` blanks the strip on every paint,
  // dropping the cached icon main just fetched for it (#376).
  if (!pageUrl || isInternalPageUrl(pageUrl)) {
    tab.favicon = null;
    renderTabs();
    return;
  }

  // Try to get cached favicon. The tab may go on to another site while the
  // lookup is out; its strip belongs to that site then, so the answer is
  // dropped. A page with no site of its own (an error page standing in for
  // one) has to still be the very same page.
  const startedOn = tab.url;
  try {
    const favicon = await electronAPI?.getCachedFavicon?.(pageUrl);
    const stillThere = tab.url === startedOn || isSameFaviconSite(startedOn, tab.url);
    if (favicon && stillThere) {
      tab.favicon = favicon;
      renderTabs();
    }
  } catch (err) {
    pushDebug(`[Tabs] Favicon cache lookup failed: ${err.message}`);
  }
};

// Tab state
const tabState = {
  tabs: [],
  activeTabId: null,
  nextTabId: 1,
};

// Renderer tab currently owned by an embedded agent run. This is presentation
// state only: the main-process automation binding remains the authority for
// which webContents the run can control.
let agentControlledTabId = null;
const agentCustodyByTabId = new Map();
// Open page prompts per guest webContents id (freedom-core design 0011,
// PRQ-4): a tab whose request waits shows a badge (page-prompts.js).
let walletPromptCounts = new Map();
// The guest this window last reported in front (`reportForeground`).
let frontGuest = null;
// Whether main shows this window's prompt here rather than in the approvals
// document: a Safe board, which the chrome still renders (page-prompts.js).
let chromePromptShown = false;

// The guest webContents id of a tab's webview, or null while it isn't
// attached (Electron throws until then).
const guestIdOf = (tab) => {
  try {
    const id = tab?.webview?.getWebContentsId?.();
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
};

// Tell main which guest is in front of this window (`page:foreground`): it
// shows that tab's oldest waiting prompt, and holds every other tab's. Sent
// at every switch and when the tab in front gets its guest; a tab with no
// page reports none.
const reportForeground = (tab) => {
  frontGuest = guestIdOf(tab);
  try {
    window.pagePrompts?.foreground?.(frontGuest);
  } catch {
    // Main keeps the last report.
  }
};

// With the approvals document on (freedom-core design 0011, APS-2), main
// shows its approvals panel, and the phone panel, at the right of the
// content area: over the wallet sidebar while it is in view, and in room the
// page makes otherwise (approvals-space.js gives the rule, and its one
// exception, a sidebar screen that holds the sidebar in view). Main says
// when each view shows and hides (`page:panel-visible`), so the layout
// follows what is on screen. Only the layout follows this; which prompt
// shows, and its decision, are main's.
const panelsVisible = { approvals: false, phone: false };

/** Main's `page:panel-visible { panel, visible }` (page-prompts.js). */
export const setPanelVisible = (panel, visible) => {
  if (!Object.prototype.hasOwnProperty.call(panelsVisible, panel)) return;
  panelsVisible[panel] = visible === true;
  renderApprovalsSpace();
};

// The wallet sidebar is in view: open, and laid out. Full screen's
// concealment and Agent-first mode both take an open sidebar out of the
// layout (display: none) without collapsing it.
const sidebarInView = (sidebar) =>
  Boolean(sidebar) && !sidebar.classList.contains('collapsed') && sidebar.getClientRects().length > 0;

// While the sidebar itself opens or closes under a panel that covers it,
// the room fills exactly the gap the moving sidebar leaves, read each frame,
// so their widths add up to the panel's and the page holds still: however
// late in the sidebar's move the panel comes or goes, and when the sidebar
// reverses. Anything else (a panel shown on a settled sidebar, full screen,
// Agent-first mode) swaps the room at once, as those swap the sidebar.
const SIDEBAR_TRANSITION_MS = 200;
// A frame or two past the sidebar's transition, so the last one is read.
const SIDEBAR_SETTLE_MS = 50;
const PANEL_WIDTH = 320;
let sidebarWasCollapsed = null;
let sidebarFlippedAt = -Infinity;
let followFrame = 0;

const renderApprovalsSpace = () => {
  if (window.pagePrompts?.approvalsDocument !== true) return;
  const space = document.getElementById('approvals-space');
  const sidebar = document.getElementById('sidebar');
  const { room, coverSidebar } = approvalsLayout({
    panelVisible: panelsVisible.approvals || panelsVisible.phone,
    chromePromptShown,
    sidebarInView: sidebarInView(sidebar),
    sidebarHeld: isSidebarHeld(),
  });
  const collapsed = sidebar ? sidebar.classList.contains('collapsed') : null;
  const now = typeof performance === 'object' ? performance.now() : Date.now();
  if (sidebarWasCollapsed !== null && collapsed !== sidebarWasCollapsed) sidebarFlippedAt = now;
  sidebarWasCollapsed = collapsed;
  // The sidebar moving under a panel that covers it, or will once it is in
  // view (a held sidebar keeps its own column beside the panel).
  const moving =
    (panelsVisible.approvals || panelsVisible.phone) &&
    !chromePromptShown &&
    !isSidebarHeld() &&
    Boolean(sidebar) &&
    sidebar.getClientRects().length > 0 &&
    now - sidebarFlippedAt < SIDEBAR_TRANSITION_MS + SIDEBAR_SETTLE_MS;
  if (space) {
    space.classList.toggle('open', room);
    if (moving) {
      const gap = PANEL_WIDTH - sidebar.getBoundingClientRect().width;
      space.style.width = `${Math.max(0, Math.min(PANEL_WIDTH, gap))}px`;
      if (!followFrame && typeof requestAnimationFrame === 'function') {
        followFrame = requestAnimationFrame(() => {
          followFrame = 0;
          renderApprovalsSpace();
        });
      }
    } else {
      space.style.width = '';
    }
  }
  // A covered sidebar takes no input: its controls can't be reached by the
  // keyboard while the panel hides them. Its screens keep their state.
  if (sidebar) sidebar.inert = coverSidebar;
};

// The sidebar opens, closes and is concealed by its own class, Agent-first
// mode and full screen by the body's, and a screen holds it in view through
// sidebar-hold.js: follow them all.
const watchSidebarForApprovals = () => {
  if (window.pagePrompts?.approvalsDocument !== true) return;
  const sidebar = document.getElementById('sidebar');
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(renderApprovalsSpace);
    const classes = { attributes: true, attributeFilter: ['class'] };
    if (sidebar) observer.observe(sidebar, classes);
    if (document.body) observer.observe(document.body, classes);
  }
  onSidebarHoldChange(renderApprovalsSpace);
};

/** A prompt main shows in the chrome itself (a Safe board) is up, or down. */
export const setChromePromptShown = (shown) => {
  chromePromptShown = shown === true;
  renderApprovalsSpace();
};
let onAgentTabClaim = null;
const agentCustodyListeners = new Set();
const tabPresentationListeners = new Set();

export const setAgentControlledTab = (tabId = null) => {
  const nextTabId = tabState.tabs.some((tab) => tab.id === tabId) ? tabId : null;
  if (agentControlledTabId === nextTabId) return;
  agentControlledTabId = nextTabId;
  renderTabs();
};

export const setAgentTabCustody = (records = []) => {
  agentCustodyByTabId.clear();
  if (Array.isArray(records)) {
    for (const record of records) {
      if (
        Number.isSafeInteger(record?.rendererTabId) &&
        record.rendererTabId > 0 &&
        record.provenance === 'agent' &&
        record.custody === 'agent'
      ) {
        agentCustodyByTabId.set(record.rendererTabId, { ...record });
      }
    }
  }
  renderTabs();
  const recordsSnapshot = [...agentCustodyByTabId.values()].map((record) => ({ ...record }));
  for (const listener of agentCustodyListeners) {
    try {
      listener(recordsSnapshot);
    } catch {
      // One renderer observer cannot break canonical tab presentation.
    }
  }
};

export const setAgentTabClaimHandler = (handler = null) => {
  onAgentTabClaim = typeof handler === 'function' ? handler : null;
};

export const isTabAgentOwned = (tabId) => agentCustodyByTabId.has(tabId);

export const subscribeAgentTabCustody = (listener) => {
  if (typeof listener !== 'function') return () => {};
  agentCustodyListeners.add(listener);
  return () => agentCustodyListeners.delete(listener);
};

// Map of named link targets to tab IDs (e.g. "mywindow" -> 3)
// Used to reuse tabs when links specify target="mywindow"
const namedTargets = new Map();

// Target name -> id of the tab whose page opened the named tab (O-12). A
// gesture-less `reuseOnly` open may only re-navigate a named tab from the tab
// that opened it (or from the named tab itself), the way Chromium resolves a
// window name only within the opener's browsing context group: an unrelated
// site in another tab must not be able to re-navigate someone else's named tab
// in the background just by knowing (or guessing) its name. Absent entry (the
// tab was opened by the chrome, or by a `tab:new-with-url` that carried no
// opener) means no gesture-less reuse at all — fail closed.
const namedTargetOpeners = new Map();

// Stack of recently closed tabs for Ctrl+Shift+T (reopen closed tab).
// Each entry carries an id (so the app menu's History > Recently Closed can
// name the one to reopen, #584) and when it closed (so the menu can merge
// the lists of several windows newest first).
const closedTabsStack = [];
const MAX_CLOSED_TABS = 20;
let nextClosedTabId = 1;

const activeWebviewCan = (method) => {
  const webview = tabState.tabs.find((t) => t.id === tabState.activeTabId)?.webview;
  try {
    return !!webview?.[method]?.();
  } catch {
    // Guest not attached yet (or already gone).
    return false;
  }
};

// Push current tab state to the main process for menu item enable/disable.
// Exported so navigation.js can re-push when Back/Forward availability
// changes on a commit.
export const pushTabMenuState = () => {
  const tabs = tabsInCurrentStrip();
  const activeIndex = tabs.findIndex((t) => t.id === tabState.activeTabId);
  // An Agent-owned tab disables History > Back/Forward and View > Reload the
  // same way it disables the toolbar buttons; the renderer handlers refuse
  // them too, this just keeps the menu rows honest.
  const agentOwned = isTabAgentOwned(tabState.activeTabId);
  electronAPI?.updateTabMenuState?.({
    tabCount: tabs.length,
    activeIndex,
    hasClosedTabs: closedTabsStack.length > 0,
    canGoBack: !agentOwned && activeWebviewCan('canGoBack'),
    canGoForward: !agentOwned && activeWebviewCan('canGoForward'),
    canReload: activeIndex !== -1 && !agentOwned,
    // PRIVATE MODE GUARD (history menu): a private window's closed tabs
    // never reach the app menu's Recently Closed list. The main process
    // drops a private sender's list too (src/main/menu.js).
    closedTabs: isPrivateWindow()
      ? []
      : closedTabsStack.map(({ id, url, title, closedAt }) => ({ id, url, title, closedAt })),
  });
};

// DOM elements (initialized in initTabs)
let tabBar = null;
let tabBarHome = null;
let newTabBtn = null;
let webviewContainer = null;
let tabContextMenu = null;
let projectedTabIds = null;
let projectedActiveTabId = null;
let projectedTabContainer = null;
let projectedTabObserver = null;
let pendingProjectedTabId = null;
const pendingProjectedTabIds = new Set();
let browserTabBeforeProjection = null;

// Context menu state
let contextMenuTabId = null;

// Webview preload path for internal pages (fetched at init)
let webviewPreloadPath = null;

// Event handler references (set by navigation.js)
let onWebviewEvent = null;
let onOnchainProvenanceChange = null;
let onLoadTarget = null;
let onReload = null;
let onHardReload = null;

export const setWebviewEventHandler = (handler) => {
  onWebviewEvent = handler;
};

// Modules that watch every tab's <webview> from the moment it exists (the
// gateway offer, #70) register here instead of being imported by this file,
// which most of them import in turn.
const webviewCreatedListeners = [];
export const onWebviewCreated = (listener) => {
  if (typeof listener === 'function') webviewCreatedListeners.push(listener);
};

// Report a commit that Chromium produced for a back/forward traversal, so
// navigation.js can re-verify an ENS-backed restored entry under today's
// verification settings (#86). Reported for background tabs too — the regular
// `did-navigate` forward above is active-tab-only, and a user who switches
// tabs between pressing Back and the commit landing would otherwise keep the
// stale trust object for the restored entry.
//
// `consumeHistoryTraversal` is called unconditionally (even with no handler
// registered) so the mark can never outlive the commit it belongs to.
//
// `previousUrl` — the URL this tab was on before the restored entry
// committed — rides along because the refresh needs it to tell "the user
// pressed Back onto a blocked name" from "the user pressed Back *out of* the
// interstitial we raised over that name". Re-raising it in the second case
// puts the user in a loop they can only leave through the address bar.
//
// `wroteCommittedIdentity` — whether *this* commit actually updated the tab's
// `committedDisplayUrl`. The refresh keys on that URL, so a commit that
// deliberately leaves it alone — `about:blank`, or a tab that has already
// gone away — must not be reported:
// the refresh would re-resolve the entry the traversal just *left* and could
// raise that name's interstitial over the restored entry, with the restored
// entry's own forward history gone. Same reasoning as the same-document case
// in `did-navigate-in-page`; there the identity is never written either.
const reportHistoryTraversalCommit = (webview, tabId, previousUrl, wroteCommittedIdentity) => {
  const traversed = consumeHistoryTraversal(webview);
  if (!traversed || !wroteCommittedIdentity || !onWebviewEvent) return;
  onWebviewEvent('history-traversal-committed', { tabId, previousUrl: previousUrl || '' });
};

export const setOnchainProvenanceChangeHandler = (handler) => {
  onOnchainProvenanceChange = handler;
};

export const setLoadTargetHandler = (handler) => {
  onLoadTarget = handler;
};

export const setReloadHandler = (handler) => {
  onReload = handler;
};

export const setHardReloadHandler = (handler) => {
  onHardReload = handler;
};

// Get the currently active tab
export const getActiveTab = () => {
  return tabState.tabs.find((t) => t.id === tabState.activeTabId) || null;
};

// Get all open tabs (for autocomplete)
export const getOpenTabs = () => {
  return tabState.tabs.filter((tab) => tab.kind !== 'workspace-viewer').map((tab) => ({
    id: tab.id,
    url: tab.url,
    title: tab.title,
    favicon: tab.favicon || '',
    isLoading: tab.isLoading === true,
    isActive: tab.id === tabState.activeTabId,
  }));
};

// Presentation includes non-page viewers; browser/autocomplete projections above do not.
export const getTabPresentation = () => tabState.tabs.map((tab) => ({
  id: tab.id, url: tab.url, title: tab.title, favicon: tab.favicon || '',
  isLoading: tab.isLoading === true, isActive: tab.id === tabState.activeTabId,
  ...(tab.kind === 'workspace-viewer' ? { kind: tab.kind, conversationId: tab.conversationId } : {}),
}));

export const subscribeTabPresentation = (listener) => {
  if (typeof listener !== 'function') return () => {};
  tabPresentationListeners.add(listener);
  listener(getTabPresentation());
  return () => tabPresentationListeners.delete(listener);
};

// Get the webview of the currently active tab
export const getActiveWebview = () => {
  const tab = getActiveTab();
  return tab ? tab.webview : null;
};

// Toggle DevTools for the active webview (pop-out window)
export const toggleDevTools = () => {
  const webview = getActiveWebview();
  if (!webview) return;

  if (webview.isDevToolsOpened()) {
    webview.closeDevTools();
    pushDebug('DevTools closed');
  } else {
    webview.openDevTools();
    pushDebug('DevTools opened');
  }
};

// Close DevTools for the active webview (if open)
export const closeDevTools = () => {
  const webview = getActiveWebview();
  if (!webview) return;

  if (webview.isDevToolsOpened()) {
    webview.closeDevTools();
    pushDebug('DevTools closed');
  }
};

// Close DevTools for all tabs (used during app quit)
export const closeAllDevTools = () => {
  for (const tab of tabState.tabs) {
    if (tab.webview?.isDevToolsOpened?.()) {
      try {
        tab.webview.closeDevTools();
      } catch (e) {
        pushDebug(`[Tabs] closeDevTools failed: ${e.message}`);
      }
    }
  }
  pushDebug('All DevTools closed');
};

// Get all tabs
export const getTabs = () => tabState.tabs;

// Get a tab by its numeric id, or null when no match is found.
export const getTabById = (tabId) => {
  if (tabId === null || tabId === undefined) return null;
  return tabState.tabs.find((t) => t.id === tabId) || null;
};

// Resolve the tab id stored on a webview's `data-tab-id` attribute, or
// null when the webview is unmanaged or missing the attribute. Centralised
// so the renderer doesn't sprinkle `Number(webview.dataset.tabId)` across
// async-tab-routing call sites.
export const getTabIdForWebview = (webview) => {
  if (!webview) return null;
  const raw = webview.dataset?.tabId;
  if (raw === undefined) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

// Open page prompts per guest (page-prompts.js, from main's
// `page:prompt-pending` and `page:prompt-closed`): their tabs show a badge.
export const setWalletPromptCounts = (counts) => {
  walletPromptCounts = counts instanceof Map ? new Map(counts) : new Map();
  renderTabs();
};

// The tab whose webview is guest webContents `guestId`, or null. Main names
// a tab by its guest's webContents id (a blocked popup, a window-open's
// opener); a webview that is not attached yet has no id and never matches.
export const getTabByGuestId = (guestId) => {
  if (typeof guestId !== 'number') return null;
  return (
    tabState.tabs.find((t) => {
      try {
        return t.webview?.getWebContentsId?.() === guestId;
      } catch {
        return false;
      }
    }) || null
  );
};

// True when `tabId` matches the currently active tab. Used by async
// callbacks that want to gate UI updates (alerts, address bar writes,
// favicon refresh) on the originating tab still being foregrounded.
export const isActiveTab = (tabId) =>
  tabId !== null && tabId !== undefined && tabId === tabState.activeTabId;

/**
 * Get the committed display URL for a specific webview.
 * Reads from the tab's `committedDisplayUrl` — the user-facing identity of
 * the last URL committed by a `did-navigate` event for this tab's webview.
 * Never falls back
 * to the live address bar input or to `addressBarSnapshot`, which is
 * transient draft/restoration state (overwritten on `focusin` and on
 * `tab-switched`, so it can carry unsubmitted typed-but-not-yet-loaded
 * values).
 *
 * The connection banners and the site-permissions popover describe a tab
 * by it: while the user is typing in the address bar (or has switched away
 * from a tab whose snapshot now carries a draft), the site is the committed
 * navigation identity, not partial input.
 *
 * Returns the empty string for tabs that haven't yet committed a
 * navigation. New tabs initialize `committedDisplayUrl: ''` and the
 * value is populated on the first `did-navigate`.
 *
 * @param {HTMLElement} webview - The webview element
 * @returns {string} The committed display URL for this webview's tab
 */
export const getDisplayUrlForWebview = (webview) => {
  const tab = tabState.tabs.find((t) => t.webview === webview);
  if (!tab) return '';
  return tab.navigationState?.committedDisplayUrl || '';
};

// Create default navigation state for a tab
const createNavigationState = () => ({
  currentPageUrl: '',
  pendingNavigationUrl: '',
  pendingTitleForUrl: null,
  hasNavigatedDuringCurrentLoad: false,
  isWebviewLoading: false,
  currentBzzBase: null,
  // `addressBarSnapshot` is transient draft/restoration state — it's
  // overwritten with `addressInput.value` on focusin and on tab-switched, so
  // it can hold unsubmitted user input (e.g. typed-but-not-submitted ENS
  // names). Reload and other commit-keyed decisions must NOT key on it; use
  // `committedDisplayUrl` instead.
  addressBarSnapshot: '',
  // Chrome's per-tab "user input in progress": the uncommitted address-bar
  // edit for this tab (a string, possibly empty) or `null` when the user has
  // no edit in flight. Owned by `address-bar-edit.js`. While it is a string,
  // navigation commits leave the address input alone (#305) and a switch back
  // to this tab restores the draft and its selection (#314).
  addressBarPendingInput: null,
  addressBarPendingSelection: null,
  // `committedDisplayUrl` is the user-facing identity of the URL Chromium
  // committed for this tab's last navigation. For most schemes it equals
  // `webview.getURL()`; onchain apps reverse-map their synthetic Chromium
  // origin to the standard `web3://<contract>:<chainId>/` form. It's written
  // only by tabs.js' per-webview did-navigate handler — never by focusin,
  // tab-switched, or setAddressDisplayForTab — so it stays a stable identity
  // for the active page even while the user is mid-typing or while a slow
  // navigation is in flight. The actual navigation URL remains in `tab.url`
  // and `currentPageUrl`.
  committedDisplayUrl: '',
  committedNavigationSequence: 0,
  // The commit counter's sibling, for the other half of the question an
  // async landing site has to ask. `committedNavigationSequence` answers
  // "has this tab moved on since I started?"; this one answers "is it about
  // to?" — bumped by every navigation this guest has been *asked* for,
  // whether or not it ever commits: Chromium's own main-frame,
  // cross-document `did-start-navigation` (a back/forward traversal, a link
  // click, any `loadURL`) and `loadTarget`'s entry, which records the intent
  // before a name resolution that can take a second has produced a start
  // event at all. Work that navigates the guest itself when it settles must
  // compare this too, or it cancels the navigation the user asked for while
  // it was in flight and takes the forward history with it (#86).
  requestedNavigationSequence: 0,
  cachedWebContentsId: null,
  resolvingWebContentsId: null,
  pendingSwarmProbeId: null,
  swarmProbeVersion: 0,
});

// --- Tab audio state (indicator + mute) ------------------------------------

/**
 * Pure reducer for the tab-strip audio indicator.
 * Muted wins over audible so a muted tab keeps showing the muted-speaker
 * affordance (and stays unmutable) even while no sound is being produced.
 *
 * @param {{isMuted?: boolean, isAudible?: boolean}|null} tab
 * @returns {'muted'|'audible'|null} indicator to render, or null for none
 */
export const getTabAudioState = (tab) => {
  if (!tab) return null;
  if (tab.isMuted === true) return 'muted';
  if (tab.isAudible === true) return 'audible';
  return null;
};

// Sample a webview's audibility and update the tab flag. `fallback` is what
// the triggering media event implies, used when isCurrentlyAudible isn't
// available (tests, detached webviews) or throws (guest not attached yet).
const applyTabAudibleState = (tabId, fallback) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab || !tab.webview) return;
  let audible = fallback === true;
  try {
    if (typeof tab.webview.isCurrentlyAudible === 'function') {
      audible = tab.webview.isCurrentlyAudible() === true;
    }
  } catch {
    audible = fallback === true;
  }
  if (tab.isAudible !== audible) {
    tab.isAudible = audible;
    renderTabs();
  }
};

// One delayed re-sample per media edge (never self-rescheduling) so the
// indicator converges on the real audible state without a standing poll.
const AUDIBLE_RECHECK_MS = 1000;
const scheduleAudibleRecheck = (tabId) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  if (tab.audioStateTimer) {
    clearTimeout(tab.audioStateTimer);
  }
  tab.audioStateTimer = setTimeout(() => {
    tab.audioStateTimer = null;
    applyTabAudibleState(tabId, tab.isAudible);
  }, AUDIBLE_RECHECK_MS);
};

// Push tab.isMuted down to the webview. Webview methods throw until the
// guest is attached, so failures are swallowed here and the flag — which
// lives on the tab, not the webview — is re-applied by the dom-ready
// handler. Muting is webContents-level, so it survives navigation without
// any extra bookkeeping.
const applyMuteToWebview = (tab) => {
  if (!tab?.webview || typeof tab.webview.setAudioMuted !== 'function') return;
  try {
    tab.webview.setAudioMuted(tab.isMuted === true);
  } catch {
    // Guest not attached yet — dom-ready re-applies.
  }
};

// Toggle mute for a tab: flips the tab flag immediately (indicator updates)
// and pushes it to the webview, with dom-ready as the fallback apply point.
export const toggleMuteTab = (tabId) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  tab.isMuted = tab.isMuted !== true;
  applyMuteToWebview(tab);
  renderTabs();
  pushDebug(`${tab.isMuted ? 'Muted' : 'Unmuted'} tab ${tabId}`);
};

// Get navigation state of the active tab
export const getActiveTabState = () => {
  const tab = getActiveTab();
  return tab ? tab.navigationState : null;
};

// Update the active tab's title and re-render
export const updateActiveTabTitle = (title) => {
  const tab = getActiveTab();
  if (tab) {
    tab.title = title;
    renderTabs();
  }
};

// The friendly URL of the private start page; private windows open new
// tabs here instead of the home page.
const PRIVATE_START_URL = 'freedom://private';
// A Tor window's start page (#473): what the window does and doesn't do.
const TOR_START_URL = 'freedom://tor';

// URL every fresh tab in this window starts on.
const defaultNewTabUrl = () =>
  isTorWindow() ? TOR_START_URL : isPrivateWindow() ? PRIVATE_START_URL : homeUrl;

// True for both forms the private start page appears as in tab.url —
// the friendly freedom:// form while resolving and the resolved
// file://…/pages/private.html form once loaded.
//
// The resolved form is a bare suffix match, so it is scoped to private
// windows: in a NORMAL window a perfectly ordinary web page whose path ends
// in /pages/private.html (https://example.com/pages/private.html) would
// otherwise be silently excluded from the Ctrl/Cmd+Shift+T reopen stack.
// The internal page only ever loads from a file:// URL inside a private
// window, so the narrower check loses nothing.
const isPrivateStartUrl = (url) =>
  url === PRIVATE_START_URL ||
  url === TOR_START_URL ||
  (isPrivateWindow() &&
    typeof url === 'string' &&
    url.startsWith('file:') &&
    (url.endsWith('/pages/private.html') || /\/pages\/tor\.html(#.*)?$/.test(url)));

const refreshOnchainProvenance = async (tab, url) => {
  if (!tab?.navigationState) return;
  const sequence = tab.navigationState.committedNavigationSequence;
  tab.onchainProvenance = null;
  onOnchainProvenanceChange?.(tab.id);
  if (!url.startsWith('web3://') || !electronAPI?.getOnchainAppProvenance) return;

  let webContentsId;
  try {
    webContentsId = tab.webview.getWebContentsId();
  } catch {
    return;
  }

  try {
    const provenance = await electronAPI.getOnchainAppProvenance(webContentsId, url);
    const current = tabState.tabs.find((candidate) => candidate.id === tab.id);
    if (
      !current ||
      current.navigationState?.committedNavigationSequence !== sequence ||
      current.url !== url
    ) {
      return;
    }
    current.onchainProvenance = provenance || null;
    onOnchainProvenanceChange?.(current.id);
  } catch (err) {
    pushDebug(`[Tabs] Onchain provenance lookup failed: ${err.message}`);
  }
};

// The content label of the dweb page a tab committed (freedom-core design
// 0009, Labels): main keeps a navigation's label for its webContents, and a
// subresource never changes it. Only the commit asks, so a same-document
// navigation (`replaceState`, an anchor) keeps the document's label; the
// sequence check drops an answer that lands after the tab moved on. Main
// answers each navigation once, so a later document at the same URL that no
// dweb response answered (a service worker's) gets none.
const DWEB_PAGE_URL = /^(?:bzz|ipfs|ipns):\/\//i;

const refreshDwebContentTrust = async (tab, url) => {
  if (!tab?.navigationState) return;
  const sequence = tab.navigationState.committedNavigationSequence;
  if (tab.dwebContentTrust) {
    tab.dwebContentTrust = null;
    onOnchainProvenanceChange?.(tab.id);
  }
  if (!DWEB_PAGE_URL.test(url || '') || !electronAPI?.getDwebContentTrust) return;

  let webContentsId;
  try {
    webContentsId = tab.webview.getWebContentsId();
  } catch {
    return;
  }

  try {
    const content = await electronAPI.getDwebContentTrust(webContentsId, url);
    const current = tabState.tabs.find((candidate) => candidate.id === tab.id);
    if (!current || current.navigationState?.committedNavigationSequence !== sequence) return;
    if (typeof content !== 'string' || !content) return;
    current.dwebContentTrust = { url, content };
    onOnchainProvenanceChange?.(current.id);
  } catch (err) {
    pushDebug(`[Tabs] Content label lookup failed: ${err.message}`);
  }
};

// The guest's URL, or '' while it can't be asked: a webview's methods throw
// ("The WebView must be attached to the DOM and the dom-ready event emitted
// before this method can be called") until its first dom-ready, and a new
// tab's first did-start-loading fires before that (#1499).
const guestUrlOrEmpty = (webview) => {
  try {
    return webview.getURL() || '';
  } catch {
    return '';
  }
};

// Create a webview element
const createWebview = (tabId, initialUrl) => {
  const webview = document.createElement('webview');
  // PRIVATE MODE GUARD (partition): in a private window every webview runs
  // on the window's unique non-persisted `private-<uuid>` session. The
  // partition attribute only takes effect before the first navigation, so
  // it is stamped here — before `src` is assigned — and never mutated.
  const privatePartition = getPrivatePartition();
  if (privatePartition) {
    webview.setAttribute('partition', privatePartition);
  } else if (initialUrl?.startsWith('freedom-preview://')) {
    webview.setAttribute('partition', 'freedom-workspace-preview');
  }
  webview.setAttribute('allowpopups', '');
  webview.setAttribute('allowfullscreen', '');
  webview.setAttribute(
    'webpreferences',
    'contextIsolation=yes,sandbox=yes,nodeIntegration=no,webSecurity=yes,enableRemoteModule=no'
  );

  // Always set preload for API access (internal pages use freedomAPI)
  if (webviewPreloadPath) {
    webview.setAttribute('preload', `file://${webviewPreloadPath}`);
  }

  webview.setAttribute('src', initialUrl);
  webview.dataset.tabId = tabId;

  // Create named event handlers so they can be removed later
  const handlers = {
    // A main-frame, cross-document navigation started: bump the per-tab
    // requested-navigation counter (see `createNavigationState`), and record
    // whether the find bar was open for this tab, which is what decides at
    // commit whether the bar closes — Chrome's rule. Nothing visible happens
    // here, because this navigation may never commit (a download link, Stop,
    // an external protocol handler), and the user is then still on this page
    // with a live search that must survive.
    'did-start-navigation': (event) => {
      if (event.isMainFrame === false || event.isInPlace) return;
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab?.navigationState) {
        tab.navigationState.requestedNavigationSequence += 1;
      }
      notifyFindBarNavigationStarted(webview);
      // A DNS-named ENS site reached without `loadTarget` (back, forward, a
      // link from another site) keeps its name in main as it does here.
      bindPageNameForLoad(webview, event.url);
    },
    'did-start-loading': () => {
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab) {
        // A real load is starting — the phantom stop that proactive
        // suppression guards against has either already fired, been
        // elided by Chromium, or is interleaved earlier in this same
        // event-loop tick. Disarm so the paired real did-stop-loading
        // isn't swallowed. This is what keeps fast-scheme clicks
        // (freedom://, rad:, ethereum:) from getting a stuck spinner
        // when their real stop lands inside the 200 ms safety window.
        if (tab.suppressNextStop) {
          tab.suppressNextStop = false;
          if (tab.suppressNextStopTimer) {
            clearTimeout(tab.suppressNextStopTimer);
            tab.suppressNextStopTimer = null;
          }
        }
        tab.isLoading = true;
        renderTabs();
      }
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('did-start-loading', {
          tabId,
          // Before the guest's first dom-ready there is no URL to read; the
          // navigation side falls back on the pending navigation's URL.
          url: guestUrlOrEmpty(webview),
          pendingNavigationUrl: tab?.navigationState?.pendingNavigationUrl || '',
        });
      }
    },
    'did-stop-loading': () => {
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab) {
        // Paired suppression for the will-navigate intercept (see did-fail-load
        // below). The aborted nav fires `did-fail-load -3` then
        // `did-stop-loading`; both describe a phantom load that never had a
        // real start — they don't represent the real navigation we're about
        // to perform via `loadTarget`. Swallowing them entirely (including
        // the active-tab `onWebviewEvent` forwarding) prevents the
        // navigation-side handler from clearing `isLoading`, resetting the
        // reload button, or pushing the aborted URL into history mid-ENS-
        // resolution.
        if (tab.suppressNextStop) {
          tab.suppressNextStop = false;
          if (tab.suppressNextStopTimer) {
            clearTimeout(tab.suppressNextStopTimer);
            tab.suppressNextStopTimer = null;
          }
          return;
        }
        tab.isLoading = false;
        clearChromeLoadHolds(tab);
        tab.url = webview.getURL();
        renderTabs();
      }
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('did-stop-loading', { tabId, url: webview.getURL() });
      }
    },
    'did-fail-load': (event) => {
      // Chromium fires `did-fail-load` for **any** frame, including hidden
      // sub-frames (verify-API attestation iframes, ad-tech cookie-sync
      // pixels, third-party widgets, etc.). Without this guard, every
      // failed sub-resource iframe load would clear the main-frame loading
      // state and — via the navigation-side handler — replace the entire
      // page with `pages/error.html`. That breaks WalletConnect-using
      // dapps and any site with heavy ad-tech under Freedom.
      //
      // Treat undefined as main-frame for backward compatibility with
      // tests that don't synthesize the field; production Electron always
      // sets it.
      if (event.isMainFrame === false) {
        return;
      }
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab) {
        // When the main process intercepts a `will-navigate` for a custom
        // protocol (bzz://, ens://, ipfs://, ipns://, freedom://, rad:,
        // ethereum:) it calls `event.preventDefault()` on the source
        // webview. Chromium emits `did-fail-load -3` (ERR_ABORTED) +
        // `did-stop-loading` for the cancelled navigation. We swallow
        // exactly that pair so the spinner survives the slow resolution
        // that follows. The aborted URL must match `tab.pendingAbortUrl`
        // — comparing URLs (rather than gating only on the flag's
        // presence) prevents an unrelated abort during the suppression
        // window (Stop button, programmatic abort) from being silently
        // consumed.
        //
        // Active-tab `onWebviewEvent` forwarding is also skipped for the
        // suppressed event since the navigation-side handler
        // unconditionally calls `setLoading(false)` and resets the
        // reload button — both wrong for the phantom abort.
        const abortedUrl = event.validatedURL || event.url || null;
        if (event.errorCode === -3 && tab.pendingAbortUrl && abortedUrl === tab.pendingAbortUrl) {
          tab.pendingAbortUrl = null;
          if (tab.pendingAbortTimer) {
            clearTimeout(tab.pendingAbortTimer);
            tab.pendingAbortTimer = null;
          }
          tab.suppressNextStop = true;
          return;
        }
        tab.isLoading = false;
        clearChromeLoadHolds(tab);
      }
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('did-fail-load', { tabId, event });
      }
    },
    'did-navigate': (event) => {
      const tab = tabState.tabs.find((t) => t.id === tabId);
      // Hoisted out of the block below so the traversal report at the tail
      // can name the page this commit replaced, and can tell whether this
      // commit wrote a new committed identity at all.
      let previousCommittedUrl = null;
      let wroteCommittedIdentity = false;
      if (tab) {
        // Use webview.getURL() for full URL (includes view-source: prefix)
        // event.url doesn't include the view-source: prefix
        const webviewUrl = webview.getURL();
        const previousUrl = tab.url;
        previousCommittedUrl = previousUrl;
        tab.url = webviewUrl;
        tab.hasCertError = false; // Reset cert error on new navigation
        // Track view-source state directly on tab for reliable detection in page-title-updated
        tab.isViewingSource = webviewUrl.startsWith('view-source:');
        // Commit the post-navigation page identity for both active and
        // background tabs. This is the single source of truth for reload
        // ("what page are we actually on?") and for provider permission
        // keying (Swarm/dapp prompts), which must never see destination
        // URLs of in-flight navigations or unsubmitted address-bar drafts.
        // about:blank is skipped because Chromium fires did-navigate
        // through about:blank during "open in new window" before the real
        // loadURL runs; clobbering the previous commit there would lose
        // the actual page identity.
        //
        // The sequence counter is *not* skipped with it. It answers a
        // different question — "has this tab moved on since I started?" —
        // which every async landing site that writes back into this tab
        // compares against (the onchain provenance lookup below, the ENS
        // trust refresh a traversal kicks off in navigation.js). An
        // about:blank commit moves the tab on like any other, so leaving
        // the counter behind let work started for the previous entry settle
        // over the blank page: a re-resolution that came back `conflict`
        // raised that entry's interstitial on top of it.
        if (tab.navigationState && event.url) {
          tab.navigationState.committedNavigationSequence += 1;
          if (event.url !== 'about:blank') {
            const interstitialTarget = getOnchainInterstitialTarget(webviewUrl);
            tab.navigationState.committedDisplayUrl =
              formatOnchainAppDisplayUrl(interstitialTarget || webviewUrl) || webviewUrl;
            wroteCommittedIdentity = true;
          }
        }
        // A committed main-frame navigation replaces the document, so the
        // previous page's title must not survive it. Chromium fires
        // `page-title-updated` only when the new document actually declares a
        // title, so without this reset a titleless page — or one whose
        // <title> arrives late — keeps showing the previous page's title, and
        // the history entry written at did-stop-loading records it too. That
        // is issue #236: the Swarm error page inherited "RPC servers
        // disagreed" from the page visited before it. Clearing to the empty
        // title renders as "New Tab", which is already what a titleless page
        // loaded into a fresh tab shows. Same-URL commits (reload) keep their
        // title so a reload doesn't flicker; view-source titles are owned by
        // navigation.js and set right after this handler forwards the event.
        if (
          event.url &&
          event.url !== 'about:blank' &&
          webviewUrl !== previousUrl &&
          !tab.isViewingSource &&
          tab.title
        ) {
          tab.title = '';
          renderTabs();
          if (tabId === tabState.activeTabId) {
            electronAPI?.setWindowTitle?.('');
          }
        }
        void refreshOnchainProvenance(tab, webviewUrl);
        // The committed URL, not `getURL()`: the page may already have
        // replaced its own by the time this runs. A view-source page shows
        // the source, not the content, and gets no label.
        void refreshDwebContentTrust(tab, tab.isViewingSource ? '' : event.url);
        // Clear any stale favicon from the previous page when navigating to
        // an internal page — page-favicon-updated will paint one back in if
        // the page declares a <link rel="icon">. Not when the commit reloads
        // the page already shown (Settings at `#appearance` loading
        // `freedom://settings`, a reload): Chromium does not report an icon
        // list again that is identical to the one it just reported, so the
        // cleared slot stayed on the globe for the rest of the visit (#606).
        if (isInternalPageUrl(event.url)) {
          if (!isSameInternalDocument(previousUrl, webviewUrl)) {
            tab.favicon = null;
            renderTabs();
          }
        } else if (tab.favicon && !isSameFaviconSite(previousUrl, webviewUrl)) {
          // A page on another site starts from the globe as well. The strip
          // only ever repaints with a site's cached icon, or with the one main
          // fetches after the page reports it, and a site with no icon of its
          // own (no <link rel="icon"> and a 404 at /favicon.ico) produces
          // neither, so it kept the previous site's icon for the whole visit.
          // Another page of the same site keeps its icon: the cache is per
          // site, so it would paint the same one back.
          tab.favicon = null;
          renderTabs();
        }
        // Reset title to "New Tab" on home-page navigation (e.g., back button).
        // Anchored (isHomePageUrl), not an `/pages/home.html` suffix: a remote
        // page is free to serve that path, and the suffix test gave it the
        // new-tab-page title treatment — the tab relabelled "New Tab" and the
        // window title blanked over the site's own content (#376, same
        // discipline as the internal-page split above).
        if (isHomePageUrl(event.url)) {
          tab.title = 'New Tab';
          renderTabs();
          if (tabId === tabState.activeTabId) {
            electronAPI?.setWindowTitle?.('');
          }
        }
        // Clear favicon for view-source pages (they should use default globe icon)
        if (tab.isViewingSource) {
          tab.favicon = null;
          renderTabs();
        }
      }
      // A committed navigation ends this tab's find session (Chrome closes
      // the bar unless the user opened it after the navigation started).
      // Every tab reports it, not just the foreground one: find state is
      // per tab, so a background tab that navigates must not keep a bar or
      // a match count that no longer describes its page.
      notifyFindBarNavigated(webview);
      // ...and any page context menu raised on the document that just went
      // away. Chrome's context menu never outlives its page: leaving it up
      // meant Open Link in New Tab / Copy Link Address still acting on the
      // previous page's link, over a document that no longer has it (#308).
      notifyPageContextMenuNavigated(webview);
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('did-navigate', { tabId, event });
      }
      reportHistoryTraversalCommit(webview, tabId, previousCommittedUrl, wroteCommittedIdentity);
    },
    'did-navigate-in-page': (event) => {
      // A same-document navigation (an in-page anchor, a history.pushState
      // route change) is still a navigation: the menu's link/selection context
      // was read off the pre-navigation DOM. #308.
      notifyPageContextMenuNavigated(webview);
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('did-navigate-in-page', { tabId, event });
      }
      // A back/forward traversal mark is deliberately *not* read here: this
      // event cannot tell the commit a traversal asked for apart from one the
      // page made for itself, and guessing wrong is worse than not refreshing.
      //
      // Chromium reports both through the identical event. Probed against a
      // real guest on Electron 44 (`did-start-navigation` / commit pairs
      // logged while a back traversal to a deliberately slow page was in
      // flight), a page's own `history.replaceState` and a same-document
      // history traversal are indistinguishable from the embedder:
      //
      //   * both arrive as `did-navigate-in-page` with `isMainFrame: true`
      //     and nothing else on the event (`url` and `isMainFrame` are its
      //     only fields) — the subframe gate this replaces saw a main-frame
      //     `replaceState` as the traversal's commit;
      //   * both are preceded, 1-2ms earlier, by a main-frame
      //     `did-start-navigation` carrying the same URL and `isInPlace:
      //     true`, so the start event does not separate them either — and the
      //     traversal's own start arrives *after* the first of the page's, so
      //     "wait for a start before consuming" does not either;
      //   * the session-history position, probed through `canGoToOffset`,
      //     reports the *pending* traversal's target for the whole window, so
      //     a page commit landing mid-traversal reads exactly the index the
      //     traversal's own commit would.
      //
      // Letting any of them consume the mark is what a page on a timer
      // exploited: a `replaceState` loop on the page being left ate the mark
      // before the restored entry committed, so either the restored entry was
      // never re-verified, or the refresh ran against `committedDisplayUrl` —
      // still the outgoing entry, since this event does not write it — and
      // raised *that* page's interstitial over the traversal, landing Back on
      // `ens-conflict.html` for the page the user was walking away from with
      // the forward history gone.
      //
      // So only a cross-document commit (`did-navigate`, above) reports a
      // traversal. What that gives up is the refresh on a same-document
      // traversal, which costs nothing real: the document is unchanged, so
      // the restored entry carries the same origin and therefore the same
      // name, and the verdict already on the shield is that name's.
      //
      // The mark such a traversal leaves standing is bounded by
      // `clearHistoryTraversal` on every shell-initiated navigation, and
      // otherwise by the next cross-document commit, which consumes it. That
      // second bound means a commit the user never asked to be a traversal
      // can be reported as one — but not one the refresh acts on, and the
      // reason is worth writing down because it lives in another process:
      //
      //   * to reach the refresh at all, the committed URL has to parse as a
      //     name, which means one of the dweb schemes (`bzz:`/`ipfs:`/
      //     `ipns:`). Every page-driven navigation to one of those is
      //     `preventDefault()`ed in the main process (`will-navigate` in
      //     webcontents-setup.js) and re-routed through `navigate-to-url` →
      //     `loadTarget`, which clears the mark before anything commits;
      //   * a page-driven navigation to http(s) is *not* intercepted, so it
      //     does consume a stale mark and is reported — and then
      //     `parseEnsInput` declines its `https://…` URL and the refresh
      //     returns having done nothing.
      //
      // Probed rather than reasoned (2026-09-22, harness): from an
      // `ipfs://name.eth/` page, an in-page `pushState` hop then Back — which
      // leaves the mark standing by design — followed by a page-driven
      // `location.assign()` to `ipfs://name.eth/after` and, separately, to
      // `https://example.com/after`. Neither produced a single "History
      // traversal re-verifying" line; the dweb hop went through `loadTarget`,
      // the http hop parsed as nothing. A control without the Back behaved
      // identically. So this is a real bound, not a silent gap — but it rests
      // on that main-process intercept: widen the refresh past committed
      // display URLs, or drop a scheme from that list, and the stale mark
      // becomes reachable.
      //
      // Narrowing it further is not available to the embedder anyway: nothing
      // on a same-document commit, on its `did-start-navigation`, or in the
      // session-history position separates a traversal's own same-document
      // commit from the page's own (the probe above), so "the traversal
      // already happened" is not knowable at the point the mark would have to
      // be dropped. See history-traversal.js.
    },
    'page-favicon-updated': (event) => {
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const icon = event.favicons?.[0];
      if (!icon) return;
      const pageUrl = webview.getURL();
      // Internal pages paint the reported URL straight into the strip: it is
      // a URL out of our own bundle, so there is nothing to fetch or cache
      // per domain. `isInternalPageUrl` is anchored to the shell's own
      // resolved `pages/` base, so a remote path that merely looks like one
      // (`https://example.com/pages/about.html`) takes the external branch
      // and its icon still goes through the cached-copy path (#376).
      if (isInternalPageUrl(pageUrl)) {
        tab.favicon = icon;
        renderTabs();
        return;
      }
      // External sites: this event *is* Chromium's `<link rel="icon">` parse
      // of the document the webview already downloaded, so it is what the
      // main process now works from (#75). It does not become `tab.favicon`
      // directly — the strip paints the per-domain cached copy that main
      // fetches and stores, which is also what survives across sessions, so
      // there is no race with the cached value on subsequent loads (the
      // reason this event used to be ignored for external pages).
      // Every tab forwards its report, not just the foreground one. Chromium
      // emits this *after* did-stop-loading, so a switch inside that window
      // would otherwise drop the report of the tab that just finished
      // loading and leave that visit with no icon fetched at all (#376).
      // Which tab it belongs to is carried in `tabId`: navigation.js pairs
      // the report with the load half recorded for *that* tab, so a tab that
      // recorded none (a background load, whose address bar never supplied a
      // cache key, or any load in a private window) still fetches nothing.
      if (onWebviewEvent) {
        onWebviewEvent('page-favicon-updated', { tabId, pageUrl, iconUrl: icon });
      }
    },
    'page-title-updated': (event) => {
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab) {
        const currentUrl = webview.getURL();
        // For home page, always use "New Tab" regardless of what the page
        // reports — anchored the same way as the did-navigate reset above, so
        // a remote `…/pages/home.html` keeps its own <title> (#376).
        if (isHomePageUrl(currentUrl)) {
          if (tab.title !== 'New Tab') {
            tab.title = 'New Tab';
            renderTabs();
            if (tabId === tabState.activeTabId) {
              electronAPI?.setWindowTitle?.('');
            }
          }
          return;
        }
        // For view-source pages, keep the "view-source:<address>" title set by navigation.js
        // Don't override with the page's <title> content
        if (tab.isViewingSource) {
          return;
        }
        const title = event.title?.trim();
        // Only update if we have a meaningful title (not empty and not just the URL)
        if (title && title !== currentUrl) {
          tab.title = title;
          renderTabs();
          if (tabId === tabState.activeTabId) {
            electronAPI?.setWindowTitle?.(title);
          }
        }
      }
    },
    'dom-ready': () => {
      try {
        const guestWebContentsId = webview.getWebContentsId?.();
        if (Number.isInteger(guestWebContentsId) && guestWebContentsId > 0) {
          electronAPI?.bindAutomationTab?.(tabId, guestWebContentsId);
        }
      } catch {
        // The guest may be tearing down between dom-ready and the ID lookup.
      }
      // Re-apply the tab-level mute flag once the webview is attached and
      // ready. Covers mutes toggled before attach (races right after
      // createTab) — webview methods throw until the guest is live, so
      // this is the reliable apply point.
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab?.isMuted) {
        applyMuteToWebview(tab);
      }
      if (tabId === tabState.activeTabId) {
        // The tab in front has its guest now (the window's first tab, or a
        // tab switched to before its webview attached).
        reportForeground(tab);
        onWebviewEvent?.('dom-ready', { tabId });
      }
    },
    // Audio indicator state. Electron's <webview> emits media-started-playing /
    // media-paused (there is no per-webview audio-state-changed event — that
    // one only exists on main-process webContents), so on each media edge we
    // sample isCurrentlyAudible() where available and fall back to what the
    // event implies. A single delayed re-sample catches audibility settling
    // after the event (e.g. a video whose audio track fades in, or another
    // media element still playing when one pauses).
    'media-started-playing': () => {
      applyTabAudibleState(tabId, true);
      scheduleAudibleRecheck(tabId);
    },
    'media-paused': () => {
      applyTabAudibleState(tabId, false);
      scheduleAudibleRecheck(tabId);
    },
    'console-message': (event) => {
      if (tabId === tabState.activeTabId) {
        const location = event.sourceId ? `${event.sourceId}:${event.line}` : '';
        pushDebug(
          `Console level-${event.level}: ${event.message}${location ? ` (${location})` : ''}`
        );
      }
    },
    'certificate-error': (event) => {
      // Track certificate errors for security indicator
      const tab = tabState.tabs.find((t) => t.id === tabId);
      if (tab) {
        tab.hasCertError = true;
      }
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('certificate-error', { tabId, event });
      }
    },
    'ipc-message': (event) => {
      // Link-hover preview cursor-zone updates from webview-preload — flip
      // the bar to the opposite corner so it never covers the hovered link.
      // Handled directly here (not via navigation.js) because it doesn't
      // touch tab/navigation state.
      if (event.channel === 'link-status:zone') {
        if (tabId === tabState.activeTabId) {
          const tab = tabState.tabs.find((t) => t.id === tabId);
          const inLeftZone = event.args?.[0]?.inLeftZone === true;
          // Remember per-tab so switchTab can restore without waiting for
          // the preload to re-emit. The preload only emits on zone
          // transitions, and a hidden webview's `linkStatusInZone` freezes
          // at whatever value it held when the tab was backgrounded — so
          // without per-tab state, returning to a tab whose pointer is
          // still in the bottom-left band would leave the bar on the
          // default `left` side and paint it over the hovered link until
          // the pointer leaves and re-enters the zone.
          if (tab) {
            tab.linkStatusInLeftZone = inLeftZone;
          }
          setLinkStatusSide(inLeftZone ? 'right' : 'left');
        }
        return;
      }
      // Messages from internal pages (e.g. ens-unverified interstitial
      // bubbling a "Continue once" signal). Route through the registered
      // onWebviewEvent handler so navigation.js can stay the sole owner
      // of tab-state mutations.
      if (tabId === tabState.activeTabId && onWebviewEvent) {
        onWebviewEvent('ipc-message', { tabId, channel: event.channel, args: event.args });
      }
    },
    // The page closed itself: a `window.close()` Blink allowed (a window a
    // script opened, or one whose history holds a single entry — Chrome's
    // rule, decided in the guest before this event fires). Electron destroys
    // the guest webContents right after it but leaves the <webview> element
    // and its tab in place, a tab with no page behind it. Chrome closes the
    // tab (and a popup window with it, the last tab closing the window), so
    // do the same. Without this, a popup that closed itself — popupcheck.com's
    // all do, 1.4 s after opening — stayed up as a dead tab (#580).
    close: () => {
      closeTab(tabId);
    },
    'update-target-url': (event) => {
      // Gate at the tab edge (same shape as `link-status:zone`) so the
      // link-status module never sees background-tab hover events. Empty
      // url → fade out; non-empty → start the show pipeline.
      if (tabId !== tabState.activeTabId) return;
      const url = typeof event.url === 'string' ? event.url : '';
      if (url) {
        showLinkStatus(url);
      } else {
        clearHoverStatus();
      }
    },
  };

  // Attach event listeners
  for (const [eventName, handler] of Object.entries(handlers)) {
    webview.addEventListener(eventName, handler);
  }

  // Store handlers reference for cleanup
  webview._eventHandlers = handlers;

  // Set up context menu listener
  setupWebviewContextMenu(webview);

  for (const listener of webviewCreatedListeners) {
    try {
      listener(webview);
    } catch (err) {
      console.error('[tabs] webview-created listener failed:', err);
    }
  }

  return webview;
};

// SVG for the inverse corner curves (connects active tab to toolbar)
// These create concave curves that bow INWARD toward the corner
// Left: curve from top-right to bottom-left, bowing toward bottom-right corner
// Right: curve from top-left to bottom-right, bowing toward bottom-left corner
const CORNER_LEFT_SVG = `<svg viewBox="0 0 10 10"><path d="M10 0C10 5.52 5.52 10 0 10H10Z"/></svg>`;
const CORNER_RIGHT_SVG = `<svg viewBox="0 0 10 10"><path d="M0 0C0 5.52 4.48 10 10 10H0Z"/></svg>`;

// Default globe icon (same as address bar HTTP icon)
const GLOBE_ICON_SVG = `<svg class="tab-icon-default" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>`;

// Internal pages are served from the bundled renderer (freedom:// or
// file:///…/pages/…). The HTTP favicon fetch pipeline skips them, so their
// favicons come in via the webview's page-favicon-updated event.
//
// Anchored to the shell's *resolved* `pages/` base, never an `/pages/`
// substring: an external site is free to serve
// `https://example.com/pages/about.html`, and treating that as chrome makes
// the page-favicon-updated handler below paint its remote icon URL straight
// into the tab strip — a dial of the site from the chrome renderer, with the
// per-domain cached copy bypassed entirely (#376). Same discipline as
// page-urls.js#matchesInternalPage (#235).
let internalPagesBase;
const getInternalPagesBase = () => {
  if (internalPagesBase === undefined) {
    try {
      internalPagesBase = new URL('pages/', window.location?.href).toString();
    } catch {
      internalPagesBase = null;
    }
  }
  return internalPagesBase;
};

const isInternalPageUrl = (url) => {
  if (typeof url !== 'string') return false;
  if (url.startsWith('freedom://')) return true;
  const base = getInternalPagesBase();
  return Boolean(base) && url.startsWith(base);
};

const DOCUMENT_ICON_SVG = '<svg class="tab-icon-default" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 3H5v18h14V8zM14 3v5h5M8 12h8M8 16h6"/></svg>';

// Same internal page file, whatever the query or fragment: its own
// <link rel="icon"> is the icon the tab already carries.
const isSameInternalDocument = (previousUrl, nextUrl) => {
  if (!isInternalPageUrl(previousUrl) || !isInternalPageUrl(nextUrl)) return false;
  const documentOf = (url) => url.split(/[?#]/)[0];
  return documentOf(previousUrl) === documentOf(nextUrl);
};

// The site a page's icon is cached under, keyed the way main keys its
// favicon cache (favicons.js#extractDomain): an http(s) URL's host, any other
// scheme's `scheme://host`, and '' for a URL with no host (file:, about:blank,
// view-source:, the bundled pages).
const faviconSiteOf = (url) => {
  const value = String(url || '');
  if (value.startsWith('http://') || value.startsWith('https://')) {
    try {
      return new URL(value).host;
    } catch {
      return '';
    }
  }
  return /^([a-z]+:\/\/[^/]+)/.exec(value)?.[1] || '';
};

// Two pages share an icon only on one real site: two URLs with no site at all
// (Settings, then about:blank) are not the same one.
export const isSameFaviconSite = (a, b) => {
  const site = faviconSiteOf(a);
  return site !== '' && site === faviconSiteOf(b);
};

// Loading spinner (same style as address bar)
const SPINNER_HTML = `<span class="tab-icon-spinner"></span>`;

// Audio indicator icons — speaker (tab is audible) and muted speaker (tab is
// muted). Both live inside the .tab-audio button; CSS picks one via the
// tab's data-audio-state attribute.
const AUDIO_ON_SVG = `<svg class="tab-audio-on" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>`;
const AUDIO_MUTED_SVG = `<svg class="tab-audio-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;

// Map to track existing tab DOM elements by tab ID
const tabElements = new Map();

// Drag state for tab reordering
let draggedTabId = null;
let isDragging = false;

// Create a new tab DOM element
const createTabElement = (tab) => {
  const tabEl = document.createElement('button');
  tabEl.className = 'tab';
  tabEl.dataset.tabId = tab.id;
  tabEl.dataset.test = 'tab';
  tabEl.draggable = true;

  // Tab icon container (favicon, spinner, or default globe)
  const iconContainer = document.createElement('span');
  iconContainer.className = 'tab-icon-container';

  // Add default globe icon and spinner first (via innerHTML)
  iconContainer.innerHTML = (tab.kind === 'workspace-viewer' ? DOCUMENT_ICON_SVG : GLOBE_ICON_SVG) + SPINNER_HTML;

  // Favicon image (hidden by default) - append after innerHTML to preserve element
  const faviconEl = document.createElement('img');
  faviconEl.className = 'tab-favicon';
  faviconEl.alt = '';
  faviconEl.src = tab.favicon || '';
  iconContainer.appendChild(faviconEl);

  // Set initial state
  if (tab.isLoading) {
    iconContainer.dataset.state = 'loading';
  } else if (tab.favicon) {
    iconContainer.dataset.state = 'favicon';
  } else {
    iconContainer.dataset.state = 'default';
  }

  tabEl.appendChild(iconContainer);

  // Audio indicator / mute toggle (hidden unless the tab is audible or
  // muted — visibility driven by the tab's data-audio-state attribute).
  const audioBtn = document.createElement('button');
  audioBtn.className = 'tab-audio';
  audioBtn.dataset.test = 'tab-audio';
  audioBtn.innerHTML = AUDIO_ON_SVG + AUDIO_MUTED_SVG;
  audioBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMuteTab(tab.id);
  });
  tabEl.appendChild(audioBtn);

  // A request of this tab's page waits for the user (page-prompts.js).
  const promptBadge = document.createElement('span');
  promptBadge.className = 'tab-prompt-badge';
  promptBadge.dataset.test = 'tab-prompt-badge';
  promptBadge.setAttribute('aria-hidden', 'true');
  tabEl.appendChild(promptBadge);

  const agentBadge = document.createElement('button');
  agentBadge.type = 'button';
  agentBadge.className = 'tab-agent-badge';
  agentBadge.dataset.test = 'tab-agent-badge';
  agentBadge.textContent = 'Agent';
  agentBadge.title = 'Agent-owned tab — click to claim';
  agentBadge.addEventListener('click', (event) => {
    event.stopPropagation();
    if (agentCustodyByTabId.has(tab.id)) onAgentTabClaim?.(tab.id);
  });
  tabEl.appendChild(agentBadge);

  // Tab title
  const titleEl = document.createElement('span');
  titleEl.className = 'tab-title';
  titleEl.textContent = tab.title || 'New Tab';
  tabEl.appendChild(titleEl);

  // Close button
  const closeEl = document.createElement('button');
  closeEl.className = 'tab-close';
  closeEl.dataset.test = 'tab-close';
  closeEl.innerHTML =
    '<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7"/></svg>';
  closeEl.addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(tab.id);
  });
  tabEl.appendChild(closeEl);

  // Corner placeholders (will be populated when active)
  const cornerLeft = document.createElement('div');
  cornerLeft.className = 'tab-corner tab-corner-left';
  tabEl.appendChild(cornerLeft);

  const cornerRight = document.createElement('div');
  cornerRight.className = 'tab-corner tab-corner-right';
  tabEl.appendChild(cornerRight);

  // Separator placeholder
  const separator = document.createElement('div');
  separator.className = 'tab-separator';
  tabEl.appendChild(separator);

  tabEl.addEventListener('click', () => {
    // Don't switch tabs if we just finished dragging
    if (isDragging) return;
    switchTab(tab.id);
  });

  // Middle-click to close tab
  tabEl.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      // Middle mouse button
      e.preventDefault();
      closeTab(tab.id);
    }
  });

  // Right-click context menu
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showContextMenu(e.clientX, e.clientY, tab.id);
  });

  // Drag-and-drop reordering
  tabEl.addEventListener('dragstart', (e) => {
    isDragging = true;
    draggedTabId = tab.id;
    tabEl.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', tab.id.toString());
  });

  tabEl.addEventListener('dragend', () => {
    draggedTabId = null;
    tabEl.classList.remove('dragging');
    // Remove drag-over classes from all tabs
    for (const el of tabElements.values()) {
      el.classList.remove('drag-over-left', 'drag-over-right');
    }
    // Reset isDragging after a short delay to prevent the click from firing
    setTimeout(() => {
      isDragging = false;
    }, 0);
  });

  tabEl.addEventListener('dragover', (e) => {
    if (draggedTabId === null || draggedTabId === tab.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    // Determine if we're on the left or right half of the tab
    const rect = tabEl.getBoundingClientRect();
    const midpoint = rect.left + rect.width / 2;
    const isLeft = e.clientX < midpoint;

    // Update visual indicator
    tabEl.classList.toggle('drag-over-left', isLeft);
    tabEl.classList.toggle('drag-over-right', !isLeft);
  });

  tabEl.addEventListener('dragleave', () => {
    tabEl.classList.remove('drag-over-left', 'drag-over-right');
  });

  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    if (draggedTabId === null || draggedTabId === tab.id) return;

    const draggedIndex = tabState.tabs.findIndex((t) => t.id === draggedTabId);
    const targetIndex = tabState.tabs.findIndex((t) => t.id === tab.id);
    if (draggedIndex === -1 || targetIndex === -1) return;

    // Determine insert position based on drop position
    const rect = tabEl.getBoundingClientRect();
    const midpoint = rect.left + rect.width / 2;
    const insertBefore = e.clientX < midpoint;

    // Remove the dragged tab from its current position
    const [draggedTab] = tabState.tabs.splice(draggedIndex, 1);

    // Calculate new index (accounting for the removal)
    let newIndex = targetIndex;
    if (draggedIndex < targetIndex) {
      newIndex--; // Adjust because we removed an item before the target
    }
    if (!insertBefore) {
      newIndex++; // Insert after the target
    }

    // Insert at new position
    tabState.tabs.splice(newIndex, 0, draggedTab);

    // Clean up drag state
    tabEl.classList.remove('drag-over-left', 'drag-over-right');

    renderTabs();
    pushTabMenuState();
    pushDebug(`Reordered tab ${draggedTabId} to position ${newIndex}`);
  });

  return tabEl;
};

// Update an existing tab element with current state
const updateTabElement = (tabEl, tab, isActive, isBeforeActive) => {
  // Update classes
  tabEl.classList.toggle('active', isActive);
  tabEl.classList.toggle('before-active', isBeforeActive);
  tabEl.classList.toggle('pinned', !!tab.pinned);
  tabEl.classList.toggle('workspace-viewer-tab', tab.kind === 'workspace-viewer');
  tabEl.title = tab.kind === 'workspace-viewer' ? `${tab.title} — read-only workspace viewer` : tab.title || 'New Tab';
  tabEl.classList.toggle('agent-owned', agentCustodyByTabId.has(tab.id));
  tabEl.classList.toggle('agent-controlled', tab.id === agentControlledTabId);
  // A tab's own guest only: the window's own prompts (`null`) badge no tab.
  const promptGuest = guestIdOf(tab);
  const promptCount = promptGuest === null ? 0 : walletPromptCounts.get(promptGuest) || 0;
  tabEl.classList.toggle('has-wallet-prompt', promptCount > 0);
  const promptBadge = tabEl.querySelector('.tab-prompt-badge');
  if (promptBadge) {
    promptBadge.textContent = promptCount > 1 ? String(promptCount) : '';
    promptBadge.title = promptCount > 0 ? 'This page is waiting for your approval' : '';
  }

  const agentBadge = tabEl.querySelector('.tab-agent-badge');
  if (agentBadge) {
    agentBadge.disabled = !agentCustodyByTabId.has(tab.id);
    agentBadge.title =
      agentCustodyByTabId.has(tab.id)
        ? tab.id === agentControlledTabId
          ? 'Agent is controlling this tab — click to take over'
          : 'Agent-owned tab — click to claim'
        : tab.id === agentControlledTabId
          ? 'Agent is controlling this user tab'
          : '';
  }

  // Update icon container state (loading, favicon, or default)
  const iconContainer = tabEl.querySelector('.tab-icon-container');
  const faviconEl = tabEl.querySelector('.tab-favicon');

  if (iconContainer) {
    if (tab.isLoading) {
      iconContainer.dataset.state = 'loading';
    } else if (tab.favicon) {
      iconContainer.dataset.state = 'favicon';
      if (faviconEl) {
        faviconEl.src = tab.favicon;
        faviconEl.onerror = () => {
          iconContainer.dataset.state = 'default';
        };
      }
    } else {
      iconContainer.dataset.state = 'default';
    }
  }

  // Update audio indicator (speaker / muted speaker / hidden)
  const audioState = getTabAudioState(tab);
  if (audioState) {
    tabEl.dataset.audioState = audioState;
  } else {
    delete tabEl.dataset.audioState;
  }
  const audioBtn = tabEl.querySelector('.tab-audio');
  if (audioBtn) {
    audioBtn.title = audioState === 'muted' ? 'Unmute tab' : 'Mute tab';
  }

  // Update title
  const titleEl = tabEl.querySelector('.tab-title');
  const newTitle = tab.title || 'New Tab';
  if (titleEl.textContent !== newTitle) {
    titleEl.textContent = newTitle;
  }

  // Update corner SVGs (only present when active)
  const cornerLeft = tabEl.querySelector('.tab-corner-left');
  const cornerRight = tabEl.querySelector('.tab-corner-right');

  if (isActive) {
    if (!cornerLeft.innerHTML) cornerLeft.innerHTML = CORNER_LEFT_SVG;
    if (!cornerRight.innerHTML) cornerRight.innerHTML = CORNER_RIGHT_SVG;
  } else {
    if (cornerLeft.innerHTML) cornerLeft.innerHTML = '';
    if (cornerRight.innerHTML) cornerRight.innerHTML = '';
  }

  // Update separator visibility (via CSS, but control presence)
  const separator = tabEl.querySelector('.tab-separator');
  separator.style.display = !isActive && !isBeforeActive ? '' : 'none';
};

// Tab-strip overflow (#311).
//
// Tabs shrink to the `min-width` floor in tabs.css first; past that the strip
// scrolls horizontally instead of clipping, which is what Chrome does. Two
// things have to follow from that: the edges need a fade so it is visible that
// more tabs exist in that direction, and the *active* tab must always be
// scrolled into view — a tab you cannot see or click is the actual bug.

// Toggle the edge-fade classes from the current scroll offsets. Cheap enough
// to run on every scroll event; reads only layout properties the browser has
// already computed for the scroll.
const updateTabStripOverflow = () => {
  const scroller = projectedTabContainer || tabBar;
  if (!scroller?.classList) return;
  const scrollLeft = scroller.scrollLeft || 0;
  const scrollWidth = scroller.scrollWidth || 0;
  const clientWidth = scroller.clientWidth || 0;
  // 1px slack absorbs sub-pixel layout rounding, which would otherwise leave
  // a permanent fade on a strip that is not actually overflowing.
  const overflowing = scrollWidth - clientWidth > 1;
  scroller.classList.toggle('overflow-start', overflowing && scrollLeft > 1);
  scroller.classList.toggle(
    'overflow-end',
    overflowing && scrollLeft + clientWidth < scrollWidth - 1
  );
};

const tabsInCurrentStrip = () => tabState.tabs.filter(tab =>
  projectedTabIds === null || projectedTabIds.has(tab.id));

// Keep the active tab reachable. Called from `switchTab` (and after a close
// promotes another tab) rather than from `renderTabs`, which also runs on
// title/loading churn — scrolling the strip back on every spinner tick would
// fight a user who scrolled it themselves.
const scrollActiveTabIntoView = () => {
  const tabEl = tabElements.get(tabState.activeTabId);
  // `scrollIntoView` is a real-DOM API; the unit tests' fake DOM omits it.
  if (typeof tabEl?.scrollIntoView === 'function') {
    tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  updateTabStripOverflow();
};

// Render the tab bar incrementally
const renderTabs = () => {
  if (!tabBar) return;

  const activeIndex = tabState.tabs.findIndex((t) => t.id === tabState.activeTabId);
  const currentTabIds = new Set(tabState.tabs.map((t) => t.id));

  // Remove DOM elements for tabs that no longer exist
  for (const [tabId, tabEl] of tabElements) {
    if (!currentTabIds.has(tabId)) {
      tabEl.remove();
      tabElements.delete(tabId);
    }
  }

  // Update or create tab elements in order
  let previousSibling = null;
  tabState.tabs.forEach((tab, index) => {
    const isActive = tab.id === tabState.activeTabId;
    const isBeforeActive = index === activeIndex - 1;

    let tabEl = tabElements.get(tab.id);

    if (!tabEl) {
      // Create new tab element
      tabEl = createTabElement(tab);
      tabElements.set(tab.id, tabEl);
    }

    // Update the element state
    updateTabElement(tabEl, tab, isActive, isBeforeActive);
    tabEl.hidden = projectedTabIds !== null && !projectedTabIds.has(tab.id);

    // Ensure correct DOM order
    const expectedNextSibling = previousSibling ? previousSibling.nextSibling : tabBar.firstChild;
    if (tabEl !== expectedNextSibling) {
      if (previousSibling) {
        previousSibling.after(tabEl);
      } else {
        tabBar.prepend(tabEl);
      }
    }

    previousSibling = tabEl;
  });
  const presentation = getTabPresentation();
  for (const listener of tabPresentationListeners) {
    try {
      listener(presentation);
    } catch {
      // Presentation observers cannot interrupt browser tab rendering.
    }
  }
  if (projectedTabIds !== null) {
    const activeTabElement = projectedTabIds.has(tabState.activeTabId)
      ? tabElements.get(tabState.activeTabId)
      : null;
    if (activeTabElement && projectedActiveTabId !== tabState.activeTabId) {
      activeTabElement.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    projectedActiveTabId = activeTabElement ? tabState.activeTabId : null;
  } else {
    projectedActiveTabId = null;
  }

  // Adding or removing a tab changes whether the strip overflows.
  updateTabStripOverflow();
};

// Agent-first changes where the canonical tab strip is presented and which
// conversation-owned tabs are visible; it does not create a second tab UI.
// Moving the existing strip preserves close/mute/context-menu/reorder behavior
// and every future tab interaction automatically in both layouts.
export const setTabStripProjection = ({ container = null, tabIds = null } = {}) => {
  if (!tabBar) return;
  if (container) {
    const nextIds = new Set(Array.isArray(tabIds) ? tabIds.filter(Number.isSafeInteger) : []);
    if (tabBar.parentNode === container && projectedTabIds?.size === nextIds.size && [...nextIds].every((id) => projectedTabIds.has(id))) return;
    if (projectedTabContainer !== container) {
      if (projectedTabIds === null) browserTabBeforeProjection = tabState.activeTabId;
      projectedTabContainer?.removeEventListener('scroll', updateTabStripOverflow);
      projectedTabObserver?.disconnect();
      projectedTabContainer?.classList.remove('overflow-start', 'overflow-end');
      projectedTabContainer = container;
      container.addEventListener('scroll', updateTabStripOverflow, { passive: true });
      if (typeof ResizeObserver === 'function') {
        projectedTabObserver = new ResizeObserver(updateTabStripOverflow);
        projectedTabObserver.observe(container);
      }
      tabBar.classList.remove('overflow-start', 'overflow-end');
    }
    container.appendChild(tabBar);
    projectedActiveTabId = null;
    projectedTabIds = new Set(
      Array.isArray(tabIds) ? tabIds.filter((tabId) => Number.isSafeInteger(tabId)) : []
    );
  } else {
    const wasProjected = projectedTabIds !== null;
    projectedTabContainer?.removeEventListener('scroll', updateTabStripOverflow);
    projectedTabObserver?.disconnect();
    projectedTabObserver = null;
    projectedTabContainer?.classList.remove('overflow-start', 'overflow-end');
    projectedTabContainer = null;
    // Agent asked for this page before its projection arrived. Outside full
    // view nothing needs to wait for one, so honour that request now.
    const pendingTab = tabState.tabs.find((tab) => tab.id === pendingProjectedTabId);
    pendingProjectedTabId = null;
    pendingProjectedTabIds.clear();
    tabBarHome?.prepend(tabBar);
    projectedTabIds = null;
    if (pendingTab) switchTab(pendingTab.id, { focus: false });
    // Closing a task's last page leaves an empty preview, not an unrelated
    // browser tab. Restore a browser page when the user leaves full view:
    // the page they left for full view, else one of their own pages (not a
    // read-only viewer or a page Agent holds), else a new tab.
    if (wasProjected && !getActiveTab()) {
      const fallback =
        tabState.tabs.find((tab) => tab.id === browserTabBeforeProjection) ||
        tabState.tabs.find(
          (tab) => tab.kind !== 'workspace-viewer' && !agentCustodyByTabId.has(tab.id)
        );
      if (fallback) switchTab(fallback.id, { focus: false });
      else createTab(defaultNewTabUrl());
    }
    browserTabBeforeProjection = null;
  }
  if (pendingProjectedTabId !== null && projectedTabIds?.has(pendingProjectedTabId)) {
    const tabId = pendingProjectedTabId;
    pendingProjectedTabId = null;
    switchTab(tabId, { focus: false });
  }
  for (const tabId of pendingProjectedTabIds) {
    if (projectedTabIds?.has(tabId)) pendingProjectedTabIds.delete(tabId);
  }
  renderTabs();
  pushTabMenuState();
};

// Agent UI reports pages whose ownership projection has arrived but which
// this full view will never show: another conversation's tab, or a custody
// popup with no conversation. They must not wait for a projection forever.
// A pending focus on one activates it as before #920's deferral (the Agent
// UI then leaves full view for it); the others simply stop waiting.
export const releasePendingProjectedTabs = (tabIds = []) => {
  if (!Array.isArray(tabIds)) return;
  for (const tabId of tabIds) {
    if (!pendingProjectedTabIds.has(tabId) || projectedTabIds?.has(tabId)) continue;
    pendingProjectedTabIds.delete(tabId);
    if (pendingProjectedTabId === tabId) {
      pendingProjectedTabId = null;
      switchTab(tabId, { focus: false });
    }
  }
};

// URLs `createTab` is allowed to load directly as the initial webview
// `src`. The opaque Freedom preview form is generated only by the trusted
// workspace controller. Everything else — dweb schemes, hostile `file://`/`data:`/
// `javascript:`, anything we don't recognise — is parked on
// `about:blank` and dispatched to `loadTarget`, which routes the
// schemes it understands and silently drops the rest. This narrow
// allowlist is what keeps `createTab('file:///etc/passwd')` (e.g. from
// a malicious `tab:new-with-url` IPC or `setWindowOpenHandler` flow)
// from turning into a direct local-file navigation.
const isDirectLoadUrl = (url) => {
  if (!url) return true;
  if (url === 'about:blank') return true;
  if (url === homeUrl) return true;
  if (/^freedom-preview:\/\/[a-f0-9]{20,128}\//i.test(url)) return true;
  return /^https?:\/\//i.test(url);
};

// Resolve a trusted `freedom://<page>[/<sub>]` URL to the real internal page URL
// (file://…/pages/<page>.html[#<sub>]) it ultimately loads, or null if `url`
// isn't a recognised internal page. This mirrors loadTarget's freedom://
// handling, but lets `createTab` load the resolved URL as the webview's *initial*
// src — so a freshly opened internal-page tab never parks on about:blank first.
// Parking it (the generic non-direct path) left an about:blank entry in the
// webview's back history, so the toolbar Back button landed on a blank page.
// Only URLs derived from the known internalPages map resolve here; arbitrary
// file:// stays excluded and keeps flowing through about:blank + loadTarget.
const resolveInternalPageUrl = (url) => {
  const target = freedomInternalPageTarget(url);
  if (!target) return null;
  const pageUrl = internalPages[target.pageName];
  if (!pageUrl) return null;
  return target.subPath ? `${pageUrl}#${target.subPath}` : pageUrl;
};

// Run `fn` once `webview`'s guest is attached. Navigation methods
// (`loadURL`) need the guest; called before it exists, the load is dropped.
// Electron throws from `getWebContentsId()` until then, which is how an
// attached webview is told apart; otherwise wait for its first `dom-ready`
// (the about:blank / page it was created with), which only fires once attached.
const whenWebviewAttached = (webview, fn) => {
  let attached = true;
  try {
    webview.getWebContentsId?.();
  } catch {
    attached = false;
  }
  if (attached) {
    fn();
    return;
  }
  const onReady = () => {
    webview.removeEventListener('dom-ready', onReady);
    fn();
  };
  webview.addEventListener('dom-ready', onReady);
};

// Create a new tab.
//
// `options.background` leaves the current tab active and keeps its keyboard
// focus — Chrome's disposition for Ctrl/Cmd+click and middle-click on a link
// (#303). The tab is still created, appended and navigated; only the switch is
// skipped. Everything else opens in the foreground, as before.
export const createTab = (url = null, options = {}) => {
  const tabId = tabState.nextTabId++;
  // Direct loads: empty/null (use homeUrl), http(s), isolated workspace preview,
  // about:blank, and
  // the app's own `homeUrl` (production: file:///…/pages/home.html).
  // Anything else parks on about:blank while `onLoadTarget` resolves
  // it — this keeps dweb URLs working (their resolution pipeline takes
  // ~50 ms) without producing the GUEST_VIEW_MANAGER_CALL log noise
  // that pointing the webview at homeUrl first did, and prevents
  // hostile schemes from ever becoming a direct webview navigation.
  // Trusted internal freedom:// pages resolve to their real file://…/pages URL up
  // front and load directly — no about:blank parking step (which otherwise leaves
  // a blank entry in the back history; see resolveInternalPageUrl). tab.url keeps
  // the friendly freedom:// form so the address bar and singleton-tab reuse still
  // match on it while the page loads.
  // Empty/null falls back to this window's default new-tab page — the
  // private start page in private windows, the home page otherwise.
  const fallbackUrl = defaultNewTabUrl();
  const resolvedInternalUrl = resolveInternalPageUrl(url || fallbackUrl);
  const isDirect = resolvedInternalUrl != null || isDirectLoadUrl(url);
  const webviewUrl = resolvedInternalUrl || (isDirect ? url || fallbackUrl : 'about:blank');
  const webview = createWebview(tabId, webviewUrl);
  // Webviews are created visible and `switchTab` hides every other one. A
  // background tab never switches, so it has to start hidden or it would
  // render on top of the page the user is still reading (#303).
  if (options.background) {
    webview.classList.add('hidden');
  }

  const tab = {
    id: tabId,
    url: url || fallbackUrl,
    title: 'New Tab',
    isLoading: false,
    isAudible: false,
    isMuted: false,
    webview,
    navigationState: createNavigationState(),
    onchainProvenance: null,
    dwebContentTrust: null,
  };

  tabState.tabs.push(tab);
  webviewContainer?.appendChild(webview);
  if (options.background && options.deferUntilProjected && projectedTabIds !== null) {
    pendingProjectedTabId = tabId;
    pendingProjectedTabIds.add(tabId);
  }

  // Switch to the new tab — unless it was asked for in the background, in
  // which case the strip still has to pick up the new tab element.
  if (options.background) {
    renderTabs();
    pushTabMenuState();
  } else {
    switchTab(tabId, { isNewTab: true });
  }

  // Anything that isn't a direct-load URL flows through the resolution
  // pipeline. For routed schemes (bzz://, ipfs://, ens://, rad:,
  // ethereum:, view-source:, bare ENS names, and freedom:// pages that
  // aren't recognised internal pages) loadTarget performs the real
  // navigation; for unrecognised inputs (file://, data:, javascript:,
  // etc.) it falls through to a debug-log no-op, leaving the tab on
  // about:blank. Recognised freedom:// pages took the direct path above.
  //
  // The new tab's own webview is passed explicitly: `loadTarget` otherwise
  // falls back to the *active* webview, which for a background tab is the tab
  // the user is still looking at (#303).
  if (!isDirect) {
    setTimeout(() => {
      // Same cold-start race as the initial tab (see initTabs): a window's
      // first tabs can outrun their guest's attach.
      whenWebviewAttached(webview, () => {
        if (onLoadTarget) onLoadTarget(url, null, webview);
      });
    }, 50);
  }

  pushDebug(`Created tab ${tabId}`);
  return tab;
};

// Trusted renderer-only surface. No URL, webContents, preload/provider setup,
// automation binding, or persisted page/closed-tab history is created here.
export const createWorkspaceViewerTab = ({ key, conversationId, title, content, onClose }) => {
  if (typeof conversationId !== 'string' || !conversationId || typeof key !== 'string' ||
      typeof title !== 'string' || !content || content.tagName !== 'SECTION') throw new Error('Invalid workspace viewer');
  const existing = tabState.tabs.find((tab) => tab.kind === 'workspace-viewer' && tab.viewerKey === key && tab.conversationId === conversationId);
  if (existing) { switchTab(existing.id); return existing; }
  if (tabState.tabs.filter((tab) => tab.kind === 'workspace-viewer').length >= 12) throw new Error('Close a workspace viewer before opening another.');
  const tab = { id: tabState.nextTabId++, kind: 'workspace-viewer', viewerKey: key, conversationId,
    title, url: '', webview: null, content, onClose, navigationState: createNavigationState() };
  content.classList.add('workspace-viewer-surface');
  content.tabIndex = -1;
  tabState.tabs.push(tab);
  webviewContainer?.appendChild(content);
  switchTab(tab.id);
  return tab;
};

// Remove webview event listeners to prevent memory leaks
const cleanupWebview = (webview) => {
  if (!webview) return;

  const handlers = webview._eventHandlers;
  if (handlers) {
    for (const [eventName, handler] of Object.entries(handlers)) {
      webview.removeEventListener(eventName, handler);
    }
    delete webview._eventHandlers;
  }
};

// Close a tab
export const closeTab = (tabId, { focus = true } = {}) => {
  const tabIndex = tabState.tabs.findIndex((t) => t.id === tabId);
  if (tabIndex === -1) return;

  // A tab context menu open over the strip is anchored to a layout — and to a
  // `contextMenuTabId` — that closing a tab invalidates. Chrome dismisses it;
  // leaving it up pointed every destructive item at whatever tab now sits
  // under it. Harmless when the close *came from* the menu (the item handler
  // hides it first). See #315.
  hideTabContextMenu();

  const tab = tabState.tabs[tabIndex];

  // Save to closed tabs stack for reopening later (skip blank/empty tabs
  // and the private start page). The stack itself is per-window renderer
  // state, so a private window's closed tabs die with the window and can
  // never be resurrected from a normal window's Cmd/Ctrl+Shift+T.
  const tabUrl = tab.url || tab.navigationState?.currentPageUrl;
  if (tabUrl && tabUrl !== 'about:blank' && tabUrl !== homeUrl && !isPrivateStartUrl(tabUrl)) {
    closedTabsStack.push({
      id: nextClosedTabId++,
      url: tabUrl,
      title: tab.title,
      closedAt: Date.now(),
    });
    if (closedTabsStack.length > MAX_CLOSED_TABS) {
      closedTabsStack.shift();
    }
  }

  // Close DevTools before removing webview (prevents crash). Every <webview>
  // method throws once the guest is gone ("Invalid guestInstanceId") — which
  // is the state a page that called `window.close()` leaves it in — and a
  // throw here would abort the close half-way, leaving a tab neither its
  // close button nor Cmd/Ctrl+W can remove (#580). A guest that is gone has
  // no DevTools to close, so carry on.
  try {
    if (tab.webview?.isDevToolsOpened?.()) {
      tab.webview.closeDevTools();
    }
  } catch {
    // Guest already destroyed.
  }

  // Cancel the phantom-abort safety-net timers if they're still pending —
  // otherwise they would fire on a detached tab object (writing to a dead
  // tab and pinning it for up to 1.5s after close).
  if (tab.pendingAbortTimer) {
    clearTimeout(tab.pendingAbortTimer);
    tab.pendingAbortTimer = null;
  }
  if (tab.suppressNextStopTimer) {
    clearTimeout(tab.suppressNextStopTimer);
    tab.suppressNextStopTimer = null;
  }
  if (tab.audioStateTimer) {
    clearTimeout(tab.audioStateTimer);
    tab.audioStateTimer = null;
  }

  // Drop this tab's find state (bar, query, count) with the tab itself,
  // rather than leaving the detached webview keyed in the find module.
  notifyFindBarTabClosed(tab.webview);

  // Remove event listeners before removing webview (prevents memory leak)
  cleanupWebview(tab.webview);

  // Remove the owned surface and invalidate any pending viewer read.
  tab.onClose?.();
  tab.content?.remove();
  tab.webview?.remove();

  // Remove tab element from DOM and map
  const tabEl = tabElements.get(tabId);
  if (tabEl) {
    tabEl.remove();
    tabElements.delete(tabId);
  }

  // Clean up named target association
  for (const [targetName, tid] of namedTargets) {
    if (tid === tabId) {
      namedTargets.delete(targetName);
      namedTargetOpeners.delete(targetName);
      break;
    }
  }

  // Remove from array
  tabState.tabs.splice(tabIndex, 1);
  if (pendingProjectedTabId === tabId) pendingProjectedTabId = null;
  pendingProjectedTabIds.delete(tabId);

  // If this was the active tab, switch to another
  if (tabState.activeTabId === tabId) {
    if (projectedTabIds !== null) {
      const remaining = tabState.tabs.filter(tab => projectedTabIds.has(tab.id));
      const next = remaining.find(tab => tabState.tabs.indexOf(tab) >= tabIndex) || remaining.at(-1);
      tabState.activeTabId = null;
      if (next) switchTab(next.id, { focus });
      else {
        setActiveWebview(null);
        document.body.classList.remove('workspace-viewer-active');
        notifyFindBarTabSwitched();
      }
    } else if (tabState.tabs.length > 0) {
      // Switch to the tab at the same index or the last one
      const newIndex = Math.min(tabIndex, tabState.tabs.length - 1);
      switchTab(tabState.tabs[newIndex].id, { focus });
    } else {
      // No more tabs - close window via IPC
      tabState.activeTabId = null;
      if (tab.kind === 'workspace-viewer') createTab(defaultNewTabUrl());
      else electronAPI?.closeWindow?.();
    }
  }

  renderTabs();
  // Closing a tab reflows the strip: one that sat left of the viewport takes
  // its width with it and slides the active tab towards (or past) an edge.
  // `renderTabs` only repaints the fades, so scroll the active tab back too —
  // the close that promoted a new active tab already went through `switchTab`,
  // this covers the closes that did not (#311).
  scrollActiveTabIntoView();
  pushTabMenuState();
  pushDebug(`Closed tab ${tabId}`);
};

// Close all tabs except the specified one
const closeOtherTabs = (tabId) => {
  const tabsToClose = tabsInCurrentStrip().filter((t) => t.id !== tabId && !t.pinned);
  for (const tab of tabsToClose) {
    closeTab(tab.id);
  }
  pushDebug(`Closed ${tabsToClose.length} other tabs`);
};

// Close all tabs to the right of the specified one
const closeTabsToRight = (tabId) => {
  const tabs = tabsInCurrentStrip();
  const tabIndex = tabs.findIndex((t) => t.id === tabId);
  if (tabIndex === -1) return;

  const tabsToClose = tabs.slice(tabIndex + 1).filter((t) => !t.pinned);
  for (const tab of tabsToClose) {
    closeTab(tab.id);
  }
  pushDebug(`Closed ${tabsToClose.length} tabs to the right`);
};

// Reopen the last closed tab — or, given an entry id (the app menu's
// History > Recently Closed rows), that entry. An id no longer on the stack
// (reopened meanwhile) does nothing rather than reopening something else.
export const reopenLastClosedTab = (entryId) => {
  let entry;
  if (entryId === undefined || entryId === null) {
    entry = closedTabsStack.pop();
  } else {
    const index = closedTabsStack.findIndex((candidate) => candidate.id === entryId);
    entry = index === -1 ? undefined : closedTabsStack.splice(index, 1)[0];
  }
  if (!entry) {
    pushDebug('No closed tabs to reopen');
    return;
  }
  pushDebug(`Reopening closed tab: ${entry.url}`);
  createTab(entry.url);
};

// Move the active tab left or right
export const moveTab = (direction) => {
  const tabs = tabsInCurrentStrip();
  if (tabs.length < 2) return;

  const currentIndex = tabs.findIndex((t) => t.id === tabState.activeTabId);
  if (currentIndex === -1) return;

  let newIndex;
  if (direction === 'left') {
    if (currentIndex === 0) return; // Already at the start
    newIndex = currentIndex - 1;
  } else {
    if (currentIndex === tabs.length - 1) return; // Already at the end
    newIndex = currentIndex + 1;
  }

  // Swap positions
  const from = tabState.tabs.indexOf(tabs[currentIndex]);
  const to = tabState.tabs.indexOf(tabs[newIndex]);
  [tabState.tabs[from], tabState.tabs[to]] = [tabState.tabs[to], tabState.tabs[from]];

  renderTabs();
  pushTabMenuState();
  pushDebug(`Moved tab ${tabState.activeTabId} ${direction} to position ${newIndex}`);
};

// Switch to the next tab (wrapping around)
export const switchToNextTab = () => {
  const tabs = tabsInCurrentStrip();
  if (tabs.length <= 1) return;
  const currentIndex = tabs.findIndex((t) => t.id === tabState.activeTabId);
  const nextIndex = (currentIndex + 1) % tabs.length;
  switchTab(tabs[nextIndex].id);
};

// Switch to the previous tab (wrapping around)
export const switchToPrevTab = () => {
  const tabs = tabsInCurrentStrip();
  if (tabs.length <= 1) return;
  const currentIndex = tabs.findIndex((t) => t.id === tabState.activeTabId);
  const prevIndex = currentIndex < 0 ? tabs.length - 1 : (currentIndex - 1 + tabs.length) % tabs.length;
  switchTab(tabs[prevIndex].id);
};

// Select a tab by position (Cmd/Ctrl+1…8, #717): `position` is 1-based, and
// 'last' is the last tab however many there are (Cmd/Ctrl+9). A position past
// the last tab does nothing, as in Chrome. switchTab moves focus to the page
// the same way every other keyboard switch does (#304).
export const selectTabAtPosition = (position) => {
  const tabs = tabsInCurrentStrip();
  const tab =
    position === 'last'
      ? tabs[tabs.length - 1]
      : Number.isInteger(position) && position >= 1
        ? tabs[position - 1]
        : undefined;
  if (!tab) return;
  switchTab(tab.id);
};

// Select-tab registry ids → the position each one selects.
const SELECT_TAB_SHORTCUTS = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((position) => [`tab.select${position}`, position]),
  ['tab.selectLast', 'last'],
];
const SELECT_TAB_IDS = new Set(SELECT_TAB_SHORTCUTS.map(([id]) => id));

// The position a keydown selects, or null. Mirrors tab-switch-keys.js: a
// press that is also another shortcut's own binding belongs to that one (on
// French AZERTY the `6` key types `-`, so Ctrl+6 is Zoom Out's press too; the
// zoom keydown handler in menus.js answers it). A fixed alias does not take
// the press: on Czech the `1` key types `+`, Zoom In's `CmdOrCtrl+Plus`
// alias, but Zoom In keeps its own `=` key there and Select Tab 1 has none.
const selectTabPositionForEvent = (event) => {
  const hit = SELECT_TAB_SHORTCUTS.find(([id]) => matchesShortcut(event, id));
  if (!hit) return null;
  const claimedElsewhere = SHORTCUTS.some(
    (entry) => !SELECT_TAB_IDS.has(entry.id) && matchesOwnBinding(event, entry.id)
  );
  return claimedElsewhere ? null : hit[1];
};

// Toggle pin state for a tab
const togglePinTab = (tabId) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  tab.pinned = !tab.pinned;

  // Reorder tabs: pinned tabs go to the left
  const pinnedTabs = tabState.tabs.filter((t) => t.pinned);
  const unpinnedTabs = tabState.tabs.filter((t) => !t.pinned);
  tabState.tabs = [...pinnedTabs, ...unpinnedTabs];

  renderTabs();
  pushTabMenuState();
  pushDebug(`${tab.pinned ? 'Pinned' : 'Unpinned'} tab ${tabId}`);
};

// Show context menu at position
const showContextMenu = (x, y, tabId) => {
  if (!tabContextMenu) return;

  // Close other menus first
  closeMenus();
  hideBookmarkContextMenu();
  onContextMenuOpening?.();
  showMenuBackdrop();

  contextMenuTabId = tabId;
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;

  // Update pin button text
  const pinBtn = tabContextMenu.querySelector('[data-action="pin"]');
  if (pinBtn) {
    pinBtn.textContent = tab.pinned ? 'Unpin Tab' : 'Pin Tab';
  }

  // Update mute button text
  const muteBtn = tabContextMenu.querySelector('[data-action="mute"]');
  if (muteBtn) {
    muteBtn.textContent = tab.isMuted ? 'Unmute Tab' : 'Mute Tab';
    muteBtn.hidden = tab.kind === 'workspace-viewer';
  }
  const claimBtn = tabContextMenu.querySelector('[data-action="claim-agent-tab"]');
  if (claimBtn) claimBtn.hidden = !agentCustodyByTabId.has(tab.id);

  // Disable "Close Tabs to the Right" if there are no tabs to the right (excluding pinned)
  const tabs = tabsInCurrentStrip();
  const tabIndex = tabs.findIndex((t) => t.id === tabId);
  const tabsToRight = tabs.slice(tabIndex + 1).filter((t) => !t.pinned);
  const closeRightBtn = tabContextMenu.querySelector('[data-action="close-right"]');
  if (closeRightBtn) {
    closeRightBtn.disabled = tabsToRight.length === 0;
  }

  // Disable "Close Other Tabs" if there are no other closable tabs
  const otherTabs = tabs.filter((t) => t.id !== tabId && !t.pinned);
  const closeOthersBtn = tabContextMenu.querySelector('[data-action="close-others"]');
  if (closeOthersBtn) {
    closeOthersBtn.disabled = otherTabs.length === 0;
  }

  // Position menu: clamped into the viewport, flipped up when the space below
  // the pointer is too small, scrolling inside when neither side fits (#324).
  tabContextMenu.classList.remove('hidden');
  placePopoverAtPoint(tabContextMenu, x, y);
};

// Hide context menu
export const hideTabContextMenu = () => {
  const wasVisible = tabContextMenu && !tabContextMenu.classList.contains('hidden');
  if (tabContextMenu) {
    tabContextMenu.classList.add('hidden');
  }
  contextMenuTabId = null;
  if (wasVisible) {
    hideMenuBackdrop();
  }
};

// Switch to a tab
export const switchTab = (tabId, options = {}) => {
  const tab = tabState.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  // A following automation focus can arrive before the ownership projection
  // too. Its deferred page will be activated as soon as registration arrives.
  if (options.focus === false && pendingProjectedTabIds.has(tabId) &&
      projectedTabIds !== null && !projectedTabIds.has(tabId)) {
    pendingProjectedTabId = tabId;
    return;
  }
  // A later user selection or explicit automation focus wins over an older
  // pending creation, including selecting the page that is already active.
  if (pendingProjectedTabId !== tabId) pendingProjectedTabId = null;

  // Any tab activation dismisses the tab context menu, whatever caused it.
  // A strip *click* already reached the document-click listener; a keyboard
  // switch (Ctrl+Tab, Ctrl+PageDown) did not, leaving the menu open over the
  // tab you just left with Close Tab / Close Others / Close to the Right /
  // Pin / Mute all still bound to it. See #315.
  //
  // Dismissal happens *before* the already-foreground early return below:
  // activating the tab that is already foreground (the address bar's
  // "switch to open tab" suggestion for the current tab, or any future
  // select-tab-by-index binding) is still an activation, and the menu it
  // leaves up is anchored to another tab with every destructive item live.
  // Hiding an already-hidden menu is a no-op, so this costs nothing on the
  // ordinary path.
  hideTabContextMenu();
  // Same for the page context menu: it belongs to the document it was raised
  // on, so a switch to another tab takes it down rather than leaving it
  // floating over a page it knows nothing about (#308).
  notifyPageContextMenuNavigated();

  // Already foreground — nothing to swap, and running the swap anyway has
  // real side effects (closing an open find bar, re-hiding webviews).
  if (tabState.activeTabId === tabId) return;

  // Reset the link-hover preview before swapping active tabs:
  // - immediate clear so the previous tab's URL never trails into the new tab
  // - restore side from the incoming tab's last-known cursor-zone state
  //   rather than blindly resetting to `left`. The preload's zone tracker
  //   only emits on transitions, and a hidden webview's `linkStatusInZone`
  //   freezes at whatever value it held when the tab was backgrounded —
  //   so the next zone IPC may never arrive until the pointer leaves and
  //   re-enters the band. Without restoring per-tab state, returning to
  //   a tab whose pointer is in the bottom-left band would leave the bar
  //   on `left` and paint it over the hovered link.
  clearLinkStatus({ immediate: true });
  setLinkStatusSide(tab.linkStatusInLeftZone ? 'right' : 'left');
  tabState.activeTabId = tabId;

  // Find state lives on the tab (Chrome's model): re-render the bar for the
  // incoming tab — its own query, its own count, hidden if it never opened
  // one — and leave the outgoing tab's session running so switching back
  // shows it exactly as the user left it. Called after the activeTabId flip
  // so the find module reads the incoming tab's state.
  notifyFindBarTabSwitched();

  // Hide all webviews, show active one
  for (const t of tabState.tabs) {
    if (t.webview) {
      t.webview.classList.toggle('hidden', t.id !== tabId);
    }
  }

  for (const t of tabState.tabs) t.content?.classList.toggle('hidden', t.id !== tabId);
  document.body.classList.toggle('workspace-viewer-active', tab.kind === 'workspace-viewer');
  // Clear the prior guest context when displaying renderer-owned content.
  setActiveWebview(tab.webview || null);
  reportForeground(tab);
  tab.content?.focus?.();

  // Give the page keyboard focus, the way Chrome does on every tab
  // activation (click, Ctrl+Tab, Ctrl+1..8, the tab promoted when another
  // closes): scrolling and typing work immediately, focus is never left on
  // the tab button, and it is never stranded on the now-hidden outgoing
  // webview (#304).
  //
  // Three cases are deliberately excluded and handed to the navigation
  // module's `tab-switched` case instead, because all of them focus the
  // *address bar* and only that module knows it:
  //
  // - A brand-new tab: only the address-bar derivation knows whether the tab
  //   landed on this window's new-tab page (focus the address bar — #312) or
  //   on a real page opened from a link (focus the page).
  // - An existing tab sitting on this window's new-tab page: the guest there
  //   (`home.html` / `private.html`) has no focus target, so focusing it drops
  //   the keystroke the user is about to type. Chrome focuses the omnibox when
  //   you switch back to a tab on the NTP; the same `isNewTabPageUrl` test the
  //   brand-new case uses recognises both forms of that URL.
  // - A tab left with an uncommitted address-bar edit: it comes back mid-edit
  //   with the bar focused and its selection restored (#314), so the page must
  //   not take the keyboard from under the draft. `addressBarPendingInput` is
  //   a string only while such an edit is in flight — see `address-bar-edit.js`,
  //   which owns the field this module declares in `createNavigationState`.
  //   (Read directly rather than through that module's helper: it imports
  //   `tabs.js`, so importing it back would close an import cycle.) A draft
  //   outranks the new-tab-page rule: the bar is focused either way, but only
  //   this branch restores the selection, so the URL test must not claim it.
  //
  // Focusing here as well is not harmless in any of them: `<webview>.focus()`
  // hands focus to the guest asynchronously, so it lands *after* a synchronous
  // `addressInput.focus()` and takes the address bar's focus away again.
  //
  // The URL read mirrors navigation.js' `tab-switched` case exactly
  // (`tab.url` first, then the navigation state's committed URL): the two
  // conditions are complements, so any drift would leave a switch with the
  // keyboard nowhere at all.
  const tabHasAddressBarEdit = typeof tab.navigationState?.addressBarPendingInput === 'string';
  const tabIsOnNewTabPage =
    !tabHasAddressBarEdit && isNewTabPageUrl(tab.url || tab.navigationState?.currentPageUrl || '');
  if (options.focus !== false && !options.isNewTab && !tabHasAddressBarEdit && !tabIsOnNewTabPage) {
    tab.webview?.focus?.();
  }

  // Update window title
  if (tab.title) {
    electronAPI?.setWindowTitle?.(tab.title);
  }

  // Notify navigation module. `fromAddressBarCommit` marks a switch the
  // address bar itself commanded (a picked "switch to tab" suggestion): the
  // text in the bar at that moment is the *target* tab's URL or the leftover
  // query, so the tab we're leaving must not adopt it as its display.
  if (onWebviewEvent) {
    onWebviewEvent('tab-switched', {
      tabId,
      tab,
      isNewTab: options.isNewTab || false,
      focus: options.focus !== false,
      fromAddressBarCommit: options.fromAddressBarCommit || false,
    });
  }

  renderTabs();
  // The strip scrolls once tabs hit their minimum width, so the tab we just
  // activated can be sitting past its edge (#311).
  scrollActiveTabIntoView();
  pushTabMenuState();

  pushDebug(`Switched to tab ${tabId}`);
};

/**
 * Open a URL in a new tab, honouring named-target tab reuse.
 *
 * If `targetName` is a non-empty string and a tab is already mapped to
 * that name (via a previous call from this function or the
 * `setWindowOpenHandler` → `tab:new-with-url` IPC path), the existing
 * tab is switched to and re-navigated to the new URL. Otherwise a new
 * tab is created and (if the target name is named, i.e. not `_blank`
 * passed through verbatim) registered under that name.
 *
 * Used by both the main-process `tab:new-with-url` IPC handler (for
 * `setWindowOpenHandler`-routed http(s) windows) and the renderer's
 * `link:navigate` handler (for dweb-link clicks intercepted in
 * `webview-preload.js`). Centralising the named-target logic here
 * keeps both paths consistent — without it, `target="docs"` on a
 * `<a href="ipfs://...">` would silently lose its tab-reuse semantics
 * because dweb clicks bypass `setWindowOpenHandler` (so the click can
 * be intercepted before Chromium lowercases the host).
 *
 * `options.background` opens the tab without leaving the current one — the
 * Ctrl/Cmd+click and middle-click disposition (#303). It also suppresses named
 * -target *reuse*: as in Chrome, the modifier wins over the `target` attribute
 * and always yields a fresh background tab (which then takes the name), rather
 * than navigating the named — possibly current — tab in place. It carries into
 * the `freedom://` internal-page singleton branch below for the same reason.
 *
 * @param {string} url - target URL
 * @param {string|null} targetName - HTML `target` attribute, if any
 * `options.reuseOnly` (a named-target open the popup blocker refused for want
 * of a user gesture, see popup-blocker-ui.js) only re-navigates the tab already
 * carrying `targetName`, in place and without switching to it: no gesture is
 * needed to navigate an existing named browsing context, but one is needed to
 * create a tab or to take focus. With no such tab, nothing opens. It is also
 * scoped to `options.openerTabId`, the tab the link was clicked in: only the
 * tab that opened the named tab (or the named tab itself) may re-navigate it
 * this way — see `namedTargetOpeners`.
 *
 * @param {{ background?: boolean, reuseOnly?: boolean, openerTabId?: number }} [options]
 *   opening disposition, and the tab the request came from (dweb links only)
 * @returns {object|null} the (possibly new) tab, or null on noop
 */
// Parse a `freedom://<page>[/<sub-path>]` URL into `{ pageName, subPath }` when
// `<page>` is a recognised internal page, else null. A sub-path of any depth is
// accepted (e.g. `freedom://settings/profile`,
// `freedom://settings/networks/1`) so deep links still resolve to the page's
// singleton tab — the sub-path routes the (possibly reused) tab to the right
// section. It is as deep as the page's own
// fragment because that is what `page-urls.js#getInternalPageName` emits for it,
// and that is what the address bar shows and a bookmark hands back; stopping at
// one segment made the chrome's own chain-detail URL unroutable (#280). Keep in
// step with `navigation.js#FREEDOM_PAGE_PATTERN`, the sibling copy the
// address-bar branch uses. An unrecognised page, or anything outside
// `[a-z0-9-]` segments, returns null.
const freedomInternalPageTarget = (url) => {
  const match = /^freedom:\/\/([a-z0-9-]+)(?:\/([a-z0-9-]+(?:\/[a-z0-9-]+)*))?\/?$/i.exec(
    url || ''
  );
  if (!match || !internalPages) return null;
  const pageName = match[1].toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(internalPages, pageName)) return null;
  return { pageName, subPath: match[2] ? match[2].toLowerCase() : null };
};

export const openInNewTabWithTarget = (url, targetName, options = {}) => {
  if (!url) return null;
  const background = !!options.background;

  if (options.reuseOnly) {
    const existingTabId = targetName ? namedTargets.get(targetName) : undefined;
    const existingTab =
      existingTabId === undefined ? null : tabState.tabs.find((t) => t.id === existingTabId);
    if (!existingTab) {
      pushDebug(`Blocked gesture-less open of target "${targetName}": ${url}`);
      return null;
    }
    const openerTabId = options.openerTabId;
    const related =
      openerTabId !== undefined &&
      openerTabId !== null &&
      (openerTabId === existingTabId || namedTargetOpeners.get(targetName) === openerTabId);
    if (!related) {
      pushDebug(
        `Blocked gesture-less re-navigation of target "${targetName}" from unrelated tab ${openerTabId}: ${url}`
      );
      return null;
    }
    pushDebug(`Re-navigating tab ${existingTabId} for target "${targetName}": ${url}`);
    // Page-driven: it must not discard an address-bar edit in that tab (#305).
    if (onLoadTarget) onLoadTarget(url, null, existingTab.webview, { pageInitiated: true });
    return existingTab;
  }

  // EVERY freedom:// internal page (profiles, history, settings, …) is treated
  // as a singleton: an untargeted open focuses the existing tab instead of
  // opening a duplicate — same behaviour as the hamburger menu, and deliberately
  // applied to all internal pages, not just profiles. (Trade-off: you can no
  // longer open two history/settings tabs via a link or tab:new-with-url; use a
  // named target to keep the explicit reuse semantics below.) A sub-path
  // (settings/profile) reuses the base page's tab and routes it to that section.
  // The new-tab pages are the exception `findInternalPageTab` encodes: a link
  // to `freedom://home` opens another New Tab, it never steals an existing one.
  if (!targetName) {
    const internal = freedomInternalPageTarget(url);
    // `background` carries through: a Ctrl/Cmd+click or middle-click on a
    // `freedom://` link must leave the user where they are, exactly like every
    // other background open (#303). Without it the singleton branch below
    // switched to (or foreground-created) the internal page's tab regardless
    // of the disposition Chromium had already derived.
    if (internal)
      return openOrFocusInternalPage(internal.pageName, internal.subPath, { background });
  }

  // A named target is only *reused* for an unmodified activation. Chrome
  // resolves the modifier first: Ctrl/Cmd+click and middle-click always open a
  // new background tab, they never re-navigate the window the `target` names —
  // which, when the named tab is the one the user is reading, would navigate
  // the page out from under them, the opposite of what the modifier asks for
  // (#303). The fresh tab takes over the name, as Chromium's own
  // `CreateNewWindow` does with the activation's frame name.
  if (targetName && !background && namedTargets.has(targetName)) {
    const existingTabId = namedTargets.get(targetName);
    const existingTab = tabState.tabs.find((t) => t.id === existingTabId);
    if (existingTab) {
      pushDebug(`Reusing tab ${existingTabId} for target "${targetName}": ${url}`);
      switchTab(existingTabId);
      setTimeout(() => {
        if (onLoadTarget) {
          // Same reason as `createTab`: name the webview so a re-navigation
          // cannot land in whatever tab happens to be active.
          onLoadTarget(url, null, existingTab.webview);
        }
      }, 50);
      return existingTab;
    }
    namedTargets.delete(targetName);
    namedTargetOpeners.delete(targetName);
  }

  pushDebug(`Opening new tab with URL: ${url}${targetName ? ` (target: ${targetName})` : ''}`);

  // Pass the target URL through to createTab (not homeUrl). createTab
  // already does the right thing for both shapes: direct URLs load
  // straight into the webview (no home-page flash), and dweb URLs
  // (ens://, bzz://, ipfs://, ipns://, etc.) keep the webview on
  // homeUrl while routing through `onLoadTarget` for resolution.
  // Critically, this also makes `tab.url` reflect the actual target,
  // so the `tab-switched` handler can derive a meaningful address bar
  // value immediately instead of leaving it empty until ENS resolves.
  const newTab = createTab(url, { background });

  if (targetName && newTab) {
    namedTargets.set(targetName, newTab.id);
    // A fresh tab taking over the name also takes a fresh opener: the tab the
    // link was clicked in, or none (chrome/main-process opens carry no opener).
    if (typeof options.openerTabId === 'number') {
      namedTargetOpeners.set(targetName, options.openerTabId);
    } else {
      namedTargetOpeners.delete(targetName);
    }
  }

  return newTab;
};

// The window's tab already showing internal page `pageName`, or undefined.
//
// `tab.url` holds the resolved `file://…/pages/<page>.html` form once loaded,
// but the `freedom://<page>` form while the tab is still resolving — match both.
//
// A new-tab page (`home`, `private`) is never matched: it is not a singleton
// (see `routeInternalPageNavigation`), so an open to one must never be
// answered with some other empty tab from elsewhere in the strip.
const findInternalPageTab = (pageName) => {
  if (isNewTabPageName(pageName)) return undefined;
  return tabState.tabs.find((tab) => {
    if (!tab.url) return false;
    // Resolved file://…/pages/<page>.html form (page already loaded).
    if ((getInternalPageName(tab.url) || '').split('/')[0] === pageName) return true;
    // Unresolved freedom://<page>[/<sub>] form while the tab is still resolving.
    // Matching by base page (sub-path and all) lets a rapid second open of
    // e.g. freedom://settings/profile reuse the in-flight tab instead of
    // racing it to a duplicate. getInternalPageName only recognises the
    // resolved file:// form, so this arm is what covers the resolving window.
    return freedomInternalPageTarget(tab.url)?.pageName === pageName;
  });
};

// A tab with nothing in it: this window's new-tab page (`home.html` /
// `private.html`, in either the friendly or the resolved form) or the
// `about:blank` a window opened with an `initialUrl` parks on while the
// target resolves. Chrome overwrites such a tab rather than opening another
// one next to it (`ShowSingletonTabOverwritingNTP`); anything else is content
// the user would lose.
const isEmptyTab = (tab) => {
  if (!tab) return false;
  const url = tab.url || tab.navigationState?.currentPageUrl || '';
  return !url || url === 'about:blank' || isNewTabPageUrl(url);
};

/**
 * Where a chrome-initiated `freedom://<page>` navigation should land, following
 * Chrome's singleton-tab model for its own internal pages: an existing tab wins
 * over a new one, and an empty tab is overwritten rather than left behind.
 *
 * Called by `loadTarget` (the funnel every chrome navigation goes through: the
 * hamburger menu's Settings item, an address-bar commit, a bookmark, a
 * same-tab link click, an interstitial's "open settings" button), which owns
 * the in-place navigation itself.
 *
 * The new-tab pages (`freedom://home`, `freedom://private`) are the documented
 * exception — see below.
 *
 * @param {string} pageName - internal page name, e.g. 'settings'
 * @param {string|null} [subPath] - optional section within the page
 * @param {object|null} [currentWebview] - webview the navigation targets
 * @returns {boolean} true when this handled the open (an existing tab was
 *   focused, or a new tab created) and the caller must not navigate
 *   `currentWebview`; false when the caller should navigate it in place.
 */
export const routeInternalPageNavigation = (pageName, subPath = null, currentWebview = null) => {
  if (!pageName) return false;

  // A new-tab page is not a singleton. Chrome keeps as many New Tab pages open
  // as you like, and a committed `chrome://newtab` — typed, bookmarked, or a
  // same-tab link (links.html has a `freedom://home` one) — navigates the tab
  // you are on. Routing it through the singleton rule would instead strand the
  // page you were reading in a leftover tab and spawn a second New Tab, or
  // hijack whichever New Tab happens to sit first in the strip. Answer "this
  // tab", which is what `main` did before the rule reached `loadTarget`.
  if (isNewTabPageName(pageName)) return false;

  const currentTab = getTabById(getTabIdForWebview(currentWebview));
  const existingTab = findInternalPageTab(pageName);

  // Already the page's own tab: navigate in place. This is both the ordinary
  // "Settings while on Settings" re-open and the second leg of the reuse path
  // below, which re-enters `loadTarget` with the focused tab's own webview to
  // route it to a sub-path — the in-place answer is what terminates it.
  if (existingTab && currentTab && existingTab.id === currentTab.id) return false;

  // No tab to reuse and nothing to lose here: overwrite this one, as Chrome
  // does when Settings is opened from a fresh New Tab.
  if (!existingTab && isEmptyTab(currentTab)) {
    // Claim the page for this tab immediately. The caller's `loadURL` only
    // reaches `tab.url` when `did-navigate` commits (~100 ms later), and until
    // then `findInternalPageTab` sees an empty New Tab — so a second open
    // arriving inside that window would find no tab and create the duplicate
    // this rule exists to prevent. The friendly `freedom://` form is exactly
    // what `createTab` parks on a freshly opened internal-page tab, and it is
    // the form `findInternalPageTab`'s second arm matches. See #325.
    currentTab.url = subPath ? `freedom://${pageName}/${subPath}` : `freedom://${pageName}`;
    return false;
  }

  // Answered by another tab. Switch to it only when the navigating tab is the
  // one the user is looking at: a background page navigating itself to
  // `freedom://settings` (a scripted `location` change, replayed here with
  // that tab's own webview) must not pull the user away from the page they
  // are reading, so the internal page opens or is routed in the background,
  // as a Ctrl/Cmd+click does (#969).
  const background = !!currentTab && currentTab.id !== tabState.activeTabId;
  openOrFocusInternalPage(pageName, subPath, { background });
  releaseRoutedAwayLoad(currentTab, pageName);
  return true;
};

// A page's own link to an internal page (the start page's Agent banner, a
// `freedom://settings` link) reaches `loadTarget` through `navigate-to-url`,
// which arms the page's tab to swallow the phantom stop of the navigation
// main cancelled: the tab is about to load the page itself, and its spinner
// must survive until then. When another tab answers the open instead, this
// tab loads nothing, so a stop it swallowed was its last one and it spun
// forever (#1493). Disarm both guards, and end its loading state unless its
// guest really is loading, whose own stop then gets through.
//
// Keyed on `pendingAbortUrl` naming this page, so only the open
// `navigate-to-url` armed is released: a chrome-initiated open (a menu item
// while this tab resolves a name) leaves this tab's loading state alone.
//
// A tab the chrome is still loading for (a name typed into it resolving, see
// `holdChromeLoad`) is left exactly as armed: this runs inside
// `navigate-to-url`, before the phantom fail/stop of the cancelled click
// arrive, so disarming would let that phantom clear the spinner mid-
// resolution. The guards swallow it and self-clear, and the resolution's
// settle or its resolved load ends the spinner.
const releaseRoutedAwayLoad = (tab, pageName) => {
  if (!tab || freedomInternalPageTarget(tab.pendingAbortUrl)?.pageName !== pageName) return;
  if (hasChromeLoadHold(tab)) return;
  if (tab.pendingAbortTimer) {
    clearTimeout(tab.pendingAbortTimer);
    tab.pendingAbortTimer = null;
  }
  tab.pendingAbortUrl = null;
  if (tab.suppressNextStopTimer) {
    clearTimeout(tab.suppressNextStopTimer);
    tab.suppressNextStopTimer = null;
  }
  tab.suppressNextStop = false;
  if (!tab.isLoading) return;
  let guestLoading = false;
  try {
    guestLoading = tab.webview?.isLoading?.() === true;
  } catch {
    // Guest not attached: nothing is loading in it.
  }
  if (guestLoading) return;
  tab.isLoading = false;
  renderTabs();
};

/**
 * Open an internal page (e.g. 'profiles', 'settings') in its own tab. If a tab
 * already has that page open (`findInternalPageTab`), switch to it instead of
 * opening a duplicate.
 *
 * An optional `subPath` (e.g. 'profile' for `freedom://settings/profile`)
 * routes the page to a section: a reused tab is navigated there, and a freshly
 * opened tab is created on the deep link. Tab matching is always by base page,
 * so the edit pencil's `settings/profile` reuses a plain `settings` tab.
 *
 * `options.background` (a Ctrl/Cmd+click or middle-click on a `freedom://`
 * link, #303) keeps the user on the page they are reading: an existing tab is
 * still routed to the requested section, and a new one is created hidden — in
 * neither case is it switched to.
 *
 * @param {string} pageName - internal page name, e.g. 'profiles'
 * @param {string|null} [subPath] - optional section within the page
 * @param {{ background?: boolean }} [options] - opening disposition
 * @returns {object|null} the focused or newly created tab, or null on noop
 */
export const openOrFocusInternalPage = (pageName, subPath = null, options = {}) => {
  if (!pageName) return null;
  const background = !!options.background;

  const fullUrl = subPath ? `freedom://${pageName}/${subPath}` : `freedom://${pageName}`;

  const existingTab = findInternalPageTab(pageName);

  if (existingTab) {
    pushDebug(`${background ? 'Routing' : 'Focusing'} existing ${pageName} tab ${existingTab.id}`);
    if (!background) switchTab(existingTab.id);
    // Route the reused tab to the requested section. The webview is named
    // explicitly — as the named-target reuse path above does — so a background
    // re-navigation lands in that tab rather than in whichever one the user is
    // still looking at. Bare pages need no re-navigation.
    if (subPath && onLoadTarget) {
      setTimeout(() => onLoadTarget(fullUrl, null, existingTab.webview), 50);
    }
    return existingTab;
  }

  pushDebug(`Opening ${pageName} in a new${background ? ' background' : ''} tab`);
  return createTab(fullUrl, { background });
};

// Initialize tabs module
export const initTabs = async () => {
  // Initialize DOM elements
  tabBar = document.getElementById('tab-bar');
  tabBarHome = tabBar?.parentNode || null;
  newTabBtn = document.getElementById('new-tab-btn');
  webviewContainer = document.getElementById('webview-container');
  tabContextMenu = document.getElementById('tab-context-menu');
  watchSidebarForApprovals();

  // Context menu event handlers
  if (tabContextMenu) {
    tabContextMenu.addEventListener('click', (e) => {
      const action = e.target.dataset?.action;
      const targetTabId = contextMenuTabId;
      if (!action || !targetTabId) return;
      // Fail safe on a stale target. Every activation and every close now
      // dismisses the menu (#315), so a menu that is still up always points at
      // a live tab — but each item here is destructive, so a target that has
      // gone away is refused rather than resolved to whatever tab took its
      // place.
      if (!tabState.tabs.some((t) => t.id === targetTabId)) {
        hideTabContextMenu();
        return;
      }

      switch (action) {
        case 'close':
          closeTab(targetTabId);
          break;
        case 'close-others':
          closeOtherTabs(targetTabId);
          break;
        case 'close-right':
          closeTabsToRight(targetTabId);
          break;
        case 'pin':
          togglePinTab(targetTabId);
          break;
        case 'mute':
          toggleMuteTab(targetTabId);
          break;
        case 'claim-agent-tab':
          if (agentCustodyByTabId.has(contextMenuTabId)) onAgentTabClaim?.(contextMenuTabId);
          break;
      }
      hideTabContextMenu();
    });
  }

  // Hide context menu when clicking elsewhere
  document.addEventListener('click', (e) => {
    if (tabContextMenu && !tabContextMenu.contains(e.target)) {
      hideTabContextMenu();
    }
  });

  // Hide context menu on escape or when window loses focus. A press that
  // actually closes the menu is consumed (`preventDefault`), so navigation.js's
  // window-level Escape doesn't also stop an in-flight page load — Chrome
  // closes the innermost surface only. See #306.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!tabContextMenu || tabContextMenu.classList.contains('hidden')) return;
    // A modal <dialog> raised over the menu (the external-node or
    // profile-create prompt arrives on its own schedule) owns the press and
    // cannot mark it — see `isModalDialogOpen`.
    if (isModalDialogOpen()) return;
    e.preventDefault();
    hideTabContextMenu();
  });
  // Window deactivation only: a `<webview>` guest taking the keyboard raises
  // the same event while the window is still active (#328).
  onWindowDeactivated(hideTabContextMenu);
  // (The `focus`/`mousedown` dismissal that used to hang off
  // `document.getElementById('bzz-webview')` is gone: webviews are created
  // id-less, so that lookup was always null and the listeners never existed.
  // `#menu-backdrop` covers the window while the menu is open, so a click into
  // the page dismisses it through the document-click listener above. See #315,
  // #306.)

  // Keep the tab strip's edge fades in sync with a scroll the user drove
  // themselves (trackpad/shift-wheel), not just with the programmatic
  // `scrollActiveTabIntoView` ones (#311).
  tabBar?.addEventListener('scroll', updateTabStripOverflow, { passive: true });
  // A resize changes how much of the strip is visible, so the active tab can
  // end up past the new edge — the same "a tab you cannot see or click" bug
  // #311 is about. Scroll it back rather than only repainting the fades.
  window.addEventListener('resize', scrollActiveTabIntoView);

  // Fetch webview preload path for internal pages
  try {
    webviewPreloadPath = await electronAPI?.getWebviewPreloadPath?.();
    if (webviewPreloadPath) {
      pushDebug(`[Tabs] Webview preload path: ${webviewPreloadPath}`);
    }
  } catch (err) {
    console.error('[Tabs] Failed to get webview preload path:', err);
  }

  // New tab button
  newTabBtn?.addEventListener('click', () => {
    createTab(defaultNewTabUrl());
  });

  // Menu IPC handlers
  electronAPI?.onNewTab?.(() => {
    createTab(defaultNewTabUrl());
  });

  electronAPI?.onCloseTab?.(() => {
    if (tabState.activeTabId) {
      closeTab(tabState.activeTabId);
    }
  });

  electronAPI?.onNewTabWithUrl?.((url, targetName, options = {}) => {
    if (!url) return;
    // The main process forwards the disposition Chromium derived from the
    // activation's modifiers (`setWindowOpenHandler`), so a Ctrl/Cmd+click or
    // middle-click on an http(s) link opens in the background and a
    // Shift+click opens a window — see #303. Callers that don't send options
    // (the app menu's "Open Downloads/History/Profiles", the webview
    // context menu) keep the plain foreground-tab behaviour.
    if (options?.newWindow) {
      electronAPI?.openUrlInNewWindow?.(url);
      return;
    }
    // A page's window-open names its tab (`openerGuestId`), so a named target
    // it opens records that tab as the name's opener — the only tab a later
    // gesture-less reuse of the name may come from (#442).
    const opener = getTabByGuestId(options?.openerGuestId);
    openInNewTabWithTarget(url, targetName || null, {
      background: !!options?.background,
      ...(opener ? { openerTabId: opener.id } : {}),
    });
  });

  electronAPI?.onNavigateToUrl?.((url, guestId) => {
    if (url && onLoadTarget) {
      // The navigation belongs to the tab whose page started it, which is not
      // necessarily the active one: a background page's scripted `location`
      // change (the Swarm error page's auto-retry, or any site) must not load
      // into the tab the user is looking at (#969). A navigation whose tab is
      // gone, or that names none, is dropped rather than guessed. A read-only
      // workspace viewer never follows its page, as before.
      const sourceTab = getTabByGuestId(guestId);
      if (!sourceTab || sourceTab.kind === 'workspace-viewer') {
        pushDebug(`Dropped page navigation with no source tab: ${url}`);
        return;
      }
      pushDebug(`Navigating tab ${sourceTab.id} to URL: ${url}`);
      // The main process intercepted a will-navigate for a custom protocol
      // (`bzz://`, `ens://`, `ipfs://`, `ipns://`, `freedom://`, `rad:`,
      // `ethereum:`) and called `event.preventDefault()`. That prevent
      // causes Chromium to emit a phantom `did-stop-loading` (sometimes
      // also preceded by `did-fail-load -3`) on the source webview for
      // the cancelled navigation, which would clear `tab.isLoading` and
      // kill the spinner during the slow ENS lookup that follows.
      //
      // We mark the source tab here so the per-tab handlers in
      // `createWebview` can swallow exactly that one phantom: it is the
      // webview whose navigation was cancelled. `pendingAbortUrl` (1500 ms
      // self-clear) is the primary matcher used by `did-fail-load` when
      // Chromium emits one.
      //
      // We also arm `suppressNextStop` proactively (with its own 200 ms
      // self-clear) for two reasons exposed by live tracing:
      //   1. The `<webview>` events and the `navigate-to-url` IPC
      //      travel on independent channels, so the phantom can land
      //      *after* this handler runs but *before* `did-fail-load`
      //      arrives — there is no time for the existing chain
      //      (did-fail-load → arm `suppressNextStop`) to fire.
      //   2. Chromium can elide `did-fail-load -3` entirely for an
      //      intercepted navigation, emitting only `did-start-loading`
      //      → `did-stop-loading`. Without proactive arming, the
      //      paired `did-stop-loading` has no entry point that would
      //      mark it as a phantom.
      // The 200 ms cap is far shorter than any real `did-stop-loading`
      // following the ENS resolution + content fetch, so an unconsumed
      // flag can't swallow a legitimate later stop.
      sourceTab.pendingAbortUrl = url;
      if (sourceTab.pendingAbortTimer) {
        clearTimeout(sourceTab.pendingAbortTimer);
      }
      sourceTab.pendingAbortTimer = setTimeout(() => {
        sourceTab.pendingAbortUrl = null;
        sourceTab.pendingAbortTimer = null;
      }, 1500);

      sourceTab.suppressNextStop = true;
      if (sourceTab.suppressNextStopTimer) {
        clearTimeout(sourceTab.suppressNextStopTimer);
      }
      sourceTab.suppressNextStopTimer = setTimeout(() => {
        sourceTab.suppressNextStop = false;
        sourceTab.suppressNextStopTimer = null;
      }, 200);
      // The page navigated itself (a link click or a scripted `location`
      // change to a custom scheme); the main process cancelled it and handed
      // it back here. Flagged as page-initiated so it repaints the address
      // bar only when the user isn't mid-edit. See #305.
      onLoadTarget(url, null, sourceTab.webview, { pageInitiated: true });
    }
  });

  // Handle loading URL in current tab (used by new window with URL)
  electronAPI?.onLoadUrl?.((url) => {
    if (url && onLoadTarget) {
      pushDebug(`Loading URL: ${url}`);
      onLoadTarget(url);
    }
  });

  electronAPI?.onToggleDevTools?.(() => {
    toggleDevTools();
  });

  electronAPI?.onCloseDevTools?.(() => {
    closeDevTools();
  });

  electronAPI?.onCloseAllDevTools?.(() => {
    closeAllDevTools();
  });

  electronAPI?.onFocusAddressBar?.(() => {
    if (getActiveTab()?.kind === 'workspace-viewer') { createTab(); return; }
    const addressInput = document.getElementById('address-input');
    if (addressInput) {
      addressInput.focus();
      addressInput.select();
    }
  });

  electronAPI?.onReload?.(() => {
    if (onReload) {
      onReload();
    }
  });

  electronAPI?.onHardReload?.(() => {
    if (onHardReload) {
      onHardReload();
    }
  });

  electronAPI?.onNextTab?.(() => {
    switchToNextTab();
  });

  electronAPI?.onPrevTab?.(() => {
    switchToPrevTab();
  });

  electronAPI?.onSelectTab?.((position) => {
    selectTabAtPosition(position);
  });

  electronAPI?.onMoveTabLeft?.(() => {
    moveTab('left');
  });

  electronAPI?.onMoveTabRight?.(() => {
    moveTab('right');
  });

  electronAPI?.onReopenClosedTab?.((entryId) => {
    reopenLastClosedTab(entryId);
  });

  // Keyboard shortcuts (fallback for when menu doesn't handle it).
  // Every binding resolves through the shared shortcut registry — including
  // fixed aliases (Ctrl+Tab, Ctrl+F4, F12, …) and any user remaps, which
  // apply live via settings:updated.
  window.addEventListener('keydown', (event) => {
    // New tab
    if (matchesShortcut(event, 'tab.new')) {
      event.preventDefault();
      createTab(defaultNewTabUrl());
    }
    // New private window (fallback for when the menu accelerator doesn't
    // handle it — e.g. the frameless/auto-hidden menu bar on Linux)
    if (matchesShortcut(event, 'window.newPrivate')) {
      event.preventDefault();
      electronAPI?.newPrivateWindow?.();
    }
    // New Tor window (#473), the same fallback.
    if (matchesShortcut(event, 'window.newTor')) {
      event.preventDefault();
      electronAPI?.newTorWindow?.();
    }
    // Close tab (skip pinned tabs)
    if (matchesShortcut(event, 'tab.close')) {
      event.preventDefault();
      if (tabState.activeTabId) {
        const activeTab = tabState.tabs.find((t) => t.id === tabState.activeTabId);
        if (activeTab && !activeTab.pinned) {
          closeTab(tabState.activeTabId);
        }
      }
    }
    // Toggle DevTools (Cmd/Ctrl+Alt+I, Ctrl+Shift+I, F12)
    if (matchesShortcut(event, 'devtools.toggle')) {
      event.preventDefault();
      toggleDevTools();
    }
    // Focus address bar
    if (matchesShortcut(event, 'view.focusAddressBar')) {
      event.preventDefault();
      if (getActiveTab()?.kind === 'workspace-viewer') { createTab(); return; }
      const addressInput = document.getElementById('address-input');
      if (addressInput) {
        addressInput.focus();
        addressInput.select();
      }
    }
    // Next tab (Ctrl+PageDown; aliases Ctrl+Tab, Cmd+Shift+]). Next/Previous
    // are normally claimed in the main process before this listener sees
    // them (tab-switch-keys.js, #556); this stays as the chrome's fallback.
    if (matchesShortcut(event, 'tab.next')) {
      event.preventDefault();
      switchToNextTab();
    }
    // Previous tab (Ctrl+PageUp; aliases Ctrl+Shift+Tab, Cmd+Shift+[)
    if (matchesShortcut(event, 'tab.previous')) {
      event.preventDefault();
      switchToPrevTab();
    }
    // Select tab 1–8 / the last tab (Cmd/Ctrl+1…9; Alt+1…9 on Linux). Claimed
    // in the main process like Next/Previous (tab-switch-keys.js, #717); this
    // is the chrome's fallback.
    const selectPosition = selectTabPositionForEvent(event);
    if (selectPosition !== null) {
      event.preventDefault();
      selectTabAtPosition(selectPosition);
    }
    // Move tab right
    if (matchesShortcut(event, 'tab.moveRight')) {
      event.preventDefault();
      moveTab('right');
    }
    // Move tab left
    if (matchesShortcut(event, 'tab.moveLeft')) {
      event.preventDefault();
      moveTab('left');
    }
    // Reopen closed tab
    if (matchesShortcut(event, 'tab.reopenClosed')) {
      event.preventDefault();
      reopenLastClosedTab();
    }
    // Toggle fullscreen
    if (matchesShortcut(event, 'view.fullscreen')) {
      event.preventDefault();
      electronAPI?.toggleFullscreen?.();
    }
    if (matchesShortcut(event, 'view.hideToolbars')) {
      event.preventDefault();
      electronAPI?.toggleToolbarsHidden?.();
    }
  });

  // Create initial tab - check for initialUrl query parameter (from "open in new window")
  const urlParams = new URLSearchParams(window.location.search);
  // A launch given several links (src/main/launch-urls.js) repeats the
  // parameter: the first takes the initial tab, the rest open after it.
  const [initialUrl, ...moreInitialUrls] = urlParams.getAll('initialUrl');
  if (initialUrl) {
    // Create tab with about:blank to avoid home page flash, then navigate to target
    const tab = createTab('about:blank');
    if (tab && onLoadTarget) {
      // Set address bar immediately so user sees the URL while loading
      const addressInput = document.getElementById('address-input');
      if (addressInput) {
        addressInput.value = initialUrl;
      }
      // Use loadTarget for proper URL resolution (handles dweb URLs, ENS, etc.)
      // Name the webview: the tabs opened below take over as active tab.
      // In a cold-started process the guest is not attached yet after 50ms,
      // and a `loadURL` then is simply lost (the tab stays on about:blank), so
      // the load waits for the webview to be live.
      setTimeout(
        () => whenWebviewAttached(tab.webview, () => onLoadTarget(initialUrl, null, tab.webview)),
        50
      );
      // A timer of their own, so a throw while loading the first cannot stop them.
      setTimeout(() => {
        for (const url of moreInitialUrls) openInNewTabWithTarget(url, null);
      }, 50);
    }
  } else {
    createTab(defaultNewTabUrl());
  }
};

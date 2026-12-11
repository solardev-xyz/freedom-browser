import { closeAgentPrivacy } from './lib/agent-privacy.js';
import { closeAgentDictationMenu } from './lib/dictation-menu.js';
// Renderer process entry point
import { updateRegistry, applySettingsToState } from './lib/state.js';
import { initAntUi, updateAntStatusLine, updateAntToggleState } from './lib/ant-ui.js';
import { initIpfsUi, updateIpfsStatusLine, updateIpfsToggleState } from './lib/ipfs-ui.js';
import { initMyotisUi } from './lib/myotis-ui.js';
import { initSwarmMessagesNotice } from './lib/swarm-messages-notice.js';
import { initRadicleUi, updateRadicleStatusLine } from './lib/radicle-ui.js';
import { initRadicleRepairUi } from './lib/radicle-repair-ui.js';
import { initTorUi, updateTorStatusLine } from './lib/tor-ui.js';
import {
  initMenus,
  setOnOpenHistory,
  setOnNewTab,
  setOnMenuOpening,
  setOnOpenDownloads,
  closeMenus,
  hideProfileFlyout,
  anchorProfileFlyout,
} from './lib/menus.js';
import { initSettingsEffects, initTheme } from './lib/settings-ui.js';
import {
  initBookmarks,
  loadBookmarks,
  setOnLoadTarget,
  hideBookmarkContextMenu,
  setOnBookmarkContextMenuOpening,
} from './lib/bookmarks-ui.js';
import {
  initTabs,
  setLoadTargetHandler,
  setReloadHandler,
  setHardReloadHandler,
  hideTabContextMenu,
  setOnContextMenuOpening as setOnTabContextMenuOpening,
  createTab,
  openOrFocusInternalPage,
  getActiveWebview,
  getActiveTab,
  getTabById,
  closeTab,
  switchTab,
  setAgentControlledTab,
  setAgentTabCustody,
  setAgentTabClaimHandler,
  isTabAgentOwned,
  setTabStripProjection,
  releasePendingProjectedTabs,
  subscribeTabPresentation,
  getTabPresentation,
  createWorkspaceViewerTab,
  openInNewTabWithTarget,
} from './lib/tabs.js';
import {
  initNavigation,
  loadTarget,
  reloadPage,
  hardReloadPage,
  stopPageLoading,
  onSettingsChanged,
  setOnHistoryRecorded,
  setSuggestionPreviewProbe,
  closeTrustPopover,
  setAgentWorkspaceNavigationProjection,
  setAgentWorkspaceNavigationEditable,
} from './lib/navigation.js';
import {
  initAutocomplete,
  setOnNavigate,
  isSuggestionPreviewActive,
  refreshCache as refreshAutocompleteCache,
  hide as hideAutocomplete,
} from './lib/autocomplete.js';
import {
  initGithubBridgeUi,
  setOnOpenRadicleUrl,
  closeGithubBridgePanel,
} from './lib/github-bridge-ui.js';
import { initDownloadsUi, setOnOpenDownloadsPage } from './lib/downloads-ui.js';
import { initMenuBackdrop } from './lib/menu-backdrop.js';
import { initLinkStatus } from './lib/link-status.js';
import { initSitePermissionsUi, closePermissionPopover } from './lib/site-permissions-ui.js';
import { initPasskeyChooserUi } from './lib/passkey-chooser-ui.js';
import { initScreenSharePicker } from './lib/screen-share-picker.js';
import { initPopupBlockerUi, closePopupBlockedPopover } from './lib/popup-blocker-ui.js';
import { initGatewayOfferUi, closeGatewayOfferPopover } from './lib/gateway-offer-ui.js';
import { initMarkdownViewUi } from './lib/markdown-view-ui.js';
import { initFindBar } from './lib/find-bar.js';
import { initPageContextMenu, hidePageContextMenu } from './lib/page-context-menu.js';
import {
  initChromeInputContextMenu,
  hideChromeInputContextMenu,
  CHROME_INPUT_IDS,
} from './lib/chrome-input-context-menu.js';
import { pushDebug } from './lib/debug.js';
import { initOnboarding } from './lib/onboarding.js';
import { initSidebar, setFullscreenConcealed } from './lib/sidebar.js';
import { initBrowserFullscreen, listenForFullscreenChanges } from './lib/browser-fullscreen.js';
import { initAgentUi } from './lib/agent-ui.js';
import { renderSubscreenHeaders } from './lib/subscreen-header.js';
import { initRadicleConsent } from './lib/radicle-consent.js';
import { initRadicleAlias } from './lib/radicle-alias.js';
import { initWalletUi, openPublishSetupFromPage, routeToPublishSetup } from './lib/wallet-ui.js';
import { initPagePrompts } from './lib/page-prompts.js';
import { initLedgerHashOnlyNotice } from './lib/wallet/ledger-hash-only-notice.js';
import { attachSubmenuHover } from './lib/submenu-hover.js';
import { isPrivateWindow, isTorWindow } from './lib/private-mode.js';
import { initTorWindowBadge } from './lib/tor-window.js';
import { bindHoverTooltip } from './lib/hover-tooltip.js';
import { initShortcuts } from './lib/shortcuts.js';
import { initPopoverBounds } from './lib/popover-bounds.js';
import { onWindowDeactivated } from './lib/window-deactivation.js';
import { initUpdateStatusUi } from './lib/update-status-ui.js';

const electronAPI = window.electronAPI;

// Apply theme early to avoid flash
initTheme();

// Private windows get their distinct dark chrome + "Private" badge before
// first paint. The flag comes from the privatePartition query parameter
// (src/renderer/lib/private-mode.js).
if (isPrivateWindow()) {
  document.body.classList.add('private-window');
  const privateBadge = document.getElementById('private-badge');
  // A Tor window (#473) shows its own badge, with Tor's state, instead.
  if (privateBadge) privateBadge.hidden = isTorWindow();
}
if (isTorWindow()) {
  document.body.classList.add('tor-window');
  const torBadge = document.getElementById('tor-badge');
  if (torBadge) torBadge.hidden = false;
  initTorWindowBadge({
    badgeState: document.getElementById('tor-badge-state'),
    tor: window.tor,
  });
}

let closeProfileMenu = () => {};
let externalNodeCandidatesHandler = null;
const queuedExternalNodeCandidatePayloads = [];

electronAPI.onExternalNodeCandidates?.((payload) => {
  if (externalNodeCandidatesHandler) {
    externalNodeCandidatesHandler(payload);
  } else {
    queuedExternalNodeCandidatePayloads.push(payload);
  }
});

// Listen for service registry updates from main process
window.serviceRegistry?.onUpdate?.((registry) => {
  pushDebug(`[ServiceRegistry] Update received: ${JSON.stringify(registry)}`);
  updateRegistry(registry);
  updateAntStatusLine();
  updateAntToggleState();
  updateIpfsStatusLine();
  updateIpfsToggleState();
  updateRadicleStatusLine();
  updateTorStatusLine();
});

// Fetch initial registry state
window.serviceRegistry?.getRegistry?.().then((registry) => {
  if (registry) {
    pushDebug(`[ServiceRegistry] Initial state: ${JSON.stringify(registry)}`);
    updateRegistry(registry);
    // A profile already on an external IPFS gateway must have a usable toggle
    // from the first paint, not only after the next registry broadcast.
    updateIpfsToggleState();
  }
});

// Wire up cross-module callbacks
initSettingsEffects(onSettingsChanged);
setOnLoadTarget(loadTarget);
setLoadTargetHandler(loadTarget);
setReloadHandler(reloadPage);
setHardReloadHandler(hardReloadPage);
// autocomplete passes `loadTarget`'s own options through (a picked suggestion
// is a `commitsAddressBar` navigation), so this stays a plain adapter.
setOnNavigate((url, options) => loadTarget(url, null, null, options));
// Escape ownership between the two handlers bound to the address input:
// while a suggestion is previewed, autocomplete.js takes the press. #310.
setSuggestionPreviewProbe(isSuggestionPreviewActive);
setOnHistoryRecorded(refreshAutocompleteCache);
setOnOpenHistory(() => loadTarget('freedom://history'));
// Both Downloads entry points — the hamburger row and the shelf's Full
// Download History action — share the internal-page singleton the application
// menu's Downloads item already reaches through `tab:new-with-url`: an
// existing freedom://downloads tab is focused instead of duplicated. #326
const openDownloadsPage = () => openOrFocusInternalPage('downloads');
setOnOpenDownloads(openDownloadsPage);
setOnOpenDownloadsPage(openDownloadsPage);
setOnNewTab(() => createTab());
setOnOpenRadicleUrl((url) => loadTarget(url));
electronAPI.onAutomationNavigate?.(({ rendererTabId, url }) => {
  const tab = getTabById(rendererTabId);
  if (!tab?.webview) return false;
  loadTarget(url, null, tab.webview);
  return true;
});
electronAPI.onAutomationStopLoading?.(({ rendererTabId }) => {
  const tab = getTabById(rendererTabId);
  if (tab?.webview) stopPageLoading(tab.webview);
});
electronAPI.onAutomationCreateTab?.(({ url }) => {
  // Main registers the new page with its conversation after creation. Keep it
  // backgrounded until that projection arrives instead of leaving full view.
  const deferUntilProjected = document.body.classList.contains('agent-first-mode');
  return createTab(url, { background: deferUntilProjected, deferUntilProjected })?.id || null;
});
electronAPI.onAutomationCloseTab?.(({ rendererTabId }) => {
  if (!getTabById(rendererTabId)) return false;
  closeTab(rendererTabId, { focus: false });
  return !getTabById(rendererTabId);
});
electronAPI.onAutomationFocusTab?.(({ rendererTabId }) => {
  if (!getTabById(rendererTabId)) return false;
  // Agent switches its working page without taking the user's keyboard focus.
  switchTab(rendererTabId, { focus: false });
  return true;
});
// When any popover/menu opens, dismiss other transient surfaces so we
// don't end up with the autocomplete dropdown or any of the address bar's
// three no-backdrop surfaces -- the ENS trust popover, the permission
// indicator's popover and the GitHub-bridge panel -- stacked on top of the
// nodes/main menu.
//
// Every module that raises the backdrop for a menu chains this: the
// hamburger and Nodes menus, the tab and bookmark context menus, the chrome
// input menu, and the page context menu -- that last one raised from inside
// the guest rather than from the chrome, which is how it was the one raiser
// left off the chain (#67). The autocomplete dropdown is the deliberate
// exception: it is the address bar's own surface and sits alongside the
// three, so the backdrop *it* raises resets them on `mousedown` instead
// (`closeAllOverlays`).
const onAnyMenuOpening = () => {
  hideAutocomplete();
  closeTrustPopover();
  closePermissionPopover();
  closePopupBlockedPopover();
  closeGatewayOfferPopover();
  closeGithubBridgePanel();
  closeAgentPrivacy();
  closeAgentDictationMenu();
};
setOnMenuOpening(onAnyMenuOpening);
setOnTabContextMenuOpening(onAnyMenuOpening);
setOnBookmarkContextMenuOpening(onAnyMenuOpening);

// Initialize platform-specific UI adjustments
async function initPlatformUI() {
  const platform = await electronAPI.getPlatform();
  document.body.classList.toggle('platform-mac', platform === 'darwin');

  if (platform === 'linux') {
    // The window is only frameless when the user opts in to tabs-in-titlebar;
    // with the OS frame the system provides the controls, so skip the custom ones.
    const settings = await electronAPI.getSettings().catch(() => ({}));
    if (settings.tabsInTitlebar !== true) return;

    // Frameless on Linux: show + wire the in-app window controls
    document.getElementById('window-controls')?.classList.add('visible');

    // Respect the desktop's button layout (GNOME defaults to close-only). Drop
    // buttons the layout omits. Use .remove() — .window-control-btn's display:flex
    // overrides the [hidden] attribute. null layout (non-GNOME) keeps all three.
    const layout = await electronAPI.getWindowButtonLayout().catch(() => null);
    if (layout) {
      if (!layout.minimize) document.getElementById('minimize-btn')?.remove();
      if (!layout.maximize) document.getElementById('maximize-btn')?.remove();
    }

    document
      .getElementById('minimize-btn')
      ?.addEventListener('click', () => electronAPI.minimizeWindow());
    document
      .getElementById('maximize-btn')
      ?.addEventListener('click', () => electronAPI.maximizeWindow());
    document
      .getElementById('close-btn')
      ?.addEventListener('click', () => electronAPI.closeWindow());

    // Double-click the bare titlebar to toggle maximize (native behavior)
    document.querySelector('.title-bar')?.addEventListener('dblclick', (e) => {
      if (e.target.closest('.no-drag, button, .tab')) return; // ponytail: only bare titlebar
      electronAPI.maximizeWindow();
    });
  }
}

function initExternalNodeCandidatesModal() {
  const modal = document.getElementById('external-node-candidates-modal');
  const list = document.getElementById('external-node-candidates-list');
  const submitBtn = document.getElementById('external-node-candidates-submit');
  const managedBtn = document.getElementById('external-node-candidates-managed');
  const closeBtn = document.getElementById('external-node-candidates-close');
  if (!modal || !list) return;

  let currentRequestId = null;
  let currentCandidates = [];
  let hasResponded = false;
  let promptActive = false;
  const pendingRequests = [];

  const closeModal = () => {
    if (modal.open && typeof modal.close === 'function') {
      modal.close();
    } else {
      modal.removeAttribute('open');
    }
  };

  const choicesForAll = (choice) =>
    Object.fromEntries(currentCandidates.map((candidate) => [candidate.protocol, choice]));

  const showNextPrompt = () => {
    if (promptActive || !pendingRequests.length) return;
    openPrompt(pendingRequests.shift());
  };

  const resetPrompt = () => {
    currentRequestId = null;
    currentCandidates = [];
    hasResponded = false;
    promptActive = false;
    setTimeout(showNextPrompt, 0);
  };

  const sendDecision = (choices) => {
    if (!currentRequestId || hasResponded) return;
    hasResponded = true;
    electronAPI.resolveExternalNodeCandidates?.({
      requestId: currentRequestId,
      choices,
    });
    closeModal();
    resetPrompt();
  };

  const keepManagedForAll = () => {
    sendDecision(choicesForAll('managed'));
  };

  const renderCandidates = (candidates) => {
    list.textContent = '';
    for (const candidate of candidates) {
      const row = document.createElement('div');
      row.className = 'external-node-row';
      row.dataset.protocol = candidate.protocol;

      const details = document.createElement('div');
      details.className = 'external-node-details';

      const name = document.createElement('p');
      name.className = 'external-node-name';
      name.textContent = candidate.label || candidate.protocol;

      const endpoints = document.createElement('div');
      endpoints.className = 'external-node-endpoints';
      for (const endpoint of candidate.endpoints || []) {
        const code = document.createElement('code');
        code.textContent = endpoint;
        endpoints.append(code);
      }

      const choice = document.createElement('div');
      choice.className = 'external-node-choice';
      choice.setAttribute('role', 'radiogroup');
      choice.setAttribute('aria-label', `${name.textContent} node choice`);

      const radioName = `external-node-${candidate.protocol}`;
      for (const option of [
        { value: 'managed', label: 'Keep Managed' },
        { value: 'external', label: 'Use External' },
      ]) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = radioName;
        input.value = option.value;
        input.checked = option.value === 'managed';
        const text = document.createElement('span');
        text.textContent = option.label;
        label.append(input, text);
        choice.append(label);
      }

      details.append(name, endpoints);
      // What the user gives up by choosing the external node (IPFS: content is
      // no longer verified by Freedom). Supplied per candidate by the main
      // process, so the prompt and the message-box fallback say the same thing.
      if (candidate.trustNote) {
        const trustNote = document.createElement('p');
        trustNote.className = 'external-node-trust-note';
        trustNote.textContent = candidate.trustNote;
        details.append(trustNote);
      }
      row.append(details, choice);
      list.append(row);
    }
  };

  const submitChoices = () => {
    const choices = {};
    for (const candidate of currentCandidates) {
      const checked = list.querySelector(
        `.external-node-row[data-protocol="${candidate.protocol}"] input:checked`
      );
      choices[candidate.protocol] = checked?.value === 'external' ? 'external' : 'managed';
    }
    sendDecision(choices);
  };

  function openPrompt(payload = {}) {
    promptActive = true;
    currentRequestId = payload.requestId || null;
    currentCandidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    hasResponded = false;
    if (!currentRequestId) {
      resetPrompt();
      return;
    }
    if (!currentCandidates.length) {
      sendDecision({});
      return;
    }
    renderCandidates(currentCandidates);
    if (!modal.open && typeof modal.showModal === 'function') {
      modal.showModal();
    } else {
      modal.setAttribute('open', '');
    }
  }

  const handleExternalNodeCandidates = (payload = {}) => {
    pendingRequests.push(payload);
    showNextPrompt();
  };

  externalNodeCandidatesHandler = handleExternalNodeCandidates;
  while (queuedExternalNodeCandidatePayloads.length) {
    handleExternalNodeCandidates(queuedExternalNodeCandidatePayloads.shift());
  }

  submitBtn?.addEventListener('click', submitChoices);
  managedBtn?.addEventListener('click', keepManagedForAll);
  closeBtn?.addEventListener('click', keepManagedForAll);
  modal.addEventListener('cancel', (event) => {
    event.preventDefault();
    keepManagedForAll();
  });
  modal.addEventListener('click', (event) => {
    if (event.target === modal) keepManagedForAll();
  });
}

async function initProfileIndicator() {
  const indicator = document.getElementById('profile-menu-btn');
  const nameEl = document.getElementById('profile-current-name');
  const menuWrap = document.getElementById('profile-menu-wrap');
  const menu = document.getElementById('profile-menu');
  const profileList = document.getElementById('profile-menu-list');
  const createBtn = document.getElementById('profile-create-btn');
  const manageBtn = document.getElementById('profile-manage-btn');
  const menuStatus = document.getElementById('profile-menu-status');
  const createModal = document.getElementById('profile-create-modal');
  const createForm = document.getElementById('profile-create-form');
  const createNameInput = document.getElementById('profile-create-name');
  const createSubmitBtn = document.getElementById('profile-create-submit');
  const createCancelBtn = document.getElementById('profile-create-cancel');
  const createCloseBtn = document.getElementById('profile-create-close');
  const createStatus = document.getElementById('profile-create-status');
  if (!indicator || !nameEl) return;

  let activeProfile = null;
  let creatingProfile = false;

  // Hiding routes through menus.js so every close path — this one, the
  // hamburger closing, and a sibling row being hovered/focused (#301) — leaves
  // exactly the same state behind (hidden, aria-expanded, row highlight).
  const setMenuOpen = (open) => {
    if (!menu) return;
    if (!open) {
      hideProfileFlyout();
      return;
    }
    menu.hidden = false;
    // Keep the Profiles row highlighted while its flyout is up, the way a
    // hovered row is — otherwise nothing says which row owns the flyout.
    menuWrap?.classList.add('flyout-open');
    indicator.setAttribute('aria-expanded', 'true');
    // Position it against the Profiles row and bound it to the viewport —
    // it is `position: fixed` so the hamburger's own scrolling can't clip
    // it (#324). Anchoring lives with hiding, in menus.js.
    anchorProfileFlyout();
  };

  const setMenuStatus = (message, kind = '') => {
    if (!menuStatus) return;
    menuStatus.textContent = message || '';
    menuStatus.className = 'menu-flyout-status' + (kind ? ` ${kind}` : '');
    menuStatus.hidden = !message;
  };

  const openProfilesManager = () => {
    closeAllMenus();
    // Open the manager in its own tab, or focus the tab that already has it.
    openOrFocusInternalPage('profiles');
  };

  const setCreateStatus = (message, kind = '') => {
    if (!createStatus) return;
    createStatus.textContent = message || '';
    createStatus.className = 'modal-status' + (kind ? ` ${kind}` : '');
    createStatus.hidden = !message;
  };

  const setCreateBusy = (busy) => {
    creatingProfile = busy;
    if (createSubmitBtn) createSubmitBtn.disabled = busy;
    if (createCancelBtn) createCancelBtn.disabled = busy;
    if (createCloseBtn) createCloseBtn.disabled = busy;
    if (createNameInput) createNameInput.disabled = busy;
  };

  const closeCreateModal = () => {
    if (creatingProfile || !createModal) return;
    if (createModal.open && typeof createModal.close === 'function') {
      createModal.close();
    } else {
      createModal.removeAttribute('open');
    }
  };

  const openCreateModal = () => {
    closeAllMenus();
    setCreateBusy(false);
    setCreateStatus('', '');
    if (createNameInput) createNameInput.value = '';
    if (createModal && !createModal.open && typeof createModal.showModal === 'function') {
      createModal.showModal();
    } else if (createModal) {
      createModal.setAttribute('open', '');
    }
    requestAnimationFrame(() => {
      createNameInput?.focus();
    });
  };

  const renderProfileList = (profiles = []) => {
    if (!profileList) return;
    profileList.textContent = '';

    const registeredProfiles = profiles.filter((profile) => profile?.isUnregistered !== true);
    const rows = registeredProfiles.length
      ? registeredProfiles
      : activeProfile
        ? [activeProfile]
        : [];

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'menu-flyout-empty';
      empty.textContent = 'No profiles available';
      profileList.append(empty);
      return;
    }

    for (const profile of rows) {
      const isCurrent = profile?.isActive === true || profile?.id === activeProfile?.id;
      const displayName = profile?.displayName || profile?.id || 'Unnamed profile';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'menu-item';
      button.setAttribute('role', 'menuitem');
      button.disabled = isCurrent;
      if (isCurrent) button.setAttribute('aria-current', 'true');

      // Leading check gutter (reuses .menu-item-icon) so names align with the
      // hamburger's Profiles row; only the current profile shows the ✓.
      const check = document.createElement('span');
      check.className = 'menu-item-icon menu-item-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = isCurrent ? '✓' : '';

      const label = document.createElement('span');
      label.className = 'menu-item-label';
      label.textContent = displayName;
      // Recover the full name on hover when the label clips to "…", using the
      // app-wide hover tooltip (shared appear delay) rather than native `title`.
      bindHoverTooltip(label, (el) => (el.scrollWidth > el.clientWidth ? displayName : ''));

      button.append(check, label);

      if (!isCurrent) {
        button.addEventListener('click', async () => {
          // The disabled row is the in-progress feedback; deliberately no
          // "Opening…" status line — it renders as a stray item at the bottom
          // of the flyout and now lingers because the open awaits a real focus
          // ack. Only surface the error case below.
          button.disabled = true;
          try {
            const result = await electronAPI.openProfile?.(profile.id);
            if (!result?.success) {
              throw new Error(result?.error?.message || 'Profile could not be opened');
            }
            // Switching focuses/opens the target profile's own window; dismiss
            // the whole hamburger here rather than just collapsing the flyout.
            closeAllMenus();
          } catch (err) {
            setMenuStatus(err?.message || 'Profile could not be opened', 'error');
          } finally {
            // Always re-enable: on failure so the user can retry, on success so
            // the row isn't left stuck disabled when the menu is reopened.
            button.disabled = false;
          }
        });
      }

      profileList.append(button);
    }
  };

  const refreshProfileList = async () => {
    if (!profileList) return;
    setMenuStatus('', '');
    try {
      const result = await electronAPI.listProfiles?.();
      if (!result?.success) {
        throw new Error(result?.error?.message || 'Profile list unavailable');
      }
      renderProfileList(result.profiles || []);
    } catch (err) {
      renderProfileList(activeProfile ? [activeProfile] : []);
      setMenuStatus(err?.message || 'Profile list unavailable', 'error');
    }
  };

  // macOS/Chrome-style submenu: open after a short hover delay. It does NOT
  // close on plain mouse-out; it stays until something dismisses it: a pointer
  // or focus landing anywhere in the hamburger outside this wrapper — a sibling
  // row, a divider, or the dropdown's own padding (menus.js, #301; the pointer
  // path waits out SUBMENU_CLOSE_DELAY_MS, focus closes at once) — a click
  // outside (handled below), or the hamburger closing. The flyout is a child of
  // #menu-dropdown, so the hamburger's outside-click handler treats flyout
  // clicks as inside — the hamburger stays open with it. Timing lives in the
  // shared attachSubmenuHover helper.
  const openFlyout = () => {
    // Don't open while the hamburger itself is closed (the dropdown — and thus
    // this wrapper — isn't rendered), e.g. if a hover open-timer fires just
    // after the menu was dismissed.
    if (!menuWrap || menuWrap.offsetParent === null) return;
    if (menu?.hidden !== false) {
      setMenuOpen(true);
      refreshProfileList();
    }
  };

  const flyoutHover = attachSubmenuHover(menuWrap, {
    open: openFlyout,
    closeOnLeave: false,
  });

  closeProfileMenu = () => {
    flyoutHover.cancel();
    setMenuOpen(false);
  };

  // Click opens immediately (keyboard/tap), bypassing the hover delay; it never
  // toggles closed while the cursor is over the row.
  indicator.addEventListener('click', flyoutHover.openNow);

  // The flyout no longer closes on mouse-out, so dismiss it on click-out: a
  // click inside the wrapper (trigger or flyout) keeps it open; a click
  // anywhere else in the hamburger collapses just the flyout. Clicks fully
  // outside the hamburger are handled in menus.js, which hides the flyout when
  // the dropdown closes. Pointerdown (not click) so the dismissal isn't
  // pre-empted by a row that closes the whole menu on click.
  document.addEventListener('pointerdown', (event) => {
    if (menu?.hidden !== false) return;
    if (menuWrap?.contains(event.target)) return;
    flyoutHover.cancel();
    setMenuOpen(false);
  });

  // Also dismiss when the window is deactivated (e.g. alt-tab), matching the
  // app's other transient menus (bookmarks, tab/context menus, autocomplete)
  // and the old profile menu's behaviour — the flyout shouldn't linger over an
  // inactive window. A `<webview>` guest taking the keyboard is not that: it
  // raises the same `blur` while the window is still active (#328).
  onWindowDeactivated(() => {
    if (menu?.hidden !== false) return;
    closeProfileMenu();
  });

  createBtn?.addEventListener('click', openCreateModal);
  manageBtn?.addEventListener('click', openProfilesManager);
  createCancelBtn?.addEventListener('click', closeCreateModal);
  createCloseBtn?.addEventListener('click', closeCreateModal);
  createModal?.addEventListener('cancel', (event) => {
    if (creatingProfile) event.preventDefault();
  });
  createModal?.addEventListener('click', (event) => {
    if (event.target === createModal) closeCreateModal();
  });
  createForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (creatingProfile) return;

    const displayName = createNameInput?.value.trim();
    if (!displayName) {
      setCreateStatus('Enter a profile name.', 'error');
      createNameInput?.focus();
      return;
    }

    setCreateBusy(true);
    setCreateStatus('Creating profile…', 'success');
    try {
      const createResult = await electronAPI.createProfile?.({ displayName });
      if (!createResult?.success) {
        throw new Error(createResult?.error?.message || 'Profile could not be created');
      }

      const profile = createResult.profile;
      const profileId = profile?.id;
      if (!profileId) {
        throw new Error('Profile was created but no profile id was returned');
      }

      setCreateStatus(`Opening ${profile.displayName || displayName}…`, 'success');
      const openResult = await electronAPI.openProfile?.(profileId);
      if (!openResult?.success) {
        throw new Error(
          openResult?.error?.message || 'Profile was created but could not be opened'
        );
      }

      setCreateBusy(false);
      closeCreateModal();
      refreshProfileList();
    } catch (err) {
      setCreateStatus(err?.message || 'Profile could not be created', 'error');
      setCreateBusy(false);
      createNameInput?.focus();
    }
  });
  // The native menu and the manager page open this same create modal via a
  // main→renderer round trip, regardless of which tab/page is active.
  electronAPI.onShowCreateProfileModal?.(() => openCreateModal());

  const renderProfile = (profile) => {
    activeProfile = profile;
    const label = profile?.displayName || profile?.id;
    if (!label) return;

    nameEl.textContent = label;
    indicator.title = profile?.isDev ? `${label} (dev)` : label;
    if (menu?.hidden === false) refreshProfileList();
  };

  electronAPI.onProfileUpdated?.(renderProfile);

  try {
    const profile = await electronAPI.getActiveProfile?.();
    renderProfile(profile);
  } catch (err) {
    pushDebug(`[profile] Failed to load active profile: ${err?.message || err}`);
  }
}

// Close all menus and context menus
const closeAllMenus = () => {
  closeAgentDictationMenu();
  closeMenus();
  closeProfileMenu();
  hideTabContextMenu();
  hideBookmarkContextMenu();
  hidePageContextMenu();
  hideChromeInputContextMenu();
};

// Close everything including autocomplete and the address bar's three
// no-backdrop surfaces (used by backdrop). The backdrop is the neutral surface:
// a press on it resets every transient overlay, the mirror of
// `onAnyMenuOpening` chaining the same set.
//
// None of the three -- the trust popover, the permission indicator's popover
// and the GitHub-bridge panel -- raises a backdrop of its own, so any of them
// can still be open under one another surface raised. Autocomplete is the
// reachable case, since its `show()` closes the menus but, unlike every other
// raiser, none of these. Closing them here, on the backdrop's `mousedown`, is
// also what stops their dismissal depending on the document `click` listeners
// (navigation.js for the trust popover, site-permissions-ui.js for the
// permission one, github-bridge-ui.js for the panel): a press on the backdrop
// released inside the guest produces no `click` in this document at all (the
// pointer moves into the `<webview>`'s own frame, so the embedder never sees
// the `mouseup`), which left the surface stranded with no menu, no dropdown and
// no highlight on the control it hangs off. #67
const closeAllOverlays = () => {
  closeAllMenus();
  hideAutocomplete();
  closeTrustPopover();
  closePermissionPopover();
  closePopupBlockedPopover();
  closeGatewayOfferPopover();
  closeGithubBridgePanel();
  closeAgentPrivacy();
};

// Listen for close menus from main process (e.g., system menu clicked)
// Don't close autocomplete here - mirrors browser behavior where address bar stays open
electronAPI.onCloseMenus?.(closeAllMenus);

// The window's full-screen state (#78): listened for now, before start-up's
// first await, so main's did-finish-load report can't land unheard. It is
// held until initBrowserFullscreen below applies it.
listenForFullscreenChanges();

// Internal pages can deep-link into the sidebar publish-setup checklist.
electronAPI.onOpenPublishSetup?.(openPublishSetupFromPage);
// A page's Swarm write that main answered failed because publishing isn't
// set up: the setup screen, naming the site, as for the chrome's own path.
electronAPI.onPublishSetupNeeded?.((payload) => {
  if (typeof payload?.origin === 'string' && payload.origin) routeToPublishSetup(payload.origin, payload.reason ?? null);
});

// Initialize update notification toast
function initUpdateNotifications() {
  const toast = document.getElementById('update-toast');
  const message = document.getElementById('update-toast-message');
  const actionBtn = document.getElementById('update-toast-action');
  const closeBtn = document.getElementById('update-toast-close');

  if (!toast || !message || !actionBtn || !closeBtn) return;

  let autoHideTimeout = null;

  const showToast = (text, showAction = false, actionLabel = 'Install now') => {
    message.textContent = text;
    actionBtn.hidden = !showAction;
    actionBtn.textContent = actionLabel;
    actionBtn.disabled = false;
    toast.hidden = false;

    // Clear any existing timeout
    if (autoHideTimeout) clearTimeout(autoHideTimeout);

    // Auto-hide after 8 seconds (unless action button is shown)
    if (!showAction) {
      autoHideTimeout = setTimeout(() => hideToast(), 8000);
    }
  };

  const hideToast = () => {
    toast.hidden = true;
  };

  closeBtn.addEventListener('click', hideToast);

  actionBtn.addEventListener('click', () => {
    actionBtn.textContent = 'Installing…';
    actionBtn.disabled = true;
    electronAPI.restartAndInstallUpdate?.();
  });

  // Listen for update notifications from main process. updater.js only sends
  // `ready` (a downloaded update to install); checking, progress and
  // up-to-date results show in Settings → About Freedom → Updates, not as a
  // toast (#918), so any other type is ignored here.
  electronAPI.onUpdateNotification?.((data) => {
    pushDebug(`[update] Received notification: ${data.type}`);
    if (data.type === 'ready') {
      showToast(data.message, true, data.actionLabel || 'Install now');
    }
  });
}

// Listen for open-url-new-tab custom event from context menu.
// `detail.background` opens the tab behind the current one (a Ctrl/Cmd-clicked
// "Search <Engine> for …", #330); every other emitter leaves it unset and gets
// the foreground tab it always got.
document.addEventListener('open-url-new-tab', (e) => {
  const url = e.detail?.url;
  if (url) {
    createTab(url, { background: e.detail?.background === true });
  }
});

// Initialize all modules
window.addEventListener('DOMContentLoaded', async () => {
  // First, and synchronously: every sidebar sub-screen's Back button and
  // title only exist once this has run, and the init*() calls below cache
  // them by id.
  renderSubscreenHeaders();

  try {
    applySettingsToState(await electronAPI.getSettings());
  } catch {
    applySettingsToState(null);
  }
  window.addEventListener('settings:updated', (event) => {
    applySettingsToState(event.detail);
  });

  initShortcuts(); // Live shortcut bindings — before any keydown consumers
  // Every chrome popover bounds itself to the viewport and scrolls inside
  // instead of growing past it (#324); this installs the window-level half.
  initPopoverBounds();
  initMenuBackdrop(closeAllOverlays);
  initMenus();
  initAntUi();
  initIpfsUi();
  initMyotisUi();
  initSwarmMessagesNotice();
  initRadicleUi();
  initRadicleRepairUi();
  initTorUi();
  initGithubBridgeUi();
  document.getElementById('settings-btn')?.addEventListener('click', () => {
    closeMenus();
    loadTarget('freedom://settings');
  });
  initUpdateStatusUi({
    closeMenus,
    openSettings: () => loadTarget('freedom://settings/about/updates'),
  });
  initBookmarks();
  initBrowserFullscreen({
    setSidebarConcealed: setFullscreenConcealed,
    closeMenus: closeAllOverlays,
    subscribeTabs: subscribeTabPresentation,
  }); // Full screen hides the chrome (#78)
  initNavigation(); // Sets up event handler with tabs module
  initSitePermissionsUi(); // Permission prompt + address-bar indicator
  initPasskeyChooserUi(); // Passkey chooser (#5)
  initScreenSharePicker(); // Screen sharing picker (#951)
  initPopupBlockerUi(); // Pop-up-blocked address-bar icon (#442)
  // "Open without gateway" pill (#70). Before initTabs, so the first tab's
  // webview is watched too. The pill's open is a chrome action on the active
  // tab; the "always" redirect is the tab's own navigation continuing, so it
  // leaves an address-bar draft alone like any page-driven one.
  initGatewayOfferUi({
    navigate: (url, webview, { auto }) =>
      loadTarget(url, null, webview, auto ? { pageInitiated: true } : {}),
  });
  // Markdown button (#1035). Before initTabs too, for the first tab.
  initMarkdownViewUi();
  initLinkStatus();
  initFindBar({
    getActiveWebview,
    restoreFocus: (webview) => {
      const interlock = document.getElementById('agent-page-interlock');
      // `.held` is an idle Agent-held tab: only a take-over pill shows and the
      // page stays usable, so focus goes back to the page. Parking it on the
      // page-sized trigger would make the next Space/Enter claim the tab.
      if (interlock && !interlock.hidden && !interlock.classList.contains('held')) {
        // Find is read-only; closing it must not bypass Take over by giving
        // the guest keyboard input while Agent is still controlling it.
        document.getElementById('agent-page-lock-trigger')?.focus();
      } else webview.focus();
    },
  }); // In-page find bar (Cmd/Ctrl+F)
  initTabs(); // Creates first tab and starts loading home page
  initAgentUi({
    openSettings: (route = 'ai') => openOrFocusInternalPage('settings', route),
    onMenuOpening: onAnyMenuOpening,
    getActiveTab,
    getOpenTabs: getTabPresentation,
    createWorkspaceViewerTab,
    closeViewerTab: closeTab,
    isTabAgentOwned,
    setAgentControlledTab,
    setAgentTabCustody,
    setAgentTabClaimHandler,
    setTabStripProjection,
    releasePendingProjectedTabs,
    setWorkspaceNavigationProjection: setAgentWorkspaceNavigationProjection,
    setWorkspaceNavigationEditable: setAgentWorkspaceNavigationEditable,
    subscribeTabPresentation,
    switchTab,
    openLinkInNewTab: (url, { background } = {}) =>
      openInNewTabWithTarget(url, null, { background }),
    openStartPage: () => createTab(),
  }); // Embedded Pi agent panel
  initAutocomplete(); // Address bar autocomplete
  initPageContextMenu({
    onOpening: onAnyMenuOpening,
    onReload: hardReloadPage,
    isActiveTabAgentOwned: () => isTabAgentOwned(getActiveTab()?.id),
  }); // Page context menu for webviews
  // Cut/Copy/Paste/Select All for every editable chrome text field — the
  // address bar, the find bar and the bookmark-edit dialog (#316). Passed in
  // explicitly rather than left to the module's fallback so the list of chrome
  // inputs is visible at the one call site that owns it.
  initChromeInputContextMenu({
    onOpening: onAnyMenuOpening,
    inputs: CHROME_INPUT_IDS.map((id) => document.getElementById(id)),
  });
  initOnboarding(); // Identity onboarding wizard
  initSidebar(); // Identity & wallet sidebar
  initWalletUi(); // Wallet & identity display in sidebar
  initPagePrompts(); // Main's prompts for page requests, and their badges (0011 PRQ-4)
  initLedgerHashOnlyNotice(); // A Ledger's hash-only warning over a tab (design 0016, Q23)
  initRadicleConsent(); // Radicle provider consent subscreen (sidebar)
  initRadicleAlias(); // Radicle alias display/editing in the Nodes tab
  loadBookmarks();
  initExternalNodeCandidatesModal();
  initPlatformUI();
  initProfileIndicator();
  initUpdateNotifications();
  initDownloadsUi(); // Download shelf cards (bottom-right)
});

/**
 * Site Permissions UI
 *
 * Two chrome surfaces for per-site web permissions (camera, mic,
 * notifications, clipboard-read, geolocation, MIDI, and opening an
 * external-protocol link — `external:<scheme>`, one key per scheme, #406):
 *
 * 1. The permission prompt anchored under the address bar. Main queues
 *    requests per requesting webContents (tab) and sends one per tab at
 *    a time over `permissions:prompt-request`; each payload carries the
 *    requesting webview's webContents id (`guestId`) and is only shown
 *    while that tab is the active one — a background tab's request is
 *    held and surfaces when the user switches to it. The answer goes
 *    back via `permissions:prompt-response`. Dismissing (Esc, clicking
 *    away) denies once without recording anything — until the third
 *    dismissal in a row for the same site + permission, which main
 *    embargoes for the rest of the run so the page cannot re-raise the
 *    prompt indefinitely (#364). Navigation-driven
 *    invalidation is owned by main: it watches the REQUESTING
 *    webContents and withdraws its prompts via
 *    `permissions:prompt-cancel`, so navigating the active tab never
 *    dismisses a background tab's pending request.
 *
 * 2. The address-bar indicator + popover: a small icon when the current
 *    site holds granted permissions (or an embargoed one), listing
 *    decisions with quick revoke. Mirrors the ENS trust shield's popover
 *    interaction pattern. Both the list and its Remove are scoped to the
 *    window they are shown in: main answers `permissions:get-for-origin`
 *    from the asking window's own tier, and `sitePermissions.revoke` is
 *    marked window-scoped in the preload so a Remove clicked in a private
 *    window cannot clear the normal profile's run-scoped decision, or
 *    vice versa (#365, #366). Profile-wide removal is Settings > Site
 *    Permissions.
 */

import { getActiveWebview, getDisplayUrlForWebview } from './tabs.js';
import { getPermissionKey } from './origin-utils.js';
import { isModalDialogOpen } from './modal-dialog.js';
import { pushDebug } from './debug.js';
import { boundPopoverToViewport } from './popover-bounds.js';

// Storage-key → human noun (indicator popover, settings mirror this).
const PERMISSION_LABELS = {
  camera: 'Camera',
  microphone: 'Microphone',
  notifications: 'Notifications',
  'clipboard-read': 'Clipboard reading',
  geolocation: 'Location',
  midi: 'MIDI devices',
  // Never prompted for: set by the pop-up-blocked icon's "Always allow"
  // (popup-blocker-ui.js, #442), listed and removed here like any grant.
  popups: 'Pop-ups',
  // File System Access (#671): what the user picked in a site's file or
  // folder dialog. Run-scoped, never stored.
  fileSystem: 'Files and folders you picked',
};

// Storage-key → prompt verb phrase ("example.com wants to <phrase>").
const PERMISSION_PHRASES = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  notifications: 'show notifications',
  'clipboard-read': 'read text and images from your clipboard',
  geolocation: 'know your location',
  midi: 'use your MIDI devices',
};

// External-protocol decisions are stored per scheme as `external:<scheme>`
// (src/main/external-protocol.js), so their label and phrase are built from
// the scheme rather than looked up.
const EXTERNAL_KEY_PREFIX = 'external:';
const externalScheme = (key) =>
  typeof key === 'string' && key.startsWith(EXTERNAL_KEY_PREFIX)
    ? key.slice(EXTERNAL_KEY_PREFIX.length)
    : null;

export const permissionLabel = (key) => {
  const scheme = externalScheme(key);
  if (scheme) return `Open ${scheme}: links`;
  return PERMISSION_LABELS[key] || key;
};

const permissionPhrase = (key, appName) => {
  const scheme = externalScheme(key);
  if (scheme) return `open ${scheme}: links in ${appName || 'another app'}`;
  return PERMISSION_PHRASES[key] || `use ${key}`;
};

/**
 * Build the "wants to …" phrase for a prompt's storage keys.
 * Camera + microphone collapse into one natural sentence; anything
 * else joins with "and".
 *
 * @param {string[]} keys
 * @param {string|null} [appName] - OS handler for an external-protocol request
 * @returns {string}
 */
export const describePermissionRequest = (keys = [], appName = null) => {
  const unique = [...new Set(keys)];
  if (unique.includes('camera') && unique.includes('microphone')) {
    const rest = unique.filter((k) => k !== 'camera' && k !== 'microphone');
    const phrases = ['use your camera and microphone', ...rest.map((k) => permissionPhrase(k, appName))];
    return phrases.join(' and ');
  }
  const phrases = unique.map((k) => permissionPhrase(k, appName));
  return phrases.join(' and ') || 'use a device';
};

/**
 * Caveat line shown under the prompt sentence, or null.
 * Geolocation gets an honesty note: Electron lacks Chromium's network
 * location service, so grants may still not produce a position.
 *
 * @param {string[]} keys
 * @returns {string|null}
 */
export const permissionRequestNote = (keys = []) => {
  if (keys.includes('geolocation')) {
    return 'Location may not work reliably in Freedom.';
  }
  return null;
};

// DOM references
let promptEl;
let promptOriginEl;
let promptActionEl;
let promptNoteEl;
let promptRememberLabel;
let promptRememberCheckbox;
let promptAllowBtn;
let promptBlockBtn;
let indicatorBtn;
let popoverEl;
let popoverTitleEl;
let popoverListEl;

// Prompt state. Requests are tab-scoped: each carries the requesting
// webview's webContents id (`guestId`) and only shows while that tab is
// active; requests for background tabs are held in `pendingPrompts`
// until the user switches to the requesting tab. os-denied notices are
// window-scoped and always eligible. Entries:
// {type: 'request'|'os-denied', ...payload}.
let pendingPrompts = [];
let noticeQueue = [];
let activePrompt = null;
// True while the passkey chooser holds the shared anchor (see
// `setPermissionPromptHeld`).
let promptHeld = false;

// Indicator state for the popover renderer.
let indicatorOrigin = null;
let indicatorDecisions = {};

const sitePermissions = () => window.sitePermissions;

const hidePromptElement = () => {
  if (promptEl) promptEl.hidden = true;
  activePrompt = null;
};

// webContents id of the active tab's webview, or null when unavailable
// (no tab yet, or the webview is not attached).
const activeGuestId = () => {
  const webview = getActiveWebview();
  if (!webview || typeof webview.getWebContentsId !== 'function') return null;
  try {
    return webview.getWebContentsId();
  } catch {
    return null;
  }
};

// Next prompt eligible for display: notices first (window-scoped), then
// the first held request whose requesting tab is the active one.
const takeNextPrompt = () => {
  if (noticeQueue.length > 0) return noticeQueue.shift();
  const guestId = activeGuestId();
  const index = pendingPrompts.findIndex(
    (p) => typeof p.guestId !== 'number' || p.guestId === guestId
  );
  if (index === -1) return null;
  return pendingPrompts.splice(index, 1)[0];
};

const showNextPrompt = () => {
  if (activePrompt || promptHeld || !promptEl) return;
  const next = takeNextPrompt();
  if (!next) return;
  activePrompt = next;

  const isNotice = activePrompt.type === 'os-denied' || activePrompt.type === 'notice';
  const keys = activePrompt.keys || activePrompt.permissions || [];

  if (isNotice) {
    const devices = keys.map((k) => permissionLabel(k).toLowerCase()).join(' and ');
    const notice =
      activePrompt.type === 'notice'
        ? activePrompt
        : {
            origin: '',
            text: `macOS is blocking Freedom's access to your ${devices || 'camera'}.`,
            note: 'Allow Freedom under System Settings → Privacy & Security, then try again.',
          };
    if (promptOriginEl) promptOriginEl.textContent = notice.origin || '';
    if (promptActionEl) {
      // The origin is its own bold span, as in a request's "<origin> wants to …".
      promptActionEl.textContent = notice.origin ? ` ${notice.text || ''}` : notice.text || '';
    }
    if (promptNoteEl) {
      promptNoteEl.textContent = notice.note || '';
      promptNoteEl.classList.toggle('hidden', !notice.note);
    }
    promptRememberLabel?.classList.add('hidden');
    promptBlockBtn?.classList.add('hidden');
    if (promptAllowBtn) promptAllowBtn.textContent = 'OK';
  } else {
    if (promptOriginEl) promptOriginEl.textContent = activePrompt.origin || 'This site';
    if (promptActionEl) {
      promptActionEl.textContent = ` wants to ${describePermissionRequest(keys, activePrompt.appName)}`;
    }
    const note = permissionRequestNote(keys);
    if (promptNoteEl) {
      promptNoteEl.textContent = note || '';
      promptNoteEl.classList.toggle('hidden', !note);
    }
    promptRememberLabel?.classList.remove('hidden');
    if (promptRememberCheckbox) promptRememberCheckbox.checked = true;
    promptBlockBtn?.classList.remove('hidden');
    if (promptAllowBtn) promptAllowBtn.textContent = 'Allow';
  }

  promptEl.hidden = false;
  // Shown first, then bounded: in a short window the prompt's own bottom would
  // otherwise be clipped by the pinned document rather than scrolled to, the
  // same rule its sibling `.permission-popover` follows (#328).
  promptEl.scrollTop = 0;
  boundPopoverToViewport(promptEl);
  pushDebug(
    isNotice
      ? `[permissions] showing ${activePrompt.type} notice (${keys.join('+')})`
      : `[permissions] prompt for ${activePrompt.origin}: ${keys.join('+')}`
  );
};

const respondToActivePrompt = (decision) => {
  if (!activePrompt) return;

  if (activePrompt.type === 'os-denied' || activePrompt.type === 'notice') {
    hidePromptElement();
    showNextPrompt();
    return;
  }

  const remember =
    decision !== 'dismiss' && promptRememberCheckbox ? promptRememberCheckbox.checked : false;
  const id = activePrompt.id;
  hidePromptElement();
  sitePermissions()
    ?.respondToPrompt({ id, decision, remember })
    .catch((err) => pushDebug(`[permissions] prompt response failed: ${err.message}`));
  showNextPrompt();
};

// Dismiss = deny once, nothing recorded (Esc, click-away). Safe to call
// when no prompt is showing.
const dismissActivePrompt = (reason = 'unknown') => {
  if (!activePrompt) return;
  pushDebug(`[permissions] prompt dismissed (${reason})`);
  respondToActivePrompt('dismiss');
};

const setPopoverOpen = (open) => {
  if (!popoverEl || !indicatorBtn) return;
  popoverEl.hidden = !open;
  indicatorBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    // A site with many remembered permissions must scroll inside the popover
    // rather than run off the bottom of the window (#324).
    popoverEl.scrollTop = 0;
    boundPopoverToViewport(popoverEl);
  }
};

/**
 * The passkey chooser (passkey-chooser-ui.js) is drawn at this prompt's
 * anchor. While it is up, the prompt is held: an active one goes back to the
 * front of its queue unanswered and nothing new is shown, so the prompt is
 * never on screen underneath the chooser where this module's document-level
 * click-away and Escape would answer it from a gesture aimed at the chooser.
 * Releasing shows the held prompt on the next task, never inline: release
 * happens inside the click or keydown that answered the chooser, and showing
 * it mid-dispatch would let that same event reach the click-away below.
 * The indicator popover opens at the same anchor, so it is closed for the
 * hold and the indicator does not reopen it until release: otherwise one
 * Escape aimed at the popover would also cancel the passkey sign-in.
 *
 * @param {boolean} held
 */
export const setPermissionPromptHeld = (held) => {
  if (held) {
    promptHeld = true;
    closePermissionPopover();
    if (activePrompt) {
      const queue =
        activePrompt.type === 'os-denied' || activePrompt.type === 'notice'
          ? noticeQueue
          : pendingPrompts;
      queue.unshift(activePrompt);
      hidePromptElement();
    }
    return;
  }
  if (!promptHeld) return;
  promptHeld = false;
  setTimeout(showNextPrompt, 0);
};

/**
 * Show a window-scoped notice in the prompt's place, with an OK button:
 * `origin` in bold, then `text`, and `note` below. Used by the screen-share
 * picker when it stops a page (#951).
 */
export const showPermissionNotice = ({ origin = '', text = '', note = '' } = {}) => {
  noticeQueue.push({ type: 'notice', origin, text, note });
  showNextPrompt();
};

// Public hook so the chrome's shared dismissal paths (index.js's
// `closeAllOverlays` on the menu backdrop, and `onAnyMenuOpening`) can put
// this popover away, the mirror of navigation.js' `closeTrustPopover`. Only
// the indicator popover: the prompt is deliberately held across every one of
// those gestures (see the click-away and blur handlers below), since closing
// it is an answer to the page, not a dismissal of chrome.
export const closePermissionPopover = () => {
  if (popoverEl && !popoverEl.hidden) {
    setPopoverOpen(false);
  }
};

const renderPopover = () => {
  if (!popoverEl || !popoverTitleEl || !popoverListEl) return;

  popoverTitleEl.textContent = indicatorOrigin || '';
  popoverListEl.textContent = '';

  for (const [key, entry] of Object.entries(indicatorDecisions)) {
    const row = document.createElement('div');
    row.className = 'permission-popover-row';

    const label = document.createElement('div');
    label.className = 'permission-popover-row-label';

    const name = document.createElement('div');
    name.className = 'permission-popover-row-name';
    name.textContent = permissionLabel(key);

    const status = document.createElement('div');
    status.className = 'permission-popover-row-status';
    const scope = entry.remembered ? '' : ' (this session)';
    if (entry.decision === 'allow') {
      status.textContent = `Allowed${scope}`;
    } else {
      // An embargoed permission (#364) is blocked for the rest of the run
      // because the prompt was dismissed three times, not because the user
      // chose Block — say so, or "Blocked (this session)" reads as a
      // decision they never made.
      status.textContent = entry.embargoed
        ? 'Blocked after repeated dismissals (this session)'
        : `Blocked${scope}`;
      status.classList.add('blocked');
    }

    label.appendChild(name);
    label.appendChild(status);

    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'permission-popover-revoke';
    // 'Remove' — the same verb Settings > Privacy and security > Site
    // Permissions uses for the same action ('Remove' / 'Remove site' /
    // 'Remove all'); see #226.
    revoke.textContent = 'Remove';
    revoke.setAttribute('aria-label', `Remove ${permissionLabel(key)} permission`);
    revoke.addEventListener('click', () => {
      const origin = indicatorOrigin;
      sitePermissions()
        ?.revoke(origin, key)
        .catch((err) => pushDebug(`[permissions] revoke failed: ${err.message}`));
    });

    row.appendChild(label);
    row.appendChild(revoke);
    popoverListEl.appendChild(row);
  }
};

/**
 * Recompute the indicator for the active tab's committed origin.
 * Shown when the site holds at least one granted permission (stored or
 * session-scoped), or one under the dismissal embargo; the popover lists
 * blocks too once open.
 */
const refreshIndicator = async () => {
  if (!indicatorBtn) return;

  const webview = getActiveWebview();
  const displayUrl = webview ? getDisplayUrlForWebview(webview) : '';
  const origin = displayUrl ? getPermissionKey(displayUrl) : null;

  if (!origin || !sitePermissions()?.getForOrigin) {
    indicatorOrigin = null;
    indicatorDecisions = {};
    indicatorBtn.classList.add('hidden');
    setPopoverOpen(false);
    return;
  }

  let decisions = {};
  try {
    decisions = (await sitePermissions().getForOrigin(origin)) || {};
  } catch (err) {
    pushDebug(`[permissions] getForOrigin failed: ${err.message}`);
  }

  indicatorOrigin = origin;
  indicatorDecisions = decisions;

  // The indicator shows for a site that holds a grant — and for one under
  // the dismissal embargo (#364), which is the only kind of block the user
  // never chose: the site simply stopped asking. The popover is where they
  // see why and lift it, so it has to be reachable. A Block they made
  // themselves keeps the status quo (no indicator); Settings > Site
  // Permissions lists those.
  const hasGrant = Object.values(decisions).some((entry) => entry?.decision === 'allow');
  const hasEmbargo = Object.values(decisions).some((entry) => entry?.embargoed === true);
  indicatorBtn.classList.toggle('hidden', !hasGrant && !hasEmbargo);

  if (!popoverEl?.hidden) {
    if (Object.keys(decisions).length === 0) {
      setPopoverOpen(false);
    } else {
      renderPopover();
    }
  }
};

export const initSitePermissionsUi = () => {
  promptEl = document.getElementById('permission-prompt');
  promptOriginEl = document.getElementById('permission-prompt-origin');
  promptActionEl = document.getElementById('permission-prompt-action');
  promptNoteEl = document.getElementById('permission-prompt-note');
  promptRememberLabel = document.getElementById('permission-prompt-remember-label');
  promptRememberCheckbox = document.getElementById('permission-prompt-remember');
  promptAllowBtn = document.getElementById('permission-prompt-allow');
  promptBlockBtn = document.getElementById('permission-prompt-block');
  indicatorBtn = document.getElementById('permission-indicator');
  popoverEl = document.getElementById('permission-popover');
  popoverTitleEl = document.getElementById('permission-popover-title');
  popoverListEl = document.getElementById('permission-popover-list');

  const api = sitePermissions();
  if (!api || !promptEl) {
    pushDebug('[permissions] site permissions UI unavailable (missing API or DOM)');
    return;
  }

  api.onPromptRequest((payload) => {
    if (!payload || typeof payload.id !== 'number') return;
    pendingPrompts.push({ type: 'request', ...payload });
    showNextPrompt();
  });

  // Main invalidated a request (its document navigated away or its
  // webContents died) — drop it without answering; main already denied.
  api.onPromptCancel?.((payload) => {
    const id = payload?.id;
    if (typeof id !== 'number') return;
    pendingPrompts = pendingPrompts.filter((p) => p.id !== id);
    if (activePrompt?.type === 'request' && activePrompt.id === id) {
      pushDebug('[permissions] prompt withdrawn by main (requester gone)');
      hidePromptElement();
      showNextPrompt();
    }
  });

  api.onOsDenied((payload) => {
    noticeQueue.push({ type: 'os-denied', ...(payload || {}) });
    showNextPrompt();
  });

  api.onChanged(() => {
    refreshIndicator();
  });

  promptAllowBtn?.addEventListener('click', () => respondToActivePrompt('allow'));
  promptBlockBtn?.addEventListener('click', () => respondToActivePrompt('deny'));

  indicatorBtn?.addEventListener('click', () => {
    if (!popoverEl) return;
    if (popoverEl.hidden) {
      // The passkey chooser holds the anchor (see `setPermissionPromptHeld`).
      if (promptHeld) return;
      renderPopover();
      setPopoverOpen(true);
    } else {
      setPopoverOpen(false);
    }
  });

  // Click-away / Esc dismissal, mirroring the trust popover's handlers.
  //
  // Both stand down while a modal <dialog> is up. A page can request a
  // permission at any moment — including while the bookmark editor, the
  // profile-create/external-node prompt or onboarding is open — and the
  // prompt then renders behind the dialog's top layer, inert and
  // un-answerable. Every gesture in that state is aimed at the dialog: a
  // click lands inside it (or on its backdrop), and the Escape is its own
  // close request. Acting on either would deny the page's request from a
  // press or click the user never aimed at the prompt, and the Escape's
  // `preventDefault()` would additionally cancel the dialog's close outright,
  // leaving it open. The prompt is held instead and becomes answerable the
  // moment the dialog is gone. See `isModalDialogOpen` and #306.
  document.addEventListener('click', (e) => {
    if (isModalDialogOpen()) return;
    if (activePrompt && !promptEl.hidden && !promptEl.contains(e.target)) {
      dismissActivePrompt('click-away');
    }
    if (popoverEl && !popoverEl.hidden) {
      if (!popoverEl.contains(e.target) && !(indicatorBtn && indicatorBtn.contains(e.target))) {
        setPopoverOpen(false);
      }
    }
  });

  // A press that actually dismisses the prompt or closes the indicator
  // popover is consumed (`preventDefault`), so navigation.js's window-level
  // Escape doesn't also stop an in-flight page load — Chrome closes the
  // innermost surface only. See #306.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (isModalDialogOpen()) return;
    const popoverOpen = Boolean(popoverEl && !popoverEl.hidden);
    if (activePrompt || popoverOpen) e.preventDefault();
    dismissActivePrompt('escape');
    if (popoverOpen) setPopoverOpen(false);
  });

  // Focus loss only closes the indicator popover — never the prompt.
  // The guest <webview> takes focus asynchronously while its page
  // activates, and pages typically request permissions right after
  // load, so dismissing on blur deny-onces the prompt the page just
  // triggered via the blur from its own load stealing focus. Keeping
  // the prompt pending across focus changes matches Chrome and
  // Firefox; it still dismisses on click-away in the chrome and Esc,
  // is withdrawn by main when the requesting document navigates or
  // dies, and grants nothing by itself.
  //
  // Deliberately the raw `blur`, not `onWindowDeactivated` (#328): this
  // popover raises no `#menu-backdrop`, so the guest-focus blur the shared
  // helper filters out is exactly the signal that dismisses it here.
  window.addEventListener('blur', () => {
    setPopoverOpen(false);
  });

  // Navigation-driven invalidation lives in main (it watches the
  // REQUESTING webContents and sends prompt-cancel), so an active-tab
  // navigation never touches a background tab's pending request. This
  // event only refreshes the address-bar indicator.
  document.addEventListener('navigation-completed', () => {
    refreshIndicator();
  });

  // Prompts are tab-scoped: when the requesting tab goes to the
  // background its prompt is held (unanswered) and re-surfaces when the
  // user switches back; switching TO a tab shows its held prompt.
  document.addEventListener('active-tab-changed', () => {
    if (activePrompt && activePrompt.type === 'request') {
      pendingPrompts.unshift(activePrompt);
      hidePromptElement();
    }
    setPopoverOpen(false);
    refreshIndicator();
    // Surface the incoming tab's held prompt on the next task, never
    // inline. switchTab() dispatches active-tab-changed synchronously
    // from the tab strip's click handler, so showing the prompt here
    // would put it on screen mid-dispatch — the very same click then
    // reaches the document click-away listener below (target = the tab
    // element, outside promptEl) and deny-onces the request before the
    // user ever sees it. Deferring lets the click dispatch finish first.
    setTimeout(showNextPrompt, 0);
  });

  refreshIndicator();
};

// Test-only: reset module state between cases.
export const _resetForTests = () => {
  promptHeld = false;
  pendingPrompts = [];
  noticeQueue = [];
  activePrompt = null;
  indicatorOrigin = null;
  indicatorDecisions = {};
};

/**
 * Passkey chooser (#5)
 *
 * A site's sign-in found several passkeys for it, and the user picks one or
 * cancels. Installed on every platform: on macOS they can be Touch ID
 * passkeys (Touch ID then confirms), and on Linux and Windows it serves a
 * roaming security key that holds several accounts for the site. Main
 * (src/main/passkeys.js) sends the request over `passkeys:chooser-request`
 * to the window hosting the requesting tab; like the permission prompt
 * (site-permissions-ui.js), whose panel and anchor it shares, it is shown only
 * while that tab is active and held while another tab is. Main withdraws it
 * over `passkeys:chooser-cancel` when the tab navigates or closes.
 *
 * Choosing a row answers with its credential id; Cancel and Escape answer
 * with none, which the page sees as a cancelled sign-in. A click elsewhere
 * leaves it open: the sign-in waits for an answer, and a stray click is not
 * one.
 *
 * The two never share the anchor at once: while the chooser is up, a pending
 * permission prompt is held (setPermissionPromptHeld), so the gesture that
 * answers the chooser cannot also reach the prompt's click-away or Escape and
 * dismiss a request the user never saw.
 */

import { getActiveWebview } from './tabs.js';
import { isModalDialogOpen } from './modal-dialog.js';
import { pushDebug } from './debug.js';
import { boundPopoverToViewport } from './popover-bounds.js';
import { setPermissionPromptHeld } from './site-permissions-ui.js';

let chooserEl;
let siteEl;
let listEl;
let cancelBtn;

// Requests held for background tabs, and the one on screen.
let pending = [];
let active = null;

const passkeysApi = () => window.passkeys;

/**
 * What a row shows for an account: the display name as its title and the
 * account name under it, either alone when that is all the site gave.
 *
 * @param {{name?: string|null, displayName?: string|null}} account
 * @returns {{title: string, subtitle: string|null}}
 */
export const accountLabels = (account) => {
  const displayName = account?.displayName || null;
  const name = account?.name || null;
  if (displayName) {
    return { title: displayName, subtitle: name && name !== displayName ? name : null };
  }
  return { title: name || 'Unnamed passkey', subtitle: null };
};

const activeGuestId = () => {
  const webview = getActiveWebview();
  if (!webview || typeof webview.getWebContentsId !== 'function') return null;
  try {
    return webview.getWebContentsId();
  } catch {
    return null;
  }
};

// `release` hands the anchor back to the permission prompt. A tab switch
// passes false and releases only after checking whether the incoming tab has
// a chooser of its own, so the prompt is not flashed in between.
const hide = ({ release = true } = {}) => {
  const wasActive = Boolean(active);
  if (chooserEl) chooserEl.hidden = true;
  listEl?.replaceChildren();
  active = null;
  if (wasActive && release) setPermissionPromptHeld(false);
};

const rows = () => (listEl ? [...listEl.children] : []);

const focusRow = (index) => {
  const all = rows();
  if (all.length === 0) return;
  const target = all[(index + all.length) % all.length];
  for (const row of all) {
    row.setAttribute('tabindex', row === target ? '0' : '-1');
    row.setAttribute('aria-selected', row === target ? 'true' : 'false');
  }
  target.focus();
};

const respond = (credentialId) => {
  if (!active) return;
  const id = active.id;
  hide();
  passkeysApi()
    ?.respondToChooser({ id, credentialId })
    .catch((err) => pushDebug(`[passkeys] chooser response failed: ${err.message}`));
  showNext();
};

const buildRow = (account, index) => {
  const { title, subtitle } = accountLabels(account);
  const row = document.createElement('div');
  row.className = 'ui-list-row ui-list-row--interactive';
  row.setAttribute('role', 'option');
  row.setAttribute('tabindex', index === 0 ? '0' : '-1');
  row.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
  row.setAttribute('data-test', 'passkey-chooser-account');

  const main = document.createElement('div');
  main.className = 'ui-list-row__main';
  const titleEl = document.createElement('strong');
  titleEl.className = 'ui-list-row__title';
  titleEl.textContent = title;
  main.appendChild(titleEl);
  if (subtitle) {
    const subtitleEl = document.createElement('span');
    subtitleEl.className = 'ui-list-row__subtitle';
    subtitleEl.textContent = subtitle;
    main.appendChild(subtitleEl);
  }
  row.appendChild(main);

  row.addEventListener('click', () => respond(account.credentialId));
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      respond(account.credentialId);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      focusRow(rows().indexOf(row) + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      focusRow(e.key === 'Home' ? 0 : rows().length - 1);
    }
  });
  return row;
};

function showNext() {
  if (active || !chooserEl) return;
  const guestId = activeGuestId();
  const index = pending.findIndex((request) => request.guestId === guestId);
  if (index === -1) return;
  active = pending.splice(index, 1)[0];
  setPermissionPromptHeld(true);

  if (siteEl) siteEl.textContent = active.relyingPartyId || 'this site';
  listEl.replaceChildren();
  active.accounts.forEach((account, i) => listEl.appendChild(buildRow(account, i)));

  chooserEl.hidden = false;
  chooserEl.scrollTop = 0;
  boundPopoverToViewport(chooserEl);
  // The page asked from a click inside the guest, which holds the keyboard;
  // focusing the first row is what lets Escape and the arrow keys reach here.
  focusRow(0);
  pushDebug(`[passkeys] chooser for ${active.relyingPartyId}: ${active.accounts.length} passkeys`);
}

// Chrome surfaces that close on Escape from a listener that runs *after* the
// chooser's, so their mark (`preventDefault`) is not yet set when the chooser
// sees the press. While one is open over the chooser, the press is its, and
// the chooser stands down until the next one — otherwise a single Escape
// would both close that surface and cancel the sign-in.
//
// - Address-bar popovers (`hidden` attribute). The permission popover is also
//   kept shut for the chooser's hold (setPermissionPromptHeld); the
//   pop-up-blocked (#442) and gateway-offer (#70) popovers can still be
//   opened over the chooser from their icons. Their listeners register on
//   `document` after this one.
// - The hamburger menu, its Profiles flyout and the Nodes menu: menus.js
//   handles their Escape on `window`, which a `document` listener always
//   precedes. Opening one is a click, which does not answer the chooser.
// - The tab and page context menus: their `document` listeners register
//   after this one (initTabs, initPageContextMenu run later in index.js).
//
// Not listed: Agent surfaces (mode menu, session context menu, model/
// approval/attachment popovers). agent-ui.js's Escape listener returns on
// `defaultPrevented`, so the chooser's mark already stops it closing them —
// no double action. They stay open while the sign-in is cancelled, all alike.
const LATER_ESCAPE_SURFACES = [
  ['permission-popover', 'hidden'],
  ['popup-blocked-popover', 'hidden'],
  ['gateway-offer-popover', 'hidden'],
  ['menu-dropdown', 'open'],
  ['profile-menu', 'hidden'],
  ['bee-menu-dropdown', 'open'],
  ['tab-context-menu', 'shown'],
  ['page-context-menu', 'shown'],
];

const isSurfaceOpen = ([id, kind]) => {
  const el = document.getElementById(id);
  if (!el) return false;
  if (kind === 'hidden') return el.hidden === false;
  if (kind === 'open') return Boolean(el.classList?.contains('open'));
  return Boolean(el.classList && !el.classList.contains('hidden'));
};

const isLaterEscapeSurfaceOpen = () => LATER_ESCAPE_SURFACES.some(isSurfaceOpen);

const isValidRequest = (payload) =>
  payload &&
  typeof payload.id === 'number' &&
  typeof payload.guestId === 'number' &&
  Array.isArray(payload.accounts) &&
  payload.accounts.length > 0 &&
  payload.accounts.every((account) => typeof account?.credentialId === 'string');

export const initPasskeyChooserUi = () => {
  chooserEl = document.getElementById('passkey-chooser');
  siteEl = document.getElementById('passkey-chooser-site');
  listEl = document.getElementById('passkey-chooser-list');
  cancelBtn = document.getElementById('passkey-chooser-cancel');

  const api = passkeysApi();
  if (!api || !chooserEl || !listEl) {
    pushDebug('[passkeys] chooser unavailable (missing API or DOM)');
    return;
  }

  api.onChooserRequest((payload) => {
    if (!isValidRequest(payload)) return;
    pending.push(payload);
    showNext();
  });

  // Main withdrew it (the tab navigated or closed) and already answered.
  api.onChooserCancel((payload) => {
    const id = payload?.id;
    if (typeof id !== 'number') return;
    pending = pending.filter((request) => request.id !== id);
    if (active?.id === id) {
      hide();
      showNext();
    }
  });

  cancelBtn?.addEventListener('click', () => respond(null));

  // Escape cancels, and is consumed so navigation.js's window-level Escape
  // does not also stop a page load. A modal dialog owns its own Escape (#306),
  // and a press another chrome surface already consumed was aimed at it. So
  // is one pressed while a surface whose Escape listener runs after this one
  // is open over the chooser (see LATER_ESCAPE_SURFACES): `defaultPrevented`
  // cannot tell us, and the press would otherwise both close that surface
  // and cancel the sign-in.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !active || isModalDialogOpen()) return;
    if (isLaterEscapeSurfaceOpen()) return;
    e.preventDefault();
    respond(null);
  });

  // Tab-scoped, like the permission prompt: the outgoing tab's chooser is
  // held unanswered, and the incoming tab's is shown on the next task, after
  // the tab strip's click has finished dispatching.
  document.addEventListener('active-tab-changed', () => {
    const held = Boolean(active);
    if (active) {
      pending.unshift(active);
      hide({ release: false });
    }
    setTimeout(() => {
      showNext();
      if (held && !active) setPermissionPromptHeld(false);
    }, 0);
  });
};

// Test-only: reset module state between cases.
export const _resetForTests = () => {
  pending = [];
  active = null;
};

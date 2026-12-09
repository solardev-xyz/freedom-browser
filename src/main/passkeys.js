/**
 * Passkeys on macOS: Touch ID as the platform authenticator (#5, path A).
 *
 * Electron answers WebAuthn with security keys only until the app opts into a
 * platform authenticator with `app.configureWebAuthn`. With `touchID`, a
 * passkey a site creates is stored in this Mac's keychain, bound to its Secure
 * Enclave, and signing in asks for Touch ID. That needs the
 * `keychain-access-groups` entitlement, which is restricted: a Developer ID
 * app that carries it must embed a provisioning profile, or macOS refuses to
 * launch it. Release builds get both only when the profile is available to
 * the release workflow (config/entitlements.mac.passkeys.plist,
 * .github/workflows/release.yml), so the embedded profile is what proves at
 * runtime that this build may use the keychain group:
 *
 *   macOS, packaged, embedded.provisionprofile present → Touch ID passkeys on
 *   anything else                                       → off (security keys)
 *
 * `platformPasskeys` (Apple's system sheet: iCloud Keychain, 1Password, …)
 * stays off: it only serves sites whose domain associates itself with this
 * app, which no site does for a browser.
 *
 * Signing in with a discoverable passkey goes through the session's
 * `select-webauthn-account` event; without a listener Electron cancels the
 * request even when only one passkey matches. One account is answered
 * directly (Touch ID still asks, naming the site); several are offered in a
 * chooser in the chrome window, routed like the site-permission prompt
 * (src/main/permissions/permissions-manager.js): sent to the window hosting
 * the requesting tab, shown only while that tab is active, withdrawn when the
 * tab navigates or closes, and answerable only by that window. Electron's
 * callback is called exactly once on every path.
 *
 * Private windows sign in the same way: an assertion writes nothing to the
 * keychain, and a private session never sees the default session's Touch ID
 * passkeys (Electron keys them to a per-session secret), so what a private
 * window is offered comes from a security key, e.g. several discoverable
 * accounts on one key. What a private window may not do is create a Touch ID
 * passkey: the webview preload refuses that (see the PRIVATE MODE GUARD in
 * webview-preload.js). Each session's listener only answers tabs of its own
 * kind: the default session refuses a private or Tor window's tab, a private
 * session refuses anything it cannot place in a private window.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app, ipcMain, webContents: webContentsApi } = require('electron');
const log = require('./logger');
const IPC = require('../shared/ipc-channels');
const { classifyWebContents } = require('./private/private-windows');

// `<team id>.<bundle id>.webauthn`, as Electron documents it. Must match the
// `keychain-access-groups` entry in config/entitlements.mac.passkeys.plist;
// passkeys.test.js pins the two together.
const KEYCHAIN_ACCESS_GROUP = '46XPHRBLH5.baby.freedom.browser.webauthn';

// macOS shows `"Freedom" is trying to <reason>`; `$1` is the site.
const TOUCH_ID_PROMPT_REASON = 'sign in to $1';

// Enough for any real account name; the chooser is no place for a page to
// paint a wall of text.
const MAX_LABEL_LENGTH = 256;

// How often a pending chooser checks that the frame that asked still exists.
// Chromium has no frame-removed event for a subframe whose <iframe> is taken
// out of the page, so this is what withdraws a chooser in that case.
const FRAME_CHECK_INTERVAL_MS = 1000;

let touchIdEnabled = false;

// Pending choosers by id, and the one pending chooser per requesting tab.
const pendingById = new Map();
const pendingByGuest = new Map();

function hasEmbeddedProvisioningProfile() {
  try {
    // process.resourcesPath is Freedom.app/Contents/Resources.
    return fs.existsSync(path.join(process.resourcesPath, '..', 'embedded.provisionprofile'));
  } catch {
    return false;
  }
}

/**
 * Turn on Touch ID passkeys when this build is entitled to them. Call once,
 * after `ready` and before the first window opens (the webview boot switch
 * reads the result).
 *
 * @returns {boolean} whether Touch ID passkeys are on
 */
function configureTouchIdPasskeys() {
  if (process.platform !== 'darwin' || !app.isPackaged) return false;
  if (!hasEmbeddedProvisioningProfile()) {
    log.info('[passkeys] Touch ID passkeys off: this build has no provisioning profile');
    return false;
  }
  if (typeof app.configureWebAuthn !== 'function') {
    log.warn('[passkeys] Touch ID passkeys off: app.configureWebAuthn is unavailable');
    return false;
  }
  try {
    app.configureWebAuthn({
      touchID: {
        keychainAccessGroup: KEYCHAIN_ACCESS_GROUP,
        promptReason: TOUCH_ID_PROMPT_REASON,
      },
    });
    touchIdEnabled = true;
    log.info('[passkeys] Touch ID passkeys on');
  } catch (err) {
    log.warn(`[passkeys] Touch ID passkeys off: configureWebAuthn failed: ${err?.message || err}`);
  }
  return touchIdEnabled;
}

function isTouchIdPasskeysEnabled() {
  return touchIdEnabled;
}

// Chooser ids are random, like permission prompt ids (O-12 in
// docs/security-audit-electron.md): an id is the capability to answer.
function newChooserId() {
  let id;
  do {
    id = crypto.randomInt(1, 2 ** 48);
  } while (pendingById.has(id));
  return id;
}

const label = (value) =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_LABEL_LENGTH) : null;

// Only what the chooser shows, one entry per credential id.
function sanitizeAccounts(accounts) {
  const seen = new Set();
  const result = [];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const credentialId = account?.credentialId;
    if (typeof credentialId !== 'string' || credentialId.length === 0) continue;
    if (seen.has(credentialId)) continue;
    seen.add(credentialId);
    result.push({
      credentialId,
      name: label(account.name),
      displayName: label(account.displayName),
    });
  }
  return result;
}

function isGone(contents) {
  try {
    return !contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed());
  } catch {
    return true;
  }
}

function frameIsGone(frame) {
  try {
    if (!frame || frame.detached === true) return true;
    return typeof frame.isDestroyed === 'function' && frame.isDestroyed();
  } catch {
    return true;
  }
}

// The (processId, routingId) pair that identifies a frame in
// `did-frame-navigate`, or null when it cannot be read.
function frameIds(frame) {
  try {
    const { processId, routingId } = frame;
    return typeof processId === 'number' && typeof routingId === 'number'
      ? { processId, routingId }
      : null;
  } catch {
    return null;
  }
}

function guestForFrame(frame) {
  try {
    return webContentsApi?.fromFrame?.(frame) || null;
  } catch {
    return null;
  }
}

// Settle a pending chooser: Electron's callback once, listeners off, and
// (when the chrome may still be showing it) the chooser withdrawn.
function settle(entry, credentialId, reason, { withdraw = false } = {}) {
  if (entry.settled) return;
  entry.settled = true;
  pendingById.delete(entry.id);
  if (pendingByGuest.get(entry.guestId) === entry) pendingByGuest.delete(entry.guestId);
  entry.detach();
  if (withdraw && !isGone(entry.host)) {
    try {
      entry.host.send(IPC.PASSKEYS_CHOOSER_CANCEL, { id: entry.id });
    } catch {
      // Window closing
    }
  }
  log.info(
    `[passkeys] ${entry.relyingPartyId}: ${credentialId ? 'passkey chosen' : `cancelled (${reason})`}`
  );
  try {
    if (credentialId) entry.callback(credentialId);
    else entry.callback();
  } catch {
    // The request may already be gone on Chromium's side
  }
}

function askInChrome({ guest, host, frame, relyingPartyId, accounts, callback }) {
  const previous = pendingByGuest.get(guest.id);
  if (previous) settle(previous, null, 'replaced by a newer request', { withdraw: true });

  const entry = {
    id: newChooserId(),
    guestId: guest.id,
    host,
    hostId: host.id,
    relyingPartyId,
    accountIds: new Set(accounts.map((a) => a.credentialId)),
    frame,
    callback,
    settled: false,
  };
  const onNavigate = () => settle(entry, null, 'tab navigated', { withdraw: true });
  // A subframe that asked and then navigated away: its sign-in is gone, so is
  // the chooser. `did-navigate` covers only the main frame. A cross-process
  // navigation reports the new frame's ids, but replaces (detaches) the one
  // that asked, so a gone frame counts too.
  const askedFrom = frameIds(frame);
  const onFrameNavigate = (_event, _url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    const same =
      askedFrom && askedFrom.processId === processId && askedFrom.routingId === routingId;
    if (same || frameIsGone(frame)) {
      settle(entry, null, 'frame navigated', { withdraw: true });
    }
  };
  const onGuestGone = () => settle(entry, null, 'tab closed', { withdraw: true });
  const onHostGone = () => settle(entry, null, 'window closed');
  guest.on('did-navigate', onNavigate);
  guest.on('did-frame-navigate', onFrameNavigate);
  guest.on('render-process-gone', onGuestGone);
  guest.once('destroyed', onGuestGone);
  host.once('destroyed', onHostGone);
  const frameCheck = setInterval(() => {
    if (frameIsGone(frame)) settle(entry, null, 'frame gone', { withdraw: true });
  }, FRAME_CHECK_INTERVAL_MS);
  frameCheck.unref?.();
  entry.detach = () => {
    clearInterval(frameCheck);
    guest.removeListener('did-navigate', onNavigate);
    guest.removeListener('did-frame-navigate', onFrameNavigate);
    guest.removeListener('render-process-gone', onGuestGone);
    guest.removeListener('destroyed', onGuestGone);
    host.removeListener('destroyed', onHostGone);
  };
  pendingById.set(entry.id, entry);
  pendingByGuest.set(entry.guestId, entry);

  try {
    host.send(IPC.PASSKEYS_CHOOSER_REQUEST, {
      id: entry.id,
      relyingPartyId,
      accounts,
      guestId: guest.id,
    });
  } catch {
    settle(entry, null, 'window unavailable');
  }
}

/**
 * The `select-webauthn-account` listener for a session. One account is
 * answered directly; several are offered in the chooser of the window hosting
 * the tab. `privatePartition` marks a private (or Tor) window's session, whose
 * listener answers only tabs in a private window; the default session's
 * listener answers only tabs in a public one.
 */
function handleSelectWebauthnAccount(details, callback, { privatePartition = null } = {}) {
  let answered = false;
  const cancel = (reason) => {
    if (answered) return;
    answered = true;
    log.info(`[passkeys] account request cancelled (${reason})`);
    try {
      callback();
    } catch {
      // Request already gone
    }
  };

  try {
    const frame = details?.frame;
    if (frameIsGone(frame)) return cancel('frame gone');
    // PRIVATE MODE GUARD (passkeys): each session answers only tabs of its
    // own kind. A private or Tor window's tabs run on their own partition;
    // should one ever reach the default session's listener, it is refused
    // here, by the window it sits in, and a private session's listener
    // refuses a tab it cannot place in a private window. Fails closed like
    // isPrivateSender: a frame main cannot place in a known window (no
    // webContents for it, a destroyed host, no window found) is refused.
    // Signing in is allowed in a private window (it writes nothing to the
    // keychain); creating a Touch ID passkey there is refused by the
    // webview preload.
    const guest = guestForFrame(frame);
    const expected = privatePartition ? 'private' : 'public';
    if (classifyWebContents(guest) !== expected) {
      return cancel(privatePartition ? 'not a private window' : 'private or unknown window');
    }
    const accounts = sanitizeAccounts(details?.accounts);
    if (accounts.length === 0) return cancel('no accounts');

    if (accounts.length === 1) {
      answered = true;
      callback(accounts[0].credentialId);
      return;
    }

    const host = guest?.hostWebContents || null;
    // Only tabs: a frame outside a webview has no chrome to ask in.
    if (isGone(guest) || isGone(host)) return cancel('not a tab');

    const relyingPartyId =
      typeof details.relyingPartyId === 'string' ? details.relyingPartyId.slice(0, 253) : '';
    answered = true;
    askInChrome({ guest, host, frame, relyingPartyId, accounts, callback });
  } catch (err) {
    log.warn(`[passkeys] account request failed: ${err?.message || err}`);
    cancel('error');
  }
}

function installPasskeyAccountChooser(targetSession, { privatePartition = null } = {}) {
  targetSession.on('select-webauthn-account', (_event, details, callback) => {
    handleSelectWebauthnAccount(details, callback, { privatePartition });
  });
}

/**
 * Apply the chrome's answer: `credentialId` one of the offered passkeys, or
 * null to cancel. Only the window the chooser was sent to may answer; an
 * answer naming a passkey that was not offered cancels the request.
 */
function resolveChooser({ id, credentialId, senderId }) {
  const entry = typeof id === 'number' ? pendingById.get(id) : null;
  if (!entry) return false;
  if (senderId !== entry.hostId) {
    log.warn('[passkeys] chooser answer from a window that does not own it ignored');
    return false;
  }
  if (credentialId == null) {
    settle(entry, null, 'user cancelled');
    return true;
  }
  // Between frame checks: never hand a passkey to a frame that is gone.
  if (frameIsGone(entry.frame)) {
    settle(entry, null, 'frame gone');
    return false;
  }
  if (typeof credentialId !== 'string' || !entry.accountIds.has(credentialId)) {
    settle(entry, null, 'answer named a passkey that was not offered');
    return false;
  }
  settle(entry, credentialId);
  return true;
}

function registerPasskeysIpc() {
  ipcMain.handle(IPC.PASSKEYS_CHOOSER_RESPONSE, (event, response) =>
    resolveChooser({
      id: response?.id,
      credentialId: response?.credentialId ?? null,
      senderId: event?.sender?.id,
    })
  );
}

function _resetForTests() {
  touchIdEnabled = false;
  pendingById.clear();
  pendingByGuest.clear();
}

module.exports = {
  KEYCHAIN_ACCESS_GROUP,
  TOUCH_ID_PROMPT_REASON,
  configureTouchIdPasskeys,
  isTouchIdPasskeysEnabled,
  installPasskeyAccountChooser,
  handleSelectWebauthnAccount,
  resolveChooser,
  registerPasskeysIpc,
  _resetForTests,
};

/**
 * Sign-In with Ethereum over HTTP authentication (#1152): main-process
 * plumbing. The sidebar's sign-in card (renderer, wallet/siwe-signin.js)
 * is the only consent surface; nothing here signs on its own.
 *
 *   `siwe-detect` (onHeadersReceived): a top-level page load answered
 *     `401` with a `WWW-Authenticate: SIWE …` challenge (challenge.js) that
 *     binds to the page actually loaded. The response passes through, so
 *     the page shows the site's own 401 body behind the card, and the
 *     tab's window is told to show the card.
 *
 *   A challenge lives until the user answers it, a newer 401 replaces it,
 *     the tab navigates away or closes, or it expires; the window is told
 *     (`siwe:challenge-closed`) so the card goes with it.
 *
 *   IPC from the card: `siwe:prepare` builds the ERC-4361 message for the
 *     chosen account; the card has it approved in the window's approvals
 *     document (`wallet:confirm-signing` with `sign-in`, which shows main's
 *     own message, `signInApprovalRequest`), where the identity core mints
 *     a `sign-in` token bound to that message and account (freedom-core
 *     design 0012, Tokens); `siwe:complete` has the account sign it under
 *     that token (a vault account in the core, a Ledger on its device, a
 *     phone through its job), checks the signature recovers to the account,
 *     stashes the `Authorization` header and reloads the page;
 *     `siwe:cancel` drops the challenge.
 *
 *   `siwe-inject` (onBeforeSendHeaders): attaches the stashed header to
 *     that reload, once, for the exact URL, on top-level requests only. A
 *     redirect doesn't carry it on, and if the site still answers 401 the
 *     detector doesn't ask again for that response (loop guard).
 *
 * Top-level GET loads only in this version: a 401 on a subresource, or on a
 * form POST, reaches the page untouched, and so does one in a tab the Agent
 * is driving. Not attached to private sessions (index.js excludes `siwe-*`
 * there). See docs/protocols/siwe-http.md.
 */

const { app, ipcMain, webContents } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { verifyMessage, getAddress } = require('ethers');

const log = require('../logger');
const IPC = require('../../shared/ipc-channels');
const { forSenderWindow } = require('../windows/request-window');
const { KINDS, confirmationFor, withConfirmation } = require('../wallet/signing-confirmation');
const { registerWebRequestHandler } = require('../webrequest-dispatcher');
const { isGatewayTransportRequest } = require('../ipfs/gateway-transport');
const { isAgentPageId } = require('../wallet/agent-tab-custody');
const { parseSocksEndpoint } = require('../../shared/socks-endpoint');
const { findSiweChallenge, bindChallenge, needsTorRoute } = require('./challenge');
const { buildSiweMessage, authorizationValue } = require('./message');

// A challenge the user hasn't answered expires after this (or at its own
// expiration time, if sooner); a signed header waiting for its reload
// after this.
const DETECTION_TTL_MS = 10 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 60 * 1000;
const ARMED_TTL_MS = 2 * 60 * 1000;
const STORE_FILE = 'siwe-accounts.json';

// Latest challenge per tab (webContentsId). A newer 401 in the same tab
// replaces it, and the card holding the old id is refused (`stale`).
const detections = new Map();
// Signed header waiting for the reload, per tab: { url, value, expiresAt }.
const pendingAuth = new Map();
// Request ids that carried a header we attached → when, for the loop guard.
const armedRequests = new Map();

let storeCache = null;

/** The page's web origin (scheme, host, port), or null. */
function webOrigin(url) {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

function sanitizeUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid url>';
  }
}

// --- Last account used per site ------------------------------------------

function storePath() {
  return path.join(app.getPath('userData'), STORE_FILE);
}

function loadStore() {
  if (storeCache) return storeCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    storeCache =
      parsed && typeof parsed.origins === 'object' ? parsed : { version: 1, origins: {} };
  } catch {
    storeCache = { version: 1, origins: {} };
  }
  return storeCache;
}

function saveStore() {
  const file = storePath();
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(storeCache, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

function rememberedAddress(origin) {
  return loadStore().origins[origin]?.address || null;
}

function rememberAccount(origin, address) {
  const store = loadStore();
  store.origins[origin] = { address, lastUsedAt: Date.now() };
  try {
    saveStore();
  } catch (err) {
    log.warn(`[SIWE] could not save the account used for ${origin}: ${err.message}`);
  }
}

/**
 * Forget every remembered account: this list says which sites you signed in
 * to, so it goes with your browsing history (history.js calls this when the
 * user clears history). Never throws: a failed save is logged, and the
 * in-memory list is empty either way.
 */
function forgetAllAccounts() {
  storeCache = { version: 1, origins: {} };
  // The temp copy too: a crash between saveStore's write and its rename
  // leaves the full list there.
  for (const file of [storePath(), `${storePath()}.tmp`]) {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      log.warn(`[SIWE] could not delete the remembered sign-in accounts: ${err.message}`);
    }
  }
}

// --- Host window ----------------------------------------------------------

function sendTo(host, channel, payload) {
  if (!host || host.isDestroyed?.()) return;
  host.send(channel, payload);
}

function publicView(detection) {
  const { challenge } = detection;
  return {
    id: detection.id,
    webContentsId: detection.webContentsId,
    url: detection.url,
    origin: detection.origin,
    domain: challenge.domain,
    statement: challenge.statement,
    uri: challenge.uri,
    chainId: challenge.chainId,
    expirationTime: challenge.expirationTime,
    rememberedAddress: rememberedAddress(detection.origin),
  };
}

function detectionExpired(detection, now = Date.now()) {
  if (now - detection.createdAt > DETECTION_TTL_MS) return true;
  const expires =
    detection.challenge.expirationTime && Date.parse(detection.challenge.expirationTime);
  return Boolean(expires) && expires <= now;
}

/**
 * Drop a tab's challenge. `notify` tells its window, so the card closes
 * (not needed when the card itself asked, or when a newer challenge for
 * the same tab is about to replace it).
 */
function dropDetection(detection, { notify = true } = {}) {
  if (detections.get(detection.webContentsId) === detection) {
    detections.delete(detection.webContentsId);
  }
  detection.unwatch?.();
  detection.unwatch = null;
  if (notify) sendTo(detection.host, IPC.SIWE_CHALLENGE_CLOSED, { id: detection.id });
}

/**
 * The challenge belongs to the page that answered 401. When the tab starts
 * another top-level navigation (a link, reload, back, a script) or closes,
 * the challenge goes. The 401 load's own navigation started before its
 * response arrived, so it never trips this.
 */
function watchTab(detection, tab) {
  const onStart = (event, legacyUrl, legacyInPlace, legacyMainFrame) => {
    const isMainFrame = event?.isMainFrame ?? legacyMainFrame;
    const isSameDocument = event?.isSameDocument ?? legacyInPlace;
    if (!isMainFrame || isSameDocument) return;
    dropDetection(detection);
  };
  const onDestroyed = () => dropDetection(detection);
  tab.on('did-start-navigation', onStart);
  tab.once('destroyed', onDestroyed);
  return () => {
    if (tab.isDestroyed()) return;
    tab.removeListener('did-start-navigation', onStart);
    tab.removeListener('destroyed', onDestroyed);
  };
}

function findDetection(id) {
  if (typeof id !== 'string') return null;
  for (const detection of detections.values()) {
    if (detection.id === id) return detection;
  }
  return null;
}

// --- webRequest handlers --------------------------------------------------

function sweepArmed(now = Date.now()) {
  for (const [id, at] of armedRequests) {
    if (now - at > ARMED_TTL_MS) armedRequests.delete(id);
  }
}

function detectHandler(details, context) {
  if (details.statusCode !== 401) return null;
  if (details.resourceType !== 'mainFrame') return null;
  if (!details.webContentsId) return null;
  if (isGatewayTransportRequest(details)) return null;
  // The Agent never signs in, and never asks the user to sign in for it.
  if (isAgentPageId(details.webContentsId)) return null;

  // Loop guard: this response answers a request that carried our header.
  // The site refused the sign-in; let the page show it, and don't ask again.
  if (armedRequests.has(details.id)) {
    armedRequests.delete(details.id);
    log.warn(`[SIWE] ${sanitizeUrl(details.url)} refused the sign-in`);
    return null;
  }

  const found = findSiweChallenge(details.responseHeaders);
  if (!found) return null;
  if ((details.method || 'GET').toUpperCase() !== 'GET') return null;

  // A plain-HTTP onion service is safe to sign in to only if this load went
  // over Tor: ask the session how it routes the page. A navigation started
  // meanwhile (another page, a newer challenge) makes this answer stale.
  if (needsTorRoute(details.url)) {
    const tab = webContents.fromId(details.webContentsId);
    if (!tab || tab.isDestroyed()) return null;
    let navigated = false;
    const onStart = (event, legacyUrl, legacyInPlace, legacyMainFrame) => {
      const isMainFrame = event?.isMainFrame ?? legacyMainFrame;
      const isSameDocument = event?.isSameDocument ?? legacyInPlace;
      if (isMainFrame && !isSameDocument) navigated = true;
    };
    tab.on('did-start-navigation', onStart);
    return routedOverTor(context?.session, details.url).then((overTor) => {
      if (!tab.isDestroyed()) tab.removeListener('did-start-navigation', onStart);
      return navigated ? null : openDetection(details, found, overTor);
    });
  }
  return openDetection(details, found, false);
}

function openDetection(details, found, overTor) {
  // Checked again here: the Agent may have taken the tab during a lookup.
  if (isAgentPageId(details.webContentsId)) return null;
  const bound = bindChallenge(found.params, details.url, Date.now(), { overTor });
  if (!bound.ok) {
    log.warn(`[SIWE] ignoring the challenge from ${sanitizeUrl(details.url)}: ${bound.reason}`);
    return null;
  }

  const tab = webContents.fromId(details.webContentsId);
  const host = tab?.hostWebContents;
  if (!tab || tab.isDestroyed() || !host) return null;

  const previous = detections.get(details.webContentsId);
  if (previous) dropDetection(previous, { notify: false });

  const detection = {
    id: crypto.randomUUID(),
    webContentsId: details.webContentsId,
    url: details.url,
    origin: webOrigin(details.url),
    challenge: bound.challenge,
    createdAt: Date.now(),
    prepared: new Map(),
    host,
    unwatch: null,
  };
  detection.unwatch = watchTab(detection, tab);
  detections.set(details.webContentsId, detection);
  sendTo(host, IPC.SIWE_CHALLENGE, publicView(detection));
  return null;
}

function injectHandler(details, context) {
  if (details.resourceType !== 'mainFrame') return null;
  const pending = pendingAuth.get(details.webContentsId);
  if (!pending) return null;
  if (Date.now() > pending.expiresAt || isAgentPageId(details.webContentsId)) {
    pendingAuth.delete(details.webContentsId);
    return null;
  }
  // Only the GET reload of the exact page that asked: never a form POST or
  // another page the tab goes to instead.
  if (pending.url !== details.url || (details.method || 'GET').toUpperCase() !== 'GET') return null;
  pendingAuth.delete(details.webContentsId);
  // Tor may have stopped since the challenge: then the onion name would go
  // to the system's DNS, and the signed sign-in to whoever answers there.
  if (needsTorRoute(details.url)) {
    return routedOverTor(context?.session, details.url).then((overTor) => {
      // The Agent may have taken the tab during the lookup.
      if (isAgentPageId(details.webContentsId)) return null;
      if (overTor) return attachAuthorization(details, pending);
      log.warn(`[SIWE] not signing in to ${sanitizeUrl(details.url)}: Tor no longer routes it`);
      return null;
    });
  }
  return attachAuthorization(details, pending);
}

function attachAuthorization(details, pending) {
  sweepArmed();
  armedRequests.set(details.id, Date.now());
  const requestHeaders = { ...details.requestHeaders };
  for (const name of Object.keys(requestHeaders)) {
    if (name.toLowerCase() === 'authorization') delete requestHeaders[name];
  }
  requestHeaders.Authorization = pending.value;
  return { requestHeaders };
}

/**
 * Tor on this machine only: the bundled Arti, or a Tor the user runs
 * locally. A SOCKS endpoint elsewhere on the network would carry the signed
 * sign-in there in the clear before Tor ever saw it.
 */
function isLoopbackSocks(endpoint) {
  const host = parseSocksEndpoint(endpoint)?.host?.toLowerCase() || '';
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Whether `session` sends `url` through Freedom's own Tor proxy (the one
 * tor-proxy.js installs while Tor runs), rather than DIRECT, where an onion
 * name would go to the system's DNS. Asks the session itself, so a session
 * without that proxy answers false.
 * @returns {Promise<boolean>}
 */
async function routedOverTor(session, url) {
  const tor = require('../tor-manager');
  const endpoint = tor.getOnionRoutingEndpoint();
  if (!endpoint || !isLoopbackSocks(endpoint)) return false;
  if (typeof session?.resolveProxy !== 'function') return false;
  let proxy;
  try {
    proxy = String(await session.resolveProxy(url)).trim();
  } catch {
    return false;
  }
  // Tor may have stopped, or moved to another proxy, while the session
  // answered: the answer counts only for the routing still in force.
  return proxy === `SOCKS5 ${endpoint}` && tor.getOnionRoutingEndpoint() === endpoint;
}

function installSiweInterception() {
  registerWebRequestHandler('onHeadersReceived', 'siwe-detect', detectHandler);
  registerWebRequestHandler('onBeforeSendHeaders', 'siwe-inject', injectHandler);
}

// --- IPC from the sign-in card --------------------------------------------

async function prepare({ id, walletIndex } = {}) {
  const detection = findDetection(id);
  if (!detection || detections.get(detection.webContentsId) !== detection) {
    return { success: false, error: 'This sign-in request is no longer open.', code: 'stale' };
  }
  if (detectionExpired(detection)) {
    dropDetection(detection, { notify: false });
    return {
      success: false,
      error: 'This sign-in request has expired. Reload the page.',
      code: 'expired',
    };
  }
  if (isAgentPageId(detection.webContentsId)) {
    dropDetection(detection);
    return { success: false, error: 'The Agent is using this tab.', code: 'stale' };
  }
  // The account as the core signs as it (`accounts.resolve`; Codex's
  // eighth look at #1566): the message names the address its key signs
  // with, and an account the core wouldn't sign as gets no message, as the
  // token for it is refused.
  const resolve = require('../wallet/account-resolve');
  const unavailable = { success: false, error: 'That account is not available.', code: 'no_account' };
  let account;
  try {
    ({ account } = await resolve.resolveIndex(walletIndex));
  } catch (err) {
    if (err?.code === 'ACCOUNT_ABSENT') return unavailable;
    if (!resolve.isAccountRefusal(err)) throw err;
    return { success: false, error: err.message, code: 'no_account' };
  }
  if (account.recorded === false) return unavailable;
  if (account.kind === 'safe') {
    return {
      success: false,
      error: "Multi-owner (Safe) accounts can't sign in yet.",
      code: 'unsupported_account',
    };
  }
  const refused = resolve.signingRefusal(account);
  if (refused) return { success: false, error: refused.message, code: 'no_account' };
  const signsAs = account.address ?? account.recorded_address;
  if (!signsAs) return unavailable;
  const address = getAddress(signsAs);
  const message = buildSiweMessage({
    ...detection.challenge,
    address,
    issuedAt: new Date().toISOString(),
  });
  detection.prepared.set(walletIndex, { address, message });
  return { success: true, address, message };
}

/**
 * Why a challenge can't be signed for now, as the card is told, or null: it
 * is still the tab's, unexpired, the Agent hasn't taken the tab, and the
 * tab still shows the page that asked. Dropped when it can't be.
 */
function stillOpen(detection) {
  if (!detection || detections.get(detection.webContentsId) !== detection) {
    return { success: false, error: 'This sign-in request is no longer open.', code: 'stale' };
  }
  if (detectionExpired(detection)) {
    dropDetection(detection, { notify: false });
    return {
      success: false,
      error: 'This sign-in request has expired. Reload the page.',
      code: 'expired',
    };
  }
  const tab = webContents.fromId(detection.webContentsId);
  if (!tab || tab.isDestroyed()) {
    dropDetection(detection, { notify: false });
    return { success: false, error: 'The tab is gone.', code: 'stale' };
  }
  // The Agent may have taken the tab while the card was open.
  if (isAgentPageId(detection.webContentsId)) {
    dropDetection(detection, { notify: false });
    return { success: false, error: 'The Agent is using this tab.', code: 'stale' };
  }
  // The page asking must still be the one on screen.
  if (webOrigin(tab.getURL()) !== detection.origin) {
    dropDetection(detection, { notify: false });
    return { success: false, error: 'The page changed before you signed in.', code: 'stale' };
  }
  return null;
}

/**
 * The sign-in a chrome's Sign in names, as main holds it, for the approvals
 * document's prompt and the `sign-in` token it mints (freedom-core design
 * 0012): main's own message for the challenge and account, never the
 * chrome's copy of it. Refused, with nothing asked, for a challenge that
 * isn't open, a tab another window hosts, or an account nothing was
 * prepared for.
 *
 * @param {object} sender the chrome webContents asking
 * @param {{ id: string }} payload
 * @param {number} walletIndex
 * @returns {{ message: string, site: string, webContentsId: number }}
 */
function signInApprovalRequest(sender, payload, walletIndex) {
  const detection = findDetection(payload?.id);
  const refused = stillOpen(detection);
  if (refused) throw new Error(refused.error);
  if (!sender || detection.host !== sender)
    throw new Error('This sign-in is not on a tab of this window');
  const prepared = detection.prepared.get(walletIndex);
  if (!prepared) throw new Error('Nothing was prepared for that account.');
  return {
    message: prepared.message,
    site: detection.challenge.domain,
    webContentsId: detection.webContentsId,
  };
}

/**
 * Sign the prepared message under the card's `sign-in` token and reload the
 * page with it. The token is burnt whatever the outcome.
 */
async function complete(sender, { id, walletIndex, confirmation } = {}) {
  return withConfirmation(confirmation, async () => {
    const detection = findDetection(id);
    const refused = stillOpen(detection);
    if (refused) return refused;
    if (!sender || detection.host !== sender) {
      return {
        success: false,
        error: 'This sign-in is not on a tab of this window.',
        code: 'stale',
      };
    }
    const prepared = detection.prepared.get(walletIndex);
    if (!prepared) {
      return {
        success: false,
        error: 'Nothing was prepared for that account.',
        code: 'not_prepared',
      };
    }
    let signature;
    try {
      const held = confirmationFor(confirmation, KINDS.SIGN_IN, walletIndex, prepared.message);
      const { getSigner } = require('../wallet/signers');
      // The last check before any key or device is asked: the request still
      // open and its page still on screen.
      const beforeSign = async () => {
        const closed = stillOpen(detection);
        if (closed) throw Object.assign(new Error(closed.error), { siwe: closed });
      };
      const expect = require('../wallet/approved-accounts').expectFor(confirmation);
      const accountSigner = await getSigner(walletIndex, { confirmation: held, beforeSign, expect });
      // The account signs as the address the message names (the one the
      // card showed), asked right before it signs: a vault account unlocked
      // since may be another key (Codex's ninth look at #1566).
      if (getAddress(await accountSigner.getAddress()) !== getAddress(prepared.address)) {
        return {
          success: false,
          error: 'This account signs as another address than the one the sign-in names, so nothing was signed. Choose the account again.',
          code: 'bad_signature',
        };
      }
      signature = await accountSigner.signMessage(prepared.message);
    } catch (err) {
      if (err?.siwe) return err.siwe;
      return {
        success: false,
        error: err?.message || 'Signing failed',
        ...(typeof err?.code === 'string' ? { code: err.code } : {}),
      };
    }
    let signer;
    try {
      signer = verifyMessage(prepared.message, signature);
    } catch {
      return { success: false, error: 'The signature is not valid.', code: 'bad_signature' };
    }
    if (signer.toLowerCase() !== prepared.address.toLowerCase()) {
      return {
        success: false,
        error: 'The signature is from another account.',
        code: 'bad_signature',
      };
    }
    // A device may have taken minutes: the page must still be the one that
    // asked.
    const closed = stillOpen(detection);
    if (closed) return closed;
    const tab = webContents.fromId(detection.webContentsId);

    // Unwatch before the reload below, which is a navigation of its own.
    dropDetection(detection, { notify: false });
    const pending = {
      url: detection.url,
      value: authorizationValue(prepared.message, signature),
      expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
    };
    pendingAuth.set(detection.webContentsId, pending);
    rememberAccount(detection.origin, prepared.address);
    // The header has gone out by the time the load settles; if the load
    // failed first, it must not wait for a later one.
    const settled = () => {
      if (pendingAuth.get(detection.webContentsId) === pending)
        pendingAuth.delete(detection.webContentsId);
    };
    tab.loadURL(detection.url).then(settled, (err) => {
      settled();
      log.warn(`[SIWE] reload of ${sanitizeUrl(detection.url)} failed: ${err.message}`);
    });
    return { success: true };
  });
}

function cancel({ id } = {}) {
  const detection = findDetection(id);
  if (detection) dropDetection(detection, { notify: false });
  return { success: true };
}

function getChallenge({ id } = {}) {
  const detection = findDetection(id);
  if (!detection || detections.get(detection.webContentsId) !== detection) return null;
  if (detectionExpired(detection) || isAgentPageId(detection.webContentsId)) {
    dropDetection(detection);
    return null;
  }
  return publicView(detection);
}

function registerSiweIpc() {
  ipcMain.handle(IPC.SIWE_GET_CHALLENGE, (_event, args) => getChallenge(args));
  ipcMain.handle(IPC.SIWE_PREPARE, (_event, args) => prepare(args));
  // Run for the window of the chrome that asked: a phone account's job shows
  // its code in that window's sidebar.
  ipcMain.handle(
    IPC.SIWE_COMPLETE,
    forSenderWindow((event, args) => complete(event?.sender, args))
  );
  ipcMain.handle(IPC.SIWE_CANCEL, (_event, args) => cancel(args));
}

function _resetForTests() {
  for (const detection of detections.values()) detection.unwatch?.();
  detections.clear();
  pendingAuth.clear();
  armedRequests.clear();
  storeCache = null;
}

module.exports = {
  installSiweInterception,
  registerSiweIpc,
  detectHandler,
  injectHandler,
  prepare,
  complete,
  cancel,
  getChallenge,
  signInApprovalRequest,
  forgetAllAccounts,
  _resetForTests,
};

/**
 * IPC sender policy: who may call which main-process IPC channel.
 *
 * Every tab <webview> — including hostile https/bzz/ipfs pages and their
 * iframes — runs `webview-preload.js`, and that preload holds a real
 * `ipcRenderer`. Its own guards (`guardInternal`, `guardSettingsPage`, …)
 * only hold for as long as the renderer process is honest: a renderer
 * exploit calls `ipcRenderer.invoke('wallet:send-transaction', …)` directly.
 * Before this module, main checked the sender on a handful of channels only
 * (myotis recovery, profile mutations, clipboard read), so that one step
 * reached silent signing, secret export, permission self-grants and
 * arbitrary-file publishing. See docs/security-audit-electron.md, E-1.
 *
 * The policy is applied centrally by wrapping `ipcMain.handle`/`ipcMain.on`
 * before any module registers a handler, so no handler can be added without
 * it — a per-handler check is exactly the kind of guard that silently goes
 * missing on the next new channel. The tiers, by sender:
 *
 *   - The chrome renderer — the top frame of our own `renderer/index.html` in
 *     a BrowserWindow — may call every channel.
 *   - A tab webview may call only the channels its preload actually uses,
 *     each at the same tier the preload's own guard gives it:
 *       PUBLIC   any sender, any frame (read-only document-start bootstrap,
 *                adblock);
 *       INTERNAL the top frame of one of our internal pages
 *                (`renderer/pages/<file>` from internal-pages.json);
 *       SETTINGS the top frame of settings.html;
 *       AGENT_LAUNCHER settings.html or home.html (open the UI, and read
 *                whether a model is connected);
 *       PROFILE_MANAGER settings.html or profiles.html.
 *     `ipc-sender-policy.test.js` parses webview-preload.js and fails if a
 *     channel is added there without a tier here, or given a different tier.
 *   - The page channels (`page:hello`, `page:reserve`, `page:request`;
 *     freedom-core design 0011, "The way in") are the one exception to the
 *     chrome's reach: they
 *     take only a tab webview's top frame, and never an internal page or the
 *     chrome, which has no page to speak for. Main then attests the sender
 *     itself (src/main/page/page-documents.js).
 *   - The approvals document's channels (`approvals:ready`, `approvals:shown`,
 *     `approvals:decide`, from APS-4 `approvals:view-part`, from LDG-3
 *     `approvals:cancel` and `approvals:hash-only-shown`, and the Cancel on
 *     the line for a wallet send whose Ledger signs, `approvals:ledger-cancel`;
 *     design 0011, "The approvals document", APS-1) take
 *     only the top frame of `renderer/approvals/approvals.html`, and never
 *     the chrome: a decision there is the user's, and the chrome must not
 *     be able to make one. Main then checks the sender is that window's own
 *     view (src/main/approvals/approvals-document.js).
 *   - The phone panel's channels (`phone:ready`, `phone:request-sent`,
 *     `phone:response`, `phone:qr`, and the same line's Cancel,
 *     `phone:ledger-cancel`; freedom-core design 0012, "The phone panel
 *     (PHN-3)") take only the top frame of
 *     `renderer/phone/phone.html`, and never the chrome: the panel holds
 *     the phone's sessions, and the chrome must not answer or see a job.
 *     Main then checks the sender is that window's own panel, and a job's
 *     messages its own panel's (src/main/wallet/remote/phone-panel.js,
 *     bridge.js).
 *   - Anything else (another webContents type, a sub-frame of the chrome, a
 *     frame that already navigated away) is refused.
 *
 * Paths are compared exactly (resolved `fileURLToPath` of the sender frame
 * against this checkout's / this asar's `renderer` directory), never by
 * suffix: a local file saved as `…/pages/settings.html` elsewhere on disk is
 * not an internal page.
 */
const path = require('path');
const { fileURLToPath } = require('url');

const RENDERER_DIR = path.resolve(__dirname, '..', 'renderer');
const CHROME_INDEX = path.join(RENDERER_DIR, 'index.html');
const PAGES_DIR = path.join(RENDERER_DIR, 'pages');
const APPROVALS_HTML = path.join(RENDERER_DIR, 'approvals', 'approvals.html');
const PHONE_HTML = path.join(RENDERER_DIR, 'phone', 'phone.html');

const internalPages = require('../shared/internal-pages.json');
const INTERNAL_PAGE_FILES = new Set([
  ...Object.values(internalPages.routable),
  ...internalPages.other,
]);
const SETTINGS_FILE = internalPages.routable.settings;
const PROFILES_FILE = internalPages.routable.profiles;

const TIER = Object.freeze({
  PUBLIC: 'public',
  INTERNAL: 'internal',
  SETTINGS: 'settings',
  AGENT_LAUNCHER: 'agent-launcher',
  PROFILE_MANAGER: 'profile-manager',
  PAGE: 'page',
  APPROVALS: 'approvals',
  PHONE: 'phone',
});

// Channels webview-preload.js reaches main on, outside any freedomAPI guard.
// Everything here must be safe to answer for arbitrary web content — and for
// any sender at all, since this tier is not narrowed by sender type.
const PUBLIC_CHANNELS = [
  'adblock:scriptlets',
  'adblock:cosmetic',
  'private:is-private',
  'private:is-tor',
  'internal:get-ethereum-inject-source',
  'internal:get-pages',
  // The popup blocker's gesture check for a dweb link the preload
  // intercepted (#442). It only ever spends the asking guest's own gesture
  // and reports a blocked popup to that guest's own window.
  'popups:claim',
  // A digit-row keydown the page did not cancel (tab-switch-keys.js). At
  // most it zooms the sender's own window's active tab.
  'page:unhandled-key',
  // A Markdown document's renderer: the app's own marked, DOMPurify and
  // view scripts plus the Appearance theme name (markdown-view.js, #1035).
  'markdown:get-view',
];

// freedomAPI methods wrapped in guardInternal (plus the internal-page theme
// read, which the preload only issues on an internal page).
const INTERNAL_CHANNELS = [
  'adblock:get-allowlist',
  'adblock:get-status',
  'app:relaunch',
  'bookmarks:get',
  'clipboard:copy-text',
  'downloads:cancel',
  'downloads:clear',
  'downloads:get',
  'downloads:open-file',
  'downloads:pause',
  'downloads:remove',
  'downloads:resume',
  'downloads:show-in-folder',
  'favicon:get-cached',
  'history:add',
  'history:clear',
  'history:get',
  'history:page',
  'history:remove',
  'internal:get-theme',
  'internal:open-url-in-new-tab',
  'myotis:getStatus',
  'networks:add-chain',
  'networks:get-catalog-chain',
  'networks:get-config',
  'networks:remove-api-key',
  'networks:remove-chain',
  'networks:remove-source',
  'networks:reset-source-coverage',
  'networks:restore-source',
  'networks:search-chains',
  'networks:set-api-key',
  'networks:test-api-key',
  'networks:update-network',
  'networks:upsert-source',
  'payments:clear',
  'payments:get-count',
  'payments:get-recent',
  'permissions:get-all',
  'profile:get-active',
  'profile:list',
  'radicle:getSeedAvailability',
  'radicle:getSeedStatus',
  'radicle:getStatus',
  'radicle:seed',
  'radicle:syncRepo',
  'service-registry:get',
  'settings:get',
  'settings:save',
  'shortcuts:get-state',
  'sidebar:open-publish-setup',
  'swarm:clear-publish-history',
  'swarm:get-publish-history',
  'swarm:get-stamps',
  'swarm:get-upload-status',
  'swarm:pick-directory',
  'swarm:pick-file',
  'swarm:publish-data',
  'swarm:publish-directory',
  'swarm:publish-file',
  'swarm:setup-get-state',
  'tokens:get-tokens',
  'tor:start-for-onion',
  'window:get-platform',
];

// freedomAPI methods wrapped in guardSettingsPage.
const SETTINGS_CHANNELS = [
  'agent:dictation:state',
  'agent:dictation:choose',
  'agent:dictation:install',
  'agent:dictation:cancel',
  'agent:webmcp:launch-state',
  'cookies:third-party:launch-state',
  'agent:provider:get-status',
  'agent:provider:get-catalog',
  'agent:provider:refresh-models',
  'agent:provider:set-preferences',
  'agent:provider:test-connection',
  'agent:provider:configure-hosted',
  'agent:provider:configure-ollama',
  'agent:provider:login-subscription',
  'agent:provider:cancel-login',
  'agent:provider:submit-login',
  'agent:provider:select-model',
  'agent:provider:remove',
  'agent:provider:clear',

  'adblock:add-allowlist-host',
  'adblock:remove-allowlist-host',
  'ant:cache-clear',
  'ant:cache-get-settings',
  'ant:cache-set-size',
  'ant:cache-status',
  'permissions:revoke',
  'permissions:revoke-all',
  'permissions:revoke-origin',
  'profile:update-node-config',
  'radicle:checkBinary',
  'shortcuts:preview-binding',
  'shortcuts:reset',
  'shortcuts:set-override',
  'shortcuts:set-recording',
  'swarm:messages-route-get',
  'tor:checkBinary',
  'update:check',
  'update:get-state',
  'update:restart-and-install',
];

// freedomAPI methods wrapped in guardProfileManagerPage.
const PROFILE_MANAGER_CHANNELS = [
  'profile:create',
  'profile:delete',
  'profile:import',
  'profile:open',
  'profile:rename',
  'profile:request-create-modal',
];

// A page's own requests to main (freedom-core design 0011, PRQ-2): a tab
// webview's top frame that isn't an internal page. Unlike every other
// channel, these refuse the chrome.
const PAGE_CHANNELS = [
  'page:hello',
  'page:reserve',
  'page:request',
];
const PAGE_CHANNEL_SET = new Set(PAGE_CHANNELS);

// The approvals document's own channels (APS-1): its top frame only. Like
// the page channels, these refuse the chrome.
const APPROVALS_CHANNELS = [
  'approvals:ready',
  'approvals:shown',
  'approvals:decide',
  'approvals:view-part',
  'approvals:cancel',
  // The hash-only warning's report (freedom-core design 0016, Q23; LDG-3's PR 11).
  'approvals:hash-only-shown',
  // The Cancel on the line for a wallet send whose Ledger signs.
  'approvals:ledger-cancel',
];
const APPROVALS_CHANNEL_SET = new Set(APPROVALS_CHANNELS);

// The phone panel's own channels (PHN-3): its top frame only. Like the
// approvals document's, these refuse the chrome.
const PHONE_CHANNELS = [
  'phone:ready',
  'phone:request-sent',
  'phone:response',
  'phone:qr',
  // The Cancel on the line for a wallet send whose Ledger signs.
  'phone:ledger-cancel',
];
const PHONE_CHANNEL_SET = new Set(PHONE_CHANNELS);

const WEBVIEW_CHANNEL_TIERS = new Map([
  ...PUBLIC_CHANNELS.map((c) => [c, TIER.PUBLIC]),
  ...PAGE_CHANNELS.map((c) => [c, TIER.PAGE]),
  ...INTERNAL_CHANNELS.map((c) => [c, TIER.INTERNAL]),
  ...SETTINGS_CHANNELS.map((c) => [c, TIER.SETTINGS]),
  ...PROFILE_MANAGER_CHANNELS.map((c) => [c, TIER.PROFILE_MANAGER]),
  ['agent:open', TIER.AGENT_LAUNCHER],
  ['agent:setup-state', TIER.AGENT_LAUNCHER],
]);

function senderType(event) {
  try {
    return event?.sender?.getType?.() || null;
  } catch {
    return null;
  }
}

// The sender frame's file path, or null when the frame is gone, is not the
// sender's top frame, or is not a file: URL.
function topFrameFilePath(event) {
  try {
    const frame = event?.senderFrame;
    if (!frame || frame !== event.sender?.mainFrame) return null;
    const url = frame.url;
    if (typeof url !== 'string' || !url.startsWith('file:')) return null;
    return path.resolve(fileURLToPath(url));
  } catch {
    return null;
  }
}

function isChromeSender(event) {
  return senderType(event) === 'window' && topFrameFilePath(event) === CHROME_INDEX;
}

// The internal page file (`settings.html`, …) a resolved file path names, or
// null. Exact directory comparison — see the file header.
function internalPageFileForPath(filePath) {
  if (!filePath || path.dirname(filePath) !== PAGES_DIR) return null;
  const file = path.basename(filePath);
  return INTERNAL_PAGE_FILES.has(file) ? file : null;
}

// Same check for a frame URL, for callers that only have the URL (the
// webRequest guards in the network layer have a frame, not an IPC event).
function filePathOfUrl(url) {
  try {
    if (typeof url !== 'string' || !url.startsWith('file:')) return null;
    return path.resolve(fileURLToPath(url));
  } catch {
    return null;
  }
}

function internalPageFileForUrl(url) {
  return internalPageFileForPath(filePathOfUrl(url));
}

function isChromeIndexUrl(url) {
  return filePathOfUrl(url) === CHROME_INDEX;
}

function internalPageFileOf(event) {
  if (senderType(event) !== 'webview') return null;
  return internalPageFileForPath(topFrameFilePath(event));
}

// A tab webview's top frame, not detached, and not one of our internal pages.
function isPageSender(event) {
  if (senderType(event) !== 'webview') return false;
  try {
    const frame = event.senderFrame;
    if (!frame || frame.detached || frame !== event.sender.mainFrame) return false;
  } catch {
    return false;
  }
  return internalPageFileOf(event) === null;
}

// The approvals document: a view's top frame, not detached, on the packaged
// file. Main checks the exact view itself.
function isApprovalsSender(event) {
  if (senderType(event) !== 'window') return false;
  try {
    if (event.senderFrame?.detached) return false;
  } catch {
    return false;
  }
  return topFrameFilePath(event) === APPROVALS_HTML;
}

// The phone panel: a view's top frame, not detached, on the packaged file.
// Main checks the exact view itself.
function isPhoneSender(event) {
  if (senderType(event) !== 'window') return false;
  try {
    if (event.senderFrame?.detached) return false;
  } catch {
    return false;
  }
  return topFrameFilePath(event) === PHONE_HTML;
}

/**
 * @returns {boolean} whether `event`'s sender may use `channel`.
 */
function isSenderAllowed(channel, event) {
  if (PAGE_CHANNEL_SET.has(channel)) return isPageSender(event);
  if (APPROVALS_CHANNEL_SET.has(channel)) return isApprovalsSender(event);
  if (PHONE_CHANNEL_SET.has(channel)) return isPhoneSender(event);
  if (isChromeSender(event)) return true;
  // The isolated PDF worker is a separate BrowserWindow, not chrome or a tab.
  // Only its result channel crosses this boundary; PdfProcessor additionally
  // matches the live window and job ID before accepting a result.
  if (channel === 'agent:pdf-processor:result') {
    return senderType(event) === 'window' &&
      topFrameFilePath(event) === path.join(PAGES_DIR, 'pdf-processor.html');
  }
  const tier = WEBVIEW_CHANNEL_TIERS.get(channel);
  if (!tier) return false;
  // Read-only bootstrap answers, safe for anyone. Not narrowed to webviews:
  // the chrome window's preload also asks for `internal:get-pages` from a
  // document whose frame reports no URL yet, and refusing it would only add a
  // warning to every launch.
  if (tier === TIER.PUBLIC) return true;
  const file = internalPageFileOf(event);
  if (!file) return false;
  if (tier === TIER.INTERNAL) return true;
  if (tier === TIER.SETTINGS) return file === SETTINGS_FILE;
  if (tier === TIER.AGENT_LAUNCHER) return file === SETTINGS_FILE || file === internalPages.routable.home;
  if (tier === TIER.PROFILE_MANAGER) return file === SETTINGS_FILE || file === PROFILES_FILE;
  return false;
}

// Settings keys `settings:save` takes only from particular pages (or the
// chrome). The channel itself is INTERNAL, but the AI master switch is the
// consent step for Freedom Agent: it is turned on in Settings, so a script
// running in any other internal page (an XSS in history, say) must not be able
// to opt the user in. The start page writes `aiInvitationDismissed` only.
// Strict mode (`loadOnlyVerifiedContent`, freedom-core design 0009) is set
// there too, and switching it off would let unverified content from an
// external node load again, so no other internal page may write it either;
// the nodes' own "Verify content from this node" goes through the profile
// IPC, which takes only Settings and the profile manager. Allow seeding from
// private windows (`allowPrivateRadicleSeeding`, freedom-core design 0008,
// question 11) is set there alone as well: switched on, a private window's
// seed outlives the window, so a script in another internal page, the
// Radicle viewer in a private window among them, must not turn it on. So is
// "Don't announce what I seed" (`announceRadicleSeeds`, 0008, question 12):
// turned off, the node tells its peers again which repositories it seeds.
// Secure DNS (#472) likewise: another page must not be able to switch it off
// or send every lookup to a resolver of its choosing.
const SETTINGS_KEY_WRITERS = new Map([
  ['enableAi', new Set([SETTINGS_FILE])],
  ['loadOnlyVerifiedContent', new Set([SETTINGS_FILE])],
  ['allowPrivateRadicleSeeding', new Set([SETTINGS_FILE])],
  ['announceRadicleSeeds', new Set([SETTINGS_FILE])],
  ['secureDnsMode', new Set([SETTINGS_FILE])],
  ['secureDnsProvider', new Set([SETTINGS_FILE])],
  ['secureDnsCustomTemplate', new Set([SETTINGS_FILE])],
  ['blockThirdPartyCookies', new Set([SETTINGS_FILE])],
]);

// Settings only main writes, from no renderer at all, the chrome included:
// main's records of payments that may still land (publish-setup-service.js),
// so no renderer can clear the hold on a second top-up or swap, nor the
// warning of a buy that may have paid.
const MAIN_ONLY_SETTINGS = Object.freeze(['antPendingTopUps', 'antPendingSwaps', 'antUnresolvedPurchases']);

/**
 * @returns {string[]} the keys of `settings` that `event`'s sender may not
 *   write over `settings:save`; empty when the whole save is allowed.
 */
function refusedSettingsKeys(event, settings) {
  if (!settings || typeof settings !== 'object') return [];
  const mainOnly = MAIN_ONLY_SETTINGS.filter((key) => Object.prototype.hasOwnProperty.call(settings, key));
  if (isChromeSender(event)) return mainOnly;
  const file = internalPageFileOf(event);
  return [
    ...mainOnly,
    ...[...SETTINGS_KEY_WRITERS]
      .filter(([key, files]) => Object.prototype.hasOwnProperty.call(settings, key) && !files.has(file))
      .map(([key]) => key),
  ];
}

function describeSender(event) {
  const type = senderType(event) || 'unknown';
  let scheme = 'unknown';
  try {
    scheme = String(event?.senderFrame?.url || '').split(':')[0] || 'unknown';
  } catch {
    // frame disposed
  }
  // Scheme only: the log is persistent and a URL could come from a private
  // window.
  return `${type}/${scheme}`;
}

const INSTALLED = Symbol.for('freedom.ipcSenderPolicy');

/**
 * Wrap `ipcMain.handle`/`handleOnce`/`on`/`once` so every handler registered
 * afterwards runs only for an allowed sender. Must run before any module
 * registers a handler (top of main/index.js). Idempotent.
 */
function installIpcSenderPolicy(ipcMain, { logger = console } = {}) {
  if (!ipcMain || ipcMain[INSTALLED]) return;
  ipcMain[INSTALLED] = true;

  const reject = (channel, event) => {
    logger.warn?.(`[ipc-sender-policy] refused "${channel}" from ${describeSender(event)}`);
  };

  const wrapInvoke = (original) =>
    function (channel, handler) {
      if (typeof handler !== 'function') return original.call(this, channel, handler);
      return original.call(this, channel, function (event, ...args) {
        if (!isSenderAllowed(channel, event)) {
          reject(channel, event);
          throw new Error(`IPC channel "${channel}" is not available to this sender`);
        }
        return handler.call(this, event, ...args);
      });
    };

  // Listeners are wrapped once and remembered, so removeListener/off with the
  // caller's original function still finds the registered wrapper.
  const wrappedListeners = new WeakMap();
  const wrapListener = (channel, listener) => {
    let byChannel = wrappedListeners.get(listener);
    if (!byChannel) {
      byChannel = new Map();
      wrappedListeners.set(listener, byChannel);
    }
    if (!byChannel.has(channel)) {
      byChannel.set(channel, function (event, ...args) {
        if (!isSenderAllowed(channel, event)) {
          reject(channel, event);
          // A refused sendSync must still get an answer, or the calling
          // renderer blocks forever.
          try {
            if (event) event.returnValue = null;
          } catch {
            // not a sync message
          }
          return undefined;
        }
        return listener.call(this, event, ...args);
      });
    }
    return byChannel.get(channel);
  };
  const lookupListener = (channel, listener) =>
    wrappedListeners.get(listener)?.get(channel) || listener;

  const wrapOn = (original) =>
    function (channel, listener) {
      if (typeof listener !== 'function') return original.call(this, channel, listener);
      return original.call(this, channel, wrapListener(channel, listener));
    };
  const wrapOff = (original) =>
    function (channel, listener) {
      return original.call(this, channel, lookupListener(channel, listener));
    };

  ipcMain.handle = wrapInvoke(ipcMain.handle);
  if (typeof ipcMain.handleOnce === 'function') ipcMain.handleOnce = wrapInvoke(ipcMain.handleOnce);
  for (const method of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']) {
    if (typeof ipcMain[method] === 'function') ipcMain[method] = wrapOn(ipcMain[method]);
  }
  for (const method of ['off', 'removeListener']) {
    if (typeof ipcMain[method] === 'function') ipcMain[method] = wrapOff(ipcMain[method]);
  }
}

module.exports = {
  installIpcSenderPolicy,
  isSenderAllowed,
  isChromeSender,
  refusedSettingsKeys,
  describeSender,
  internalPageFileForUrl,
  isChromeIndexUrl,
  TIER,
  WEBVIEW_CHANNEL_TIERS,
  PUBLIC_CHANNELS,
  INTERNAL_CHANNELS,
  SETTINGS_CHANNELS,
  PROFILE_MANAGER_CHANNELS,
  PAGE_CHANNELS,
  APPROVALS_CHANNELS,
  PHONE_CHANNELS,
  CHROME_INDEX,
  PAGES_DIR,
  APPROVALS_HTML,
  PHONE_HTML,
};

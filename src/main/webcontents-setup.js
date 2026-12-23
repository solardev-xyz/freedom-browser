const log = require('./logger');
const path = require('path');
const { BrowserWindow, app } = require('electron');
const { activeBzzBases } = require('./state');
const {
  cleanupWebContents: cleanupX402WebContents,
  settlePendingPaymentsOnNavigation: settleX402PaymentsOnNavigation,
  noteNavigationStart: noteX402NavigationStart,
} = require('./x402/intercept');
const { cleanupAdblockWebContents } = require('./adblock/service');
const {
  isPrivateWebContents,
  isPrivatePartition,
  getPartitionForWebContents,
  isTorSession,
  isTorWebContents,
  isTorPartition,
} = require('./private/private-windows');
const { applyTorWebRtcPolicy } = require('./tor-window');
const { trackTabNavigation } = require('./tor-held-loads');
const { WEBVIEW_BOOT_SWITCH, buildWebviewBootSwitch } = require('./webview-boot');
const { isExternalProtocolUrl, trackUserGestures } = require('./external-protocol');
const { requestOpenExternal } = require('./permissions/permissions-manager');
const { claimPopup, reportBlockedPopup } = require('./popup-blocker');
const { attachTabSwitchKeys } = require('./tab-switch-keys');
const { isTouchIdPasskeysEnabled } = require('./passkeys');
const { isAgentPage } = require('./wallet/agent-tab-custody');
const { trackPageGuest } = require('./page/page-requests');

const sanitizeUrlForLog = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return 'unknown';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      return 'file://<redacted>';
    }
    if (
      parsed.protocol === 'bzz:' ||
      parsed.protocol === 'ipfs:' ||
      parsed.protocol === 'ipns:' ||
      parsed.protocol === 'web3:' ||
      parsed.protocol === 'freedom:' ||
      parsed.protocol === 'freedom-preview:'
    ) {
      return `${parsed.protocol}//<redacted>`;
    }
    return parsed.origin;
  } catch {
    if (
      rawUrl.startsWith('bzz://') ||
      rawUrl.startsWith('ipfs://') ||
      rawUrl.startsWith('ipns://') ||
      rawUrl.startsWith('web3://') ||
      rawUrl.startsWith('freedom://') ||
      rawUrl.startsWith('freedom-preview://')
    ) {
      return `${rawUrl.split('://')[0]}://<redacted>`;
    }
    return 'unknown';
  }
};

// PRIVATE MODE GUARD (navigation logging): `log.info` lands in the persistent
// <userData>/logs/main.log, which outlives the private window and the app.
// Even the sanitised form leaks where a private tab went (an http origin, or
// the whole `rad:`/`ethereum:` URI, which has no origin to strip back to), so
// private-window navigations log nothing beyond the fact that one happened.
// Fails closed for the same reason ownerWindowOf does: if privacy cannot be
// determined, redact. It also keeps the throw out of the will-navigate /
// setWindowOpenHandler callbacks, where it would escape unhandled.
const isPrivateSender = (contents) => {
  try {
    return isPrivateWebContents(contents);
  } catch {
    return true;
  }
};

const navUrlForLog = (contents, rawUrl) =>
  isPrivateSender(contents) ? '<private>' : sanitizeUrlForLog(rawUrl);

// Resolve the BrowserWindow that hosts a webview's contents. Webviews carry
// their chrome renderer as hostWebContents; routing through it (instead of
// picking an arbitrary window) keeps tab-open requests in the window the
// user clicked in — load-bearing for private windows, where a link opened
// from a private page must never materialise as a tab in a normal window
// (and vice versa). Returns null when no window can be resolved safely —
// callers must treat that as "drop the action".
function ownerWindowOf(contents) {
  try {
    const host = contents.hostWebContents || contents;
    const win = BrowserWindow.fromWebContents(host);
    if (win && !win.isDestroyed()) return win;
  } catch {
    // contents may be tearing down
  }

  // PRIVATE MODE GUARD (cross-privacy routing): the fallback below picks an
  // *arbitrary* other window, which for a private sender can hand the private
  // page's URL to a normal window on the default persistent session — a
  // history row, persistent cookies and injected providers for a link the
  // user opened privately. There is no safe arbitrary window for a private
  // action, so an unresolvable private owner drops the action instead. The
  // check fails closed: if privacy cannot be determined we assume private.
  if (isPrivateSender(contents)) return null;

  // Fallback: previous behaviour (any other window) so a race during window
  // teardown degrades to the old routing instead of dropping the action.
  //
  // Every dereference below is guarded: a window that is mid-teardown stays
  // in getAllWindows() while its webContents is ALREADY destroyed, so a bare
  // `win.webContents.id` throws `Object has been destroyed` synchronously
  // inside the setWindowOpenHandler / will-navigate callback and escapes as
  // an unhandled main-process exception. (Same hazard bc5fbaa fixed in the
  // e2e sweeps; this is the product-code sibling.)
  try {
    const senderId = contents?.id;
    return (
      BrowserWindow.getAllWindows().find((win) => {
        try {
          if (!win || win.isDestroyed?.()) return false;
          const wc = win.webContents;
          if (!wc || wc.isDestroyed?.()) return false;
          return wc.id !== senderId;
        } catch {
          // This window went away between the guard and the read.
          return false;
        }
      }) || null
    );
  } catch {
    // getAllWindows() itself failed (app shutting down) — drop the action.
    return null;
  }
}

// Injected into every non-internal page at user origin; see the dom-ready
// handler below (#923).
const PAGE_DEFAULTS_CSS = 'html { color-scheme: light; }';

// The only preload a tab <webview> may run. tabs.js asks for it through
// `internal:get-webview-preload-path`, which answers this same path.
const WEBVIEW_PRELOAD_PATH = path.join(__dirname, 'webview-preload.js');

// Guest preferences every tab <webview> gets regardless of what the embedder
// asked for. tabs.js already requests these through the `webpreferences`
// attribute, but that attribute is written by a renderer; the main process is
// the only place a (compromised or buggy) chrome renderer cannot talk its way
// past. Electron security checklist items 2-4, 6, 8, 9 and 12.
const FORCED_WEBVIEW_PREFERENCES = Object.freeze({
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  enableBlinkFeatures: undefined,
});

function hardenWebviewPreferences(webPreferences) {
  for (const [key, value] of Object.entries(FORCED_WEBVIEW_PREFERENCES)) {
    if (value === undefined) {
      delete webPreferences[key];
    } else {
      webPreferences[key] = value;
    }
  }
  // Pin the preload rather than trusting the path the renderer supplied: a
  // guest that asked for a preload gets ours, never another file on disk.
  if (webPreferences.preload || webPreferences.preloadURL) {
    webPreferences.preload = WEBVIEW_PRELOAD_PATH;
  }
  delete webPreferences.preloadURL;
}

// The preload's per-load constants (webview-boot.js, #512) on the guest's
// command line. Private is decided the way isPrivateWebContents decides it
// for the guest — its window ever hosted a private session, or its partition
// is a private one — and either one is enough (fails closed). Any switch of
// the same name already in the list is dropped first: the embedder renderer
// must not be able to hand the guest its own answer.
function attachWebviewBoot(embedder, webPreferences, params) {
  const partition = webPreferences.partition ?? params?.partition;
  const isPrivate = isPrivateWebContents(embedder) || isPrivatePartition(partition);
  // A Tor window's tab (#473): its preload takes WebRTC away (tor-window.js).
  const isTor = isTorWebContents(embedder) || isTorPartition(partition);
  const existing = Array.isArray(webPreferences.additionalArguments)
    ? webPreferences.additionalArguments
    : [];
  webPreferences.additionalArguments = [
    ...existing.filter((arg) => !String(arg).startsWith(WEBVIEW_BOOT_SWITCH)),
    buildWebviewBootSwitch({ isPrivate, isTor, touchIdPasskeys: isTouchIdPasskeysEnabled() }),
  ];
}

// The chrome renderer (index.html) holds the full privileged preload API, so
// its top frame must never leave index.html: a link or HTML file dropped on
// the window outside a <webview>, or any scripted navigation, would otherwise
// load that content with `window.electronAPI` et al. attached. It never
// navigates itself (tabs navigate inside their webviews) and never opens
// windows of its own.
function lockChromeWindow(contents, tag, isManagedPage) {
  const block = (event, url) => {
    // Hidden automation BrowserWindows are page hosts, not chrome. Only the
    // main-owned manager can identify them, and they must carry no preload.
    // Check at navigation time: adoption happens after web-contents-created.
    try {
      const preferences = contents.getLastWebPreferences?.();
      if (isManagedPage?.(contents) === true && preferences?.sandbox === true &&
          preferences.contextIsolation === true && preferences.nodeIntegration === false &&
          !preferences.nodeIntegrationInSubFrames && !preferences.nodeIntegrationInWorker && !preferences.webviewTag &&
          !preferences.preload && !preferences.preloadURL && preferences.webSecurity !== false) return;
    } catch { /* Unknown ownership/preferences keep the chrome lock. */ }
    log.warn(`${tag} blocked chrome-window navigation: ${navUrlForLog(contents, url)}`);
    event.preventDefault();
  };
  contents.on('will-navigate', block);
  contents.on('will-redirect', block);
  contents.setWindowOpenHandler?.(({ url }) => {
    log.warn(`${tag} blocked chrome-window popup: ${navUrlForLog(contents, url)}`);
    return { action: 'deny' };
  });
}

function registerWebContentsHandlers({ isManagedPage, openAgentPopup } = {}) {
  app.on('web-contents-created', (_event, contents) => {
    // TOR WINDOW GUARD (#473): no WebRTC UDP outside the SOCKS proxy, set
    // before anything in the page runs (tor-window.js).
    try {
      if (isTorSession(contents.session)) applyTorWebRtcPolicy(contents);
    } catch (err) {
      log.warn('[tor-window] could not set the WebRTC policy:', err?.message || err);
    }
    // A page load held back until Tor is connected opens only while it's
    // still the tab's latest navigation (tor-held-loads.js; #473, #1248).
    trackTabNavigation(contents);
    let previousRtcPolicy;
    contents.on('did-start-navigation', (_event, url, inPlace, isMainFrame) => {
      if (!isMainFrame) return;
      // The page an x402 payment asked from is being left: a payment, or a
      // card's Back, no longer acts for it (x402/intercept.js, #1599).
      if (!inPlace) noteX402NavigationStart(contents.id);
      if (url.startsWith('freedom-preview://')) {
        previousRtcPolicy ??= contents.getWebRTCIPHandlingPolicy?.() || 'default';
        contents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
      } else if (previousRtcPolicy !== undefined) {
        contents.setWebRTCIPHandlingPolicy?.(previousRtcPolicy);
        previousRtcPolicy = undefined;
      }
    });
    // A committed main-frame navigation leaves the page an unsent x402
    // signature was waiting on: it is settled `withheld` unless this is its
    // paid retry (x402/intercept.js).
    contents.on('did-navigate', (_event, url, httpResponseCode) => {
      settleX402PaymentsOnNavigation(contents.id, url, httpResponseCode);
    });
    contents.once('destroyed', () => {
      activeBzzBases.delete(contents.id);
      cleanupX402WebContents(contents.id);
      cleanupAdblockWebContents(contents.id);
    });

    const id = contents.id;
    const type = contents.getType?.() || 'unknown';
    const tag = `[webcontents:${id}:${type}]`;

    // Tab webviews: run the webview preload in sub-frames too, so an iframe
    // (an embedded YouTube player, say) gets its adblock scriptlets at
    // document start like the main frame does (#410). The preload returns
    // right after the scriptlet step in a sub-frame, so no other preload
    // surface — wallet providers, freedomAPI — reaches iframes. Node
    // integration itself stays off (sandbox + contextIsolation, tabs.js).
    // The <webview> `webpreferences` attribute can't set this; only the
    // embedder's will-attach-webview can.
    // Precedent (accepted by the maintainer in PR #412): this is how Electron
    // adblockers do it. Ghostery's @ghostery/adblocker-electron registers its
    // preload with `session.registerPreloadScript({ type: 'frame' })` and its
    // example app turns this same flag on, because Electron only gives a
    // child frame's preload working IPC with it set; browsers and extensions
    // inject into every frame too (uBlock Origin's `all_frames`, Brave).
    contents.on('will-attach-webview', (_event, webPreferences, params) => {
      hardenWebviewPreferences(webPreferences);
      if (params?.src?.startsWith('freedom-preview://') && !isPrivateWebContents(contents) &&
          !isPrivatePartition(webPreferences.partition ?? params?.partition)) webPreferences.partition = 'freedom-workspace-preview';
      webPreferences.nodeIntegrationInSubFrames = true;
      // Paint the guest's own canvas instead of letting the chrome show
      // through it, the way a Chrome tab does. Electron makes a <webview>
      // guest transparent by default, so a page that sets no background of
      // its own showed the toolbar colour behind it (dark grey with Freedom
      // in dark theme, under the page's unchanged black text). Opaque, an
      // unstyled page gets Chromium's white canvas, and a page whose dark
      // background sits on <body> only (x.com) still fills the window, since
      // nothing paints <html> over it (#923).
      webPreferences.transparent = false;
      if (webPreferences.preload) attachWebviewBoot(contents, webPreferences, params);
    });

    if (type === 'window') {
      lockChromeWindow(contents, tag, isManagedPage);
    }

    // Next/Previous Tab are claimed here, before the chrome or the page sees
    // the key, so they work wherever focus is — see tab-switch-keys.js (#556).
    if (type === 'window' || type === 'webview') {
      attachTabSwitchKeys(contents);
    }

    // For webview contents, fix dark defaults and intercept navigation
    if (type === 'webview') {
      // Main numbers each committed document of a tab guest, and binds the
      // nonce its preload sends with `page:hello` (freedom-core design 0011,
      // src/main/page/). A webview that isn't a chrome window's tab is
      // tracked too, and refused when it asks.
      trackPageGuest(contents);

      // An external-protocol launch (magnet:, mailto:, …) must follow real
      // user input on the page; Electron does not report Chromium's gesture
      // bit, so the guest's input stream stands in for it (#406).
      trackUserGestures(contents);

      // Keep pages without dark-mode support on light system colours
      // (Canvas, CanvasText, form controls, scrollbars) whatever the app or
      // OS theme. `color-scheme` only, at user origin: a page's own
      // `color-scheme` property and colours (author origin, including
      // @media (prefers-color-scheme: dark)) still win — a bare
      // <meta name="color-scheme"> does not, as before — and no background is
      // set on <html> or <body> — a user-origin `background-color` on <html>
      // stopped a <body>-only dark background (x.com) from covering the
      // window and left it white around the page's columns (#923). The
      // white canvas for unstyled pages comes from the guest being opaque
      // (`transparent = false` in will-attach-webview above).
      contents.on('dom-ready', () => {
        const url = contents.getURL();
        const isInternal = url.startsWith('file:') && url.includes('/pages/');
        if (!isInternal) {
          contents
            .insertCSS(PAGE_DEFAULTS_CSS, {
              cssOrigin: 'user',
            })
            .catch(() => {});
        }
      });

      contents.setWindowOpenHandler(({ url, frameName, disposition, referrer }) => {
        if (contents.getURL().startsWith('freedom-preview://')) {
          log.info(`${tag} blocked an isolated preview window request`);
          return { action: 'deny' };
        }
        log.info(
          `${tag} intercepted new window request: ${navUrlForLog(contents, url)} ` +
            `(target: ${frameName || 'none'}, disposition: ${disposition || 'default'})`
        );
        // Contract-hosted pages are not allowed to create windows themselves.
        // Trusted anchor activations are intercepted in webview-preload and
        // handed to the host renderer before this callback; anything reaching
        // here from a web3: document is therefore denied without navigation.
        if (contents.getURL().startsWith('web3://')) {
          return { action: 'deny' };
        }
        // `target="_blank"` / `window.open` to an external scheme (magnet:,
        // mailto:, …): Chrome launches it without leaving a tab behind. Opening
        // a tab here would route the URL through the address bar's typed-URL
        // path, which launches without asking — so it goes through the same
        // per-site gate a same-tab link click does instead (#406). The
        // window-open handler reports no frame, so the requesting frame is
        // read from the referrer; with no referrer the top document is taken
        // as the requester.
        if (isExternalProtocolUrl(url)) {
          requestOpenExternal({
            webContents: contents,
            url,
            isMainFrame: false,
            requestingUrl: referrer?.url || contents.getURL(),
            privatePartition: getPartitionForWebContents(contents),
          });
          return { action: 'deny' };
        }
        // Pass targetName for named link targets (e.g. target="mywindow")
        // Skip special targets (_blank, _self, _parent, _top) - they should use default behavior
        const isNamedTarget = !!frameName && !frameName.startsWith('_');
        // Popup blocker (#442): a new tab needs a user gesture on this page
        // (consumed, so one click opens one tab), or the site's "Always
        // allow pop-ups"; Freedom's internal pages are exempt. A blocked one
        // is reported to the tab's window for the address-bar icon. See
        // popup-blocker.js.
        const verdict = claimPopup(contents);
        if (!verdict.allowed) {
          log.info(`${tag} blocked popup without a user gesture: ${navUrlForLog(contents, url)}`);
          reportBlockedPopup(contents, {
            url,
            targetName: isNamedTarget ? frameName : null,
            // A plain named open (no modifier, not a sized popup) may still
            // re-navigate a tab that already carries the name, as in Chrome.
            reuseOnly: isNamedTarget && disposition === 'foreground-tab',
            origin: verdict.origin,
          });
          return { action: 'deny' };
        }
        // A page in Agent custody cannot hand a site a tab outside it, where
        // the site's auto-approve rules would answer again (audit M1). Its
        // popup opens as an Agent-held tab (agent service openCustodyPopup)
        // or not at all.
        if (isAgentPage(contents)) {
          log.info(`${tag} popup from a page in Agent custody opens in Agent custody`);
          Promise.resolve()
            .then(() => openAgentPopup?.(contents, url))
            .then((opened) => {
              if (opened !== true) log.info(`${tag} popup from a page in Agent custody was not opened`);
            })
            .catch(() => {});
          return { action: 'deny' };
        }
        // Send message to the owning BrowserWindow to open URL in new tab
        const parentWindow = ownerWindowOf(contents);
        if (parentWindow) {
          // Chromium already resolved the activation's modifiers into a
          // disposition: Ctrl/Cmd+click (and middle-click) give
          // `background-tab`, Shift+click and sized `window.open` popups give
          // `new-window`, a plain `target="_blank"` gives `foreground-tab`.
          // Forward it instead of collapsing everything into a foreground tab
          // the way this handler used to — that switched the user off the page
          // they were reading on every Ctrl+click. See #303. The renderer turns
          // `newWindow` back into the existing `window:new-with-url` request,
          // which is where the private-window guard lives.
          parentWindow.webContents.send('tab:new-with-url', url, isNamedTarget ? frameName : null, {
            background: disposition === 'background-tab',
            newWindow: disposition === 'new-window',
            // The opener, so the renderer can record which tab opened a named
            // target (a later gesture-less reuse is scoped to it).
            openerGuestId: contents.id,
          });
        }
        return { action: 'deny' };
      });

      // Intercept navigation to custom protocols (freedom://, bzz://, ipfs://,
      // ipns://, web3://, rad:, ethereum:, ens://). `ens://` is included so legacy
      // links inside pages route through the renderer's ENS resolver instead
      // of failing as an unknown scheme — bookmarks created before the
      // transport-aware migration still carry the legacy prefix.
      contents.on('will-navigate', (event, url) => {
        const currentUrl = contents.getURL();
        if (currentUrl.startsWith('freedom-preview://')) {
          let samePreviewOrigin;
          try {
            const current = new URL(currentUrl);
            const destination = new URL(url);
            samePreviewOrigin =
              current.protocol === destination.protocol && current.host === destination.host;
          } catch {
            samePreviewOrigin = false;
          }
          if (!samePreviewOrigin) {
            log.info(`${tag} blocked isolated preview navigation`);
            event.preventDefault();
          }
          return;
        }
        // A CSP sandbox is the primary boundary for contract-hosted HTML. This
        // main-process guard is defence in depth: scripted location changes
        // cannot replace the isolated app with a mutable web origin. Genuine
        // link clicks are already routed through `link:navigate` by preload.
        if (contents.getURL().startsWith('web3://')) {
          log.info(`${tag} blocked onchain app navigation: ${navUrlForLog(contents, url)}`);
          event.preventDefault();
          return;
        }
        if (
          url.startsWith('freedom://') ||
          url.startsWith('bzz://') ||
          url.startsWith('ipfs://') ||
          url.startsWith('ipns://') ||
          url.startsWith('web3://') ||
          url.startsWith('ens://') ||
          url.startsWith('rad:') ||
          url.startsWith('ethereum:')
        ) {
          log.info(`${tag} intercepted custom protocol navigation: ${navUrlForLog(contents, url)}`);
          event.preventDefault();
          // Send to the owning window to handle via the browser's navigation
          // system, naming the guest that asked: the window loads it into that
          // guest's tab, never into whichever tab happens to be active (#969).
          const parentWindow = ownerWindowOf(contents);
          if (parentWindow) {
            parentWindow.webContents.send('navigate-to-url', url, contents.id);
          }
        }
      });
    }

    contents.on('render-process-gone', (_evt, details) => {
      log.error(`${tag} render-process-gone`, details);
    });

    contents.on('crashed', () => {
      log.error(`${tag} crashed event (legacy)`);
    });

    contents.on('unresponsive', () => {
      log.warn(`${tag} became unresponsive`);
    });

    contents.on('responsive', () => {
      log.warn(`${tag} responsive again`);
    });
  });

  app.on('child-process-gone', (_event, details) => {
    log.error('[child-process-gone]', details);
  });

  app.on('render-process-gone', (_event, details) => {
    log.error('[render-process-gone-global]', details);
  });
}

module.exports = {
  registerWebContentsHandlers,
  WEBVIEW_PRELOAD_PATH,
};

/**
 * The User-Agent web content sees: plain Chrome, not Freedom (issue #471).
 *
 * Electron's default User-Agent carries two extra product tokens,
 * `<AppName>/<version>` and `Electron/<version>`, and the full Chromium build
 * number. Few people run Freedom, so those tokens alone made every user close
 * to uniquely identifiable (EFF Cover Your Tracks: 18.44 bits from the UA).
 *
 * Stock Chrome sends the "reduced" UA: a frozen per-OS-family platform token
 * (Chromium's `GetUnifiedPlatform()`, e.g. `X11; Linux x86_64` on every Linux
 * CPU), then `Chrome/<major>.0.0.0` with the minor/build/patch frozen at zero.
 * We rebuild exactly that shape from Electron's default and assign it to
 * `app.userAgentFallback` before any session or webContents exists. Probed
 * against Electron 44.7.0 (2026-10-12): the fallback then reaches the default
 * session, `persist:` and in-memory (private-window) partitions, <webview>
 * guests, dedicated workers, `navigator.userAgent` and the `User-Agent`
 * request header alike.
 *
 * Client hints need nothing from us, as of the same probe: Electron's
 * `navigator.userAgentData` brand list is `Not?A_Brand` + `Chromium` (no
 * Electron or Freedom brand; `getHighEntropyValues().fullVersionList` the
 * same, with the real Chromium version Chrome reports there too), and it
 * sends no `Sec-CH-UA*` request headers even after an `Accept-CH` opt-in.
 *
 * Requests that identify Freedom on purpose set their own header and are not
 * affected: the updater (`updater.js`, `autoUpdater.requestHeaders`) and the
 * GitHub bridge's API calls (`github-bridge.js`).
 *
 * One exception: Google sign-in (issue #1326). With the plain Chrome UA,
 * `accounts.google.com` ends every sign-in on "Couldn't sign you in. This
 * browser or app may not be secure." The A/B in #1326 (same build and
 * profile, Electron 45.2.1, macOS) showed the UA alone decides it: with
 * Electron's default UA the same sign-in goes through. Our guess (not proven)
 * is that a UA claiming Chrome is held to what Google Chrome also sends (the
 * `Google Chrome` client-hint brand, `Sec-CH-UA*` headers), which Electron
 * doesn't, while a UA admitting to Electron makes no such claim. So
 * `accounts.google.com`, and only that host, gets Electron's default UA back,
 * in the `User-Agent` header and in `navigator.userAgent` (Google's check runs
 * JavaScript). The privacy cost is close to nil: #471 is about cross-site
 * fingerprinting, and on that page the user is identifying themselves to
 * Google anyway. That holds for Tor windows too, so they get the same
 * exception. Everything else keeps the plain Chrome UA.
 *
 * How, in every session a user can sign in from (default, private, Tor; they
 * all run the shared webRequest dispatcher), probed against Electron 45.2.1
 * (2026-12-15):
 * - Header: a `google-signin-ua` onBeforeSendHeaders handler. A request to
 *   the host carries Electron's default UA, an iframe or `fetch` from another
 *   site included. A request anywhere else that carries it is set back to the
 *   plain Chrome UA: the first request of a navigation that leaves the host
 *   is built before the tab's UA below is switched back, and the sign-in
 *   page's own requests to other hosts (gstatic, …) would carry it as well.
 * - `navigator.userAgent`: `webContents.setUserAgent()` per tab, from the
 *   main-frame `did-start-navigation` — the one point Chromium lets a
 *   navigation pick up a new UA. Called anywhere else while a load is in
 *   flight, Chromium reloads the old page instead (seen from `will-redirect`),
 *   and from `did-redirect-navigation` Electron crashed. So a redirect that
 *   crosses into or out of the host (`mail.google.com` → accounts, accounts
 *   → a site's OAuth callback) is cancelled in `will-redirect` and loaded
 *   afresh, in tab guests only. The reload is a new, browser-initiated GET:
 *   no Referer (we don't invent one, which would show Google the page the
 *   tab was on), SameSite=Strict cookies sent as for a typed address, and a
 *   307/308 POST redirect into the host loses its body. A navigation that never
 *   commits (a download, a 204, Stop) would leave the tab on the wrong UA, so
 *   `did-stop-loading` sets it back from the committed URL; that changes the
 *   live document's `navigator.userAgent` without reloading it.
 * - An iframe of the host inside another site gets the header only: the JS
 *   UA is per tab, and the top-level page decides it.
 * - A sign-in popup (`window.open`, `target=_blank`) opens as a new tab
 *   (webcontents-setup.js), which is a new webContents hooked like any other.
 */

// Electron's default: `Mozilla/5.0 (<platform>) AppleWebKit/537.36 (KHTML,
// like Gecko) <App>/<v> Chrome/<full> Electron/<v> Safari/537.36`.
const CHROME_PREFIX = /^Mozilla\/5\.0 \(([^()]+)\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) /;

// Chromium's frozen `GetUnifiedPlatform()` tokens (content/common/user_agent.cc),
// the only platform strings a reduced Chrome UA carries. Electron's default
// does *not* use them on Linux: its token follows `uname -m`, so an arm64
// build says `X11; Linux aarch64` (and a 32-bit one `Linux i686`), which no
// stock Chrome ever sends next to a reduced `Chrome/<major>.0.0.0`.
const UNIFIED_PLATFORMS = [
  [/^Macintosh\b/, 'Macintosh; Intel Mac OS X 10_15_7'],
  [/^Windows\b/, 'Windows NT 10.0; Win64; x64'],
  [/\bAndroid\b/, 'Linux; Android 10; K'],
  [/\bCrOS\b/, 'X11; CrOS x86_64 14541.0.0'],
  [/\bLinux\b/, 'X11; Linux x86_64'],
];

function unifiedPlatform(platform) {
  const hit = UNIFIED_PLATFORMS.find(([re]) => re.test(platform));
  return hit ? hit[1] : platform;
}

// Product tokens stock Chrome's UA is made of; anything else is Electron's or ours.
const CHROME_TOKENS = new Set(['Mozilla', 'AppleWebKit', 'Chrome', 'Safari', 'Mobile']);

function chromeUserAgent(electronUserAgent, chromeVersion) {
  const ua = String(electronUserAgent || '');
  const major = String(chromeVersion || '').split('.')[0];
  const prefix = ua.match(CHROME_PREFIX);
  if (prefix && /^\d+$/.test(major)) {
    return `Mozilla/5.0 (${unifiedPlatform(prefix[1])}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  // A shape we don't recognise (a future Electron changing its template):
  // still drop every product token Chrome doesn't send, rather than ship it.
  return ua
    .replace(/\s+([^\s()/]+)\/[^\s()]+/g, (token, name) => (CHROME_TOKENS.has(name) ? token : ''))
    .trim();
}

// Electron's default UA as it was before applyWebUserAgent rewrote it, and
// the plain Chrome UA it was rewritten to. Null until applyWebUserAgent ran.
let userAgents = null;

// Must run before the first session/webContents is created: a session reads
// the fallback when it is made.
function applyWebUserAgent(app, chromeVersion = process.versions.chrome) {
  const original = app.userAgentFallback;
  app.userAgentFallback = chromeUserAgent(original, chromeVersion);
  // Keep the first call's original: a second call would see the Chrome UA.
  userAgents = {
    electron: userAgents?.electron ?? original,
    chrome: app.userAgentFallback,
  };
  return app.userAgentFallback;
}

// The one host that gets Electron's default UA (issue #1326). Exact match: not
// a subdomain, not a look-alike such as `accounts.google.com.example`.
const GOOGLE_SIGN_IN_HOST = 'accounts.google.com';

function isGoogleSignInUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  return parsed.hostname.toLowerCase().replace(/\.$/, '') === GOOGLE_SIGN_IN_HOST;
}

/** The UA web content should see at `url`, or null before applyWebUserAgent. */
function userAgentForUrl(url) {
  if (!userAgents) return null;
  return isGoogleSignInUrl(url) ? userAgents.electron : userAgents.chrome;
}

/**
 * onBeforeSendHeaders: Electron's default UA to the sign-in host, the plain
 * Chrome UA in its place anywhere else. Other UAs (a request that names
 * Freedom on purpose) are left alone. Returns new headers, or null.
 */
function signInUserAgentHeaders(details) {
  if (!userAgents) return null;
  const headers = details?.requestHeaders || {};
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'user-agent');
  const current = key ? headers[key] : undefined;
  let next;
  if (isGoogleSignInUrl(details?.url)) next = userAgents.electron;
  else if (current === userAgents.electron) next = userAgents.chrome;
  if (next === undefined || current === next) return null;
  const out = { ...headers };
  if (key) delete out[key];
  out['User-Agent'] = next;
  return { requestHeaders: out };
}

/** Set the tab's JS-visible UA for `url`; no-op when it already matches. */
function syncTabUserAgent(contents, url) {
  const want = userAgentForUrl(url);
  if (!want || contents.isDestroyed?.()) return;
  if (contents.getUserAgent() !== want) contents.setUserAgent(want);
}

function eventArgs(details, url, isMainFrame) {
  return { url: details?.url ?? url, isMainFrame: details?.isMainFrame ?? isMainFrame };
}

// Load a redirect target whose hop was just cancelled. Not in the same turn:
// loaded a microtask after will-redirect, it raced the cancelled navigation
// and failed with ERR_FAILED in the real app (Electron 45.2.1,
// mail.google.com → accounts, 2026-12-15); a macrotask later it went
// through. One retry for the same race, only while nothing else has started
// navigating the tab.
const RELOAD_RETRY_MS = 100;

function reloadAfterCancel(contents, url, navStarts, log, attempt = 0) {
  const startsAtCancel = navStarts();
  setTimeout(
    () => {
      if (contents.isDestroyed?.() || navStarts() !== startsAtCancel) return;
      Promise.resolve()
        .then(() => contents.loadURL(url))
        .catch((err) => {
          if (attempt === 0 && !contents.isDestroyed?.() && navStarts() === startsAtCancel) {
            reloadAfterCancel(contents, url, navStarts, log, 1);
            return;
          }
          log?.warn?.(`[web-user-agent] redirect reload failed: ${err?.message || err}`);
        });
    },
    attempt === 0 ? 0 : RELOAD_RETRY_MS
  );
}

/** Follow one webContents' main-frame navigations; see the header comment. */
function trackSignInUserAgent(contents, log) {
  // Main-frame navigation starts, so a deferred reload can tell whether
  // anything else has navigated the tab since.
  let navStarts = 0;
  contents.on('did-start-navigation', (details, url, isInPlace, isMainFrame) => {
    const nav = eventArgs(details, url, isMainFrame);
    if (!nav.isMainFrame || (details?.isSameDocument ?? isInPlace)) return;
    navStarts += 1;
    syncTabUserAgent(contents, nav.url);
  });
  contents.on('will-redirect', (details, url, _isInPlace, isMainFrame) => {
    const nav = eventArgs(details, url, isMainFrame);
    // Tab guests only: a chrome window must never be navigated from here
    // (webcontents-setup.js#lockChromeWindow), and loadURL would bypass its
    // will-navigate lock. Anything else gets the header and the
    // did-stop-loading correction, not the redirect reload.
    if (!nav.isMainFrame || contents.getType?.() !== 'webview') return;
    const want = userAgentForUrl(nav.url);
    if (!want || contents.getUserAgent() === want) return;
    // Only did-start-navigation may switch the UA of a navigation, so this
    // hop starts again as its own one. Don't call setUserAgent here: with a
    // load in flight Chromium answers it by reloading the old page.
    details.preventDefault();
    reloadAfterCancel(contents, nav.url, () => navStarts, log);
  });
  // A navigation that started but never committed: back to the page's own UA.
  contents.on('did-stop-loading', () => {
    try {
      syncTabUserAgent(contents, contents.getURL());
    } catch {
      // Destroyed or not attached: nothing to set.
    }
  });
}

/**
 * Install the Google sign-in exception: the header handler (before
 * attachWebRequestDispatcher, so every session gets it) and the per-tab
 * `navigator.userAgent` switch for every webContents created from now on.
 */
function installGoogleSignInUserAgent({ app, registerWebRequestHandler, log }) {
  registerWebRequestHandler('onBeforeSendHeaders', 'google-signin-ua', signInUserAgentHeaders);
  app.on('web-contents-created', (_event, contents) => trackSignInUserAgent(contents, log));
}

module.exports = {
  applyWebUserAgent,
  chromeUserAgent,
  unifiedPlatform,
  isGoogleSignInUrl,
  userAgentForUrl,
  signInUserAgentHeaders,
  trackSignInUserAgent,
  installGoogleSignInUserAgent,
  _resetWebUserAgent: () => {
    userAgents = null;
  },
};

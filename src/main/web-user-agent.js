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
 * `accounts.google.com`, and only while the tab is on it, gets Electron's
 * default UA back, in the `User-Agent` header and, once the sign-in page has
 * loaded, in `navigator.userAgent`. The privacy cost is close to nil: #471 is
 * about cross-site fingerprinting, and on that page the user is identifying
 * themselves to Google anyway. That holds for Tor windows too, so they get
 * the same exception. Everything else keeps the plain Chrome UA, a page that
 * embeds a sign-in host script or iframe (Google Identity Services' `gsi/
 * client`, a One Tap iframe) included.
 *
 * How, in every session a user can sign in from (default, private, Tor; they
 * all run the shared webRequest dispatcher), probed against Electron 45.2.1
 * (2026-12-15/16):
 * - Header: a `google-signin-ua` onBeforeSendHeaders handler. A main-frame
 *   navigation to the host, and any request to the host from a page whose
 *   top-level document is on the host, carries Electron's default UA. Any
 *   other request that carries it is set back to the plain Chrome UA: the
 *   sign-in page's own requests to other hosts (gstatic, …), and the first
 *   request of a navigation that leaves the host.
 * - `navigator.userAgent`: `webContents.setUserAgent()` per tab, which
 *   changes it for every document live in the tab, so it may only hand
 *   Electron's UA to a document on the host. A main-frame navigation start
 *   only ever switches the tab to the plain Chrome UA, since the document
 *   being left is still live (it could read the value and `window.stop()` the
 *   navigation). The tab gets Electron's UA at `did-stop-loading`, once the
 *   committed sign-in page is the only document left and nothing is loading;
 *   see trackSignInUserAgent. The sign-in page's first scripts read the Chrome
 *   UA, its header is Electron's throughout, and Google accepts that (a fresh
 *   profile with no automation attached: the email step answers "Couldn't
 *   find this account" for an unknown address, where the plain Chrome UA
 *   lands on `/signin/rejected`).
 * - No redirect is cancelled or reloaded: a redirect into or out of the host
 *   is an ordinary navigation, so Referer, SameSite and `Sec-Fetch-Site` stay
 *   what Chromium makes them.
 * - An iframe inside the sign-in page (Google's own, e.g. accounts.youtube.com)
 *   reads the tab's UA: the JS UA is per tab, and the top-level page decides.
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

// The top-level URL a request was made for: the navigation's own URL for a
// main-frame request, else the URL committed in the requesting frame's top
// frame. Null when the request can't be tied to a frame (a service worker, a
// frame already gone): such a request never gets Electron's UA.
function topLevelUrl(details) {
  if (details?.resourceType === 'mainFrame') return details.url;
  try {
    return details?.frame?.top?.url || null;
  } catch {
    return null;
  }
}

/**
 * onBeforeSendHeaders: Electron's default UA to the sign-in host when the tab
 * is on it (the main-frame navigation there, and requests from a page whose
 * top-level document is on the host), the plain Chrome UA in its place
 * anywhere else, a sign-in host script or iframe embedded by another site
 * included. Other UAs (a request that names Freedom on purpose) are left
 * alone. Returns new headers, or null.
 */
function signInUserAgentHeaders(details) {
  if (!userAgents) return null;
  const headers = details?.requestHeaders || {};
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'user-agent');
  const current = key ? headers[key] : undefined;
  let next;
  if (isGoogleSignInUrl(details?.url) && isGoogleSignInUrl(topLevelUrl(details))) {
    next = userAgents.electron;
  } else if (current === userAgents.electron) next = userAgents.chrome;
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

/**
 * Follow one webContents' main-frame navigations; see the header comment.
 *
 * `setUserAgent()` changes `navigator.userAgent` of every document live in
 * the tab, so it may only hand Electron's UA to a document on the sign-in
 * host. Probed against Electron 45.2.1 (2026-12-16):
 * - At `did-start-navigation` the departing document is still alive (it can
 *   read the value and `window.stop()` the navigation; its `pagehide` and
 *   `unload` run after that too). So a start only ever switches the tab to
 *   the plain Chrome UA, which every site sees anyway.
 *   Switching there is safe while a subframe is still loading too: one
 *   start, one commit, no reload, for a GET and a form POST alike.
 * - At `did-navigate`, with the load still in flight, Chromium answers
 *   `setUserAgent()` by reloading the page (every sign-in page loaded twice).
 * - At `did-stop-loading` nothing is loading and the committed document is
 *   the only one left, so that is where a tab on the host gets Electron's UA.
 * The sign-in page's first scripts therefore read the Chrome UA; its header
 * is Electron's from the first request (signInUserAgentHeaders).
 */
function trackSignInUserAgent(contents) {
  contents.on('did-start-navigation', (details, url, isInPlace, isMainFrame) => {
    const isMain = details?.isMainFrame ?? isMainFrame;
    if (!isMain || (details?.isSameDocument ?? isInPlace)) return;
    if (userAgents && !contents.isDestroyed?.() && contents.getUserAgent() !== userAgents.chrome) {
      contents.setUserAgent(userAgents.chrome);
    }
  });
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
function installGoogleSignInUserAgent({ app, registerWebRequestHandler }) {
  registerWebRequestHandler('onBeforeSendHeaders', 'google-signin-ua', signInUserAgentHeaders);
  app.on('web-contents-created', (_event, contents) => trackSignInUserAgent(contents));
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

/**
 * ipfs:// and ipns:// protocol handlers
 *
 * Registers main-process handlers for the `ipfs:` and `ipns:` schemes
 * (standard, secure, streaming, CORS-enabled; see
 * `registerSchemesAsPrivileged` in `src/main/index.js`). Every
 * `ipfs://<cid|name>/<path>` and `ipns://<key|name>/<path>` request —
 * top-level navigation, sub-resource, `fetch`, media `Range`, CSS `url(...)`,
 * service worker — flows through one of these handlers and into the IPFS
 * backend: the embedded freedom-ipfs native request API, or the configured
 * external gateway.
 *
 * Why this lives in the main process and not the renderer's URL pipeline:
 * pinning the page origin to `ipfs://<cid>/` (or `ipfs://<name>/` for
 * Ethereum-name-backed sites) requires Chromium to never see a gateway URL,
 * so DevTools, `window.location`, cookies, storage and service workers all
 * see the content reference rather than a gateway origin.
 *
 * The core plans each request (freedom-core design 0006, `dweb.open`): it
 * canonicalizes CID and IPNS-key hosts (a host Chromium's parser lowercased
 * beyond recovery gets an actionable 400), answers gateway-form URLs with a
 * 307 to their canonical form (O-3), resolves name hosts (a contenthash for
 * another transport is a 404: a typed scheme is user intent), applies the
 * header strip-list, refuses other methods (405), and names the small-text
 * rule for a GET navigation to the native node. Main checks the plan and
 * executes it (`dweb/dweb-handler.js`) against the backend captured when the
 * request is admitted (`ipfs-manager.js` `ipfsBackend`), for the request's
 * partition, whose lease the handler releases on every exit. A single
 * attempt per request: IPFS has no retry contract, and 4xx and 5xx pass
 * through.
 *
 * A capture can be refused for capacity (freedom-core design 0007, "Private
 * windows"): a private partition that needs an instance of its own when
 * every one is pinned by another. `ipfsBackend()` then throws `BackendBusy`,
 * answered 503 before anything is planned, as admission's own is. That is
 * not the 503 of a node that isn't running: `ref.up` stays readiness.
 *
 * **IPFS off** (#30): the profile's requests go to the cache-only node,
 * which serves what is saved (`ipfs-manager.js`'s `savedBackend`). A page
 * load it can't serve gets a page that says so, in place of the gateway's
 * error; every other request gets the answer as it is.
 */

const log = require('../logger');
const { ipfsBackend } = require('../ipfs-manager');
const { handleDwebRequest, navigationLike } = require('../dweb/dweb-handler');
const { serveLabelled } = require('../dweb/content-trust');
const { jsonErrorResponse } = require('../dweb/plan-executor');
const { BackendBusy } = require('./freedom-ipfsd-node');
const { isPrivateLogContext, runWithPrivateLogContext } = require('../private/private-log-context');

/**
 * Serves one `ipfs:` or `ipns:` request. Exported for tests and harnesses.
 *
 * @param {'ipfs'|'ipns'} namespace - the scheme the handler is registered for
 * @param {Request} request
 * @param {object} [options]
 * @param {string|null} [options.partition] - a private session's partition
 * @param {boolean} [options.isPrivate] - a private window's request
 * @param {Function} [options.requestImpl] - a native node's `request()`, in
 *   place of the running backend's: an up native backend that it serves
 * @param {(trust: object) => void} [options.onTrust] - the content's trust
 *   (dweb-handler.js), for the trust panel
 */
function handleRequest(
  namespace,
  request,
  { partition = null, isPrivate = isPrivateLogContext(), requestImpl = null, onTrust } = {}
) {
  let backend;
  try {
    backend = requestImpl
      ? { ref: { ipfs: 'native', up: true }, url: null, request: requestImpl }
      : ipfsBackend({ partition });
  } catch (err) {
    // The type itself, not its name: any other fault surfaces.
    if (!(err instanceof BackendBusy)) throw err;
    return Promise.resolve(jsonErrorResponse(503, err.message));
  }
  const tag = `[${namespace}-protocol]`;
  return runWithPrivateLogContext(isPrivate, () =>
    backend.saved
      ? serveSaved(request, backend, { partition, tag, onTrust })
      : handleDwebRequest(request, { backend, partition, tag, onTrust })
  );
}

// IPFS off (#30) leaves a cache-only node serving `ipfs://`. A page it can't
// serve from the store gets a page that says so, instead of the gateway's
// bare "502 Bad Gateway". Plain markup under the content's own origin: no
// script, no external resources, nothing the page could read.
//
// Its scheme follows Settings > Appearance, decided here: a guest's
// prefers-color-scheme doesn't follow nativeTheme.themeSource on every
// platform (#233), and the page runs no script to read the setting itself.
function notSavedColorScheme() {
  try {
    const { theme } = require('../settings-store').loadSettings();
    if (theme === 'light' || theme === 'dark') return theme;
    return require('electron').nativeTheme?.shouldUseDarkColors ? 'dark' : 'light';
  } catch {
    return 'light dark';
  }
}

const NOT_SAVED_COPY = {
  title: 'Not saved on this device',
  text: "IPFS is off, so Freedom only opens IPFS pages you've opened before, and this one isn't among them. Turn IPFS on in the Nodes menu, then reload.",
};
// The cache-only node couldn't answer at all (its store didn't open, or it
// failed and is waiting before the next try).
const UNAVAILABLE_COPY = {
  title: 'Saved pages are unavailable',
  text: "IPFS is off, and Freedom couldn't open the pages saved on this device just now. Reload in a few seconds, or turn IPFS on in the Nodes menu.",
};

const notSavedPage = (scheme, { title, text } = NOT_SAVED_COPY) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="${scheme}">
<title>${title}</title>
<style>
:root { color-scheme: ${scheme}; }
body { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; }
main { max-width: 34rem; margin: 18vh auto 0; padding: 0 24px; }
h1 { font-size: 20px; font-weight: 600; margin: 0 0 8px; }
p { margin: 0; opacity: 0.75; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${text}</p>
</main>
</body>
</html>
`;

// Which cache-only answers mean "not in the store": a missing block (502, or
// 504 should a lookup ever wait) or a name never resolved before (404 under
// /ipns/). A 404 under /ipfs/ is a path the stored content itself doesn't
// have, which online IPFS would answer the same way, so it stays as it is.
function isCacheMiss(status, gatewayPath) {
  if (status === 502 || status === 504) return true;
  return status === 404 && gatewayPath.startsWith('/ipns/');
}

// The gateway answers 404 under /ipns/ both for a name it has no record of
// and for a path the name's saved content doesn't have. Below the name's
// root, its root tells them apart: served from the store, the name is saved
// and the 404 is the content's own, which online IPFS would answer too
// (#1476's review). Asked on the same cache-only node; any other answer, or
// none, leaves it a miss.
const IPNS_ROOT_PROBE_MS = 5_000;
async function savedNameRoot(backend, gatewayPath) {
  const [, , name, ...rest] = gatewayPath.split('/');
  if (!name || rest.join('/').replace(/[?#].*$/, '') === '') return false;
  const asked = backend.saved.path;
  try {
    const root = await backend.request({
      path: `/ipns/${name}/`,
      method: 'HEAD',
      headers: {},
      signal: AbortSignal.timeout(IPNS_ROOT_PROBE_MS),
    });
    root.body?.cancel?.().catch(() => {});
    return root.status >= 200 && root.status < 400;
  } catch {
    return false;
  } finally {
    backend.saved.path = asked;
    backend.saved.unavailable = false;
  }
}

/**
 * One request on the cache-only node: the plan's answer, or for a page load
 * the store couldn't serve, the page that says so. That page is main's own
 * answer, so it carries no content label; the plan's answer keeps its own.
 */
async function serveSaved(request, backend, { partition, tag, onTrust }) {
  let trust = null;
  const response = await handleDwebRequest(request, {
    backend,
    partition,
    tag,
    onTrust: (given) => {
      trust = given;
    },
  });
  const { path: gatewayPath, unavailable } = backend.saved;
  if (
    gatewayPath === null ||
    !navigationLike(request) ||
    !(unavailable || isCacheMiss(response.status, gatewayPath)) ||
    (!unavailable && response.status === 404 && (await savedNameRoot(backend, gatewayPath)))
  ) {
    if (trust) onTrust?.(trust);
    return response;
  }
  response.body?.cancel().catch(() => {});
  return new Response(
    notSavedPage(notSavedColorScheme(), unavailable ? UNAVAILABLE_COPY : NOT_SAVED_COPY),
    {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    }
  );
}

/**
 * Build a `register*Protocol(targetSession)` function for the given
 * namespace. Two registrations are exported (ipfs / ipns) so the wire-up
 * in `index.js` mirrors the bzz registration.
 *
 * Call after `app.whenReady()`. Both schemes must already have been
 * registered privileged via `protocol.registerSchemesAsPrivileged` before
 * `app.ready` — see `src/main/index.js`.
 */
function makeRegister(namespace) {
  return function register(targetSession, { privatePartition = null } = {}) {
    if (!targetSession?.protocol?.handle) {
      log.warn(`[${namespace}-protocol] session.protocol.handle unavailable — skipping`);
      return;
    }
    // PRIVATE MODE GUARD (request logging): see registerBzzProtocol — one
    // registration per session, so the private session's handler marks
    // every request it serves as private for the duration.
    const isPrivate = !!privatePartition;
    try {
      // Each response carries its content label for the trust panel
      // (dweb/content-trust.js), which the session takes off before any
      // page can read it.
      targetSession.protocol.handle(namespace, (request) =>
        serveLabelled((onTrust) =>
          handleRequest(namespace, request, { partition: privatePartition, isPrivate, onTrust })
        )
      );
      log.info(`[${namespace}-protocol] handler registered`);
    } catch (err) {
      log.error(`[${namespace}-protocol] failed to register handler:`, err);
    }
  };
}

const registerIpfsProtocol = makeRegister('ipfs');
const registerIpnsProtocol = makeRegister('ipns');

module.exports = {
  registerIpfsProtocol,
  registerIpnsProtocol,
  handleRequest,
};

// `<webview>.loadURL()` returns a promise that Electron rejects whenever the
// load fails or is replaced by another navigation (#1499). The chrome never
// waits on it: it learns about failed loads from `did-fail-load`, and a
// replaced load is the expected outcome of the user (or main) moving on. Left
// alone, every such rejection reaches the chrome window's console as an
// unhandled rejection.
//
// `loadWebviewUrl` starts the load exactly as `webview.loadURL` does and
// swallows only those load-failure rejections. As of Electron 44 they reach
// the renderer as a plain `Error` with no `code`/`errno`, only a message:
//
//   Error invoking remote method 'GUEST_VIEW_MANAGER_CALL':
//     Error: ERR_ABORTED (-3) loading 'file:///…/error.html?error=tor_missing…'
//
// so they are recognised by the `ERR_<NAME> (-<n>) loading` part, which is
// Chromium's net error name and number. Any other rejection is logged, not
// hidden. A synchronous throw (a webview not yet attached, see
// `guestUrlOrEmpty` in tabs.js) is not caught here and reaches the caller as
// before.

const LOAD_FAILURE = /\bERR_[A-Z0-9_]+ \(-\d+\) loading '/;

export const isWebviewLoadFailure = (err) =>
  typeof err?.message === 'string' && LOAD_FAILURE.test(err.message);

export function loadWebviewUrl(webview, url, options) {
  // Forward the arguments exactly as given: callers (and their tests) pass
  // `options` only when there are some.
  const result = options === undefined ? webview.loadURL(url) : webview.loadURL(url, options);
  if (typeof result?.then === 'function') {
    result.then(undefined, (err) => {
      if (isWebviewLoadFailure(err)) return;
      console.error('[navigation] webview.loadURL failed:', err);
    });
  }
  return result;
}

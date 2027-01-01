// The Handshake answer a tab is showing its user (hns-attested.html). It stays
// here, in the shell: the page only says "continue", so it can't name another
// destination.
//
// Keyed by the tab's `<webview>`, like name-continue-grants.js: closing the tab
// drops it, and nothing is written to disk.
const answers = new WeakMap();

export const keepHnsAnswer = (webview, uri, lifetimeSeconds) => {
  answers.set(webview, { uri, expiresAt: Date.now() + lifetimeSeconds * 1000 });
};

/**
 * The address to open, once, or null. `shownUri` is the one on the page the
 * user confirmed: after Back to an older page it differs, and nothing opens.
 */
export const takeHnsAnswer = (webview, shownUri) => {
  const answer = answers.get(webview);
  answers.delete(webview);
  const isCurrent = !!answer && answer.uri === shownUri && Date.now() < answer.expiresAt;
  return isCurrent ? answer.uri : null;
};

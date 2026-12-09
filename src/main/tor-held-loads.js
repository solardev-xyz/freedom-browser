// Page loads held back until Tor is connected (#473, #1248).
//
// Two gates cancel a page load that can't go through Tor yet: a Tor window's
// (tor-window.js), which holds back everything while the window's route isn't
// live, and the `.onion` gate (tor-onion-gate.js), which holds back `.onion`
// addresses in normal and private windows while Tor isn't routing them.
// Chromium drops a cancelled navigation without a did-fail-load, so the tab
// would sit on its old page and seem to ignore the address. The gate hands
// the load here instead: the tab shows a notice, and the page opens once Tor
// is connected. All of that runs here in main, in one order, so a notice can't
// land on a page that already opened.
//
// Each gate brings its own policy, a `kind`:
//   prepare({ promptWindow }) start Tor if it may; returns which notice to show
//   waits(notice)             whether the load waits on that notice for Tor;
//                             not for a Tor that can't run here at all
//   isLive(session)           whether the page can go out through Tor now
//   noticeUrl(hold, notice)   the notice page
//   isNotice(url, hold)       whether `url` is the notice shown for `hold`

// Where the main-frame navigation each tab started last is going, by
// webContents id, as `{ url, seq }`: its URL, or the URL a server redirected
// it to. A held-back load is only shown or opened while it's still the tab's.
// `seq` counts the tab's navigation starts, so a hold is matched to the
// navigation it was part of, not only by its URL: a gated redirect hop Chromium
// reports no did-redirect-navigation for (or an internal rewrite, an HSTS
// upgrade) cancels a request whose URL isn't one the tab was seen going to.
const currentNavigation = new Map();
let navigationSeq = 0;

/** The tab's latest navigation is still the one the hold came from. */
const isHeldNavigation = (nav, hold) =>
  Boolean(nav) && (nav.url === hold.url || (hold.seq != null && nav.seq === hold.seq));

// The page load each tab had held back, by webContents id. Only the tab's
// latest counts: a newer one replaces it.
const heldLoads = new Map();

const tracked = new WeakSet();

/** Follow a tab's main-frame navigations (webcontents-setup.js). */
function trackTabNavigation(contents) {
  const id = contents?.id;
  if (!id || typeof contents.on !== 'function' || tracked.has(contents)) return;
  tracked.add(contents);
  contents.on('did-start-navigation', (details, url, _isInPlace, isMainFrame) => {
    const mainFrame = details?.isMainFrame ?? isMainFrame;
    if (mainFrame) currentNavigation.set(id, { url: details?.url ?? url, seq: ++navigationSeq });
  });
  // A page that redirects to an `.onion` address: the gate holds back the
  // redirect's target, which is then where the same navigation is going
  // (#1248).
  contents.on('did-redirect-navigation', (details, url, _isInPlace, isMainFrame) => {
    const mainFrame = details?.isMainFrame ?? isMainFrame;
    if (!mainFrame) return;
    const seq = currentNavigation.get(id)?.seq ?? ++navigationSeq;
    currentNavigation.set(id, { url: details?.url ?? url, seq });
  });
  contents.once?.('destroyed', () => {
    currentNavigation.delete(id);
    heldLoads.delete(id);
  });
}

/**
 * A gate held back a tab's page load. It is noted at once, so Tor coming up
 * right after can't miss it (resumeHeldLoads); a turn later, Tor is started
 * if the kind may start it, and the tab shows the notice, unless the load
 * isn't pending any more: the user moved on, a newer load replaced it, or Tor
 * came up in between and it opened.
 */
function holdLoad(details, kind) {
  const id = details?.webContentsId;
  if (!id || !details.url) return;
  // Only a GET opens again by itself: a form sent again unasked could act
  // twice, or act at all when the user has given up on it.
  // The gate runs after the navigation's did-start-navigation, so this is the
  // navigation the request belongs to, whether it's its first URL or a hop.
  const hold = {
    kind,
    url: details.url,
    seq: currentNavigation.get(id)?.seq ?? null,
    reopen: (details.method || 'GET') === 'GET',
    waiting: false,
  };
  heldLoads.set(id, hold);
  setImmediate(() => showHeldLoad(id, hold));
}

function showHeldLoad(id, hold) {
  const { BrowserWindow, webContents } = require('electron');
  const guest = webContents.fromId(id);
  if (!guest || guest.isDestroyed()) {
    heldLoads.delete(id);
    return;
  }
  const host = guest.hostWebContents;
  const notice = hold.kind.prepare({
    promptWindow: host && !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null,
  });
  if (heldLoads.get(id) !== hold) return;
  if (!isHeldNavigation(currentNavigation.get(id), hold)) {
    heldLoads.delete(id);
    return;
  }
  const waits = hold.kind.waits ? hold.kind.waits(notice) : true;
  if (waits && hold.reopen && hold.kind.isLive(guest.session)) {
    heldLoads.delete(id);
    guest.loadURL(hold.url).catch(() => {});
    return;
  }
  // Tor can't run here: the notice says why, and nothing waits for it.
  if (waits && hold.reopen) hold.waiting = true;
  else heldLoads.delete(id);
  guest.loadURL(hold.kind.noticeUrl(hold, notice)).catch(() => {});
}

/**
 * Tor routes a session again: open what each tab held back, if the tab is
 * still on that load or on the notice shown for it, and its kind's route is
 * live. A tab the user has sent somewhere else since keeps its page.
 */
function resumeHeldLoads() {
  const { webContents } = require('electron');
  for (const [id, hold] of heldLoads) {
    const guest = webContents.fromId(id);
    const latest = currentNavigation.get(id);
    const pending =
      isHeldNavigation(latest, hold) || (hold.waiting && hold.kind.isNotice(latest?.url, hold));
    if (!guest || guest.isDestroyed() || !pending) {
      heldLoads.delete(id);
      continue;
    }
    // A form waits for showHeldLoad's notice, and isn't sent again.
    if (!hold.reopen || !hold.kind.isLive(guest.session)) continue;
    heldLoads.delete(id);
    guest.loadURL(hold.url).catch(() => {});
  }
}

/**
 * Tor won't come for now (its start failed): swap the notice each tab of
 * `kind` waits on, while it's still on it, for `notice`. The load stays held,
 * so it still opens should Tor connect after all (a retry).
 */
function noticeHeldLoads(kind, notice) {
  const { webContents } = require('electron');
  for (const [id, hold] of heldLoads) {
    if (hold.kind !== kind || !hold.waiting) continue;
    const guest = webContents.fromId(id);
    const latest = currentNavigation.get(id);
    const pending = isHeldNavigation(latest, hold) || hold.kind.isNotice(latest?.url, hold);
    if (!guest || guest.isDestroyed() || !pending) {
      heldLoads.delete(id);
      continue;
    }
    // Loaded again even when it's already the URL: a retry from it shows
    // "Waiting for Tor" in the page without navigating.
    guest.loadURL(hold.kind.noticeUrl(hold, notice)).catch(() => {});
  }
}

module.exports = {
  trackTabNavigation,
  holdLoad,
  resumeHeldLoads,
  noticeHeldLoads,
};

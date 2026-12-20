/**
 * The hash-only warning over a tab (freedom-core design 0016, "Typed data
 * on the device (Q23)"; the LDG-3 plan's points 12 and 19; LDG-3's PR 11).
 *
 * A Ledger that can't show typed data field by field shows only two
 * hashes, and main holds the device until this warning is on screen
 * (main/wallet/ledger/hash-only-warning.js). Main shows it here for a
 * request no approval surface waits on (a standing rule's, an x402
 * payment's, one the Agent's sheet approved); otherwise the approvals
 * document's waiting state shows it, with the same copy (a test pins the
 * two).
 *
 * Main sends `{ id, site, domainSeparator, structHash }`: the notice shows
 * the two hashes as the device will show them. It leads, as the approvals
 * panel's does, with a caution that says on its own what the device will
 * and won't show, then both hashes, then the explanation, which scrolls
 * inside the notice where there's no room for it; its Cancel stays below.
 * It stands over the tab and the wallet sidebar both, so it has the
 * window's width at its smallest (480 px), and keeps left of the column
 * where main's approvals or phone panel shows (`approvals-panel-shown` on
 * `.app-body`, tabs.js), a view above the chrome that would hide it.
 *
 * It stands above the chrome's floating layers too (`--z-device-warning`:
 * its menus, popovers and the downloads shelf), though not above the top
 * layer: a modal dialog, which also leaves everything else inert, or a
 * `popover` element. Over those the report waits until they go: the
 * dialog is something the user is in the middle of, and the device asks
 * only once its warning can be read and its Cancel clicked.
 *
 * It is reported on screen two animation frames after it shows, with the
 * window visible, and only once the caution, both hashes and Cancel are
 * each whole in view and on top: inside the window, clear of that column,
 * not cut off by anything around them that clips, at the centre and near
 * each corner what the window would hit there the notice's own
 * (`elementFromPoint`: nothing paints over it, and nothing inert), and no
 * open popover or modal dialog overlapping them anywhere. Until
 * then, a resize, a scroll of the notice, the window showing, and any
 * change in the chrome (an overlay, a dialog or a popover coming or going,
 * the panel's column, a transition ending) look again. `{ id, closed: true }`
 * takes it down when the operation ends. Its Cancel (point 19, the
 * recommended option of a decision still open; remove the button, its
 * handler and the preload's `cancelHashOnlyNotice` to drop it) cancels the
 * request.
 */

/** The warning's copy: the approvals document's (approvals-kinds.js `HASH_ONLY_COPY`). */
export const HASH_ONLY_COPY = Object.freeze({
  title: "This Ledger can't show the request's details",
  body:
    'It will show only two hashes, not what you are signing. Check that they match the hashes shown here, ' +
    'and approve on the Ledger only if you trust this request.',
  domain: 'Domain hash',
  message: 'Message hash',
  // The one line both warnings show first, over the two hashes: on its
  // own, it says what the device will and won't show.
  caution: 'Ledger shows only hashes: check both',
});

const ID = /^[0-9a-f]{32}$/;
const HASH = /^0x[0-9a-f]{64}$/;
const MAX_SITE = 300;

/** A hash as the Ethereum app shows it: `0x`, then its 64 digits in capitals. */
export const deviceHash = (hash) => '0x' + hash.slice(2).toUpperCase();

/** A notice message from main, checked: `{ id, site, domainSeparator, structHash }`, `{ id, closed }`, or null. */
export function checkNotice(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  if (typeof message.id !== 'string' || !ID.test(message.id)) return null;
  if (message.closed === true) return { id: message.id, closed: true };
  const { domainSeparator, structHash } = message;
  if (typeof domainSeparator !== 'string' || !HASH.test(domainSeparator)) return null;
  if (typeof structHash !== 'string' || !HASH.test(structHash)) return null;
  const site = typeof message.site === 'string' && message.site ? message.site.slice(0, MAX_SITE) : null;
  return { id: message.id, site, domainSeparator, structHash, closed: false };
}

const laidOut = (node) =>
  typeof node.checkVisibility === 'function' ? node.checkVisibility() : node.getClientRects().length > 0;

// The approvals panel's width (main's approvals-document.js `PANEL_WIDTH`):
// the column at the window's right edge where main's panels show.
const PANEL_WIDTH = 320;
// Rounding in layout: a box this close to its bound is within it.
const SLACK = 0.5;

let els = null;
let shownId = null;
let frame = null;
let watch = null;

function stopFrames() {
  if (frame !== null) window.cancelAnimationFrame(frame);
  frame = null;
}

// What else, in the chrome, can change whether the notice is on top: a
// dialog closing, a popover toggling, a transition or animation ending.
const CHROME_EVENTS = ['close', 'toggle', 'transitionend', 'animationend'];

function stopWatching() {
  if (!watch) return;
  window.removeEventListener('resize', watch.check);
  els.content.removeEventListener('scroll', watch.check);
  document.removeEventListener('visibilitychange', watch.check);
  for (const type of CHROME_EVENTS) document.removeEventListener(type, watch.check, true);
  watch.observer?.disconnect();
  watch = null;
}

/** Whether main's approvals or phone panel stands at the window's right edge (tabs.js). */
const panelShown = () => Boolean(document.querySelector('.app-body')?.classList.contains('approvals-panel-shown'));

/**
 * Whole in view: inside the window, left of main's panel while it shows,
 * and inside every element around it that clips (an overflow that isn't
 * visible), the notice's own scrolling part included.
 */
function wholeInView(node) {
  const box = node.getBoundingClientRect();
  if (!(box.width > 0) || !(box.height > 0)) return false;
  let top = 0;
  let left = 0;
  let bottom = window.innerHeight;
  let right = window.innerWidth - (panelShown() ? PANEL_WIDTH : 0);
  for (let around = node.parentElement; around && around !== document.body; around = around.parentElement) {
    const style = window.getComputedStyle(around);
    if (style.overflowY === 'visible' && style.overflowX === 'visible') continue;
    const outer = around.getBoundingClientRect();
    top = Math.max(top, outer.top);
    left = Math.max(left, outer.left);
    bottom = Math.min(bottom, outer.bottom);
    right = Math.min(right, outer.right);
  }
  return box.top >= top - SLACK && box.bottom <= bottom + SLACK && box.left >= left - SLACK && box.right <= right + SLACK;
}

/**
 * On top: at its centre and just inside each corner, the element the window
 * would hit is the node or inside it. Something painted over it, or the
 * node made inert (a modal dialog open), and it isn't.
 */
function onTop(node) {
  const box = node.getBoundingClientRect();
  const inset = Math.min(3, box.width / 4, box.height / 4);
  const points = [
    [(box.left + box.right) / 2, (box.top + box.bottom) / 2],
    [box.left + inset, box.top + inset],
    [box.right - inset, box.top + inset],
    [box.left + inset, box.bottom - inset],
    [box.right - inset, box.bottom - inset],
  ];
  return points.every(([x, y]) => {
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit) && node.contains(hit);
  });
}

// What the top layer holds, over every z-index: an open popover, a modal
// dialog. Five sample points can miss one that covers part of a hash.
function topLayer() {
  try {
    return [...document.querySelectorAll(':popover-open, dialog:modal')];
  } catch {
    return [];
  }
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Nothing in the top layer overlaps it anywhere (the notice's own aside). */
function clearOfTopLayer(node, layer) {
  const box = node.getBoundingClientRect();
  return layer.every(
    (over) => over.contains(els.notice) || els.notice.contains(over) || !overlaps(over.getBoundingClientRect(), box)
  );
}

/** The caution, both hashes and Cancel, each whole in view and on top, in a visible window. */
function inView() {
  if (document.visibilityState !== 'visible' || !laidOut(els.notice)) return false;
  const layer = topLayer();
  return [els.caution, els.domain, els.message, els.cancel].every(
    (node) => wholeInView(node) && onTop(node) && clearOfTopLayer(node, layer)
  );
}

function hide() {
  stopFrames();
  stopWatching();
  shownId = null;
  els.notice.hidden = true;
  els.domain.textContent = '';
  els.message.textContent = '';
  els.site.textContent = '';
  els.site.hidden = true;
}

function show(notice, api) {
  stopFrames();
  stopWatching();
  shownId = notice.id;
  els.site.textContent = notice.site ? `From ${notice.site}` : '';
  els.site.hidden = !notice.site;
  els.domain.textContent = deviceHash(notice.domainSeparator);
  els.message.textContent = deviceHash(notice.structHash);
  els.cancel.disabled = false;
  els.notice.hidden = false;
  // The caution first, then both hashes: from the top.
  els.content.scrollTop = 0;
  const { id } = notice;
  const report = () => {
    if (shownId !== id || !inView()) return false;
    stopWatching();
    api.hashOnlyNoticeShown(id);
    return true;
  };
  frame = window.requestAnimationFrame(() => {
    frame = window.requestAnimationFrame(() => {
      frame = null;
      if (shownId !== id || report()) return;
      // Not yet whole in view and on top (a hidden window, no room, or
      // something over it): each resize, scroll of the notice, the window
      // showing, and any change in the chrome looks again.
      const check = () => {
        report();
      };
      const observer = typeof window.MutationObserver === 'function' ? new window.MutationObserver(check) : null;
      observer?.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'hidden', 'open', 'style', 'inert', 'popover'],
      });
      watch = { check, observer };
      window.addEventListener('resize', check);
      els.content.addEventListener('scroll', check, { passive: true });
      document.addEventListener('visibilitychange', check);
      for (const type of CHROME_EVENTS) document.addEventListener(type, check, true);
    });
  });
}

export function initLedgerHashOnlyNotice() {
  const api = window.ledger;
  if (typeof api?.onHashOnlyNotice !== 'function') return false;
  const byId = (id) => document.getElementById(id);
  els = {
    notice: byId('ledger-hash-only-notice'),
    content: byId('ledger-hash-only-content'),
    caution: byId('ledger-hash-only-caution'),
    title: byId('ledger-hash-only-title'),
    site: byId('ledger-hash-only-site'),
    body: byId('ledger-hash-only-body'),
    domainLabel: byId('ledger-hash-only-domain-label'),
    domain: byId('ledger-hash-only-domain'),
    messageLabel: byId('ledger-hash-only-message-label'),
    message: byId('ledger-hash-only-message'),
    cancel: byId('ledger-hash-only-cancel'),
  };
  if (Object.values(els).some((node) => !node)) return false;
  els.caution.textContent = HASH_ONLY_COPY.caution;
  els.title.textContent = HASH_ONLY_COPY.title;
  els.body.textContent = HASH_ONLY_COPY.body;
  els.domainLabel.textContent = HASH_ONLY_COPY.domain;
  els.messageLabel.textContent = HASH_ONLY_COPY.message;
  // Point 19: the request is cancelled; main takes the notice down as it ends.
  els.cancel.addEventListener('click', () => {
    if (shownId === null) return;
    els.cancel.disabled = true;
    api.cancelHashOnlyNotice(shownId);
  });
  api.onHashOnlyNotice((message) => {
    const notice = checkNotice(message);
    if (!notice) return;
    if (notice.closed) {
      if (shownId === notice.id) hide();
      return;
    }
    show(notice, api);
  });
  return true;
}

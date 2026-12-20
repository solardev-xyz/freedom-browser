/**
 * Page prompts in the chrome (freedom-core design 0011, "The prompt
 * protocol"; steps PRQ-4 and APS-1 to APS-3).
 *
 * Main issues every prompt a page's request needs, shows it in the
 * window's approvals panel, and takes the decision there. A background
 * tab's prompt waits, with a badge on its tab and a count on the wallet
 * button, until the user switches to it. The chrome only follows:
 *
 *   - `page:prompt-pending` / `page:prompt-closed`: the badges and the
 *     count, which follow every open handle, shown or not;
 *   - `page:panel-visible`: whether the approvals panel (or the phone
 *     panel) shows at the panel's place, for the layout only (tabs.js).
 *
 * The tab in front is reported to main by tabs.js (`page:foreground`).
 * This module also tells main where the content area starts (`anchor`), so
 * the approvals panel sits beside the content below the toolbar.
 */

import { updateConnectionBanner } from './wallet/dapp-connect.js';
import { refreshRadicleConnection } from './wallet/radicle-connection.js';
import { updateSwarmConnectionBanner } from './wallet/swarm-connect.js';
import { setWalletPromptCounts, setPanelVisible } from './tabs.js';

// handle -> guest, for every open prompt of this window.
const pending = new Map();
let countEl = null;

function countsByGuest() {
  const counts = new Map();
  for (const guest of pending.values()) counts.set(guest, (counts.get(guest) || 0) + 1);
  return counts;
}

function paintCounts() {
  setWalletPromptCounts(countsByGuest());
  if (!countEl) return;
  const total = pending.size;
  countEl.textContent = total > 0 ? String(total) : '';
  countEl.classList.toggle('hidden', total === 0);
  countEl.title = total === 1 ? '1 request waiting' : `${total} requests waiting`;
}

function refreshBanners() {
  Promise.resolve()
    .then(() =>
      Promise.all([updateConnectionBanner(), updateSwarmConnectionBanner(), refreshRadicleConnection()])
    )
    .catch(() => {});
}

// Report where the content area starts, now and whenever it moves (the
// bookmarks bar, full screen, the window's size).
function reportAnchor(api) {
  const body = document.querySelector?.('.app-body');
  if (!body || typeof api.anchor !== 'function') return;
  let last = null;
  const report = () => {
    const top = Math.round(body.getBoundingClientRect().top);
    if (!Number.isFinite(top) || top === last) return;
    last = top;
    api.anchor(top);
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(report).observe(body);
  window.addEventListener?.('resize', report);
  report();
}

export function initPagePrompts() {
  const api = window.pagePrompts;
  if (!api) return;
  countEl = document.getElementById('wallet-prompt-count');
  // Which of main's views show at the panel's place, for the layout only
  // (tabs.js): sent at each show and hide, and again at each anchor report.
  api.onPanelVisible?.((message) => {
    if (typeof message?.panel !== 'string' || typeof message.visible !== 'boolean') return;
    setPanelVisible(message.panel, message.visible);
  });
  reportAnchor(api);
  api.onPending?.((message) => {
    // A guest's prompt, or the window's own (the wallet's, `guest: null`,
    // APS-3), which shows in the approvals panel whichever tab is in front.
    if (typeof message?.handle !== 'string' || !(Number.isInteger(message.guest) || message.guest === null)) return;
    pending.set(message.handle, message.guest);
    paintCounts();
  });
  api.onClosed?.((message) => {
    if (typeof message?.handle !== 'string') return;
    pending.delete(message.handle);
    paintCounts();
    // A decision in the approvals document may have connected a site: the
    // sidebar's connection banners read the grants again (APS-2).
    refreshBanners();
  });
}

/** For tests: forget everything. */
export function _resetPagePrompts() {
  pending.clear();
  countEl = null;
}

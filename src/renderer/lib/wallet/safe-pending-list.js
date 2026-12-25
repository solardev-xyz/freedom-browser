/**
 * Unfinished Safe transactions — the wallet-wide entry point.
 *
 * A row above "Recent payments" shows how many SafeTxs are waiting for
 * signatures across ALL Safe accounts (hidden when none); it opens an
 * overview subscreen listing them, and each entry opens that
 * transaction's signing board.
 *
 * The core's board (SAFE-3's PR 9): an entry says when it was
 * started in an older version of Freedom (`older`), or its account was
 * changed outside Freedom (`setupChanged`): its board offers less
 * (safe-signing.js).
 */

import { walletState, registerScreenHider, takeSidebar, currentSidebarTurn, endSendSession, startNavigation, holdSidebar } from './wallet-state.js';
import { escapeHtml, walletRecord, timeAgo } from './wallet-utils.js';
import { openSafeSigningBoard, summaryLine } from './safe-signing.js';

let row;
let countBadge;
let storeNotice;
let storeNoticeText;
let screen;
let backBtn;
let listEl;

export function initSafePendingList() {
  row = document.getElementById('safe-pending-row');
  countBadge = document.getElementById('safe-pending-count');
  storeNotice = document.getElementById('safe-pending-store-notice');
  storeNoticeText = document.getElementById('safe-pending-store-notice-text');
  screen = document.getElementById('sidebar-safe-pending');
  backBtn = document.getElementById('safe-pending-back');
  listEl = document.getElementById('safe-pending-list');

  registerScreenHider(() => {
    openRequest += 1;
    screen?.classList.add('hidden');
  });
  row?.addEventListener('click', openSafePendingList);
  backBtn?.addEventListener('click', closeSafePendingList);

  // Pendings change when a send flow or a signing board closes.
  window.addEventListener('wallet:send-closed', () => refreshSafePendingRow());
  window.addEventListener('wallet:safe-signing-closed', () => refreshSafePendingRow());
  // Re-read on every open too: an unreadable store (a transient lock at
  // startup) heals on the next read, and its notice must go with it.
  document.addEventListener('sidebar-opened', () => refreshSafePendingRow());

  refreshSafePendingRow();
}

// Each row read, numbered: only the latest one's answer is painted, so an
// older read finishing last never puts back a count or notice (#1599).
let rowReads = 0;

/** Update the row's visibility and count badge. */
export async function refreshSafePendingRow() {
  if (!row) return;
  const read = ++rowReads;
  const result = await window.wallet.safePendingList();
  if (read !== rowReads) return;
  const count = result.success ? result.states.length : 0;
  row.classList.toggle('hidden', count === 0);
  if (countBadge) countBadge.textContent = String(count);
  showStoreNotice(storeNoticeMessage(result));
}

/**
 * What the user must hear about the pending-transactions file itself: it
 * could not be read (nothing changed, retried on the next refresh), or a
 * damaged copy was set aside. Null when there is nothing to say.
 */
export function storeNoticeMessage(result) {
  if (!result) return null;
  if (!result.success) {
    return result.code === 'SAFE_PENDING_UNREADABLE' ? result.error : null;
  }
  return result.storeNotice?.message || null;
}

function showStoreNotice(message) {
  if (!storeNotice) return;
  storeNotice.classList.toggle('hidden', !message);
  if (storeNoticeText) storeNoticeText.textContent = message || '';
}

// Which request to open the list is current: every close (Back, a tab
// change, the sidebar closing, even while the list is still being read) and
// every newer request makes an earlier one open nothing (#1599).
let openRequest = 0;

/**
 * Open the pending list, or the board of the one pending transaction. The
 * list is read first, so only if this is still the latest request, no
 * screen took the sidebar meanwhile (even one closed again) and the wallet
 * home is still the screen showing. Two presses ask for one board: the
 * later one's.
 */
export async function openSafePendingList() {
  const request = ++openRequest;
  const turn = startNavigation();
  // Held while the list is read, before anything shows: a site payment a
  // signature held back waits for it (#1599).
  const releaseRead = holdSidebar();
  let result;
  try {
    result = await window.wallet.safePendingList();
  } finally {
    releaseRead();
  }
  if (!result.success) return;
  if (request !== openRequest || turn !== currentSidebarTurn()) return;
  if (walletState.identityView?.classList.contains('hidden')) return;

  // A single pending transaction needs no overview — go straight to it. Its
  // board opens in the approvals panel: a Send still opening ends, as for
  // any other screen.
  if (result.states.length === 1) {
    endSendSession();
    const answer = await openSafeSigningBoard(result.states[0].safeIndex);
    if (!answer?.opened) refreshSafePendingRow();
    return;
  }

  renderList(result.states);
  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');
}

export function closeSafePendingList() {
  openRequest += 1;
  if (!screen || screen.classList.contains('hidden')) return;
  screen.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  refreshSafePendingRow();
}

function renderList(states) {
  if (!listEl) return;
  listEl.innerHTML = '';

  for (const state of states) {
    const what = summaryLine(state.display);
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'connect-ledger-account safe-pending-item';
    item.innerHTML = `
      <div class="connect-ledger-account-info">
        <code class="connect-ledger-account-address">${escapeHtml(capitalize(what))}</code>
        <span class="connect-ledger-account-path">
          ${escapeHtml(walletRecord(state.safeIndex)?.name || 'Safe account')} ·
          ${state.collected} of ${state.threshold} signatures ·
          started ${escapeHtml(timeAgo(new Date(state.createdAt)).toLowerCase())}${escapeHtml(standingNote(state))}
        </span>
      </div>
      <span class="safe-pending-item-chevron">›</span>
    `;
    item.addEventListener('click', () => {
      // The list closes as Back closes it, the wallet home back under the
      // board in the panel (#1599); a board that couldn't open has the row
      // read again, the transaction gone from it, say.
      closeSafePendingList();
      void openSafeSigningBoard(state.safeIndex).then((answer) => {
        if (!answer?.opened) refreshSafePendingRow();
      });
    });
    listEl.appendChild(item);
  }
}

/**
 * What an entry's row adds when its board offers less: its account changed
 * outside Freedom, or it was started in an older version.
 */
export function standingNote(state) {
  if (Array.isArray(state?.setupChanged)) return ' · account changed outside Freedom';
  if (state?.older === true) return ' · from an older version of Freedom';
  return '';
}

function capitalize(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

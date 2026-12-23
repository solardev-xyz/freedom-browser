/**
 * The wallet's own Safe board (freedom-core design 0011, APS-3b): main runs
 * it in the window's approvals panel, collecting the owners' signatures and
 * executing at the threshold, and answers once it ends. Here: opening it
 * (`openSafeSigningBoard`), the summary of an executed send in the sidebar,
 * with its explorer link, and the line that names a pending SafeTx
 * (`summaryLine`, the pending list's too). A page's Safe message and Safe
 * send show their boards in the panel too, run by main.
 *
 * Every end tells the listeners: `wallet:safe-executed`,
 * `wallet:safe-discarded` and `wallet:safe-signing-closed`.
 */

import { walletState, registerScreenHider, hideAllSubscreens, takeSidebar, currentSidebarTurn } from './wallet-state.js';
import { isSignatureInFlight } from './signature-flight.js';
import { escapeHtml, truncateAddress, formatRawTokenBalance } from './wallet-utils.js';
import { refreshBalances } from './balance-display.js';
import { bindExplorerLink } from './explorer-link.js';

// DOM references
let screen;
let backBtn;
let titleEl;
let content;

// The executed send the screen shows: { display, hash, explorerUrl }, or null.
let executed = null;

export function initSafeSigning() {
  screen = document.getElementById('sidebar-safe-signing');
  backBtn = document.getElementById('safe-signing-back');
  titleEl = document.getElementById('safe-signing-title');
  content = document.getElementById('safe-signing-content');

  registerScreenHider(() => {
    const shown = screen && !screen.classList.contains('hidden');
    screen?.classList.add('hidden');
    // A summary taken down by another screen: what its close does happens
    // all the same (the pending row and the balances follow the executed
    // send), the home staying hidden behind that screen (#1599).
    if (shown) settleSummaryClosed();
  });
  backBtn?.addEventListener('click', closeSafeSigning);
}

/**
 * Open (or re-open) the board for a safe's pending transaction: main's
 * board, in the approvals panel. Resolves once main says whether it opened,
 * `{ opened, error }` (#1599); how the board ends is handled on its own
 * afterwards (an executed send's summary, the end events).
 */
export function openSafeSigningBoard(safeIndex) {
  return new Promise((resolve) => {
    void openPanelBoard(safeIndex, resolve);
  });
}

async function openPanelBoard(safeIndex, onOpenAnswer = () => {}) {
  // The sidebar's turn as the board opens: its summary of an executed send
  // takes the sidebar only if no screen took it since (#1599).
  const turn = currentSidebarTurn();
  let opening;
  try {
    opening = await window.wallet.safeBoard(safeIndex);
  } catch (err) {
    opening = { success: false, opened: false, error: err?.message };
  }
  onOpenAnswer({ opened: opening?.opened === true, error: opening?.success ? null : opening?.error || null });
  // An open board's end comes later; one that ended before it showed came
  // with its outcome.
  let result = opening;
  if (opening?.success && opening.opened === true && typeof opening.boardId === 'string') {
    try {
      result = await window.wallet.safeBoardEnd(opening.boardId);
    } catch (err) {
      result = { success: false, error: err?.message };
    }
  }
  const outcome = result?.success ? result.outcome : null;
  if (!result?.success) console.error('[SafeSigning] The board did not open:', result?.error);
  if (outcome?.outcome === 'executed' && typeof outcome.executed?.hash === 'string') {
    // The summary only on a sidebar nobody took meanwhile, and never over a
    // live device confirmation (hideAllSubscreens would refuse it, loudly):
    // the executed send is told all the same, and History has it.
    const summarized = turn === currentSidebarTurn() && !isSignatureInFlight();
    if (summarized) {
      executed = {
        display: outcome.display || {},
        hash: outcome.executed.hash,
        explorerUrl: outcome.executed.explorerUrl || null,
      };
      hideAllSubscreens();
      takeSidebar();
      screen?.classList.remove('hidden');
      renderSuccess();
    }
    window.dispatchEvent(
      new CustomEvent('wallet:safe-executed', {
        detail: { safeIndex, safeTxHash: outcome.safeTxHash, hash: outcome.executed.hash },
      })
    );
    // No summary to close: what its close does happens now, so the pending
    // row and the balances still follow the executed send (#1599).
    if (!summarized) {
      window.dispatchEvent(new CustomEvent('wallet:safe-signing-closed'));
      setTimeout(() => refreshBalances(), 3000);
    }
    return;
  }
  if (outcome?.outcome === 'discarded') {
    window.dispatchEvent(
      new CustomEvent('wallet:safe-discarded', { detail: { safeIndex, safeTxHash: outcome.safeTxHash } })
    );
  }
  window.dispatchEvent(new CustomEvent('wallet:safe-signing-closed'));
}

export function closeSafeSigning() {
  if (!screen || screen.classList.contains('hidden')) return;
  screen.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  settleSummaryClosed();
}

function settleSummaryClosed() {
  window.dispatchEvent(new CustomEvent('wallet:safe-signing-closed'));
  if (executed) {
    executed = null;
    setTimeout(() => refreshBalances(), 3000);
  }
}

export function summaryLine(display) {
  const d = display || {};
  if (d.kind === 'message') {
    const what = d.method === 'personal_sign' ? 'a message' : 'a signing request';
    return `signing ${what} for ${d.site || 'a connected app'}`;
  }
  // dApp-initiated transactions name the requesting site.
  const suffix = d.site ? ` — requested by ${d.site}` : '';
  if (d.label) {
    // Arbitrary calldata has no amount/recipient to format — the dApp
    // flow pre-composes the line instead.
    return d.label + suffix;
  }
  // Entries persisted before presentation fields existed carry only the
  // atomic amount — format it instead of showing raw wei.
  const amount =
    d.formattedAmount ||
    (d.amount ? formatRawTokenBalance(d.amount, d.decimals ?? 18) : '');
  const symbol = d.symbol || (d.asset ? '' : 'xDAI');
  const to = d.recipientName || truncateAddress(d.toAddress || '');
  return `sending ${amount} ${symbol} to ${to}${suffix}`.replace(/\s+/g, ' ').trim();
}

function renderSuccess() {
  if (!content) return;
  if (titleEl) titleEl.textContent = 'Transaction sent';
  if (backBtn) backBtn.classList.remove('hidden');
  content.innerHTML = `
    <div class="create-wallet-success-icon">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <circle cx="12" cy="12" r="10"/>
        <polyline points="8 12 11 15 16 9"/>
      </svg>
    </div>
    <h4 class="create-wallet-success-title">Sent!</h4>
    <p class="create-wallet-message">${escapeHtml(capitalize(summaryLine(executed?.display)))}.</p>
    ${executed?.explorerUrl ? `
      <a href="${escapeHtml(executed.explorerUrl)}" target="_blank" rel="noreferrer"
         class="recent-payments-link" id="safe-signing-explorer-link">View on explorer →</a>
    ` : ''}
    <button type="button" class="create-wallet-done-btn" id="safe-signing-done">Done</button>
  `;
  document.getElementById('safe-signing-done')?.addEventListener('click', closeSafeSigning);
  // Open in a tab, like the Send screen's explorer link: the chrome window
  // denies every popup of its own (docs/security-audit-electron.md, E-2), so
  // a bare target="_blank" here would do nothing — for a click or a
  // middle-click alike (see explorer-link.js).
  bindExplorerLink(
    document.getElementById('safe-signing-explorer-link'),
    () => executed?.explorerUrl,
    // Loaded on use: a static import would pull the whole tab strip into
    // this module (and its tests) for one link.
    (url, options) => import('../tabs.js').then(({ createTab }) => createTab(url, options))
  );
}

function capitalize(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * Wallet Selector Module
 *
 * Multi-wallet dropdown, switching, loadDerivedWallets.
 */

import { walletState } from './wallet-state.js';
import { escapeHtml } from './wallet-utils.js';
import { refreshBalances } from './balance-display.js';
import { refreshSafeStatusCard } from './safe-status.js';
import { isModalDialogOpen } from '../modal-dialog.js';

// DOM references
let walletSelectorBtn;
let walletSelectorName;
let walletSelectorAddress;
let walletSelectorDropdown;
let walletSelectorList;
let walletCreateBtn;
let walletConnectLedgerBtn;
let walletConnectPhoneBtn;
let walletCreateSafeBtn;
let walletHeadlineName;

// Callbacks for opening subscreens (set by coordinator)
let openCreateWalletFn = null;
let openConnectLedgerFn = null;
let openConnectPhoneFn = null;
let openCreateSafeFn = null;

export function initWalletSelector(openCreateWallet, openConnectLedger, openConnectPhone, openCreateSafe) {
  walletSelectorBtn = document.getElementById('wallet-selector-btn');
  walletSelectorName = document.getElementById('wallet-selector-name');
  walletSelectorAddress = document.getElementById('wallet-selector-address');
  walletSelectorDropdown = document.getElementById('wallet-selector-dropdown');
  walletSelectorList = document.getElementById('wallet-selector-list');
  walletCreateBtn = document.getElementById('wallet-create-btn');
  walletConnectLedgerBtn = document.getElementById('wallet-connect-ledger-btn');
  walletConnectPhoneBtn = document.getElementById('wallet-connect-phone-btn');
  walletCreateSafeBtn = document.getElementById('wallet-create-safe-btn');
  walletHeadlineName = document.getElementById('wallet-headline-name');

  openCreateWalletFn = openCreateWallet;
  openConnectLedgerFn = openConnectLedger;
  openConnectPhoneFn = openConnectPhone;
  openCreateSafeFn = openCreateSafe;

  setupWalletSelector();

  // Main changed a stored record on its own — a Ledger sign turned an old
  // unchecked owner `matched` (#1065) — so repaint from the stored list:
  // the Safe owner warning and create-safe's owner sub-label read it.
  window.addEventListener('wallet:records-changed', () => {
    loadDerivedWallets();
  });
}

function setupWalletSelector() {
  if (walletSelectorBtn) {
    walletSelectorBtn.addEventListener('click', toggleWalletDropdown);
  }

  document.addEventListener('click', (e) => {
    const selector = document.getElementById('wallet-selector');
    if (selector && !selector.contains(e.target)) {
      closeWalletDropdown();
    }
  });

  // Escape and a click into the page close it too, the way the trust
  // popover's handlers in navigation.js do (#1624).
  //
  // The press is consumed (`preventDefault`) so navigation.js's window-level
  // Escape doesn't also stop a loading page, and the keyboard goes back to
  // the button. A modal <dialog> above the sidebar owns the press instead.
  //
  // Only a menu the user can actually see takes the press. The panel can
  // be put away under an open menu (the view.toggleSidebar shortcut, full
  // screen, a request screen taking the panel), and an invisible menu must
  // not eat the Escape meant to stop a load: such a menu is just closed.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isWalletDropdownOpen()) return;
    if (!isWalletDropdownInView()) {
      closeWalletDropdown();
      return;
    }
    if (isModalDialogOpen()) return;
    e.preventDefault();
    closeWalletDropdown();
    walletSelectorBtn?.focus?.();
  });

  // Closing the panel (its X, the shortcut, a request finishing) closes the
  // menu with it, so it does not come back open with the panel.
  document.addEventListener('sidebar-closed', () => {
    if (isWalletDropdownOpen()) closeWalletDropdown();
  });

  // Clicks inside the <webview> never reach this document, but the guest
  // taking focus blurs the window. Deliberately the raw `blur`, not
  // `onWindowDeactivated`: this menu raises no `#menu-backdrop`, so the
  // guest-focus blur is the signal that the user clicked into the page.
  window.addEventListener('blur', () => {
    if (isWalletDropdownOpen()) closeWalletDropdown();
  });

  if (walletCreateBtn) {
    walletCreateBtn.addEventListener('click', () => {
      closeWalletDropdown();
      if (openCreateWalletFn) openCreateWalletFn();
    });
  }

  if (walletConnectLedgerBtn) {
    walletConnectLedgerBtn.addEventListener('click', () => {
      closeWalletDropdown();
      if (openConnectLedgerFn) openConnectLedgerFn();
    });
  }

  if (walletConnectPhoneBtn) {
    walletConnectPhoneBtn.addEventListener('click', () => {
      closeWalletDropdown();
      if (openConnectPhoneFn) openConnectPhoneFn();
    });
  }

  if (walletCreateSafeBtn) {
    walletCreateSafeBtn.addEventListener('click', () => {
      closeWalletDropdown();
      if (openCreateSafeFn) openCreateSafeFn();
    });
  }
}

function toggleWalletDropdown() {
  const selector = document.getElementById('wallet-selector');
  if (!selector || !walletSelectorDropdown) return;

  const isOpen = selector.classList.contains('open');

  if (isOpen) {
    closeWalletDropdown();
  } else {
    selector.classList.add('open');
    walletSelectorDropdown.classList.remove('hidden');
    renderWalletList();
  }
}

function isWalletDropdownOpen() {
  return Boolean(walletSelectorDropdown && !walletSelectorDropdown.classList.contains('hidden'));
}

// Whether the open menu is on screen: it has a layout box (no ancestor is
// display:none, e.g. body.agent-first-mode hiding the sidebar), nothing above
// it is hidden, and the sidebar holding it is neither collapsed (width 0, so
// the menu keeps a box) nor concealed by full screen.
function isWalletDropdownInView() {
  if (
    typeof walletSelectorDropdown?.getClientRects === 'function' &&
    walletSelectorDropdown.getClientRects().length === 0
  ) {
    return false;
  }
  for (let el = walletSelectorDropdown?.parentNode; el; el = el.parentNode) {
    const classes = el.classList;
    if (!classes) continue;
    if (classes.contains('hidden')) return false;
    if (
      el.id === 'sidebar' &&
      (classes.contains('collapsed') || classes.contains('fullscreen-concealed'))
    ) {
      return false;
    }
  }
  return true;
}

function closeWalletDropdown() {
  const selector = document.getElementById('wallet-selector');
  if (selector) {
    selector.classList.remove('open');
  }
  if (walletSelectorDropdown) {
    walletSelectorDropdown.classList.add('hidden');
  }
}

/** Badge label for non-mnemonic account types (mnemonic accounts get none). */
function walletTypeBadge(type) {
  const label = { ledger: 'Ledger', remote: 'Phone', safe: 'Safe' }[type];
  return label ? `<span class="wallet-selector-item-badge">${label}</span>` : '';
}

/**
 * The tooltip for a device account its device last didn't match: a Ledger
 * account the last connected Ledger doesn't hold (#1065), or a phone
 * account its phone last answered from another account (#1078).
 */
const MISMATCH_TITLES = {
  ledger: "The Ledger last connected doesn't hold this address. Connect the Ledger that does.",
  remote:
    'Your phone last answered from a different account. Select this account on your phone and check it again from Wallet Settings.',
};

export function addressCheckBadge(wallet) {
  const title = MISMATCH_TITLES[wallet.type];
  if (!title || wallet.addressCheck !== 'mismatched') return '';
  return (
    `<span class="wallet-selector-item-badge" title="${escapeHtml(title)}">` +
    "Doesn't match</span>"
  );
}

function renderWalletList() {
  if (!walletSelectorList) return;

  walletSelectorList.innerHTML = '';

  walletState.derivedWallets.forEach(wallet => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'wallet-selector-item';
    if (wallet.index === walletState.activeWalletIndex) {
      item.classList.add('active');
    }

    const truncatedAddress = wallet.address
      ? `${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}`
      : '--';

    item.innerHTML = `
      <div class="wallet-selector-item-info">
        <span class="wallet-selector-item-name">${escapeHtml(wallet.name)}${walletTypeBadge(wallet.type)}${addressCheckBadge(wallet)}</span>
        <div class="wallet-selector-item-address-row">
          <code class="wallet-selector-item-address">${truncatedAddress}</code>
          ${wallet.address ? `
            <button type="button" class="wallet-selector-item-btn copy" data-address="${wallet.address}" title="Copy address">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
              </svg>
            </button>
          ` : ''}
        </div>
      </div>
      <div class="wallet-selector-item-actions">
        ${wallet.index === walletState.activeWalletIndex ? `
          <svg class="wallet-selector-item-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="20 6 9 17 4 12"/>
          </svg>
        ` : ''}
      </div>
    `;

    item.addEventListener('click', (e) => {
      if (e.target.closest('.wallet-selector-item-btn')) return;
      selectWallet(wallet.index);
    });

    const copyBtn = item.querySelector('.wallet-selector-item-btn.copy');
    if (copyBtn) {
      copyBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const address = copyBtn.dataset.address;
        if (address) {
          await handleCopyWalletAddress(address, copyBtn);
        }
      });
    }

    walletSelectorList.appendChild(item);
  });
}

async function handleCopyWalletAddress(address, buttonEl) {
  try {
    await window.electronAPI.copyText(address);

    buttonEl.classList.add('copied');
    buttonEl.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
    `;

    setTimeout(() => {
      buttonEl.classList.remove('copied');
      buttonEl.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
        </svg>
      `;
    }, 1500);
  } catch (err) {
    console.error('[WalletUI] Copy address failed:', err);
  }
}

/**
 * Select a wallet
 */
export async function selectWallet(index) {
  closeWalletDropdown();

  try {
    const result = await window.wallet.setActiveWallet(index);
    if (!result.success) {
      throw new Error(result.error);
    }

    walletState.activeWalletIndex = index;
    const selectedWallet = walletState.derivedWallets.find(w => w.index === index);

    if (selectedWallet) {
      updateWalletSelectorDisplay(selectedWallet);
      walletState.fullAddresses.wallet = selectedWallet.address || '';

      refreshBalances();
    }
  } catch (err) {
    console.error('[WalletUI] Failed to select wallet:', err);
  }
}

/**
 * Update wallet selector display
 */
export function updateWalletSelectorDisplay(wallet) {
  if (walletSelectorName) {
    walletSelectorName.textContent = wallet.name;
  }
  if (walletSelectorAddress && wallet.address) {
    walletSelectorAddress.textContent = wallet.address;
  }
  if (walletHeadlineName) {
    walletHeadlineName.textContent = wallet.name.toUpperCase();
  }
  // Runs on every active-account change (select/add/load) — shows the
  // activation / needs-funds card for Safe accounts, hides it otherwise.
  refreshSafeStatusCard();
}

/**
 * Register a freshly added device account locally and switch to it —
 * the shared tail of the connect-ledger / connect-phone add flows.
 * walletState's index, selector display, and fullAddresses must move
 * together, so the sequence lives in one place.
 */
export async function activateAddedWallet(wallet) {
  walletState.derivedWallets.push(wallet);

  const activated = await window.wallet.setActiveWallet(wallet.index);
  if (activated.success) {
    walletState.activeWalletIndex = wallet.index;
    updateWalletSelectorDisplay(wallet);
    walletState.fullAddresses.wallet = wallet.address || '';
  }
}

/**
 * Load derived wallets list
 */
export async function loadDerivedWallets() {
  try {
    const [walletsResult, activeResult] = await Promise.all([
      window.wallet.getDerivedWallets(),
      window.wallet.getActiveIndex(),
    ]);

    if (walletsResult.success) {
      walletState.derivedWallets = walletsResult.wallets;
    }

    if (activeResult.success) {
      walletState.activeWalletIndex = activeResult.index;
    }

    const activeWallet = walletState.derivedWallets.find(w => w.index === walletState.activeWalletIndex);
    if (activeWallet) {
      updateWalletSelectorDisplay(activeWallet);
      walletState.fullAddresses.wallet = activeWallet.address || '';
    }

    return activeWallet;
  } catch (err) {
    console.error('[WalletUI] Failed to load derived wallets:', err);
    return null;
  }
}

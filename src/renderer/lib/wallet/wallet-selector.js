/**
 * Wallet Selector Module
 *
 * Multi-wallet dropdown, switching, loadDerivedWallets.
 */

import { walletState, endSendSession, activeAccountKey } from './wallet-state.js';
import { escapeHtml } from './wallet-utils.js';
import { refreshBalances, forgetBalances } from './balance-display.js';
import { refreshSafeStatusCard } from './safe-status.js';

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

/** Why a device account's badge says it doesn't match (#1065 for Ledger, #1078 for phones). */
const MISMATCH_TITLES = new Map([
  ['ledger', "The Ledger last connected doesn't hold this address. Connect the Ledger that does."],
  [
    'remote',
    'Your phone last answered from a different account. ' +
      'Select this account on your phone and check it again from Wallet Settings.',
  ],
]);

/** A device account its device last didn't match: a Ledger that doesn't hold it, or a phone on another account. */
export function addressCheckBadge(wallet) {
  const title = MISMATCH_TITLES.get(wallet.type);
  if (!title || wallet.addressCheck !== 'mismatched') return '';
  return `<span class="wallet-selector-item-badge" title="${title}">` + "Doesn't match</span>";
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
 * Select a wallet. A Send opening or preparing meanwhile ends only once the
 * switch to another account has happened (setActiveAccount): picking the
 * account already active, or a switch main refuses, leaves it be.
 */
export async function selectWallet(index) {
  closeWalletDropdown();

  try {
    const result = await window.wallet.setActiveWallet(index);
    if (!result.success) {
      throw new Error(result.error);
    }

    const selectedWallet = walletState.derivedWallets.find(w => w.index === index);
    setActiveAccount(index, selectedWallet);

    if (selectedWallet) {
      refreshBalances();
    }
  } catch (err) {
    console.error('[WalletUI] Failed to select wallet:', err);
  }
}

/**
 * Make account `index` the active one here: its index, the selector's
 * display (when its record `wallet` is known) and its address move
 * together, in this one place. Another account than the one before (index
 * or address) ends the Send session, so an opening or preparation for the
 * account before writes nothing and a form still up for it closes, and
 * drops the balances read for it, so nothing of the new account's is
 * checked against them (#1571). The same account again changes neither: a
 * reload or a reselection doesn't cut a lookup short. Returns whether the
 * account changed from another one already shown.
 */
export function setActiveAccount(index, wallet = null) {
  const before = activeAccountKey();
  const shown = Boolean(walletState.fullAddresses.wallet);
  walletState.activeWalletIndex = index;
  if (wallet) {
    updateWalletSelectorDisplay(wallet);
    walletState.fullAddresses.wallet = wallet.address || '';
  }
  if (activeAccountKey() === before) return false;
  endSendSession({ account: true });
  if (!shown) return false;
  forgetBalances();
  return true;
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
    setActiveAccount(wallet.index, wallet);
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

    const index = activeResult.success ? activeResult.index : walletState.activeWalletIndex;
    const activeWallet = walletState.derivedWallets.find(w => w.index === index);
    // Main's active account, which another window may have switched: the
    // balances shown are read again for it.
    if (setActiveAccount(index, activeWallet)) refreshBalances();

    return activeWallet;
  } catch (err) {
    console.error('[WalletUI] Failed to load derived wallets:', err);
    return null;
  }
}

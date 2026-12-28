/**
 * Wallet Selector Module
 *
 * Multi-wallet dropdown, switching, loadDerivedWallets.
 */

import { walletState, noteAccountChange, activeAccountKey, accountKeyOf } from './wallet-state.js';
import { escapeHtml } from './wallet-utils.js';
import { refreshBalances, forgetBalances } from './balance-display.js';
import { refreshSafeStatusCard } from './safe-status.js';
import { isModalDialogOpen } from '../modal-dialog.js';

// DOM references
let walletSelectorBtn;
let walletSelectorName;
let walletSelectorAddress;
let walletAccountsRetry;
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
  walletAccountsRetry = document.getElementById('wallet-accounts-retry');
  walletAccountsRetry?.addEventListener('click', () => {
    showAccountPending();
    loadDerivedWallets();
  });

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

// Each row button's pending reset: a second copy restarts it, so an earlier
// copy's timer never clears the later confirmation.
const copyResets = new WeakMap();
// Each row button's latest press: only its answer is confirmed, so an older
// success never shows over a newer press that failed (#1599).
const copyPresses = new WeakMap();

const COPY_ICON = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
        </svg>
      `;

function resetCopyIcon(buttonEl) {
  clearTimeout(copyResets.get(buttonEl));
  copyResets.delete(buttonEl);
  if (!buttonEl.classList.contains('copied')) return;
  buttonEl.classList.remove('copied');
  buttonEl.innerHTML = COPY_ICON;
}

async function handleCopyWalletAddress(address, buttonEl) {
  const press = (copyPresses.get(buttonEl) || 0) + 1;
  copyPresses.set(buttonEl, press);
  // A new press: an earlier confirmation goes now.
  resetCopyIcon(buttonEl);
  try {
    const result = await window.electronAPI.copyText(address);
    // Main's own failure answer copied nothing: no confirmation.
    if (result?.success === false) throw new Error(result.error || 'Copy failed');
    if (copyPresses.get(buttonEl) !== press) return;

    buttonEl.classList.add('copied');
    buttonEl.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
    `;

    clearTimeout(copyResets.get(buttonEl));
    copyResets.set(buttonEl, setTimeout(() => resetCopyIcon(buttonEl), 1500));
  } catch (err) {
    console.error('[WalletUI] Copy address failed:', err);
  }
}

// Account writes (a selection, an added account's activation) go to main one
// at a time, in the order asked for: their replies can't land reversed, and
// a later refused selection leaves an earlier successful one standing
// (#1599).
let selectionQueue = Promise.resolve();
function queueSelection(task) {
  const run = selectionQueue.then(task);
  selectionQueue = run.catch(() => {});
  return run;
}
// Selections asked for: an added account is selected only if none was asked
// for since its add began (selectionMark).
let selectionsAsked = 0;
// Account writes committed here: a reload whose reads were out meanwhile
// may predate one, and reads again.
let accountCommits = 0;
// Reloads, numbered as they start: only the latest one's answer applies.
let reloads = 0;
// Records written into the list here (an added account's): a reload whose
// list was read before one reads again, so it can't drop the record.
let listWrites = 0;

/** Put an added account's record in the list (once), as a write reloads yield to. */
/**
 * Take account `index` out of the list, as a list write: a reload read
 * before it reads again rather than bring it back (#1599).
 */
export function removeRecord(index) {
  if (walletState.derivedWallets.some((w) => w.index === index)) {
    walletState.derivedWallets = walletState.derivedWallets.filter((w) => w.index !== index);
  }
  listWrites += 1;
  // The account shown is gone: a screen offering its address (Receive's QR)
  // takes it down now, and the home says main's account is being read,
  // rather than show the removed one, until a reload installs main's
  // (#1599).
  if (index === walletState.activeWalletIndex) {
    walletState.accountPending = true;
    forgetBalances();
    showAccountPending();
    // A Safe's activation or funding card for it goes too, and any check
    // still on its way for it paints nothing (safe-status.js).
    refreshSafeStatusCard();
    window.dispatchEvent?.(new CustomEvent('wallet:active-record-removed', { detail: { index } }));
  }
}

const ACCOUNT_PENDING_TEXT = 'Reading your accounts…';
const ACCOUNT_FAILED_TEXT = "Couldn't read your accounts";
const ACCOUNT_FAILED_HINT = 'The account shown was removed. Try again.';

/**
 * The home's account while the one shown was removed and main's isn't read
 * back: being read, or (`failed`) unreadable for now, with a retry (#1599).
 */
function showAccountPending({ failed = false } = {}) {
  if (walletSelectorName) walletSelectorName.textContent = failed ? ACCOUNT_FAILED_TEXT : ACCOUNT_PENDING_TEXT;
  if (walletSelectorAddress) {
    walletSelectorAddress.textContent = failed ? ACCOUNT_FAILED_HINT : '';
    walletSelectorAddress.classList.toggle('wallet-selector-address-hint', failed);
  }
  if (walletHeadlineName) walletHeadlineName.textContent = '';
  walletAccountsRetry?.classList.toggle('hidden', !failed);
}

function insertRecord(wallet) {
  if (!walletState.derivedWallets.some((w) => w.index === wallet.index)) {
    walletState.derivedWallets = [...walletState.derivedWallets, wallet];
  }
  listWrites += 1;
}

/** A mark to compare later: whether any selection was asked for since. */
export function selectionMark() {
  return selectionsAsked;
}

/**
 * Select a wallet. A Send opening or preparing meanwhile ends only once the
 * switch to another account has happened (setActiveAccount): picking the
 * account already active, or a switch main refuses, leaves it be.
 */
export function selectWallet(index) {
  closeWalletDropdown();
  selectionsAsked += 1;
  return queueSelection(async () => {
    try {
      const result = await window.wallet.setActiveWallet(index);
      if (!result.success) {
        throw new Error(result.error);
      }

      const selectedWallet = walletState.derivedWallets.find(w => w.index === index);
      if (!selectedWallet) {
        // Main switched to an account this window doesn't list (yet): its
        // list and active account are read again, rather than half of one
        // shown.
        await loadDerivedWallets();
        return;
      }
      setActiveAccount(index, selectedWallet);
      refreshBalances();
    } catch (err) {
      console.error('[WalletUI] Failed to select wallet:', err);
    }
  });
}

/**
 * Make account `index`, whose record is `wallet`, the active one here: its
 * index, address and selector display move together, in this one place, and
 * only for a complete account (the record of that very index). Another
 * account than the one before (index or address) is a change of account
 * (noteAccountChange): the Send session ends, so an opening or preparation
 * for the account before writes nothing, a form still up for it closes, and
 * the screens showing it close; and the balances read for it are dropped, so
 * nothing of the new account's is checked against them (#1571, #1599). The
 * same account again changes neither: a reload or a reselection doesn't cut
 * a lookup short. Returns whether the account changed from another one
 * already shown.
 */
export function setActiveAccount(index, wallet) {
  if (!wallet || wallet.index !== index || typeof wallet.address !== 'string' || !wallet.address) return false;
  accountCommits += 1;
  const shown = Boolean(walletState.fullAddresses.wallet);
  const changed = accountKeyOf(index, wallet.address) !== activeAccountKey();
  // The account before is done with before the new one is installed. The
  // first account installed ends nothing, and moves no sidebar turn: no
  // screen was opened for an account before it (#1599).
  if (changed && shown) noteAccountChange();
  walletState.activeWalletIndex = index;
  walletState.fullAddresses.wallet = wallet.address || '';
  // Main's account read back: the home shows it again (#1599).
  const wasPending = walletState.accountPending;
  walletState.accountPending = false;
  walletAccountsRetry?.classList.add('hidden');
  walletSelectorAddress?.classList.remove('wallet-selector-address-hint');
  updateWalletSelectorDisplay(wallet);
  if (wasPending && !changed) {
    refreshBalances();
    return false;
  }
  if (!changed || !shown) return false;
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
 * Register a freshly added account (a Ledger's, a phone's, a new Safe) and
 * switch to it: the shared tail of the add flows. The record is kept
 * whatever happens; the switch only while it is still wanted, that is while
 * the add's screen is up (`stillWanted`) and no other selection was asked
 * for since the add began (`since`, a selectionMark() taken then). Leaving
 * the add, or choosing another account meanwhile, selects nothing (#1599).
 * A switch reads the new account's balances at once, not at a later Done.
 * Resolves whether it switched.
 */
export async function activateAddedWallet(wallet, { since = selectionsAsked, stillWanted = () => true } = {}) {
  // Only a complete record is activated: one this window can publish, its
  // address with it, so main and the window never stand on two accounts.
  if (!Number.isInteger(wallet?.index) || typeof wallet.address !== 'string' || !wallet.address) return false;
  insertRecord(wallet);
  if (!stillWanted() || selectionsAsked !== since) return false;
  const mine = ++selectionsAsked;
  return queueSelection(async () => {
    if (!stillWanted() || selectionsAsked !== mine) return false;
    const activated = await window.wallet.setActiveWallet(wallet.index);
    if (!activated?.success) return false;
    // In the list the account is published from, whatever a reload left.
    insertRecord(wallet);
    if (setActiveAccount(wallet.index, wallet)) refreshBalances();
    return true;
  });
}

const activeRecord = () => walletState.derivedWallets.find((w) => w.index === walletState.activeWalletIndex) || null;

/**
 * Load derived wallets list, and main's active account (another window may
 * have switched it). Both reads are applied together, and only if they are
 * current and agree: a newer reload answers instead, an account written
 * here meanwhile has the reads done again, and an active index with no
 * record in the list (two reads of different moments) is read again rather
 * than half an account shown. With no agreeing answer, the account shown
 * stays as it is (#1599).
 */
export async function loadDerivedWallets() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reload = ++reloads;
    const commits = accountCommits;
    const writes = listWrites;
    let walletsResult;
    let activeResult;
    try {
      [walletsResult, activeResult] = await Promise.all([
        window.wallet.getDerivedWallets(),
        window.wallet.getActiveIndex(),
      ]);
    } catch (err) {
      console.error('[WalletUI] Failed to load derived wallets:', err);
      // A newer reload answers instead: this one stops, retrying nothing.
      if (reload !== reloads) return activeRecord();
      // Read again, as for an answer that doesn't agree (#1599).
      continue;
    }
    if (reload !== reloads) return activeRecord();
    if (commits !== accountCommits || writes !== listWrites) continue;

    const wallets = walletsResult?.success ? walletsResult.wallets : walletState.derivedWallets;
    const index = activeResult?.success ? activeResult.index : walletState.activeWalletIndex;
    const record = wallets.find((w) => w.index === index);
    // A record this window can publish, its address with it: the list goes
    // in only with an account it can show (#1599).
    if (!record || typeof record.address !== 'string' || !record.address) continue;

    if (walletsResult?.success) walletState.derivedWallets = walletsResult.wallets;
    // Main's active account: a change reads its balances again.
    if (setActiveAccount(index, record)) refreshBalances();
    return record;
  }
  // A send reviewed on the account shown is refused by main if main is on
  // another one (wallet-ipc.js `expectAccount`, #1599), and the Send screen
  // retires its draft then.
  console.warn("[WalletUI] The account list and main's active account didn't agree: the account shown stays as it is.");
  // One removed here and main's not read back: said so, with a retry,
  // never shown as if it were still the account (#1599).
  if (walletState.accountPending) showAccountPending({ failed: true });
  return activeRecord();
}

// For tests: the row Copy handler, without the row's generated markup.
export const __test__ = { handleCopyWalletAddress };

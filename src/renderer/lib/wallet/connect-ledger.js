/**
 * Connect Ledger Module
 *
 * "Connect hardware wallet" subscreen: waits for a Ledger with the
 * Ethereum app open, lists device accounts per derivation scheme, and
 * adds the chosen one to the wallet list. No vault unlock involved —
 * the key never leaves the device.
 *
 * The identity core drives the Ledger (freedom-core design 0016,
 * `ledger.add`, deviation `discovery-busy`; LDG-3's PRs 8 and 10): the add reads the
 * address with the device's display on, and the screen says to confirm it
 * there while it waits; and discovery answers LEDGER_BUSY at once while
 * another request holds the device (a signature waiting, say), which the
 * detect step shows as a wait, not a failure, polling on.
 */

import { walletState, registerScreenHider, takeSidebar } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { loadDerivedWallets, activateAddedWallet, selectionMark } from './wallet-selector.js';
import { refreshBalances } from './balance-display.js';
import { showInlineError, hideInlineError } from './wallet-utils.js';
import { renderDeviceAccountList, existingWalletAddresses } from './device-account-list.js';

const ACCOUNTS_PER_PAGE = 5;
const DETECT_POLL_MS = 1500;
const DETECT_STATUS = 'Looking for your Ledger…';
// Another request holds the device (main's code; its text is main's).
const LEDGER_BUSY = 'LEDGER_BUSY';
const CONFIRM_LABEL = 'Confirm on your Ledger…';

// DOM references
let screen;
let backBtn;
let detectView;
let statusEl;
let statusSpinner;
let statusText;
let accountsView;
let schemeSelect;
let accountList;
let loadMoreBtn;
let nameInput;
let submitBtn;
let errorEl;
let confirmEl;
let confirmText;
let successView;
let resultName;
let resultAddress;
let doneBtn;

// Flow state
let detectTimer = null;
let discoveredAccounts = [];
let selectedAccount = null;
let accountAdded = false;
// An add in flight: `ledger.add` waits for the user to confirm the address
// on the Ledger, and no discovery runs meanwhile.
let adding = false;

export function initConnectLedger() {
  screen = document.getElementById('sidebar-connect-ledger');
  backBtn = document.getElementById('connect-ledger-back');
  detectView = document.getElementById('connect-ledger-detect');
  statusEl = document.getElementById('connect-ledger-status');
  statusSpinner = document.getElementById('connect-ledger-status-spinner');
  statusText = document.getElementById('connect-ledger-status-text');
  accountsView = document.getElementById('connect-ledger-accounts-step');
  schemeSelect = document.getElementById('connect-ledger-scheme');
  accountList = document.getElementById('connect-ledger-account-list');
  loadMoreBtn = document.getElementById('connect-ledger-load-more');
  nameInput = document.getElementById('connect-ledger-name-input');
  submitBtn = document.getElementById('connect-ledger-submit');
  errorEl = document.getElementById('connect-ledger-error');
  confirmEl = document.getElementById('connect-ledger-confirm');
  confirmText = document.getElementById('connect-ledger-confirm-text');
  successView = document.getElementById('connect-ledger-success');
  resultName = document.getElementById('connect-ledger-result-name');
  resultAddress = document.getElementById('connect-ledger-result-address');
  doneBtn = document.getElementById('connect-ledger-done');

  registerScreenHider(() => {
    stopDetectLoop();
    screen?.classList.add('hidden');
  });

  backBtn?.addEventListener('click', closeConnectLedger);
  doneBtn?.addEventListener('click', closeConnectLedger);
  schemeSelect?.addEventListener('change', () => reloadAccounts());
  loadMoreBtn?.addEventListener('click', () => loadAccountsPage(false));
  submitBtn?.addEventListener('click', handleAddAccount);
}

// Which visit of the screen this is: an add that finishes after the user
// left it, or came back for another, keeps its account and selects nothing.
let openVisit = 0;

export async function openConnectLedger() {
  if (refuseSubscreenWhileInFlight('Connect Ledger screen')) return;
  openVisit += 1;

  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');

  resetFlowState();
  showStep('detect');
  detectTick();
}

export async function closeConnectLedger() {
  if (!screen || screen.classList.contains('hidden')) return;

  openVisit += 1;
  stopDetectLoop();
  screen.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');

  if (accountAdded) {
    await loadDerivedWallets();
    if (walletState.fullAddresses.wallet) {
      refreshBalances();
    }
  }
}

function resetFlowState() {
  discoveredAccounts = [];
  selectedAccount = null;
  accountAdded = false;
  setDiscoveryControlsDisabled(adding);
  showConfirmOnDevice(null);
  if (nameInput) nameInput.value = '';
  if (accountList) accountList.innerHTML = '';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Add Account';
  }
  hideError();
  setStatus(DETECT_STATUS);
}

function showStep(step) {
  detectView?.classList.toggle('hidden', step !== 'detect');
  accountsView?.classList.toggle('hidden', step !== 'accounts');
  successView?.classList.toggle('hidden', step !== 'success');
}

// --- Step 1: detection loop -------------------------------------------

function stopDetectLoop() {
  if (detectTimer) {
    clearTimeout(detectTimer);
    detectTimer = null;
  }
}

async function detectTick() {
  // The screen may have been closed while an IPC call was in flight.
  if (!screen || screen.classList.contains('hidden')) return;
  // No poll while an add waits on the device (handleAddAccount).
  if (adding) return;
  // This visit's detection: a reopened screen runs its own (#1599).
  const visit = openVisit;

  const loaded = await loadAccountsPage(true, setDetectFailure);
  if (visit !== openVisit) return;
  if (loaded) {
    showStep('accounts');
  } else {
    detectTimer = setTimeout(detectTick, DETECT_POLL_MS);
  }
}

/**
 * Render the detect-step status line.
 *
 * The spinner is this screen's only claim that detection is still under way,
 * so an error status has to take it down: "Ledger error. Reconnect the device
 * and try again." next to a live spinner reads as failed and still working at
 * the same time (#241). Same treatment connect-phone's failDiscovery() gives
 * its (shared-class) spinner.
 *
 * The poll loop keeps running underneath, so the retry affordance is the
 * screen itself: the next tick that finds the device moves on to the account
 * list without the user touching anything.
 */
function setStatus(message, { error = false } = {}) {
  if (statusText) statusText.textContent = message;
  statusSpinner?.classList.toggle('hidden', error);
  statusEl?.classList.toggle('connect-ledger-status-failed', error);
}

const setStatusError = (message) => setStatus(message, { error: true });

/**
 * A detection attempt that failed. A busy Ledger (another request holds
 * it: a signature waiting, say) is a wait, not a
 * failure: the line says so with its spinner, and the next poll moves on
 * once the device is free.
 */
function setDetectFailure(message, code) {
  if (code === LEDGER_BUSY) setStatus(message);
  else setStatusError(message);
}

// --- Step 2: account selection ----------------------------------------

// Each scheme change's reload, numbered: only the latest one's answer, on
// its own visit, is the screen's, and so is a page of any kind (the first,
// or Load More's) only when asked for under the scheme shown now (#1599).
let schemeReloads = 0;

async function reloadAccounts() {
  if (adding) return;
  // A page asked for under the scheme before (Load More's, the reload
  // before) is no longer the screen's (`loadAccountsPage`).
  schemeReloads += 1;
  discoveredAccounts = [];
  selectedAccount = null;
  if (submitBtn) submitBtn.disabled = true;
  if (accountList) accountList.innerHTML = '<div class="connect-ledger-loading">Reading accounts…</div>';
  hideError();

  const loaded = await loadAccountsPage(true, showError);
  // An answer for a visit or scheme since replaced: neither a failure of the
  // device nor anything of the screen's now.
  if (loaded === null) return;
  if (!loaded) {
    // The device may have been unplugged mid-flow — fall back to detection.
    // Re-arm the waiting status so the step does not reopen on a stale error
    // line (and with its spinner still hidden) from an earlier attempt.
    setStatus(DETECT_STATUS);
    showStep('detect');
    detectTick();
  }
}

/**
 * Fetch one page of device accounts.
 *
 * @param {boolean} replace - true replaces the list (first page), false appends
 * @param {(message: string, code?: string) => void} [onFailure] - where a
 *   failure message goes, with main's code (detect step: status line;
 *   accounts step: error box)
 * @returns {Promise<boolean>} whether the page loaded
 */
async function loadAccountsPage(replace, onFailure = showError) {
  if (adding) return true;
  // This visit's, under this scheme: a page answering for an earlier
  // visit, or a scheme the user has changed since (a Load More under Live
  // answering after Legacy was picked), writes nothing, not its rows, its
  // error, nor Load More's state (#1599).
  const visit = openVisit;
  const scheme = schemeReloads;
  const current = () => visit === openVisit && scheme === schemeReloads;
  if (loadMoreBtn) loadMoreBtn.disabled = true;
  try {
    const result = await window.ledger.getAccounts({
      scheme: schemeSelect?.value || 'live',
      start: replace ? 0 : discoveredAccounts.length,
      count: ACCOUNTS_PER_PAGE,
    });
    // A page asked for before an add started and answered while it waits
    // is dropped: the list the user chose from stays as it was. So is one
    // asked for on an earlier visit (#1599).
    if (adding) return true;
    // Answered for a visit (or a scheme) since replaced: null, nothing
    // written (#1599).
    if (!current()) return null;
    if (!result.success) {
      onFailure(result.error || 'Failed to read accounts from the device', result.code);
      return false;
    }
    discoveredAccounts = replace ? result.accounts : [...discoveredAccounts, ...result.accounts];
    // A choice stays only while its row is still listed: Add never names a
    // row the list no longer shows.
    if (selectedAccount && !discoveredAccounts.some((account) => sameRow(account, selectedAccount))) {
      selectedAccount = null;
      if (submitBtn) submitBtn.disabled = true;
    }
    renderAccountList();
    if (replace && result.mismatched?.length) {
      // The core checked the wallet's unchecked Ledger accounts against this
      // device (#1065); these it doesn't hold. Kept, but unusable until
      // the Ledger that holds them is connected. It checks with every
      // page: the notice is the first one's.
      showError(mismatchNotice(result.mismatched));
    }
    if (result.updated) {
      // A record's check state changed — a match too, which clears the
      // Safe owner warning, the create-safe owner sub-label and the
      // "Doesn't match" badge — so repaint from the stored records.
      loadDerivedWallets();
    }
    return true;
  } catch (err) {
    console.error('[ConnectLedger] Account load failed:', err);
    if (!current()) return null;
    onFailure(err.message);
    return false;
  } finally {
    if (loadMoreBtn && current()) loadMoreBtn.disabled = adding;
  }
}

// A row as the add names it (`accountToAdd`): its scheme and index.
const sameRow = (a, b) => a.scheme === b.scheme && a.index === b.index;

/** The notice for wallet Ledger accounts the connected device doesn't hold. */
export function mismatchNotice(mismatched) {
  const names = mismatched.map((account) => `"${account.name}"`).join(', ');
  const one = mismatched.length === 1;
  return (
    `This Ledger doesn't hold ${names} at ${one ? 'its path' : 'their paths'}. ` +
    `${one ? 'It stays' : 'They stay'} in your wallet list, but can't sign or own a Safe ` +
    `until you connect the Ledger that holds ${one ? 'it' : 'them'}.`
  );
}

function renderAccountList() {
  renderDeviceAccountList(
    accountList,
    discoveredAccounts.map((account) => ({ ...account, subLabel: `m/${account.path}` })),
    {
      selectedAddress: selectedAccount?.address || null,
      existingAddresses: existingWalletAddresses(walletState.derivedWallets),
      onSelect: (account) => {
        selectedAccount = account;
        if (submitBtn) submitBtn.disabled = false;
        renderAccountList();
      },
    }
  );
}

/**
 * How the add names the chosen account: main lists each account it found
 * with its scheme and index (freedom-core design 0016, `ledger.add`), and
 * the chrome sends those, never an address; the core reads the address
 * from the device for the user to confirm there.
 */
function accountToAdd(account) {
  return [account.scheme, account.index];
}

/**
 * The add waits for the user to confirm `account`'s address on the Ledger,
 * or no longer (null).
 */
function showConfirmOnDevice(account) {
  confirmEl?.classList.toggle('hidden', !account);
  if (confirmText) {
    confirmText.textContent = account
      ? `Check that your Ledger shows ${account.address}, and approve it there.`
      : '';
  }
}

/** The scheme picker and Load More, which ask for discovery, while an add waits. */
function setDiscoveryControlsDisabled(disabled) {
  if (schemeSelect) schemeSelect.disabled = disabled;
  if (loadMoreBtn) loadMoreBtn.disabled = disabled;
}

async function handleAddAccount() {
  if (!selectedAccount || adding) return;
  // Only a row the list shows now (#1599).
  if (!discoveredAccounts.some((account) => sameRow(account, selectedAccount))) return;

  // The add can wait minutes on the device (the core shows the address
  // there to confirm), and the core answers discovery LEDGER_BUSY
  // meanwhile: the screen stops polling until the add settles.
  adding = true;
  // This visit, and no selection since: what may select the account added.
  const visit = openVisit;
  const since = selectionMark();
  stopDetectLoop();
  setDiscoveryControlsDisabled(true);
  // The core reads the address with the display on: the user confirms it
  // on the device.
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = CONFIRM_LABEL;
  }
  hideError();
  showConfirmOnDevice(selectedAccount);

  try {
    const result = await window.ledger.addAccount(
      nameInput?.value?.trim() || '',
      ...accountToAdd(selectedAccount)
    );
    if (!result.success) {
      throw new Error(result.error);
    }

    // A reread on close for this visit's add only: an earlier visit's is
    // listed already (activateAddedWallet keeps its record, #1599).
    if (visit === openVisit) accountAdded = true;
    // Its screen writes only on its own visit: a reopened screen is a new
    // one's (#1599). The account is kept, and selected only while wanted.
    if (visit === openVisit) {
      if (resultName) resultName.textContent = result.wallet.name;
      if (resultAddress) resultAddress.textContent = result.wallet.address;
    }

    await activateAddedWallet(result.wallet, {
      since,
      stillWanted: () => visit === openVisit && Boolean(screen) && !screen.classList.contains('hidden'),
    });
    if (visit === openVisit) showStep('success');
  } catch (err) {
    console.error('[ConnectLedger] Failed to add account:', err);
    if (visit !== openVisit) return;
    showError(err.message || 'Failed to add the Ledger account');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add Account';
    }
  } finally {
    adding = false;
    showConfirmOnDevice(null);
    setDiscoveryControlsDisabled(false);
    // Reopened while the add waited: its detection starts now.
    if (detectView && !detectView.classList.contains('hidden')) detectTick();
  }
}

const showError = (message) => showInlineError(errorEl, message);
const hideError = () => hideInlineError(errorEl);

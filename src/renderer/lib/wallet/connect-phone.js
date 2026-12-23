/**
 * Connect Phone Module
 *
 * "Connect Phone / Other Device" subscreen: asks main to connect a phone
 * (`remoteSigner.connect`), and lists the phone's accounts so the user can
 * pick one to add to the wallet list. No vault unlock involved — the key
 * never leaves the phone.
 *
 * The session and its code run in the window's phone panel, a view main
 * owns beside this screen (freedom-core design 0012, "The phone panel
 * (PHN-3)"): the chrome never sees the session's URI. It gets the phone's
 * accounts, which main checks and keeps, and main adds only an address
 * from that answer (design 0012, "One scan"): one scan, then the account
 * is added, with no second code. Its check on the phone waits until it is
 * needed (a Safe owner, or Check on Phone in Wallet Settings).
 */

import { walletState, registerScreenHider, takeSidebar } from './wallet-state.js';
import { loadDerivedWallets, activateAddedWallet, selectionMark } from './wallet-selector.js';
import { refreshBalances } from './balance-display.js';
import { showInlineError, hideInlineError } from './wallet-utils.js';
import { renderDeviceAccountList, existingWalletAddresses } from './device-account-list.js';

// DOM references
let screen;
let backBtn;
let qrStep;
let statusSpinner;
let statusText;
let retryBtn;
let qrErrorEl;
let accountsStep;
let accountList;
let nameInput;
let submitBtn;
let errorEl;
let successView;
let resultName;
let resultAddress;
let doneBtn;

// Flow state: each discovery attempt, so a late answer of an older one is dropped.
let attempt = 0;
let discovering = false;
let discoveredAccounts = [];
let selectedAccount = null;
let accountAdded = false;

export function initConnectPhone() {
  screen = document.getElementById('sidebar-connect-phone');
  backBtn = document.getElementById('connect-phone-back');
  qrStep = document.getElementById('connect-phone-qr-step');
  statusSpinner = document.getElementById('connect-phone-status-spinner');
  statusText = document.getElementById('connect-phone-status-text');
  retryBtn = document.getElementById('connect-phone-retry');
  qrErrorEl = document.getElementById('connect-phone-qr-error');
  accountsStep = document.getElementById('connect-phone-accounts-step');
  accountList = document.getElementById('connect-phone-account-list');
  nameInput = document.getElementById('connect-phone-name-input');
  submitBtn = document.getElementById('connect-phone-submit');
  errorEl = document.getElementById('connect-phone-error');
  successView = document.getElementById('connect-phone-success');
  resultName = document.getElementById('connect-phone-result-name');
  resultAddress = document.getElementById('connect-phone-result-address');
  doneBtn = document.getElementById('connect-phone-done');

  registerScreenHider(() => {
    abandonDiscovery();
    screen?.classList.add('hidden');
  });

  backBtn?.addEventListener('click', closeConnectPhone);
  doneBtn?.addEventListener('click', closeConnectPhone);
  retryBtn?.addEventListener('click', startDiscovery);
  submitBtn?.addEventListener('click', handleAddAccount);
}

// Which visit of the screen this is: an add that finishes after the user
// left it, or came back for another, keeps its account and selects nothing.
let openVisit = 0;

export async function openConnectPhone() {
  openVisit += 1;
  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');

  resetFlowState();
  showStep('qr');
  startDiscovery();
}

export async function closeConnectPhone() {
  if (!screen || screen.classList.contains('hidden')) return;

  abandonDiscovery();
  screen.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');

  if (accountAdded) {
    await loadDerivedWallets();
    if (walletState.fullAddresses.wallet) {
      refreshBalances();
    }
  }
}

function abandonDiscovery() {
  attempt += 1;
  if (discovering) {
    discovering = false;
    window.remoteSigner?.cancelConnect();
  }
}

function resetFlowState() {
  discoveredAccounts = [];
  selectedAccount = null;
  accountAdded = false;
  if (nameInput) nameInput.value = '';
  if (accountList) accountList.innerHTML = '';
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Add Account';
  }
  hideInlineError(errorEl);
}

function showStep(step) {
  qrStep?.classList.toggle('hidden', step !== 'qr');
  accountsStep?.classList.toggle('hidden', step !== 'accounts');
  successView?.classList.toggle('hidden', step !== 'success');
}

// --- Step 1: QR / discovery --------------------------------------------

function startDiscovery() {
  abandonDiscovery();
  hideInlineError(qrErrorEl);
  retryBtn?.classList.add('hidden');
  statusSpinner?.classList.remove('hidden');
  setStatus('Scan the code beside this screen with your phone…');

  if (!window.remoteSigner?.connect) {
    failDiscovery('Wallet is still starting up. Try again in a moment.');
    return;
  }

  const mine = ++attempt;
  discovering = true;
  window.remoteSigner
    .connect()
    .then((answer) => {
      if (mine !== attempt) return; // superseded by a retry / close
      discovering = false;
      if (!Array.isArray(answer?.accounts)) {
        failDiscovery(answer?.error?.message || 'Your phone reported no accounts');
        return;
      }
      discoveredAccounts = answer.accounts;
      selectedAccount = discoveredAccounts.length === 1 ? discoveredAccounts[0] : null;
      if (submitBtn) submitBtn.disabled = !selectedAccount;
      renderAccountList();
      showStep('accounts');
    })
    .catch((err) => {
      if (mine !== attempt) return;
      discovering = false;
      failDiscovery(err?.message || 'Connection failed');
    });
}

function failDiscovery(message) {
  statusSpinner?.classList.add('hidden');
  setStatus('Connection failed.');
  showInlineError(qrErrorEl, message);
  retryBtn?.classList.remove('hidden');
}

function setStatus(message) {
  if (statusText) statusText.textContent = message;
}

// --- Step 2: account selection ------------------------------------------

function renderAccountList() {
  const existingAddresses = existingWalletAddresses(walletState.derivedWallets);

  renderDeviceAccountList(accountList, discoveredAccounts.map((address) => ({ address })), {
    selectedAddress: selectedAccount,
    existingAddresses,
    onSelect: ({ address }) => {
      // An add on its way keeps Add off: the account it adds is the one
      // picked when it was pressed (#1599).
      if (adding()) return;
      selectedAccount = address;
      if (submitBtn) submitBtn.disabled = false;
      renderAccountList();
    },
  });

  if (discoveredAccounts.every((address) => existingAddresses.has(address.toLowerCase()))) {
    showInlineError(errorEl, 'All accounts your phone shared are already in your wallet list.');
  }
}

// The visit whose add is pressed and not yet answered (null: none): a
// reopened screen is a new visit, free to add (#1599).
let addingVisit = null;
const adding = () => addingVisit !== null && addingVisit === openVisit;

async function handleAddAccount() {
  if (!selectedAccount || adding()) return;
  // This visit, and no selection since: what may select the account added.
  const visit = openVisit;
  const since = selectionMark();

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Adding…';
  }
  hideInlineError(errorEl);
  addingVisit = visit;

  try {
    const result = await window.remoteSigner.addAccount(
      nameInput?.value?.trim() || '',
      selectedAccount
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
    console.error('[ConnectPhone] Failed to add account:', err);
    if (visit !== openVisit) return;
    showInlineError(errorEl, err.message || 'Failed to add the phone account');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add Account';
    }
  } finally {
    if (addingVisit === visit) addingVisit = null;
  }
}

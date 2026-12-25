/**
 * Create Safe (multi-owner account) subscreen.
 *
 * One configure step: pick a preset (backup 1-of-2 · resilient 2-of-3 —
 * 2-of-2 is deliberately not offered), pick that many owner accounts
 * from the existing wallet list, name it. Creation is free and instant:
 * main predicts the counterfactual address and stores the record; the
 * account can receive immediately and shows an activation card
 * (safe-status.js) until its contract is deployed.
 *
 * A phone owner must be checked on its phone first (#1078; freedom-core
 * design 0012, "One scan"): the core refuses an owner that isn't `matched`
 * (REMOTE_ACCOUNT_UNCHECKED). The screen then offers Check on Phone for
 * it, the same check Wallet Settings runs, and keeps the preset, the owners
 * and the name, so the user creates the account again once it matches.
 */

import { walletState, registerScreenHider, takeSidebar } from './wallet-state.js';
import { loadDerivedWallets, activateAddedWallet, selectionMark } from './wallet-selector.js';
import { refreshBalances } from './balance-display.js';
import { truncateAddress, isSafeAccount, showInlineError, hideInlineError } from './wallet-utils.js';
import { renderDeviceAccountList } from './device-account-list.js';

// DOM references
let screen;
let backBtn;
let configureStep;
let presetButtons;
let ownerHint;
let ownerList;
let nameInput;
let submitBtn;
let errorEl;
let successView;
let resultName;
let resultAddress;
let doneBtn;
let phoneCheckSection;
let phoneCheckText;
let phoneCheckBtn;
let phoneCheckError;

// Flow state
let threshold = 1;
let ownersNeeded = 2;
let selectedOwners = [];
let accountAdded = false;
// Check on Phone, offered once the core refused an unchecked phone owner.
let phoneCheckOffered = false;
let phoneChecking = false;
let phoneCheckAttempt = 0;
let lastCheckedName = null;

export function initCreateSafe() {
  screen = document.getElementById('sidebar-create-safe');
  backBtn = document.getElementById('create-safe-back');
  configureStep = document.getElementById('create-safe-configure-step');
  presetButtons = Array.from(document.querySelectorAll('.safe-preset'));
  ownerHint = document.getElementById('create-safe-owner-hint');
  ownerList = document.getElementById('create-safe-owner-list');
  nameInput = document.getElementById('create-safe-name-input');
  submitBtn = document.getElementById('create-safe-submit');
  errorEl = document.getElementById('create-safe-error');
  successView = document.getElementById('create-safe-success');
  resultName = document.getElementById('create-safe-result-name');
  resultAddress = document.getElementById('create-safe-result-address');
  doneBtn = document.getElementById('create-safe-done');
  phoneCheckSection = document.getElementById('create-safe-phone-check');
  phoneCheckText = document.getElementById('create-safe-phone-check-text');
  phoneCheckBtn = document.getElementById('create-safe-phone-check-btn');
  phoneCheckError = document.getElementById('create-safe-phone-check-error');

  registerScreenHider(() => screen?.classList.add('hidden'));

  backBtn?.addEventListener('click', closeCreateSafe);
  doneBtn?.addEventListener('click', closeCreateSafe);
  submitBtn?.addEventListener('click', handleCreate);
  phoneCheckBtn?.addEventListener('click', handlePhoneCheck);
  presetButtons.forEach((btn) => btn.addEventListener('click', () => selectPreset(btn)));
}

// Which visit of the screen this is: a Safe created after the user left
// the screen, or came back for another, keeps its account and selects
// nothing.
let openVisit = 0;

export function openCreateSafe() {
  openVisit += 1;
  if (!takeSidebar()) return;
  screen?.classList.remove('hidden');

  resetFlowState();
  showStep('configure');
}

export async function closeCreateSafe() {
  if (!screen || screen.classList.contains('hidden')) return;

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
  selectedOwners = [];
  accountAdded = false;
  phoneCheckOffered = false;
  phoneChecking = false;
  phoneCheckAttempt += 1; // a check still out answers into nothing
  creating = false; // a creation still out is the visit before's
  lastCheckedName = null;
  if (nameInput) nameInput.value = '';
  hideInlineError(errorEl);
  // A new visit's button: never an earlier visit's "Creating…" (#1599).
  if (submitBtn) submitBtn.textContent = 'Create Account';
  selectPreset(presetButtons[0]);
}

function showStep(step) {
  configureStep?.classList.toggle('hidden', step !== 'configure');
  successView?.classList.toggle('hidden', step !== 'success');
}

function selectPreset(button) {
  if (!button) return;
  threshold = Number(button.dataset.threshold);
  ownersNeeded = Number(button.dataset.owners);
  presetButtons.forEach((btn) => btn.classList.toggle('selected', btn === button));
  if (ownerHint) ownerHint.textContent = `Choose ${ownersNeeded} owner accounts.`;
  selectedOwners = selectedOwners.slice(0, ownersNeeded);
  renderOwnerList();
}

/** Accounts that can own a Safe: anything with an address, except Safes. */
function eligibleOwners() {
  return walletState.derivedWallets.filter(
    (wallet) => !isSafeAccount(wallet.index) && wallet.address
  );
}

/**
 * What a device account's owner row says when its device hasn't shown it
 * holds the account (#1065 for Ledger, #1078 for phones). Main refuses
 * such an owner, and the list says why before the user tries.
 */
const OWNER_CHECK_NOTES = new Map([
  ['ledger', { unchecked: 'not checked on its Ledger yet', mismatched: 'not on the Ledger last connected' }],
  ['remote', { unchecked: 'not checked on your phone yet', mismatched: 'your phone answered from another account' }],
]);

export function ownerSubLabel(wallet) {
  const address = truncateAddress(wallet.address);
  const notes = OWNER_CHECK_NOTES.get(wallet.type);
  if (!notes || !wallet.addressCheck || wallet.addressCheck === 'matched') {
    return address;
  }
  return wallet.addressCheck === 'mismatched'
    ? `${address} · ${notes.mismatched}`
    : `${address} · ${notes.unchecked}`;
}

/**
 * The selected owners that are phone accounts their phone hasn't shown it
 * holds, in the order they were picked: the core refuses each as an owner.
 */
function uncheckedPhoneOwners() {
  return selectedOwners
    .map((index) => walletState.derivedWallets.find((wallet) => wallet.index === index))
    .filter((wallet) => wallet?.type === 'remote' && wallet.addressCheck !== 'matched');
}

/** What the Safe screen's phone check says about phone owner `wallet`. */
export function phoneOwnerCheckText(wallet) {
  return wallet.addressCheck === 'mismatched'
    ? `Your phone last answered from a different account than "${wallet.name}". ` +
        'Select that account on your phone and check it again, then create the account.'
    : `Your phone hasn't yet shown that it holds "${wallet.name}", so it can't own a Safe. ` +
        'Check it once on your phone, then create the account.';
}

/**
 * The phone check, once offered: the first selected owner still to check,
 * with Check on Phone, or, when none is left, that the last check matched.
 */
function renderPhoneCheck() {
  const owner = phoneCheckOffered ? uncheckedPhoneOwners()[0] : undefined;
  const checked = phoneCheckOffered && !owner && lastCheckedName !== null;
  phoneCheckSection?.classList.toggle('hidden', !owner && !checked);
  if (phoneCheckText) {
    phoneCheckText.textContent = owner
      ? phoneOwnerCheckText(owner)
      : checked
        ? `Checked: your phone holds "${lastCheckedName}". You can create the account now.`
        : '';
  }
  if (phoneCheckBtn) {
    phoneCheckBtn.classList.toggle('hidden', !owner);
    phoneCheckBtn.disabled = phoneChecking;
    phoneCheckBtn.textContent = phoneChecking ? 'Checking…' : 'Check on Phone';
  }
}

function showPhoneCheckError(message) {
  if (phoneCheckError) phoneCheckError.textContent = message || '';
  phoneCheckError?.classList.toggle('hidden', !message);
}

/**
 * Check on Phone for the first selected owner still to check: main has the
 * phone sign a challenge as the account, in this window's phone panel, and
 * keeps the outcome on the record (`wallet:check-remote-wallet`, as Wallet
 * Settings asks it). The owners, preset and name stay as they are.
 */
async function handlePhoneCheck() {
  const owner = uncheckedPhoneOwners()[0];
  if (!owner || phoneChecking) return;

  const mine = ++phoneCheckAttempt;
  phoneChecking = true;
  showPhoneCheckError('');
  hideInlineError(errorEl);
  renderPhoneCheck();
  updateSubmitState();

  try {
    const result = await window.remoteSigner.checkAccount(owner.index);
    if (mine !== phoneCheckAttempt) return;
    if (!result.success) {
      throw new Error(result.error);
    }
    owner.addressCheck = result.wallet.addressCheck;
    // The owner rows, the wallet list's badge and Wallet Settings read the state.
    await loadDerivedWallets();
    if (mine !== phoneCheckAttempt) return;
    if (result.wallet.addressCheck === 'matched') {
      lastCheckedName = owner.name;
    }
  } catch (err) {
    if (mine !== phoneCheckAttempt) return;
    console.error('[CreateSafe] Phone check failed:', err);
    showPhoneCheckError(err.message || 'The phone check failed. Try again.');
  } finally {
    if (mine === phoneCheckAttempt) {
      phoneChecking = false;
      renderOwnerList();
    }
  }
}

function renderOwnerList() {
  const owners = eligibleOwners();
  const selectedAddresses = new Set(
    owners
      .filter((wallet) => selectedOwners.includes(wallet.index))
      .map((wallet) => wallet.address.toLowerCase())
  );

  renderDeviceAccountList(
    ownerList,
    owners.map((wallet) => ({
      address: wallet.address,
      label: wallet.name,
      subLabel: ownerSubLabel(wallet),
      index: wallet.index,
    })),
    {
      selectedAddresses,
      selectedBadge: 'Owner',
      existingAddresses: new Set(),
      onSelect: ({ index }) => toggleOwner(index),
    }
  );

  renderPhoneCheck();
  updateSubmitState();
}

/**
 * The core refused a phone owner that isn't checked: offer Check on Phone
 * here, for the owners as the core's file has them now. False (the core's
 * own message shows) if none of the selected owners reads unchecked.
 */
async function offerPhoneCheck(visit = openVisit) {
  await loadDerivedWallets();
  // Offered only on the visit the refusal came for (#1599): a reopened
  // screen is a new visit's, and hears nothing of it.
  if (visit !== openVisit) return true;
  if (uncheckedPhoneOwners().length === 0) return false;
  phoneCheckOffered = true;
  lastCheckedName = null;
  showPhoneCheckError('');
  renderOwnerList();
  return true;
}

function toggleOwner(index) {
  if (selectedOwners.includes(index)) {
    selectedOwners = selectedOwners.filter((owner) => owner !== index);
  } else if (selectedOwners.length < ownersNeeded) {
    selectedOwners = [...selectedOwners, index];
  }
  renderOwnerList();
}

function updateSubmitState() {
  // Off while a creation runs: an owner or preset change can't offer a
  // second one (#1599).
  if (submitBtn) submitBtn.disabled = selectedOwners.length !== ownersNeeded || phoneChecking || creating;
}

// A creation pressed and not yet answered, on this visit.
let creating = false;

async function handleCreate() {
  if (selectedOwners.length !== ownersNeeded || phoneChecking || creating) return;
  // This visit, and no selection since: what may select the account added.
  const visit = openVisit;
  const since = selectionMark();

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Creating…';
  }
  hideInlineError(errorEl);
  creating = true;

  try {
    const result = await window.wallet.createSafe(
      nameInput?.value?.trim() || '',
      selectedOwners,
      threshold
    );
    if (!result.success) {
      if (result.code === 'REMOTE_ACCOUNT_UNCHECKED' && (await offerPhoneCheck(visit))) return;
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
    console.error('[CreateSafe] Failed to create account:', err);
    if (visit === openVisit) showInlineError(errorEl, err.message || 'Failed to create the account');
  } finally {
    if (visit === openVisit) creating = false;
    if (submitBtn && visit === openVisit) {
      submitBtn.textContent = 'Create Account';
      updateSubmitState();
    }
  }
}

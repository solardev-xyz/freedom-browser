/**
 * Standalone Vault Unlock Screen
 *
 * A minimal unlock prompt shown when an auto-approved action needs the
 * vault unlocked but the user has already granted the underlying permission.
 * Unlike the full approval screens, this shows only the unlock UI — no
 * identity mode choice, no action details, no auto-approve checkbox.
 *
 * Returns a promise that resolves on successful unlock or rejects on cancel.
 *
 * A page's request that finds the vault locked is main's prompt
 * (`vault.unlock`, freedom-core design 0011), which the approvals panel
 * shows and main unlocks from; this screen serves the chrome's own steps.
 */

import { walletState, registerScreenHider, hideAllSubscreens, takeSidebar } from './wallet-state.js';
import { isSignatureInFlight, signatureInFlightError } from './signature-flight.js';
import { open as openSidebarPanel } from '../sidebar.js';

let screen;
let siteLabel;
let backBtn;
let cancelBtn;
let touchIdBtn;
let passwordLink;
let passwordSection;
let passwordInput;
let passwordSubmit;
let errorEl;

let pending = null; // { resolve, reject }

export function initVaultUnlock() {
  screen = document.getElementById('sidebar-vault-unlock');
  siteLabel = document.getElementById('vault-unlock-site');
  backBtn = document.getElementById('vault-unlock-back');
  cancelBtn = document.getElementById('vault-unlock-cancel');
  touchIdBtn = document.getElementById('vault-unlock-touchid-btn');
  passwordLink = document.getElementById('vault-unlock-password-link');
  passwordSection = document.getElementById('vault-unlock-password-section');
  passwordInput = document.getElementById('vault-unlock-password-input');
  passwordSubmit = document.getElementById('vault-unlock-password-submit');
  errorEl = document.getElementById('vault-unlock-error');

  registerScreenHider(() => {
    const wasVisible = screen && !screen.classList.contains('hidden');
    screen?.classList.add('hidden');
    if (wasVisible && pending) {
      pending.reject({ code: 4001, message: 'User dismissed unlock prompt' });
      pending = null;
    }
  });

  const dismiss = () => {
    if (pending) {
      pending.reject({ code: 4001, message: 'User cancelled unlock' });
      pending = null;
    }
    close();
  };

  backBtn?.addEventListener('click', dismiss);
  cancelBtn?.addEventListener('click', dismiss);
  touchIdBtn?.addEventListener('click', handleTouchIdUnlock);
  passwordSubmit?.addEventListener('click', handlePasswordUnlock);
  passwordInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handlePasswordUnlock();
  });
  passwordLink?.addEventListener('click', () => {
    passwordSection?.classList.remove('hidden');
    passwordLink?.classList.add('hidden');
    passwordInput?.focus();
  });
}

/**
 * Show the vault unlock screen.
 * @param {string} permissionKey - Origin requesting the unlock (shown to user)
 * @returns {Promise<void>} Resolves when vault is unlocked, rejects on cancel
 */
export function showVaultUnlock(permissionKey) {
  return new Promise((resolve, reject) => {
    // A live device confirmation owns the sidebar — an auto-approved
    // action's unlock prompt must not paint over it (see
    // signature-flight.js). The caller retries once the device is done.
    if (isSignatureInFlight()) {
      reject(signatureInFlightError());
      return;
    }

    // The request before is answered first, and the screens hidden before
    // this one is installed: this screen's own hider (run by
    // hideAllSubscreens) never rejects the new request (#1599).
    const previous = pending;
    pending = null;
    previous?.reject({ code: 4001, message: 'Superseded by new unlock request' });
    hideAllSubscreens();
    pending = { resolve, reject };

    if (siteLabel) siteLabel.textContent = permissionKey || 'Unknown';

    hideError();
    if (passwordInput) passwordInput.value = '';

    takeSidebar();
    screen?.classList.remove('hidden');

    openSidebarPanel();

    checkUnlockMethods(pending);
  });
}

// Every answer (the methods read, an unlock, its failure) is for the
// request it was asked for: a replacement is never completed, or shown an
// error, by an earlier one's answer (#1599).
async function checkUnlockMethods(request = pending) {
  try {
    const canUseTouchId = await window.quickUnlock.canUseTouchId();
    const touchIdEnabled = await window.quickUnlock.isEnabled();
    const hasTouchId = canUseTouchId && touchIdEnabled;

    const vaultMeta = await window.identity.getVaultMeta();
    const userKnowsPassword = vaultMeta?.userKnowsPassword ?? true;
    if (pending !== request) return;

    touchIdBtn?.classList.toggle('hidden', !hasTouchId);

    if (hasTouchId && userKnowsPassword) {
      passwordLink?.classList.remove('hidden');
      passwordSection?.classList.add('hidden');
    } else if (userKnowsPassword) {
      passwordLink?.classList.add('hidden');
      passwordSection?.classList.remove('hidden');
    } else {
      // No Touch ID and user doesn't know password — show password field
      // as a fallback (they may remember or reset)
      passwordLink?.classList.add('hidden');
      passwordSection?.classList.remove('hidden');
    }
  } catch (err) {
    console.error('[VaultUnlock] Failed to check unlock methods:', err);
    if (pending !== request) return;
    touchIdBtn?.classList.add('hidden');
    passwordLink?.classList.add('hidden');
    passwordSection?.classList.remove('hidden');
  }
}

async function handleTouchIdUnlock() {
  const request = pending;
  if (!request) return;
  try {
    const result = await window.quickUnlock.unlock();
    if (!result.success) {
      throw new Error(result.error || 'Touch ID failed');
    }

    onUnlockSuccess(request);
  } catch (err) {
    console.error('[VaultUnlock] Touch ID unlock failed:', err);
    if (pending === request && err.message !== 'Touch ID cancelled') {
      showError(err.message || 'Touch ID failed');
    }
  }
}

async function handlePasswordUnlock() {
  const password = passwordInput?.value;
  if (!password) return;
  const request = pending;
  if (!request) return;

  try {
    const result = await window.identity.unlock(password);
    if (!result.success) {
      throw new Error(result.error || 'Incorrect password');
    }

    onUnlockSuccess(request);
  } catch (err) {
    console.error('[VaultUnlock] Password unlock failed:', err);
    if (pending === request) showError(err.message || 'Failed to unlock');
  }
}

function onUnlockSuccess(request) {
  if (!pending || pending !== request) return;
  const { resolve } = pending;
  pending = null;
  close();
  resolve();
}

function close() {
  screen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  if (passwordInput) passwordInput.value = '';
  hideError();
}

function showError(msg) {
  if (errorEl) {
    errorEl.textContent = msg;
    errorEl.classList.remove('hidden');
  }
}

function hideError() {
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }
}

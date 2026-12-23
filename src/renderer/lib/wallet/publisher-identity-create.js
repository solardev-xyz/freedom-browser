/**
 * Shared publisher identity creation screen.
 */

import { registerScreenHider, takeSidebar } from './wallet-state.js';

let screen;
let backBtn;
let cancelBtn;
let saveBtn;
let originEl;
let labelInput;
let errorEl;

let pending = null;

export function initPublisherIdentityCreate() {
  screen = document.getElementById('sidebar-publisher-identity-create');
  backBtn = document.getElementById('publisher-identity-create-back');
  cancelBtn = document.getElementById('publisher-identity-create-cancel');
  saveBtn = document.getElementById('publisher-identity-create-save');
  originEl = document.getElementById('publisher-identity-create-origin');
  labelInput = document.getElementById('publisher-identity-create-label');
  errorEl = document.getElementById('publisher-identity-create-error');

  registerScreenHider(() => closePublisherIdentityCreate({ reject: true }));

  backBtn?.addEventListener('click', handleCancel);
  cancelBtn?.addEventListener('click', handleCancel);
  saveBtn?.addEventListener('click', handleSave);
  labelInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') handleSave();
  });
}

export function showPublisherIdentityCreate(origin) {
  return new Promise((resolve, reject) => {
    if (pending) {
      pending.reject({ code: 4001, message: 'Superseded by new identity creation request' });
    }

    pending = { origin, resolve, reject };
    if (originEl) originEl.textContent = origin;
    if (labelInput) labelInput.value = '';
    // This request's own Save: never one an earlier request's press left
    // disabled (#1599).
    if (saveBtn) saveBtn.disabled = false;
    hideError();

    // Refused while a signature owns the sidebar: the request ends there.
    if (!takeSidebar()) {
      pending = null;
      reject({ code: 4001, message: 'Another signature is waiting for confirmation' });
      return;
    }
    screen?.classList.remove('hidden');
    setTimeout(() => labelInput?.focus(), 0);
  });
}

export function closePublisherIdentityCreate(options = {}) {
  const { reject = false } = options;
  const wasVisible = screen && !screen.classList.contains('hidden');
  screen?.classList.add('hidden');
  if (labelInput) labelInput.value = '';
  hideError();

  if (reject && wasVisible && pending) {
    pending.reject({ code: 4001, message: 'User dismissed publisher identity creation' });
    pending = null;
  }
}

async function handleSave() {
  // One save per request: Enter and the button together create one identity.
  if (!pending || pending.saving) return;

  const label = labelInput?.value?.trim() || '';
  if (!label) {
    showError('Enter a label for this identity.');
    return;
  }

  // This request, taken at the press: a later one (Cancel, then another
  // creation) is never closed or answered with this one's result (#1599).
  const request = pending;
  request.saving = true;
  if (saveBtn) saveBtn.disabled = true;
  try {
    const state = await window.swarmFeedStore.createAppScopedIdentity(request.origin, {
      label,
      activate: true,
    });
    // Activated on its site: that site's feed auto-approve goes off with it,
    // here, whatever screen is up by now (cancelled, superseded, or another
    // site's), so it never depends on a parent getting its screen back
    // (#1599).
    const feedAutoApproveOff = await turnOffFeedAutoApprove(request.origin);
    // That request was answered already (cancelled, or superseded): the
    // identity is created all the same, and the newer screen stays.
    if (pending !== request) return;
    pending = null;
    closePublisherIdentityCreate();
    // The identity, and whether the site's feed auto-approve is known to be
    // off now: its caller says only what is so (#1599).
    request.resolve(state && typeof state === 'object' ? { ...state, feedAutoApproveOff } : state);
  } catch (err) {
    if (pending === request) showError(err.message || 'Failed to create publisher identity.');
  } finally {
    request.saving = false;
    // Freed for this request (still up, or done); a newer one set its own.
    if (saveBtn && (pending === request || pending === null)) saveBtn.disabled = false;
  }
}

// Turn the site's feed auto-approve off, then read it back: true only when
// the rule is known to be off (#1599). A revoke that failed with the rule
// still on, or a read that can't tell, is false.
async function turnOffFeedAutoApprove(origin) {
  try {
    await window.swarmPermissions?.setAutoApprove?.(origin, 'feeds', false);
  } catch (err) {
    console.error('[PublisherIdentityCreate] Turning feed auto-approve off failed:', err);
  }
  try {
    const permission = await window.swarmPermissions?.getPermission?.(origin);
    return permission?.autoApprove?.feeds !== true;
  } catch (err) {
    console.error('[PublisherIdentityCreate] Reading the feed rule back failed:', err);
    return false;
  }
}

function handleCancel() {
  if (!pending) return;
  const { resolve } = pending;
  pending = null;
  closePublisherIdentityCreate();
  resolve(null);
}

function showError(message) {
  if (!errorEl) return;
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
}

function hideError() {
  if (!errorEl) return;
  errorEl.textContent = '';
  errorEl.classList.add('hidden');
}

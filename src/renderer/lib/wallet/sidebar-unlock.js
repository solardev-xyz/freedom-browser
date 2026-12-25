/**
 * The sidebar's unlock for a locked vault whose addresses aren't stored yet
 * (identity-gate.js 'unlock'): the password or Touch ID, as the user picks.
 * Each attempt is its own: closing the sidebar ends it (its password and
 * error go), Enter or a second click while one is on its way starts no
 * other, and a late answer from an ended attempt does nothing (#1571).
 */

export function createSidebarUnlock({ passwordEl, passwordBtn, touchIdBtn, errorEl, onUnlocked }) {
  let attempt = 0;
  let busy = false;

  const setBusy = (value) => {
    busy = value;
    if (passwordBtn) passwordBtn.disabled = value;
    if (touchIdBtn) touchIdBtn.disabled = value;
  };
  const showError = (text) => {
    if (errorEl) errorEl.textContent = text;
    errorEl?.classList.remove('hidden');
  };

  function end() {
    attempt += 1;
    setBusy(false);
    if (passwordEl) passwordEl.value = '';
    errorEl?.classList.add('hidden');
  }

  async function offerTouchId() {
    const run = attempt;
    touchIdBtn?.classList.add('hidden');
    let quick;
    try {
      quick = Boolean((await window.quickUnlock?.canUseTouchId()) && (await window.quickUnlock?.isEnabled()));
    } catch {
      quick = false;
    }
    if (run !== attempt) return;
    touchIdBtn?.classList.toggle('hidden', !quick);
  }

  async function unlock(method) {
    if (busy) return;
    errorEl?.classList.add('hidden');
    const password = passwordEl?.value || '';
    if (method === 'password' && !password) {
      showError('Enter your wallet password.');
      return;
    }
    const run = ++attempt;
    setBusy(true);
    let result;
    try {
      result = method === 'touchid' ? await window.quickUnlock.unlock() : await window.identity.unlock(password);
    } catch (err) {
      result = { success: false, error: err?.message };
    }
    if (run !== attempt) return;
    setBusy(false);
    if (!result?.success) {
      if (method === 'touchid' && result?.error === 'Touch ID cancelled') return;
      showError(result?.error || "Couldn't unlock the wallet.");
      return;
    }
    if (passwordEl) passwordEl.value = '';
    await onUnlocked?.();
  }

  passwordBtn?.addEventListener('click', () => void unlock('password'));
  touchIdBtn?.addEventListener('click', () => void unlock('touchid'));
  passwordEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void unlock('password');
  });

  return { end, offerTouchId, unlock };
}

// Wallet screens on a computer without Touch ID (#1585). Touch ID is a Mac
// feature, so on Windows and Linux:
//
//   - Settings' Security list leaves the "Touch ID" row out instead of saying
//     "Not available" (a Mac without the sensor still lists it);
//   - an unlock screen whose Touch ID button is hidden shows its password
//     field alone, without an "or enter password" divider that has nothing
//     above it to be the alternative to.
//
// Driven through the real sidebar: the Settings tab and its Export Recovery
// Phrase button, with the vault IPC answered for this app instance.

const { test, expect } = require('./fixtures');

async function openWalletSettings(window) {
  await window.evaluate(async () => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    const sidebar = await import('./lib/sidebar.js');
    sidebar.open();
    // The harness profile has no vault, so the setup CTA is up; a user with a
    // wallet sees the identity view and its tabs instead.
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
    walletState.viewMode = 'identity';
    walletState.identityView = document.getElementById('sidebar-identity');
    walletState.identityView?.classList.remove('hidden');
    document.querySelector('.sidebar-tabs')?.classList.remove('hidden');
  });
  await window.click('.sidebar-tab[data-tab="settings"]');
  await expect(window.locator('#tab-settings')).toBeVisible();
}

test('the Security list has no Touch ID row where the platform has none', async ({ window }) => {
  await openWalletSettings(window);
  const row = window.locator('#sidebar-touchid-status');
  await expect(window.locator('#sidebar-password-value')).toBeVisible();

  if (process.platform === 'darwin') {
    await expect(row).toBeVisible();
    return;
  }
  await expect(row).toBeHidden();

  // The rule is the platform, not the sensor: the same markup on a Mac
  // shows the row, which then says whether Touch ID can be used.
  await window.evaluate(() => {
    document.documentElement.dataset.platform = 'darwin';
  });
  await expect(row).toBeVisible();
});

test('the recovery phrase unlock has no "or enter password" without a Touch ID button', async ({
  electronApp,
  window,
}) => {
  await electronApp.evaluate(({ ipcMain }) => {
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace('identity:get-vault-meta', () => ({ userKnowsPassword: true }));
    replace('quick-unlock:can-use-touch-id', () => false);
    replace('quick-unlock:is-enabled', () => false);
  });
  await openWalletSettings(window);
  await window.click('#sidebar-export-mnemonic-btn');

  await expect(window.locator('#export-unlock-required')).toBeVisible();
  await expect(window.locator('#export-password-input')).toBeVisible();
  await expect(window.locator('#export-touchid-btn')).toBeHidden();
  await expect(window.locator('#export-password-section .section-divider')).toBeHidden();
  await window.screenshot({ path: 'test-results/export-unlock-no-touch-id.png' });

  // With the button there (a Mac with Touch ID on), the divider is back.
  await window.evaluate(() =>
    document.getElementById('export-touchid-btn').classList.remove('hidden')
  );
  await expect(window.locator('#export-password-section .section-divider')).toBeVisible();
});

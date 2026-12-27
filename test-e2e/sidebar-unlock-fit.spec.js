// Vault unlock rows fit the wallet sidebar (#1584).
//
// A password field beside an Unlock button sat at its automatic minimum
// width (a text input's default 20-character size, about 207px with the
// sidebar padding), so on the 320px sidebar the Publisher Signing prompt
// pushed Unlock off the right edge behind a horizontal scrollbar. Layout
// only shows up in a real Chromium, so this measures the live DOM: first
// the prompt from the issue reached through its real entry point with a
// locked vault, then every other sidebar screen that has the same row.

const { test, expect } = require('./fixtures');

async function lockVault(electronApp) {
  await electronApp.evaluate(({ ipcMain }) => {
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace('identity:get-status', () => ({ isUnlocked: false, hasVault: true }));
    replace('identity:get-vault-meta', () => ({ userKnowsPassword: true }));
  });
}

test('the Publisher Signing prompt keeps Unlock inside the sidebar when the vault is locked', async ({
  electronApp,
  window,
}) => {
  await lockVault(electronApp);
  await window.evaluate(async () => {
    const sc = await import('./lib/wallet/swarm-connect.js');
    sc.showSwarmFeedApproval(
      'bzz://myapp.eth',
      {},
      () => {},
      () => {},
      {
        method: 'swarm_getSigningIdentity',
        autoApproveType: 'signing',
      }
    );
  });
  await expect(window.locator('#swarm-feed-title')).toHaveText('Publisher Signing');
  await expect(window.locator('#swarm-feed-password-submit')).toBeVisible();
  // The sidebar opens with a width transition; measure once it has settled.
  await expect
    .poll(() =>
      window.evaluate(() =>
        Math.round(document.querySelector('.sidebar').getBoundingClientRect().width)
      )
    )
    .toBe(320);

  const layout = await window.evaluate(() => {
    const content = document.querySelector('#sidebar-swarm-feed-approve .subscreen-content');
    const box = document.querySelector('#swarm-feed-unlock').getBoundingClientRect();
    const button = document.querySelector('#swarm-feed-password-submit').getBoundingClientRect();
    return {
      overflow: content.scrollWidth - content.clientWidth,
      contentRight: content.getBoundingClientRect().left + content.clientWidth,
      boxRight: box.right,
      buttonLeft: button.left,
      buttonRight: button.right,
    };
  });

  expect(layout.overflow, 'horizontal scroll in the prompt').toBe(0);
  expect(layout.buttonRight).toBeLessThanOrEqual(layout.boxRight);
  expect(layout.buttonRight).toBeLessThanOrEqual(layout.contentRight);
  expect(layout.buttonRight - layout.buttonLeft).toBeGreaterThan(40);
});

test('every sidebar password row fits the 320px sidebar, even beside a scrollbar', async ({
  window,
}) => {
  const rows = await window.evaluate(() => {
    const sidebar = document.querySelector('.sidebar');
    sidebar.classList.remove('collapsed');
    sidebar.style.transition = 'none';
    const screens = [...document.querySelectorAll('.sidebar-subscreen, .sidebar-view')];
    const out = [];
    for (const input of document.querySelectorAll('.sidebar input.password-input')) {
      // Show only this input's screen, and every hidden wrapper around it.
      const shownBefore = screens.filter((s) => !s.classList.contains('hidden'));
      screens.forEach((s) => s.classList.add('hidden'));
      const revealed = [];
      for (let el = input; el && el !== sidebar; el = el.parentElement) {
        if (el.classList.contains('hidden')) {
          el.classList.remove('hidden');
          revealed.push(el);
        }
      }
      const content = input.closest('.subscreen-content');
      // A long prompt (Publisher Signing in #1584) gets a vertical
      // scrollbar, which takes its width out of the row: model that case.
      const previousOverflowY = content.style.overflowY;
      content.style.overflowY = 'scroll';
      const row = input.parentElement;
      const button = row.querySelector('button');
      const contentRight = content.getBoundingClientRect().left + content.clientWidth;
      out.push({
        id: input.id,
        overflow: content.scrollWidth - content.clientWidth,
        rowRight: row.getBoundingClientRect().right,
        buttonRight: button.getBoundingClientRect().right,
        contentRight,
      });
      content.style.overflowY = previousOverflowY;
      revealed.forEach((el) => el.classList.add('hidden'));
      screens.forEach((s) => s.classList.toggle('hidden', !shownBefore.includes(s)));
    }
    return out;
  });

  // The rows the issue's unlock box shares its markup and styles with.
  for (const id of [
    'swarm-feed-password-input',
    'dapp-tx-password-input',
    'dapp-sign-password-input',
    'siwe-signin-password-input',
    'x402-approval-password-input',
    'vault-unlock-password-input',
    'send-password-input',
  ]) {
    expect(rows.map((r) => r.id)).toContain(id);
  }
  for (const row of rows) {
    expect(row.overflow, `${row.id}: horizontal scroll`).toBe(0);
    expect(row.buttonRight, `${row.id}: button past the content edge`).toBeLessThanOrEqual(
      row.contentRight
    );
    expect(row.buttonRight, `${row.id}: button past its row`).toBeLessThanOrEqual(row.rowRight);
  }
});

// Vault unlock rows fit the wallet sidebar (#1584).
//
// A password field beside an Unlock button sat at its automatic minimum
// width (a text input's default 20-character size, about 207px with the
// sidebar padding), so on the 320px sidebar the Publisher Signing prompt
// pushed Unlock off the right edge behind a horizontal scrollbar. Layout
// only shows up in a real Chromium, so this measures the live DOM of every
// sidebar screen that has the row. On this branch the issue's prompt,
// Publisher Signing, is the approvals panel's, as are a page's transaction
// and message prompts, so their rows aren't the sidebar's.

const { test, expect } = require('./fixtures');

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

  // The sidebar's rows with the markup and styles of the issue's unlock box.
  for (const id of [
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

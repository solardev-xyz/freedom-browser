// A Ledger's hash-only warning in real Electron (freedom-core design 0016,
// "Typed data on the device (Q23)"; the LDG-3 plan's points 12 and 19;
// LDG-3's PR 11). Main's relay holds a device
// that can show only two hashes until this warning is on screen: in the
// approvals document's waiting state for the approval that waits on the
// device, and, for a request no approval waits on (a standing rule's, an
// x402 payment's), as the chrome's notice over the tab.
//
// Main presents it as the relay does (wallet/ledger/hash-only-warning.js
// `present`, with the two hashes, the parent's signal and main's own
// cancel), and the real chrome renders it: the hashes as the Ethereum app
// shows them, reported on screen after two animation frames in a visible
// window, so main's wait resolves true. A hidden window's notice is never
// reported. Its Cancel (point 19) is main's own cancel, and the notice goes
// as the operation ends. The document's warning, the same way, in a Ledger
// approval's waiting state (approvals-document.js `presentHashOnly`). The
// relay and the device side are the unit suites' (hash-only-warning.test.js,
// ledger-relay.test.js).

const { test, expect, approvalsPage, approvalsTrace, chromeWindowId, decideInPanel, openTab, inGuest } = require('./approvals-fixtures');

const DOMAIN = '0x' + '1a'.repeat(31) + 'ef';
const STRUCT = '0x' + '2b'.repeat(31) + 'cd';
const SITE = 'https://dapp.example';

/**
 * Main puts the notice up in the chrome's window, as the relay's hook
 * would. The window is brought in front first, as it is when the user acts
 * in it (main puts the warning up and counts it only in a focused window),
 * unless `focus` is false or the window is hidden.
 */
function present(app, { focus = true } = {}) {
  return app.evaluate(
    ({ BrowserWindow }, { domainSeparator, structHash, site, focus }) => {
      const { getHashOnlyWarnings } = process.mainModule.require('./src/main/wallet/ledger/hash-only-warning');
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/index.html'));
      if (focus && win.isVisible()) win.focus();
      const life = new AbortController();
      const state = { shown: null, cancelled: false, end: () => life.abort() };
      globalThis.__hashOnly = state;
      getHashOnlyWarnings()
        .present(
          { windowId: win.id, site },
          {
            domainSeparator,
            structHash,
            signal: life.signal,
            cancel: () => {
              state.cancelled = true;
              life.abort();
            },
          }
        )
        .then((shown) => {
          state.shown = shown;
        });
      return win.id;
    },
    { domainSeparator: DOMAIN, structHash: STRUCT, site: SITE, focus }
  );
}

const outcome = (app) =>
  app.evaluate(() => ({ shown: globalThis.__hashOnly.shown, cancelled: globalThis.__hashOnly.cancelled }));

test('the notice over a tab: its hashes as the device shows them, reported once on screen; its Cancel', async ({
  electronApp,
  window,
}) => {
  const notice = window.locator('[data-test="ledger-hash-only-notice"]');
  await expect(notice).toBeHidden();
  await present(electronApp);

  await expect(notice).toBeVisible();
  await expect(notice).toContainText("This Ledger can't show the request's details");
  await expect(notice).toContainText('approve on the Ledger only if you trust this request');
  await expect(notice).toContainText(`From ${SITE}`);
  await expect(window.locator('[data-test="ledger-hash-only-domain"]')).toHaveText('0x' + '1A'.repeat(31) + 'EF');
  await expect(window.locator('[data-test="ledger-hash-only-message"]')).toHaveText('0x' + '2B'.repeat(31) + 'CD');
  // On screen: main's wait resolves true, and the relay could answer hash_only.
  await expect.poll(() => outcome(electronApp).then((o) => o.shown)).toBe(true);

  // Point 19: Cancel is main's own cancel; the notice goes as the operation ends.
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
  await expect(notice).toBeHidden();
});

test("a hidden window's notice is never reported: main's wait ends false", async ({ electronApp, window }) => {
  await window.locator('#address-input').waitFor();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/index.html'));
    win.hide();
  });
  try {
    await present(electronApp);
    await window.waitForTimeout(1500);
    expect((await outcome(electronApp)).shown).toBeNull();
    // Main gives up on the report (the relay's 10 s, shortened here).
    await electronApp.evaluate(() => globalThis.__hashOnly.end());
    await expect.poll(() => outcome(electronApp).then((o) => o.shown)).toBe(false);
  } finally {
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/renderer/index.html'));
      win.show();
    });
  }
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeHidden();
});

// Where the chrome's notice is when it reports itself shown: measured in
// the chrome's document as soon as main hears `ledger:hash-only-notice-shown`
// (a later task there, as MEASURE below), before the test scrolls or
// clicks anything.
const MEASURE_CHROME = `(() => {
  const box = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height }; };
  const byId = (id) => document.getElementById(id);
  const parts = ['ledger-hash-only-caution', 'ledger-hash-only-domain', 'ledger-hash-only-message'].map(byId);
  const sidebar = byId('sidebar');
  // What the window hits at each one's centre is that one's own.
  const hits = (el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)); };
  const footer = document.querySelector('#download-shelf .download-shelf-footer');
  return {
    hits: [...parts, byId('ledger-hash-only-cancel')].map(hits),
    footer: footer && footer.getClientRects().length ? box(footer) : null,
    width: window.innerWidth,
    height: window.innerHeight,
    sidebarOpen: !sidebar.classList.contains('collapsed'),
    sidebar: box(sidebar),
    notice: box(byId('ledger-hash-only-notice')),
    content: box(byId('ledger-hash-only-content')),
    scrollTop: byId('ledger-hash-only-content').scrollTop,
    parts: parts.map(box),
    texts: parts.map((el) => el.textContent),
    cancel: box(byId('ledger-hash-only-cancel')),
  };
})()`;

/** The chrome's window at its smallest, the wallet sidebar fully open in it. */
async function smallestWithSidebar(electronApp, window) {
  await window.locator('#wallet-toggle-btn').click();
  await expect(window.locator('#sidebar')).not.toHaveClass(/collapsed/);
  await expect.poll(() => window.locator('#sidebar').evaluate((el) => el.offsetWidth)).toBe(320);
  const windowId = await chromeWindowId(electronApp);
  const minimum = await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).getMinimumSize(), windowId);
  expect(minimum).toEqual([480, 360]);
  await electronApp.evaluate(({ BrowserWindow }, args) => BrowserWindow.fromId(args.id).setSize(args.w, args.h), {
    id: windowId,
    w: minimum[0],
    h: minimum[1],
  });
  await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(480);
  await expect.poll(() => window.evaluate(() => window.innerHeight)).toBeLessThanOrEqual(360);
  await expect.poll(() => window.locator('#sidebar').evaluate((el) => el.offsetWidth)).toBe(320);
}

async function recordChromeAtReport(electronApp) {
  await electronApp.evaluate(({ ipcMain }, script) => {
    globalThis.__chromeAtReport = null;
    ipcMain.prependListener('ledger:hash-only-notice-shown', (event) => {
      event.sender.executeJavaScript(script).then((at) => {
        globalThis.__chromeAtReport = at;
      });
    });
  }, MEASURE_CHROME);
}

const DEVICE_HASHES = ['0x' + '1A'.repeat(31) + 'EF', '0x' + '2B'.repeat(31) + 'CD'];

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The report as main heard it: the window, the sidebar and what the notice shows, all in view and on top. */
function expectChromePlaced(at) {
  expect(at).not.toBeNull();
  // The smallest window, its sidebar open: the notice stands over it too.
  expect(at.width).toBe(480);
  expect(at.height).toBeLessThanOrEqual(360);
  expect(at.sidebarOpen).toBe(true);
  expect(at.sidebar.right - at.sidebar.left).toBeGreaterThanOrEqual(320);
  expect(at.notice.right).toBeGreaterThan(at.sidebar.left);
  // The caution and both complete values, whole in the window and in the
  // notice's scrolling part, which is still at its top.
  expect(at.texts).toEqual([CAUTION, ...DEVICE_HASHES]);
  expect(at.scrollTop).toBe(0);
  for (const part of at.parts) {
    expect(part.height).toBeGreaterThan(0);
    expect(part.top).toBeGreaterThanOrEqual(Math.max(0, at.content.top) - 0.5);
    expect(part.bottom).toBeLessThanOrEqual(Math.min(at.height, at.content.bottom) + 0.5);
    expect(part.left).toBeGreaterThanOrEqual(-0.5);
    expect(part.right).toBeLessThanOrEqual(at.width + 0.5);
  }
  // Cancel, below them, in the window too.
  expect(at.cancel.height).toBeGreaterThan(0);
  expect(at.cancel.bottom).toBeLessThanOrEqual(at.height + 0.5);
  expect(at.cancel.right).toBeLessThanOrEqual(at.width + 0.5);
  // Nothing over any of them: at each centre the window hits the notice's own.
  expect(at.hits).toEqual([true, true, true, true]);
}

test("at the smallest window with the wallet sidebar open: no report while the bookmark dialog is over the notice; once it closes, reported within the relay's 10 s, all in view and on top; its Cancel", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(90_000);
  const site = `bzz://${'f'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await openTab(electronApp, window, `${site}/`);
  await smallestWithSidebar(electronApp, window);
  // The real Add Bookmark dialog, open before the warning: modal, in the
  // top layer, everything else inert.
  await window.locator('[data-test="add-bookmark-btn"]').click();
  await window.waitForSelector('#add-bookmark-modal[open]');
  await recordChromeAtReport(electronApp);
  const started = Date.now();
  await present(electronApp);
  const notice = window.locator('[data-test="ledger-hash-only-notice"]');
  await expect(notice).toBeVisible();
  // The dialog covers the hashes: what the window hits there isn't the notice's.
  const covered = await window.evaluate(() => {
    const dialog = document.getElementById('add-bookmark-modal').getBoundingClientRect();
    const value = document.getElementById('ledger-hash-only-message').getBoundingClientRect();
    const hit = document.elementFromPoint((value.left + value.right) / 2, (value.top + value.bottom) / 2);
    const overlap = dialog.left < value.right && value.left < dialog.right && dialog.top < value.bottom && value.top < dialog.bottom;
    return { overlap, onNotice: document.getElementById('ledger-hash-only-notice').contains(hit) };
  });
  expect(covered).toEqual({ overlap: true, onNotice: false });
  await window.waitForTimeout(1500);
  expect((await outcome(electronApp)).shown).toBeNull();
  expect(await electronApp.evaluate(() => globalThis.__chromeAtReport)).toBeNull();
  // The dialog closes: the notice is reported, within the relay's budget
  // counted from the warning, with no scroll or click from the user.
  await window.keyboard.press('Escape');
  await expect(window.locator('#add-bookmark-modal')).not.toHaveAttribute('open', '');
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
  expectChromePlaced(await electronApp.evaluate(() => globalThis.__chromeAtReport));
  await window.screenshot({ path: test.info().outputPath('hash-only-notice-smallest-with-sidebar.png') });
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
  await expect(notice).toBeHidden();
});

test("with a live download card at the smallest window: the shelf's footer lies over Cancel's box, yet at the report Cancel's centre hits the notice's button", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  await smallestWithSidebar(electronApp, window);
  // A download in progress, through the real shelf, as main's
  // `downloads:updated` would (downloads.spec.js).
  await window.evaluate(async (payload) => {
    const mod = await import('./lib/downloads-ui.js');
    mod.handleDownloadUpdate(payload);
  }, { id: 4343, filename: 'big.iso', state: 'progressing', received_bytes: 1_000, total_bytes: 100_000 });
  await expect(window.locator('#download-shelf .download-card')).toHaveCount(1);
  await expect(window.locator('#download-shelf .download-shelf-footer')).toBeVisible();
  await recordChromeAtReport(electronApp);
  const started = Date.now();
  await present(electronApp);
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 }).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
  const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
  // The footer's box does lie over Cancel's: the notice is the one on top.
  expect(at.footer).not.toBeNull();
  expect(overlaps(at.footer, at.cancel)).toBe(true);
  expectChromePlaced(at);
  await window.screenshot({ path: test.info().outputPath('hash-only-notice-over-download-shelf.png') });
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
});

test("its window without the focus (any native window over it, Freedom's own or another application's, takes it): nothing put up or counted; the focus back, one fresh report within the relay's 10 s, and Cancel works", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  const windowId = await chromeWindowId(electronApp);
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).blur(), windowId);
  await expect.poll(() => electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), windowId)).toBe(false);
  // Visible all along: only the focus is gone.
  expect(await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isVisible(), windowId)).toBe(true);
  await recordChromeAtReport(electronApp);
  await countReports(electronApp);
  const started = Date.now();
  await present(electronApp, { focus: false });
  const notice = window.locator('[data-test="ledger-hash-only-notice"]');
  await window.waitForTimeout(1500);
  await expect(notice).toBeHidden();
  expect((await outcome(electronApp)).shown).toBeNull();
  expect(await electronApp.evaluate(() => globalThis.__reports)).toEqual([]);
  // Focused again: the notice goes up, and its one report counts.
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).focus(), windowId);
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(await electronApp.evaluate(() => globalThis.__reports)).toHaveLength(1);
  // The measurement taken as main heard the report lands a task later.
  await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
  const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
  expect(at.texts).toEqual([CAUTION, ...DEVICE_HASHES]);
  expect(at.hits).toEqual([true, true, true, true]);
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
  await expect(notice).toBeHidden();
});

test("visible but not taking input (as a platform modal may leave it, focused or not), no tracked dialog: nothing put up; enabled again, with no focus forced, one report within the relay's 10 s", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  const windowId = await chromeWindowId(electronApp);
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).focus(), windowId);
  await expect.poll(() => electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), windowId)).toBe(true);
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setEnabled(false), windowId);
  const state = () =>
    electronApp.evaluate(({ BrowserWindow }, id) => {
      const win = BrowserWindow.fromId(id);
      return {
        focused: win.isFocused(),
        visible: win.isVisible(),
        enabled: win.isEnabled(),
        covered: process.mainModule.require('./src/main/windows/native-dialogs').covered(id),
      };
    }, windowId);
  try {
    // Whether it keeps the focus is the platform's: macOS takes it away (the
    // focus rule alone holds it there); Linux and Windows may leave it, and
    // then only the input rule does. Either way: nothing until it's enabled.
    const disabled = await state();
    expect({ ...disabled, focused: undefined }).toEqual({ focused: undefined, visible: true, enabled: false, covered: false });
    test.info().annotations.push({ type: 'focused while disabled', description: String(disabled.focused) });
    await recordChromeAtReport(electronApp);
    await countReports(electronApp);
    const started = Date.now();
    await present(electronApp, { focus: false });
    await window.waitForTimeout(1500);
    await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeHidden();
    expect((await outcome(electronApp)).shown).toBeNull();
    expect(await electronApp.evaluate(() => globalThis.__reports)).toEqual([]);
    // Enabled again, nothing forcing the focus: a focus event, or main's look, finds it.
    await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setEnabled(true), windowId);
    await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
    expect(await electronApp.evaluate(() => globalThis.__reports)).toHaveLength(1);
    await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
    expect((await electronApp.evaluate(() => globalThis.__chromeAtReport)).hits).toEqual([true, true, true, true]);
  } finally {
    await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setEnabled(true), windowId);
  }
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
});

test("the focus lost while it is up, before it reports: that report is turned down; the focus back, the notice goes up again and only its fresh report counts", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(90_000);
  const site = `bzz://${'a'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await openTab(electronApp, window, `${site}/`);
  const windowId = await chromeWindowId(electronApp);
  // The bookmark dialog first, so the notice, once up, can't report yet.
  await window.locator('[data-test="add-bookmark-btn"]').click();
  await window.waitForSelector('#add-bookmark-modal[open]');
  await countReports(electronApp);
  const started = Date.now();
  await present(electronApp);
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeVisible();
  // The focus goes, and the bookmark dialog closes: the notice reports, and
  // main turns that report down.
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).blur(), windowId);
  await expect.poll(() => electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), windowId)).toBe(false);
  await window.evaluate(() => document.getElementById('add-bookmark-modal').close());
  await expect.poll(() => electronApp.evaluate(() => globalThis.__reports.length)).toBe(1);
  await window.waitForTimeout(1000);
  expect((await outcome(electronApp)).shown).toBeNull();
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).focus(), windowId);
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  const reports = await electronApp.evaluate(() => globalThis.__reports);
  expect(reports).toHaveLength(2);
  expect(reports[1]).not.toBe(reports[0]);
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
});

test("a real native message box over the window, one main doesn't track (as a page's confirm() or Print's settings are): it takes the focus, so nothing is put up until it closes", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  const windowId = await chromeWindowId(electronApp);
  // Electron's own dialog, straight, not through windows/native-dialogs.js:
  // the tracker never hears of it. Closed by its AbortSignal.
  await electronApp.evaluate(({ dialog, BrowserWindow }, id) => {
    globalThis.__box = new AbortController();
    dialog.showMessageBox(BrowserWindow.fromId(id), {
      message: 'Clear all downloads?',
      buttons: ['OK', 'Cancel'],
      signal: globalThis.__box.signal,
    });
  }, windowId);
  await expect.poll(() => electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).isFocused(), windowId)).toBe(false);
  expect(
    await electronApp.evaluate((_electron, id) => process.mainModule.require('./src/main/windows/native-dialogs').covered(id), windowId)
  ).toBe(false);
  await countReports(electronApp);
  const started = Date.now();
  await present(electronApp, { focus: false });
  await window.waitForTimeout(1500);
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeHidden();
  expect((await outcome(electronApp)).shown).toBeNull();
  await electronApp.evaluate(() => globalThis.__box.abort());
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  expect(await electronApp.evaluate(() => globalThis.__reports)).toHaveLength(1);
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
});

/**
 * Freedom's own Save Image As… picker over the chrome's window, through the
 * real handler (`context-menu:save-image`): Electron's `dialog` replaced as
 * wallet-account-list.spec.js does, with a picker that stays open until the
 * test closes it. `saving` settles with the handler's answer once it does.
 */
async function openSavePicker(electronApp, window) {
  await electronApp.evaluate(({ dialog }) => {
    globalThis.__closePicker = null;
    dialog.showSaveDialog = () =>
      new Promise((resolve) => {
        globalThis.__closePicker = () => resolve({ canceled: true, filePath: '' });
      });
  });
  const saving = window.evaluate(() => window.electronAPI.saveImage('https://example.com/cat.png'));
  await expect.poll(() => electronApp.evaluate(() => typeof globalThis.__closePicker)).toBe('function');
  // Wrapped: an async function's promise would wait for this one, which
  // settles only once the picker closes.
  return { saving };
}

/** Every `ledger:hash-only-notice-shown` main hears, by the notice id it names. */
function countReports(electronApp) {
  return electronApp.evaluate(({ ipcMain }) => {
    globalThis.__reports = [];
    ipcMain.prependListener('ledger:hash-only-notice-shown', (_event, payload) => globalThis.__reports.push(payload?.id));
  });
}

test("Freedom's own native picker over the window (Save Image As…): nothing put up or counted while it is open; once it closes, one fresh report, and Cancel works", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  await recordChromeAtReport(electronApp);
  await countReports(electronApp);
  const { saving } = await openSavePicker(electronApp, window);
  const started = Date.now();
  await present(electronApp);
  const notice = window.locator('[data-test="ledger-hash-only-notice"]');
  await window.waitForTimeout(1500);
  // The page can't see the picker: main doesn't put the notice up under it.
  await expect(notice).toBeHidden();
  expect((await outcome(electronApp)).shown).toBeNull();
  expect(await electronApp.evaluate(() => globalThis.__reports)).toEqual([]);
  await electronApp.evaluate(() => globalThis.__closePicker());
  await expect(saving).resolves.toEqual({ success: false, canceled: true });
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(await electronApp.evaluate(() => globalThis.__reports)).toHaveLength(1);
  await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
  const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
  expect(at.texts).toEqual([CAUTION, ...DEVICE_HASHES]);
  expect(at.hits).toEqual([true, true, true, true]);
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
  await expect(notice).toBeHidden();
});

test("a report that comes while Freedom's picker is open is turned down; once it closes the notice goes up again, and only that fresh report counts", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(90_000);
  const site = `bzz://${'d'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await openTab(electronApp, window, `${site}/`);
  // The bookmark dialog first, so the notice, once up, can't report yet.
  await window.locator('[data-test="add-bookmark-btn"]').click();
  await window.waitForSelector('#add-bookmark-modal[open]');
  await countReports(electronApp);
  const started = Date.now();
  await present(electronApp);
  const notice = window.locator('[data-test="ledger-hash-only-notice"]');
  await expect(notice).toBeVisible();
  // Then Freedom's picker over the window, and the bookmark dialog closes:
  // the notice reports, and main turns that report down.
  const { saving } = await openSavePicker(electronApp, window);
  await window.keyboard.press('Escape');
  await expect(window.locator('#add-bookmark-modal')).not.toHaveAttribute('open', '');
  await expect.poll(() => electronApp.evaluate(() => globalThis.__reports.length)).toBe(1);
  await window.waitForTimeout(1000);
  expect((await outcome(electronApp)).shown).toBeNull();
  // The picker closes: main puts the notice up again under a new id, and
  // its fresh report is the one that counts.
  await electronApp.evaluate(() => globalThis.__closePicker());
  await expect(saving).resolves.toEqual({ success: false, canceled: true });
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
  const reports = await electronApp.evaluate(() => globalThis.__reports);
  expect(reports).toHaveLength(2);
  expect(reports[1]).not.toBe(reports[0]);
  await window.locator('[data-test="ledger-hash-only-cancel"]').click();
  await expect.poll(() => outcome(electronApp).then((o) => o.cancelled)).toBe(true);
});

test("the chrome's notice with a hash cut off by its row is never reported, though every box sits in the window", async ({
  electronApp,
  window,
}) => {
  test.setTimeout(90_000);
  await window.locator('#address-input').waitFor();
  await smallestWithSidebar(electronApp, window);
  // Only the second hash's row clips, to one line of its value.
  await window.evaluate(() => {
    const style = document.createElement('style');
    style.textContent =
      '#ledger-hash-only-notice .ledger-hash-only-row + .ledger-hash-only-row { max-height: 20px; overflow: hidden; }';
    document.head.append(style);
  });
  await present(electronApp);
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeVisible();
  await window.waitForTimeout(2000);
  const placed = await window.evaluate(() => {
    const value = document.getElementById('ledger-hash-only-message');
    const row = value.parentElement.getBoundingClientRect();
    const parts = ['ledger-hash-only-caution', 'ledger-hash-only-domain', 'ledger-hash-only-message'].map((id) =>
      document.getElementById(id).getBoundingClientRect()
    );
    const inWindow = (b) => b.height > 0 && b.top >= 0 && b.bottom <= window.innerHeight && b.right <= window.innerWidth;
    return { overflows: value.getBoundingClientRect().bottom > row.bottom + 0.5, inWindow: parts.every(inWindow) };
  });
  // The second value runs past its row; every box is otherwise in the window.
  expect(placed).toEqual({ overflows: true, inWindow: true });
  expect((await outcome(electronApp)).shown).toBeNull();
  await electronApp.evaluate(() => globalThis.__hashOnly.end());
  await expect.poll(() => outcome(electronApp).then((o) => o.shown)).toBe(false);
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeHidden();
});

// A page that asks for a signature; the harness's dispatcher shows it as a
// Ledger account's `eth.sign`, and, once approved, holds the request as a
// device signature would.
const SIGN_PAGE = {
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><title>sign</title><script>
    window.__ask = (view) => { window.swarm.request({ method: 'swarm_readChunk', params: { view } }).catch(() => {}); return true; };
    window.__ready = true;
  </script><h1>sign</h1>`,
};
const LEDGER_VIEW = {
  method: 'personal_sign',
  account: { index: 1000000, name: 'My Nano S', address: '0x' + '12'.repeat(20), type: 'ledger' },
  chain: { id: 1, name: 'Ethereum' },
  message: { hex: '0x68656c6c6f', rawHash: false },
};

test("while the approvals panel shows a prompt, the chrome's notice keeps left of the panel's column, and is reported there", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(120_000);
  const site = `bzz://${'e'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await electronApp.evaluate(() => {
    globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setDispatch(async (context) => {
      await context.prompt({ kind: 'eth.sign', view: context.params.view });
      return { result: '0x' };
    });
  });
  const windowId = await chromeWindowId(electronApp);
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setSize(820, 600), windowId);
  const doc = await approvalsPage(electronApp);
  const guest = await openTab(electronApp, window, `${site}/`);
  await inGuest(electronApp, guest, `window.__ask(${JSON.stringify(LEDGER_VIEW)})`);
  // A prompt in the panel, left open: main's view stands at the right edge.
  await expect(doc.locator('#heading')).toHaveText('Sign Message');
  await expect.poll(() => window.evaluate(() => document.querySelector('.app-body').classList.contains('approvals-panel-shown'))).toBe(true);
  await recordChromeAtReport(electronApp);
  await present(electronApp);
  await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 }).toBe(true);
  await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
  const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
  expect(at.texts).toEqual([CAUTION, ...DEVICE_HASHES]);
  // Clear of the panel's column: nothing of the notice is under main's view.
  expect(at.notice.right).toBeLessThanOrEqual(at.width - 320 + 0.5);
  for (const part of at.parts) {
    expect(part.height).toBeGreaterThan(0);
    expect(part.top).toBeGreaterThanOrEqual(Math.max(0, at.content.top) - 0.5);
    expect(part.bottom).toBeLessThanOrEqual(Math.min(at.height, at.content.bottom) + 0.5);
  }
  await electronApp.evaluate(() => globalThis.__hashOnly.end());
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeHidden();
});

test("at the smallest window with a prompt in the approvals panel: the notice keeps to the 160 px left of the panel's column, and is reported only if its caution, hashes and Cancel all fit there; else not until the window grows, and then the same request is", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(120_000);
  const site = `bzz://${'b'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await electronApp.evaluate(() => {
    globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setDispatch(async (context) => {
      await context.prompt({ kind: 'eth.sign', view: context.params.view });
      return { result: '0x' };
    });
  });
  const windowId = await chromeWindowId(electronApp);
  const doc = await approvalsPage(electronApp);
  const guest = await openTab(electronApp, window, `${site}/`);
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setSize(480, 360), windowId);
  await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(480);
  await inGuest(electronApp, guest, `window.__ask(${JSON.stringify(LEDGER_VIEW)})`);
  await expect(doc.locator('#heading')).toHaveText('Sign Message');
  await expect.poll(() => window.evaluate(() => document.querySelector('.app-body').classList.contains('approvals-panel-shown'))).toBe(true);
  await recordChromeAtReport(electronApp);
  const started = Date.now();
  await present(electronApp);
  await expect(window.locator('[data-test="ledger-hash-only-notice"]')).toBeVisible();
  await window.waitForTimeout(2000);
  const placed = await window.evaluate(() => {
    const byId = (id) => document.getElementById(id).getBoundingClientRect();
    const notice = byId('ledger-hash-only-notice');
    const content = byId('ledger-hash-only-content');
    const right = window.innerWidth - 320;
    const parts = ['ledger-hash-only-caution', 'ledger-hash-only-domain', 'ledger-hash-only-message'].map(byId);
    const cancel = byId('ledger-hash-only-cancel');
    const fits =
      parts.every((b) => b.top >= content.top - 0.5 && b.bottom <= content.bottom + 0.5 && b.right <= right + 0.5) &&
      cancel.bottom <= window.innerHeight + 0.5 &&
      cancel.right <= right + 0.5;
    return { noticeRight: notice.right, right, fits };
  });
  // Never under main's panel.
  expect(placed.noticeRight).toBeLessThanOrEqual(placed.right + 0.5);
  const { shown } = await outcome(electronApp);
  if (placed.fits) {
    expect(shown).toBe(true);
    await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
    const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
    expect(at.hits).toEqual([true, true, true, true]);
  } else {
    // No room for all of it at once: nothing reported (were the relay's
    // wait to end now, the device would never show the hashes). The window
    // grows, still waiting: the same request is reported, all on top.
    expect(shown).toBeNull();
    await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setSize(820, 600), windowId);
    // Within the relay's budget, counted from the warning, not the resize.
    await expect.poll(() => outcome(electronApp).then((o) => o.shown), { timeout: 10_000 - (Date.now() - started) }).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect.poll(() => electronApp.evaluate(() => globalThis.__chromeAtReport)).not.toBeNull();
    const at = await electronApp.evaluate(() => globalThis.__chromeAtReport);
    expect(at.hits).toEqual([true, true, true, true]);
    expect(at.notice.right).toBeLessThanOrEqual(at.width - 320 + 0.5);
  }
  test.info().annotations.push({ type: 'fits beside the panel at 480 px', description: String(placed.fits) });
});

test("a Ledger approval's waiting state in the approvals document: the warning, reported once on screen", async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(120_000);
  const site = `bzz://${'c'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await electronApp.evaluate(() => {
    globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setDispatch(async (context) => {
      const decision = await context.prompt({ kind: 'eth.sign', view: context.params.view });
      if (decision.approve !== true) return { error: { code: 4001, message: 'User rejected the request' } };
      await new Promise((resolve) => {
        globalThis.__releaseSigning = resolve;
      });
      return { result: '0x' };
    });
  });
  const windowId = await chromeWindowId(electronApp);
  const doc = await approvalsPage(electronApp);
  const guest = await openTab(electronApp, window, `${site}/`);
  await inGuest(electronApp, guest, `window.__ask(${JSON.stringify(LEDGER_VIEW)})`);
  const handle = await decideInPanel(electronApp, { heading: 'Sign Message', windowId, panel: doc });
  await expect(doc.locator('#waiting')).toHaveText('Confirm on your Ledger…');

  // Main presents the warning for that approval, as the relay's hook does,
  // its window in front.
  await electronApp.evaluate(
    ({ BrowserWindow }, args) => {
      const { getApprovalsDocuments } = process.mainModule.require('./src/main/approvals/approvals-document');
      BrowserWindow.fromId(args.windowId).focus();
      const life = new AbortController();
      const state = { shown: null, end: () => life.abort() };
      globalThis.__docHashOnly = state;
      const shown = getApprovalsDocuments().presentHashOnly(
        args.windowId,
        { handle: args.handle },
        { domainSeparator: args.domainSeparator, structHash: args.structHash },
        life.signal
      );
      if (!shown) state.shown = 'no-surface';
      else shown.then((value) => (state.shown = value));
    },
    { windowId, handle, domainSeparator: DOMAIN, structHash: STRUCT }
  );
  const warning = doc.locator('#hash-only');
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("This Ledger can't show the request's details");
  await expect(warning).toContainText('Domain hash');
  await expect(warning).toContainText('0x' + '1A'.repeat(31) + 'EF');
  await expect(warning).toContainText('Message hash');
  await expect(warning).toContainText('0x' + '2B'.repeat(31) + 'CD');
  await expect.poll(() => electronApp.evaluate(() => globalThis.__docHashOnly.shown)).toBe(true);
  expect((await approvalsTrace(electronApp)).some((e) => e.kind === 'hash-only-shown' && e.handle === handle)).toBe(true);

  // The operation ends: the warning goes; the request is answered.
  await electronApp.evaluate(() => globalThis.__docHashOnly.end());
  await expect(warning).toBeHidden();
  await electronApp.evaluate(() => globalThis.__releaseSigning());
});

// A long typed-data request that already fills the panel: when the device
// falls back to the two hashes, the warning comes into view above the action
// row first, and it is reported to main only once the warning and both
// hashes are whole on screen (approvals.js `showHashOnly`).
const TYPED_FIELDS = Array.from({ length: 24 }, (_, i) => ({ name: `field${i}`, type: 'string' }));
const TYPED_VIEW = {
  method: 'eth_signTypedData_v4',
  account: { index: 1000000, name: 'My Nano S', address: '0x' + '12'.repeat(20), type: 'ledger' },
  chain: { id: 1, name: 'Ethereum' },
  typedData: {
    hash: '0x' + 'ab'.repeat(32),
    view: {
      types: { Order: TYPED_FIELDS },
      domain: { name: 'A long exchange name', version: '1', chainId: '1' },
      primary_type: 'Order',
      message: Object.fromEntries(TYPED_FIELDS.map((field, i) => [field.name, `value ${i} `.repeat(6)])),
      ignored: [],
      named_type: 'match',
      chain: 'match',
    },
    warnings: [],
  },
  chains: {},
  alwaysAllow: false,
};

// Where the warning's caution and hashes are when the panel reports it
// shown: measured in the panel's document as soon as main hears the report.
// That runs as a later task there, not in the same turn as the panel's own
// check, so it pins what was on screen only because nothing in these tests
// changes the layout in between; the cases that must not report (a hash
// pushed off screen, or clipped) hold for seconds, not a frame.
const MEASURE = `(() => {
  const box = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: b.height }; };
  const line = document.getElementById('ledger-send');
  const lineBottom = line && !line.hidden ? line.getBoundingClientRect().bottom : 0;
  const footerTop = document.getElementById('approve').parentElement.getBoundingClientRect().top;
  const caution = document.querySelector('#hash-only .hash-only-caution');
  const hashes = [...document.querySelectorAll('#hash-only .mono')];
  const parts = caution ? [caution, ...hashes] : hashes;
  const clipped = parts.some((el) => {
    const b = el.getBoundingClientRect();
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.overflowY === 'visible' && s.overflowX === 'visible') continue;
      const o = a.getBoundingClientRect();
      if (b.top < o.top - 0.5 || b.bottom > o.bottom + 0.5) return true;
    }
    return false;
  });
  const warning = document.getElementById('hash-only');
  return {
    lineBottom,
    footerTop,
    caution: caution && box(caution),
    cautionText: caution ? caution.textContent : null,
    hashes: hashes.map(box),
    hashTexts: hashes.map((el) => el.textContent),
    warning: box(warning),
    title: box(warning.querySelector('.hash-only-title')),
    titleText: warning.querySelector('.hash-only-title').textContent,
    bodyText: warning.querySelector('.hash-only-body').textContent,
    clipped,
    scrollTop: document.body.scrollTop,
    width: window.innerWidth,
    height: window.innerHeight,
  };
})()`;

async function recordAtReport(electronApp) {
  await electronApp.evaluate(({ ipcMain }, script) => {
    globalThis.__atReport = null;
    ipcMain.prependListener('approvals:hash-only-shown', (event) => {
      event.sender.executeJavaScript(script).then((rects) => {
        globalThis.__atReport = rects;
      });
    });
  }, MEASURE);
}

const CAUTION = 'Ledger shows only hashes: check both';

/** The caution and both hashes, whole between the line (or the top) and the action row, nothing clipped. */
function expectPlaced(at) {
  expect(at).not.toBeNull();
  // The line that says, on its own, what the device will and won't show.
  expect(at.cautionText).toBe(CAUTION);
  expect(at.hashTexts).toEqual([DOMAIN.slice(0, 2) + DOMAIN.slice(2).toUpperCase(), STRUCT.slice(0, 2) + STRUCT.slice(2).toUpperCase()]);
  expect(at.clipped).toBe(false);
  expect(at.hashes).toHaveLength(2);
  for (const part of [at.caution, ...at.hashes]) {
    expect(part.height).toBeGreaterThan(0);
    expect(part.top).toBeGreaterThanOrEqual(at.lineBottom - 0.5);
    expect(part.bottom).toBeLessThanOrEqual(at.footerTop + 0.5);
  }
}

/** A page's typed-data request from the Ledger, approved, its device step held. */
async function typedDataWaiting({ electronApp, window, harness, windowId }) {
  const site = `bzz://${'c'.repeat(64)}`;
  await harness.setContentFixture(`${site}/`, SIGN_PAGE);
  await electronApp.evaluate(() => {
    globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setDispatch(async (context) => {
      const decision = await context.prompt({ kind: 'eth.sign', view: context.params.view });
      if (decision.approve !== true) return { error: { code: 4001, message: 'User rejected the request' } };
      await new Promise((resolve) => {
        globalThis.__releaseSigning = resolve;
      });
      return { result: '0x' };
    });
  });
  const doc = await approvalsPage(electronApp);
  const guest = await openTab(electronApp, window, `${site}/`);
  await inGuest(electronApp, guest, `window.__ask(${JSON.stringify(TYPED_VIEW)})`);
  const handle = await decideInPanel(electronApp, { heading: 'Sign Message', windowId, panel: doc });
  await expect(doc.locator('#waiting')).toHaveText('Confirm on your Ledger…');
  return { doc, handle };
}

/** Main presents the warning for that approval, as the relay's hook does. */
async function presentWarning(electronApp, windowId, handle) {
  await electronApp.evaluate(
    ({ BrowserWindow }, args) => {
      const { getApprovalsDocuments } = process.mainModule.require('./src/main/approvals/approvals-document');
      // Its window in front, as it is when the user approves there.
      BrowserWindow.fromId(args.windowId).focus();
      const life = new AbortController();
      const state = { shown: null, at: Date.now(), reportedAfterMs: null, end: () => life.abort() };
      globalThis.__docHashOnly = state;
      const shown = getApprovalsDocuments().presentHashOnly(
        args.windowId,
        { handle: args.handle },
        { domainSeparator: args.domainSeparator, structHash: args.structHash },
        life.signal
      );
      if (!shown) state.shown = 'no-surface';
      else
        shown.then((value) => {
          state.shown = value;
          state.reportedAfterMs = Date.now() - state.at;
        });
    },
    { windowId, handle, domainSeparator: DOMAIN, structHash: STRUCT }
  );
}

async function smallestPanel(electronApp, window, windowId) {
  const minimum = await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).getMinimumSize(), windowId);
  await electronApp.evaluate(({ BrowserWindow }, args) => BrowserWindow.fromId(args.id).setSize(args.w, args.h), {
    id: windowId,
    w: minimum[0],
    h: minimum[1],
  });
  // The chrome's content starting as low as it may, once the window has
  // settled at its size (the chrome reports its anchor again on a resize).
  await window.waitForTimeout(300);
  await window.evaluate(() => window.pagePrompts.anchor(240));
  await expect
    .poll(async () => (await electronApp.evaluate(() => globalThis.__FREEDOM_TEST_APPROVALS__.state()))[windowId].bounds.height)
    .toBeLessThanOrEqual(250);
}

test('over a long typed-data request: no report while a hash is off screen; then the whole warning, in view, reported', async ({
  electronApp,
  window,
  harness,
}) => {
  test.setTimeout(120_000);
  const windowId = await chromeWindowId(electronApp);
  // A window where the request overflows the panel and the whole warning fits.
  await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).setSize(900, 640), windowId);
  await recordAtReport(electronApp);
  const { doc, handle } = await typedDataWaiting({ electronApp, window, harness, windowId });
  expect(await doc.evaluate(() => document.body.scrollHeight > document.body.clientHeight + 40)).toBe(true);
  // First, a stylesheet rule that pushes the second hash far below: the
  // panel scrolls, but can't bring both hashes into view, and reports nothing.
  await doc.evaluate(() => {
    const sheet = [...document.styleSheets].find((s) => String(s.href).endsWith('/approvals.css'));
    window.__pushRule = sheet.insertRule('#hash-only .hash-only-row + .hash-only-row { margin-top: 2000px; }', sheet.cssRules.length);
  });
  await presentWarning(electronApp, windowId, handle);
  await expect(doc.locator('#hash-only')).toBeVisible();
  await doc.waitForTimeout(1500);
  expect(await electronApp.evaluate(() => globalThis.__docHashOnly.shown)).toBeNull();
  expect(await electronApp.evaluate(() => globalThis.__atReport)).toBeNull();
  // Back to the top, the rule goes, and the warning sits under the action
  // row again; then the panel's size changes: the panel brings the warning
  // into view again, and reports it.
  await doc.evaluate(() => {
    document.body.scrollTop = 0;
    const sheet = [...document.styleSheets].find((s) => String(s.href).endsWith('/approvals.css'));
    sheet.deleteRule(window.__pushRule);
  });
  expect(
    await doc.evaluate(
      () =>
        document.querySelector('#hash-only .hash-only-title').getBoundingClientRect().top >
        document.getElementById('approve').parentElement.getBoundingClientRect().top
    )
  ).toBe(true);
  expect(await electronApp.evaluate(() => globalThis.__docHashOnly.shown)).toBeNull();
  const size = await electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).getSize(), windowId);
  await electronApp.evaluate(({ BrowserWindow }, args) => BrowserWindow.fromId(args.id).setSize(args.w, args.h + 20), {
    id: windowId,
    w: size[0],
    h: size[1],
  });
  await expect.poll(() => electronApp.evaluate(() => globalThis.__docHashOnly.shown), { timeout: 10_000 }).toBe(true);
  await expect.poll(() => electronApp.evaluate(() => globalThis.__atReport)).not.toBeNull();
  const at = await electronApp.evaluate(() => globalThis.__atReport);
  expectPlaced(at);
  // Where it fits, the whole warning, its explanation included, is in view.
  expect(at.warning.top).toBeGreaterThanOrEqual(at.lineBottom - 0.5);
  expect(at.warning.bottom).toBeLessThanOrEqual(at.footerTop + 0.5);
  expect(at.titleText).toBe("This Ledger can't show the request's details");
  expect(at.bodyText).toContain('Check that they match the hashes shown here');
  await doc.screenshot({ path: test.info().outputPath('hash-only-over-long-request.png') });
  await electronApp.evaluate(() => globalThis.__docHashOnly.end());
  await electronApp.evaluate(() => globalThis.__releaseSigning());
});

for (const withLine of [false, true]) {
  test(`at the smallest panel${withLine ? ', with a wallet send\'s Ledger line,' : ''} the warning is reported within the relay's 10 s, unscrolled by the user`, async ({
    electronApp,
    window,
    harness,
  }) => {
    test.setTimeout(120_000);
    const windowId = await chromeWindowId(electronApp);
    await recordAtReport(electronApp);
    const { doc, handle } = await typedDataWaiting({ electronApp, window, harness, windowId });
    // The panel at its smallest first; then the warning.
    await smallestPanel(electronApp, window, windowId);
    if (withLine) {
      await electronApp.evaluate(({ BrowserWindow }, { id }) => {
        const { holdApprovalsForDeviceWait } = process.mainModule.require('./src/main/approvals/approvals-document');
        globalThis.__releaseLine = holdApprovalsForDeviceWait(BrowserWindow.fromId(id).webContents, {
          summary: 'Send 123456789.123456789123456789 xDAI to a recipient whose amount wraps the line',
          cancel: () => {},
        });
      }, { id: windowId });
      await expect(doc.locator('#ledger-send')).toBeVisible();
    }
    await presentWarning(electronApp, windowId, handle);
    // The relay waits at most 10 s for this report (ledger-relay.js).
    await expect.poll(() => electronApp.evaluate(() => globalThis.__docHashOnly.shown), { timeout: 10_000 }).toBe(true);
    expect(await electronApp.evaluate(() => globalThis.__docHashOnly.reportedAfterMs)).toBeLessThan(10_000);
    await expect.poll(() => electronApp.evaluate(() => globalThis.__atReport)).not.toBeNull();
    const at = await electronApp.evaluate(() => globalThis.__atReport);
    expectPlaced(at);
    // The panel's size at the moment of the report: the smallest.
    expect(at.width).toBe(320);
    expect(at.height).toBeLessThanOrEqual(250);
    if (withLine) expect(at.lineBottom).toBeGreaterThan(0);
    await doc.screenshot({ path: test.info().outputPath(`hash-only-smallest${withLine ? '-line' : ''}.png`) });
    await electronApp.evaluate(() => globalThis.__docHashOnly.end());
    if (withLine) await electronApp.evaluate(() => globalThis.__releaseLine());
    await electronApp.evaluate(() => globalThis.__releaseSigning());
  });
}

test('a hash cut off by an element around it is never reported, though every box sits in view', async ({ electronApp, window, harness }) => {
  test.setTimeout(120_000);
  const windowId = await chromeWindowId(electronApp);
  const { doc, handle } = await typedDataWaiting({ electronApp, window, harness, windowId });
  // Only the first hash's row clips, to 20 px: its value is laid out, and
  // cut off by that row; the second row and the explanation stay in flow.
  await doc.evaluate(() => {
    const sheet = [...document.styleSheets].find((s) => String(s.href).endsWith('/approvals.css'));
    sheet.insertRule('#hash-only div.hash-only-row:first-of-type { max-height: 20px; overflow: hidden; }', sheet.cssRules.length);
  });
  await presentWarning(electronApp, windowId, handle);
  await expect(doc.locator('#hash-only')).toBeVisible();
  await doc.waitForTimeout(2000);
  const placed = await doc.evaluate(() => {
    const footerTop = document.getElementById('approve').parentElement.getBoundingClientRect().top;
    const row = document.querySelector('#hash-only div.hash-only-row').getBoundingClientRect();
    const caution = document.querySelector('#hash-only .hash-only-caution').getBoundingClientRect();
    const values = [...document.querySelectorAll('#hash-only .mono')].map((el) => el.getBoundingClientRect());
    const inView = (b) => b.height > 0 && b.top >= 0 && b.bottom <= footerTop;
    return { overflows: values[0].bottom > row.bottom + 0.5, inView: [caution, ...values].every(inView) };
  });
  // The first value runs past its row; every box is otherwise in view.
  expect(placed).toEqual({ overflows: true, inView: true });
  expect(await electronApp.evaluate(() => globalThis.__docHashOnly.shown)).toBeNull();
  await electronApp.evaluate(() => globalThis.__docHashOnly.end());
  await expect.poll(() => electronApp.evaluate(() => globalThis.__docHashOnly.shown)).toBe(false);
  await electronApp.evaluate(() => globalThis.__releaseSigning());
});

// The Radicle viewer's Seed in a private window, in real Electron
// (freedom-core design 0008, question 11): the setting "Allow seeding from
// private windows", off by default. Off, the viewer in a private window shows
// a note in place of Seed, and main refuses the window's seed with nothing
// asked. On, its Seed asks first, over that private window, then runs the
// seed a normal window's would, and the repository stays after the window
// closes; a normal window's Seed asks nothing. Sync stays refused in private
// windows either way. Main's real manager runs on the freedom-radicled path
// over a fake service in main (fake-radicle.js); main's message boxes are
// recorded and answered here.

const path = require('path');
const { test, expect } = require('./fixtures');
const {
  startFakeRadicle,
  stopFakeRadicle,
  radicleState,
  finishClone,
  serveRadapi,
} = require('./fake-radicle');

const repoRoot = path.resolve(__dirname, '..');

const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
const OTHER = 'rad:z3QXuMvMmSeEX3ZgoUidZC1v5MkKE';

test.use({
  seedSettings: {
    startAntAtLaunch: false,
    startIpfsAtLaunch: false,
    startRadicleAtLaunch: false,
  },
});

/** Main's message boxes from here on: each call's window, whether that
 * window is private, and its options are recorded, and `response` answers. */
const answerPrompts = (electronApp, response) =>
  electronApp.evaluate(
    ({ dialog }, args) => {
      const { isPrivateWebContents } = process.mainModule.require(
        `${args.root}/src/main/private/private-windows`
      );
      if (!globalThis.__prompts) {
        globalThis.__prompts = { calls: [], saved: dialog.showMessageBox };
      }
      globalThis.__prompts.response = args.response;
      dialog.showMessageBox = async (win, options) => {
        globalThis.__prompts.calls.push({
          windowId: win?.id ?? null,
          private: isPrivateWebContents(win?.webContents),
          options,
        });
        return { response: globalThis.__prompts.response, checkboxChecked: false };
      };
    },
    { root: repoRoot, response }
  );
const prompts = (electronApp) => electronApp.evaluate(() => globalThis.__prompts.calls.slice());
const restorePrompts = (electronApp) =>
  electronApp.evaluate(({ dialog }) => {
    if (!globalThis.__prompts) return;
    dialog.showMessageBox = globalThis.__prompts.saved;
    globalThis.__prompts = null;
  });

/** Opens a private window from the application menu: its chrome page and
 * its BrowserWindow's id. */
async function openPrivateWindow(electronApp) {
  const known = new Set(electronApp.windows().map((p) => p.url()));
  await electronApp.evaluate(({ Menu }) => {
    Menu.getApplicationMenu().getMenuItemById('new-private-window').click();
  });
  let page;
  await expect
    .poll(
      () => {
        page = electronApp
          .windows()
          .find((p) => p.url().includes('privatePartition=private-') && !known.has(p.url()));
        return Boolean(page);
      },
      { timeout: 15_000 }
    )
    .toBe(true);
  await page.waitForSelector('[data-test="address-input"]', { state: 'visible' });
  await serveRadapi(electronApp, new URL(page.url()).searchParams.get('privatePartition'));
  const id = await electronApp.evaluate(({ BrowserWindow }, root) => {
    const { isPrivateWebContents } = process.mainModule.require(
      `${root}/src/main/private/private-windows`
    );
    return (
      BrowserWindow.getAllWindows().find((w) => isPrivateWebContents(w.webContents))?.id ?? null
    );
  }, repoRoot);
  return { page, id };
}

/** Opens `rad://<rid>` in `win`'s tab and returns the viewer's page once it
 * shows the repository-not-found state (the fake node has no repository). */
async function openViewer(electronApp, win, rid) {
  const address = win.locator('[data-test="address-input"]');
  await address.click();
  await address.fill(`rad://${rid.slice(4)}`);
  await address.press('Enter');
  let viewer;
  await expect
    .poll(
      () => {
        viewer = electronApp
          .windows()
          .find(
            (p) => p.url().includes('/pages/rad-browser.html') && p.url().includes(rid.slice(4))
          );
        return Boolean(viewer);
      },
      { timeout: 15_000, message: `waiting for the viewer of ${rid}` }
    )
    .toBe(true);
  await expect(viewer.locator('#error-rid')).toHaveText(`rad://${rid.slice(4)}`, {
    timeout: 15_000,
  });
  await expect(viewer.locator('#error-state')).toBeVisible();
  return viewer;
}

/** Turns the setting on or off from Settings > Advanced in the normal window. */
async function setPrivateSeeding(electronApp, win, on) {
  await win.evaluate(() => document.getElementById('settings-btn')?.click());
  let settings;
  await expect
    .poll(() => {
      settings = electronApp.windows().find((p) => p.url().includes('/pages/settings.html'));
      return Boolean(settings);
    })
    .toBe(true);
  await expect(settings.locator('#allow-private-radicle-seeding')).toBeAttached({
    timeout: 15_000,
  });
  // The input is visually hidden behind its slider: dispatch the change its
  // label would.
  await settings.evaluate((checked) => {
    const input = document.getElementById('allow-private-radicle-seeding');
    input.checked = checked;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, on);
  await expect
    .poll(() =>
      win.evaluate(async () => (await window.electronAPI.getSettings()).allowPrivateRadicleSeeding)
    )
    .toBe(on);
}

const seedFromPage = (viewer, rid) =>
  viewer.evaluate((r) => window.freedomAPI.seedRadicle(r), rid.slice(4));
const syncFromPage = (viewer, rid) =>
  viewer.evaluate(
    (r) =>
      window.freedomAPI.syncRadicleRepo(r).then(
        (ok) => ({ ok }),
        (err) => ({ refused: String(err?.message || err) })
      ),
    rid.slice(4)
  );
const clickSeed = (viewer) => viewer.evaluate(() => document.getElementById('seed-btn').click());

test.afterEach(async ({ electronApp }) => {
  await restorePrompts(electronApp);
  await stopFakeRadicle(electronApp);
});

test("off (the default): a private window's viewer shows the note, and main refuses its seed with nothing asked", async ({
  electronApp,
}) => {
  test.setTimeout(90_000);
  expect(await startFakeRadicle(electronApp)).toMatchObject({ status: 'running' });
  await answerPrompts(electronApp, 1);

  const { page: privateWin } = await openPrivateWindow(electronApp);
  const viewer = await openViewer(electronApp, privateWin, RID);
  await expect(viewer.locator('#seed-private-note')).toBeVisible();
  await expect(viewer.locator('#seed-private-note')).toHaveText(
    'Seeding is off in private windows. Turn on Allow seeding from private windows under Settings > Advanced.'
  );
  await expect(viewer.locator('#seed-btn')).toBeHidden();

  // A page that seeds anyway is refused by main, with the error private
  // windows have always had, and nothing is asked or fetched.
  expect(await seedFromPage(viewer, RID)).toEqual({
    success: false,
    error: {
      code: 'RADICLE_PRIVATE_WINDOW',
      message: 'Seeding is not available in private windows',
    },
  });
  expect(await syncFromPage(viewer, RID)).toEqual({
    refused: 'Seeding is not available in private windows',
  });
  expect(await prompts(electronApp)).toEqual([]);
  expect(await radicleState(electronApp)).toEqual({ clones: [], unseeded: [], seeded: [] });
});

test("on: a private window's Seed asks over that window, then seeds as a normal window does, and the repository stays after the window closes; a normal window's Seed asks nothing", async ({
  electronApp,
  window: win,
}) => {
  test.setTimeout(120_000);
  expect(await startFakeRadicle(electronApp)).toMatchObject({ status: 'running' });
  await serveRadapi(electronApp);
  await answerPrompts(electronApp, 0);

  const { page: privateWin, id: privateId } = await openPrivateWindow(electronApp);
  const viewer = await openViewer(electronApp, privateWin, RID);
  await expect(viewer.locator('#seed-private-note')).toBeVisible();

  // The viewer follows the setting while it is open.
  await setPrivateSeeding(electronApp, win, true);
  await expect(viewer.locator('#seed-btn')).toBeVisible();
  await expect(viewer.locator('#seed-private-note')).toBeHidden();

  // Cancel (the prompt's default) starts nothing and resets the page.
  await clickSeed(viewer);
  await expect.poll(async () => (await prompts(electronApp)).length).toBe(1);
  await expect(viewer.locator('#seed-btn')).toBeEnabled();
  await expect(viewer.locator('#seed-status')).toHaveText('');
  expect((await radicleState(electronApp)).clones).toEqual([]);

  // Seed: asked over the private window, with the RID and what follows.
  await answerPrompts(electronApp, 1);
  await clickSeed(viewer);
  await expect.poll(async () => (await radicleState(electronApp)).clones).toEqual([RID]);
  const asked = await prompts(electronApp);
  expect(asked).toHaveLength(2);
  for (const call of asked) {
    expect(call).toEqual({
      windowId: privateId,
      private: true,
      options: {
        type: 'question',
        title: 'Seed from a private window',
        message: 'Seed this repository from a private window?',
        detail: `${RID}\n\nIt stays in this profile after the private window closes, and your Radicle node announces it to its peers.`,
        buttons: ['Cancel', 'Seed'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      },
    });
  }
  expect((await radicleState(electronApp)).seeded).toEqual([RID]);
  await expect(viewer.locator('#seed-status')).toHaveClass(/seeding/);

  // Sync stays refused in the private window, with the setting on.
  expect(await syncFromPage(viewer, RID)).toEqual({
    refused: 'Seeding is not available in private windows',
  });

  // The private window closes with the fetch still running: nothing is
  // unseeded, and the repository stays seeded once the fetch ends.
  await electronApp.evaluate(({ BrowserWindow }, id) => {
    BrowserWindow.fromId(id).close();
  }, privateId);
  await expect
    .poll(() =>
      electronApp.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id) === null, privateId)
    )
    .toBe(true);
  await finishClone(electronApp);
  await expect
    .poll(() =>
      electronApp.evaluate(
        async (_electron, args) =>
          process.mainModule.require(`${args.root}/src/main/radicle-manager`).isSeeded(args.rid),
        { root: repoRoot, rid: RID }
      )
    )
    .toBe(true);
  expect(await radicleState(electronApp)).toEqual({ clones: [RID], unseeded: [], seeded: [RID] });

  // A normal window's Seed asks nothing.
  const normalViewer = await openViewer(electronApp, win, OTHER);
  await expect(normalViewer.locator('#seed-btn')).toBeVisible();
  await clickSeed(normalViewer);
  await expect.poll(async () => (await radicleState(electronApp)).clones).toEqual([RID, OTHER]);
  expect(await prompts(electronApp)).toHaveLength(2);
});

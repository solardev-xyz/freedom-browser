// The phone panel (freedom-core design 0012, "The phone panel (PHN-3)") for
// the phone E2E specs: the view main owns in the window, where each phone
// job's session runs and its code shows. The chrome never has the code.

const path = require('path');
const { pathToFileURL } = require('url');
const { expect } = require('@playwright/test');

const PHONE_URL = pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'phone', 'phone.html')).href;

/** The window's phone panel's page, once main made it (on the first job). */
async function phonePanelPage(electronApp, { timeout = 30_000 } = {}) {
  let found = null;
  await expect
    .poll(
      () => {
        found = electronApp.windows().find((page) => page.url() === PHONE_URL) || null;
        return Boolean(found);
      },
      { timeout }
    )
    .toBe(true);
  return found;
}

/**
 * The code the panel shows now, as its bridge URL (the panel publishes it for
 * machines), once it is one other than `previous`.
 */
async function shownBridgeUrl(electronApp, { previous = null, timeout = 30_000 } = {}) {
  const panel = await phonePanelPage(electronApp, { timeout });
  let url = null;
  await expect
    .poll(
      async () => {
        url = await panel.locator('#phone-panel').getAttribute('data-bridge-url');
        return Boolean(url && /#openlv:\/\//.test(url) && url !== previous);
      },
      { timeout }
    )
    .toBe(true);
  return url;
}

/** Main's open phone jobs (ids, kinds, tiers), from the test harness. */
function openPhoneJobs(electronApp) {
  return electronApp.evaluate(() => globalThis.__FREEDOM_TEST_PHONE_PANEL__.jobs());
}

/** Whether a window's phone panel shows. */
async function panelShows(electronApp) {
  const state = await electronApp.evaluate(() => globalThis.__FREEDOM_TEST_PHONE_PANEL__.state());
  return Object.values(state).some((panel) => panel.visible);
}

module.exports = { PHONE_URL, phonePanelPage, shownBridgeUrl, openPhoneJobs, panelShows };

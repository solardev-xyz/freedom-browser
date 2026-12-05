// Packaged smoke: a page Chromium won't render downloads into the app's
// Downloads folder, under the name the app gives it.
//
// On 2026-12-05 a bare ipfs:// CID of an application/octet-stream file,
// opened in a packaged build on a Windows desktop, came out as an
// "interrupted" download every time. The app was not at fault: the build was
// driven by Playwright over CDP from a Linux machine, and `connectOverCDP`
// takes downloads over into a directory of the driver's own
// (packaged-launch.js, "Downloads stay the app's"). The packaged launcher
// drives every packaged run that way, so until it handed downloads back, no
// packaged spec could see the app's download path: Chromium saved the file
// under a GUID in Playwright's artifacts directory, past the app's
// `will-download` save path. This one does. The response is served by the
// harness's ipfs: handler (the real handler's download path is pinned by the
// source-tree spec, test-e2e/downloads.spec.js); what is checked here is the
// download itself, in the artifact a user installs.

const fs = require('fs');
const path = require('path');

const { test, expect } = require('../fixtures');

const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const BODY = 'freedom packaged download smoke\n'.repeat(64);

test('an ipfs:// file Chromium cannot render lands in the Downloads folder', async ({
  electronApp,
  window,
  userDataDir,
}) => {
  // A packaged build is driven over CDP and has no main-process evaluate; it
  // takes the fixture through the harness's named op (packaged-launch.js).
  const result = await electronApp.testOp('set-content-fixture', {
    url: `ipfs://${CID}/`,
    contentType: 'application/octet-stream',
    body: BODY,
  });
  if (!result?.ok) throw new Error(`set-content-fixture failed: ${JSON.stringify(result)}`);

  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(`ipfs://${CID}`);
  await input.press('Enter');

  const card = window.locator('#download-shelf .download-card');
  await expect(card.locator('[data-test="download-open"]')).toBeVisible({ timeout: 15_000 });

  // Test mode keeps the Downloads folder in the scratch profile (index.js).
  const saved = path.join(userDataDir, 'downloads', 'download');
  await expect.poll(() => fs.existsSync(saved), { timeout: 10_000 }).toBe(true);
  expect(fs.readFileSync(saved, 'utf8')).toBe(BODY);
});

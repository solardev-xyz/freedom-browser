// The Confirm Publish prompt for a page-signed Single Owner Chunk (#1585):
// the owner address is long enough to wrap, and the "Owner" label used to
// shrink against it until the two touched. Laid out by the real stylesheet,
// so it is checked in the real chrome.

const { test, expect } = require('./fixtures');

const OWNER = `0x${'1'.repeat(40)}`;

test('the owner address keeps a gap from its label and the rows share one font', async ({
  window,
}) => {
  await window.evaluate(async (owner) => {
    const sc = await import('./lib/wallet/swarm-connect.js');
    // Settled by closing the app; the prompt only has to be on screen.
    new Promise((resolve, reject) =>
      sc.showSwarmPublishApproval(
        'http://localhost:8000',
        { data: new Uint8Array(2), owner },
        resolve,
        reject,
        'swarm_publishSingleOwnerChunk'
      )
    ).catch(() => {});
  }, OWNER);

  const row = window.locator('#swarm-publish-owner-row');
  await expect(row).toBeVisible();
  await expect(window.locator('#swarm-publish-owner')).toHaveText(OWNER);

  const layout = await window.evaluate(() => {
    const label = document.querySelector('#swarm-publish-owner-row .swarm-publish-label');
    const value = document.getElementById('swarm-publish-owner');
    const type = document.getElementById('swarm-publish-type');
    const labelBox = label.getBoundingClientRect();
    const valueBox = value.getBoundingClientRect();
    return {
      gap: valueBox.left - labelBox.right,
      labelClipped: label.scrollWidth > label.clientWidth + 1,
      wraps: valueBox.height > labelBox.height * 1.5,
      // On the value's first line, not centred between its two.
      labelTopOffset: labelBox.top - valueBox.top,
      valueFont: getComputedStyle(value).fontFamily,
      valueSize: getComputedStyle(value).fontSize,
      typeFont: getComputedStyle(type).fontFamily,
      typeSize: getComputedStyle(type).fontSize,
    };
  });

  // The case under test: an address long enough to wrap in the sidebar.
  expect(layout.wraps).toBe(true);
  expect(layout.gap).toBeGreaterThanOrEqual(8);
  expect(layout.labelClipped).toBe(false);
  expect(Math.abs(layout.labelTopOffset)).toBeLessThan(4);
  expect(layout.valueFont).toBe(layout.typeFont);
  expect(layout.valueSize).toBe(layout.typeSize);
  await row.screenshot({ path: 'test-results/swarm-publish-owner-row.png' });
});

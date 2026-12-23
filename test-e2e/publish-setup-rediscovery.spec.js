// Publish setup while Ant is still rediscovering the batches its wallet owns
// (#510, #484). Since Ant v0.5.58, `/health.chainReady` no longer waits for
// that scan, so `GET /stamps` can be empty for a wallet that owns storage.
// Since v0.5.59 antd reports the scan in `/health.walletScan`; the setup
// screen must say it is still looking, with the progress Ant reports,
// instead of offering a plan.
//
// The harness runs no node: this runs the real publish setup service against
// a fake antd in the main process (whose `/health` the test sets, with the
// bodies a live antd v0.5.59 served), and the real setup screen in the
// chrome. Set PUBLISH_SHOTS_DIR to keep a screenshot of each state in both
// themes.

const path = require('path');
const { test, expect } = require('./fixtures');
const { startFakeAnt, wireRealService } = require('./publish-setup-fixtures');

// What the fake antd's `/health` (and, optionally, `/stamps`) now answers.
// Re-probes at once rather than waiting for the watch's next tick.
async function setNode(electronApp, { walletScan, version = 'antd/0.5.59', stamps } = {}) {
  await electronApp.evaluate(
    async (_e, next) => {
      const { state } = globalThis.__fakeAnt;
      state.health = {
        status: 'ok',
        version: next.version,
        apiVersion: '7.2.0',
        chainReady: true,
        ...(next.walletScan ? { walletScan: next.walletScan } : {}),
      };
      if (next.stamps) state.stamps = next.stamps;
      await globalThis.__publishSetup?.refresh();
    },
    { walletScan, version, stamps }
  );
}

async function advanceClock(electronApp, ms) {
  await electronApp.evaluate(async (_e, by) => {
    globalThis.__clockOffset = (globalThis.__clockOffset || 0) + by;
    await globalThis.__publishSetup?.refresh();
  }, ms);
}

const FROM = 16514506;
const HEAD = 48603825;
const scanning = (scannedThrough) => ({
  state: 'scanning',
  from: FROM,
  scannedThrough,
  head: HEAD,
});

async function openSetup(window) {
  await expect
    .poll(() =>
      window.evaluate(async () => {
        const sidebar = await import('./lib/sidebar.js');
        sidebar.open();
        return sidebar.isVisible();
      })
    )
    .toBe(true);
  await window.evaluate(async () => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    walletState.identityView = document.getElementById('sidebar-identity');
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
    const { openPublishSetup } = await import('./lib/wallet/publish-setup.js');
    await openPublishSetup();
  });
  await expect(window.locator('#sidebar-publish-setup')).toBeVisible();
}

// The Storage screen, which lists the node's batches.
async function openStorage(window) {
  await expect
    .poll(() =>
      window.evaluate(async () => {
        const sidebar = await import('./lib/sidebar.js');
        sidebar.open();
        return sidebar.isVisible();
      })
    )
    .toBe(true);
  await window.evaluate(async () => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    walletState.identityView = document.getElementById('sidebar-identity');
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
    const { openStampManager } = await import('./lib/wallet/stamp-manager.js');
    await openStampManager();
  });
  await expect(window.locator('#sidebar-stamp-manager')).toBeVisible();
}

// The Nodes tab's Swarm card, whose publishing button is the usual way in.
async function openNodesTab(window) {
  await expect
    .poll(() =>
      window.evaluate(async () => {
        const sidebar = await import('./lib/sidebar.js');
        sidebar.open();
        return sidebar.isVisible();
      })
    )
    .toBe(true);
  // sidebar.isVisible() is true from the moment the sidebar starts its 0.2 s
  // width transition (sidebar.css), and the tab buttons are flex children that
  // move and grow with it: a click sent mid-transition can land on the tab bar
  // beside the Nodes tab and switch nothing (#1346). Let it finish opening.
  await window.evaluate(() =>
    Promise.allSettled(
      document
        .getElementById('sidebar')
        .getAnimations()
        .map((a) => a.finished)
    )
  );
  await window.evaluate(async () => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    walletState.viewMode = 'identity';
    walletState.identityView = document.getElementById('sidebar-identity');
    // The harness profile has no identity, so the setup CTA is up; the real
    // app shows the identity view here.
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');
    document.getElementById('sidebar-identity')?.classList.remove('hidden');
    document.querySelector('.sidebar-tabs')?.classList.remove('hidden');
  });
  await window.click('.sidebar-tab[data-tab="nodes"]');
  await expect(window.locator('#node-card-swarm')).toBeVisible();
}

async function shoot(window, label) {
  const dir = process.env.PUBLISH_SHOTS_DIR;
  if (!dir) return;
  for (const theme of ['dark', 'light']) {
    await window.evaluate((t) => {
      if (t === 'light') document.documentElement.setAttribute('data-theme', 'light');
      else document.documentElement.removeAttribute('data-theme');
    }, theme);
    await window.locator('#sidebar').screenshot({ path: path.join(dir, `${theme}-${label}.png`) });
  }
  await window.evaluate(() => document.documentElement.removeAttribute('data-theme'));
}

const nodeText = (window) => window.locator('#publish-setup-node-text');
const planList = (window) => window.locator('#publish-setup-plans');

test.describe('Publish setup during Ant batch rediscovery (#510, #484)', () => {
  test.afterEach(async ({ electronApp }) => {
    await electronApp.evaluate(() => {
      globalThis.__publishSetup?.dispose();
      globalThis.__fakeAnt?.server.close();
      globalThis.__clockOffset = 0;
    });
  });

  test('looks for existing storage with the progress Ant reports, then shows what it found', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, {
      walletScan: { state: 'pending', from: null, scannedThrough: null, head: null },
    });
    await wireRealService(electronApp);
    await openSetup(window);

    await expect(nodeText(window)).toHaveText(
      'Looking for your existing storage… Once it ends, Freedom says what your node lists before any plan.'
    );
    await expect(planList(window)).toBeHidden();

    await setNode(electronApp, { walletScan: scanning(32_000_000) });
    await expect(nodeText(window)).toHaveText(
      'Looking for your existing storage… 48% checked. Once it ends, Freedom says what your node lists before any plan.'
    );
    await expect(planList(window)).toBeHidden();
    await expect(window.locator('#publish-setup-node-action')).toBeHidden();
    await shoot(window, 'scanning');

    await setNode(electronApp, { walletScan: scanning(44_000_000) });
    await expect(nodeText(window)).toHaveText(/^Looking for your existing storage… 85% checked\./);

    // Done: the batch it found is registered, so /stamps lists it.
    await setNode(electronApp, {
      walletScan: { state: 'done', from: FROM, scannedThrough: HEAD - 1024, head: HEAD },
      stamps: [{ batchID: 'aa'.repeat(32), usable: true, utilization: 0, depth: 20 }],
    });
    await expect(window.locator('#publish-setup-ready')).toBeVisible();
    await expect(window.locator('#publish-setup-ready-text')).toHaveText(
      'Ready to publish. 1 storage batch available.'
    );
    await expect(planList(window)).toBeHidden();
    await shoot(window, 'found');
  });

  // Codex round 30: Ant v0.5.81 reports the scan finished before it looks
  // for storage another address (a site) bought for this wallet, so the
  // empty list is what the node lists now: said before any plan, the plans
  // an explicit choice. The batch that then appears is ready.
  test('a finished scan that found nothing says what the node lists now, the plans by choice; a batch a site bought then appears', async ({ electronApp, window }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, { walletScan: scanning(20_000_000) });
    await wireRealService(electronApp);
    await openSetup(window);
    await expect(nodeText(window)).toHaveText(/Looking for your existing storage…/);

    await setNode(electronApp, {
      walletScan: { state: 'confirming', from: FROM, scannedThrough: HEAD, head: HEAD },
    });
    await expect(window.locator('#publish-setup-ready-text')).toHaveText(
      'Your node lists no storage for this wallet now. If this wallet had storage before, check Storage first: storage a site bought for it can still appear after a restore, as the node looks for that after its own search, which can take several minutes. Otherwise, see the storage plans.'
    );
    await expect(planList(window)).toBeHidden();
    await expect(window.locator('#publish-setup-buy-more')).toHaveText('See Storage Plans');
    await expect(window.locator('#publish-setup-manage')).toBeVisible();
    await shoot(window, 'none-listed');

    // Minutes later the second search registers the batch a site bought:
    // ready, with nothing bought.
    await setNode(electronApp, {
      walletScan: { state: 'done', from: FROM, scannedThrough: HEAD, head: HEAD },
      stamps: [{ batchID: 'bb'.repeat(32), usable: true, utilization: 0, depth: 20 }],
    });
    await expect(window.locator('#publish-setup-ready-text')).toHaveText(
      'Ready to publish. 1 storage batch available.'
    );
    await expect(planList(window)).toBeHidden();

    // A fresh profile's empty list: the plans by explicit choice.
    await setNode(electronApp, { stamps: [] });
    await expect(window.locator('#publish-setup-buy-more')).toHaveText('See Storage Plans');
    await window.locator('#publish-setup-buy-more').click();
    await expect(planList(window)).toBeVisible();
    await expect(window.locator('#publish-plan-list .stamp-preset-btn')).toHaveCount(3);
  });

  test('a scan Ant is retrying stays held, without a restart that would start it over', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, {
      walletScan: {
        state: 'retrying',
        from: FROM,
        scannedThrough: 24_000_000,
        head: HEAD,
        error: 'http: error sending request for url (<url>)',
      },
    });
    await wireRealService(electronApp);
    await openSetup(window);

    await expect(nodeText(window)).toHaveText(
      /^Looking for your existing storage… 23% checked\. Gnosis Chain did not answer, so the Swarm node is trying again\./
    );
    await expect(window.locator('#publish-setup-node-action')).toBeHidden();
    await expect(planList(window)).toBeHidden();
    await shoot(window, 'retrying');
  });

  test('a scan that keeps failing without reading a block offers a check after 30 minutes, the plans only as an explicit choice with the warning', async ({
    electronApp,
    window,
  }) => {
    const retrying = {
      state: 'retrying',
      from: FROM,
      scannedThrough: 24_000_000,
      head: HEAD,
      error: 'RPC quorum needs 2 endpoints',
    };
    await startFakeAnt(electronApp);
    await setNode(electronApp, { walletScan: retrying });
    await wireRealService(electronApp);
    await openSetup(window);
    await expect(nodeText(window)).toHaveText(/trying again/);
    await expect(planList(window)).toBeHidden();

    await advanceClock(electronApp, 29 * 60_000);
    await expect(nodeText(window)).toHaveText(/trying again/);
    await expect(planList(window)).toBeHidden();

    await advanceClock(electronApp, 2 * 60_000);
    // A check first: the warning and Manage Storage, the plans behind an
    // explicit choice (#1571).
    await expect(window.locator('#publish-setup-ready-text')).toHaveText(
      /^The Swarm node could not finish looking for storage this wallet already owns/
    );
    await expect(planList(window)).toBeHidden();
    await expect(window.locator('#publish-setup-buy-more')).toHaveText('See Storage Plans Anyway');
    await window.locator('#publish-setup-buy-more').click();
    await expect(planList(window)).toBeVisible();
    await expect(window.locator('#publish-setup-plans-warning-text')).toHaveText(
      /^The Swarm node could not finish looking for storage this wallet already owns/
    );
    await expect(window.locator('#publish-plan-list .stamp-preset-btn')).toHaveCount(3);
    await shoot(window, 'retrying-stalled');
  });

  test('the storage screen shows the search instead of "no storage yet", until it ends', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, { walletScan: scanning(32_000_000) });
    await wireRealService(electronApp);
    // The node's list, read and empty: the empty state is said only on a
    // list that was read (#1571). `__siteBatch`: the batch a site bought,
    // listed once the node's second search registers it (round 30).
    await electronApp.evaluate(({ ipcMain }) => {
      globalThis.__siteBatch = null;
      ipcMain.removeHandler('swarm:get-stamps');
      ipcMain.handle('swarm:get-stamps', () => ({ success: true, stamps: globalThis.__siteBatch ? [globalThis.__siteBatch] : [] }));
    });
    await openStorage(window);

    const status = window.locator('#stamp-scan-status');
    const empty = window.locator('#stamp-list-empty');
    await expect(status).toHaveText(
      'Looking for your existing storage… 48% checked. Storage this wallet already owns is listed here once found.'
    );
    await expect(empty).toBeHidden();
    await expect(window.locator('#stamp-scan-warning')).toBeHidden();
    await shoot(window, 'storage-scanning');

    await setNode(electronApp, { walletScan: scanning(44_000_000) });
    await expect(status).toHaveText(/^Looking for your existing storage… 85% checked\./);

    // It found nothing: at once, what the node lists now, that a site's
    // storage can still appear, and Check Again (round 30).
    await setNode(electronApp, {
      walletScan: { state: 'done', from: FROM, scannedThrough: HEAD, head: HEAD },
    });
    await expect(empty).toBeVisible();
    await expect(empty).toHaveText(/^\s*Your node lists no storage for this wallet now\. If this wallet had storage\s+before, storage a site bought for it can still appear after a restore/);
    await expect(window.locator('#stamp-list-recheck')).toBeVisible();
    await expect(window.locator('#stamp-buy-another-btn')).toHaveText('Buy Storage');
    await expect(status).toBeHidden();
    await shoot(window, 'storage-none');

    // The site's batch registers: main counts it, the list shows it, and the
    // empty state goes, with nothing bought.
    await electronApp.evaluate(() => {
      globalThis.__siteBatch = { batchId: 'bb'.repeat(32), usable: true, sizeBytes: 1e9, usagePercent: 0, ttlSeconds: 30 * 86400, ttlKnown: true, expiresApprox: null, depth: 20, takesNewStamps: true, publishable: true, full: false, fundedBy: 'https://storage.example' };
    });
    await setNode(electronApp, {
      walletScan: { state: 'done', from: FROM, scannedThrough: HEAD, head: HEAD },
      stamps: [{ batchID: 'bb'.repeat(32), usable: true, utilization: 0, depth: 20 }],
    });
    await expect(window.locator('#stamp-batch-list .stamp-batch-card')).toHaveCount(1);
    await expect(empty).toBeHidden();
    await expect(window.locator('#stamp-list-recheck')).toBeHidden();
  });

  test('a wallet with storage never reads "no storage yet" while the list loads', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    const batch = { batchID: 'aa'.repeat(32), usable: true, utilization: 0, depth: 20 };
    await setNode(electronApp, {
      walletScan: { state: 'done', from: FROM, scannedThrough: HEAD, head: HEAD },
      stamps: [batch],
    });
    await wireRealService(electronApp);
    // A slow node: the Storage screen's list request waits on the test.
    await electronApp.evaluate(({ ipcMain }) => {
      globalThis.__heldStamps = [];
      ipcMain.removeHandler('swarm:get-stamps');
      ipcMain.handle('swarm:get-stamps', () => {
        return new Promise((resolve) => {
          globalThis.__heldStamps.push(() =>
            resolve(
              globalThis.__failStamps
                ? { success: false, error: 'node unreachable' }
                : {
                    success: true,
                    stamps: [
                      {
                        batchId: 'aa'.repeat(32),
                        usable: true,
                        sizeBytes: 1e9,
                        usagePercent: 0,
                        // Drifts like stamp-service's normalizeBatch: a lower ttl
                        // and a fresh expiry estimate on every call.
                        ttlSeconds: 30 * 86400 + 3600 - globalThis.__heldStamps.length,
                        expiresApprox: new Date().toISOString(),
                        depth: 20,
                      },
                    ],
                  }
            )
          );
        });
      });
    });
    await openStorage(window);

    const empty = window.locator('#stamp-list-empty');
    const cards = window.locator('#stamp-batch-list .stamp-batch-card');
    await expect
      .poll(() => electronApp.evaluate(() => globalThis.__heldStamps.length))
      .toBeGreaterThan(0);
    await expect(window.locator('#stamp-scan-status')).toBeHidden();
    await expect(empty).toBeHidden();
    await expect(cards).toHaveCount(0);
    // A first visit shows the spinner in place of the list (#595).
    const loading = window.locator('#stamp-list-loading');
    await expect(loading).toBeVisible();
    await expect(loading).toHaveText('Loading your storage…');
    await shoot(window, 'storage-loading');

    await electronApp.evaluate(() => {
      for (const release of globalThis.__heldStamps.splice(0)) release();
    });
    await expect(cards).toHaveCount(1);
    await expect(empty).toBeHidden();
    await expect(loading).toBeHidden();
    await expect(window.locator('#stamp-buy-another-btn')).toHaveText('Buy More Storage');
    await shoot(window, 'storage-loaded');

    // A return visit lists the cached batches at once, under the spinner.
    await window.evaluate(async () => {
      const { closeStampManager } = await import('./lib/wallet/stamp-manager.js');
      closeStampManager();
    });
    await openStorage(window);
    await expect
      .poll(() => electronApp.evaluate(() => globalThis.__heldStamps.length))
      .toBeGreaterThan(0);
    await expect(cards).toHaveCount(1);
    await expect(empty).toBeHidden();
    await expect(loading).toHaveText('Checking for changes…');
    await expect(window.locator('#stamp-buy-another-btn')).toHaveText('Buy More Storage');
    // The cached card may be stale: its actions wait for the fresh list.
    const keepLonger = cards.locator('.stamp-batch-action-btn', { hasText: 'Keep Longer' });
    await expect(keepLonger).toBeDisabled();
    await shoot(window, 'storage-refreshing');
    const card = await cards.first().elementHandle();

    await electronApp.evaluate(() => {
      for (const release of globalThis.__heldStamps.splice(0)) release();
    });
    await expect(loading).toBeHidden();
    await expect(cards).toHaveCount(1);
    // The same list came back: the card stays (it is not rebuilt), now live.
    await expect(keepLonger).toBeEnabled();
    expect(await card.evaluate((node) => node.isConnected)).toBe(true);
    const stale = window.locator('#stamp-list-stale');
    await expect(stale).toBeHidden();

    // A return visit whose refresh fails keeps the cached card, says the
    // list may be out of date, and leaves its actions off.
    await window.evaluate(async () => {
      const { closeStampManager } = await import('./lib/wallet/stamp-manager.js');
      closeStampManager();
    });
    await electronApp.evaluate(() => {
      globalThis.__failStamps = true;
    });
    await openStorage(window);
    await expect
      .poll(() => electronApp.evaluate(() => globalThis.__heldStamps.length))
      .toBeGreaterThan(0);
    await expect(stale).toBeHidden();
    await electronApp.evaluate(() => {
      for (const release of globalThis.__heldStamps.splice(0)) release();
    });
    await expect(loading).toBeHidden();
    await expect(cards).toHaveCount(1);
    await expect(empty).toBeHidden();
    await expect(stale).toBeVisible();
    await expect(stale).toContainText('may be out of date');
    await expect(keepLonger).toBeDisabled();
    await shoot(window, 'storage-stale');

    // getState fails before the list does: nothing is left to name the
    // wallet, so the screen says the list couldn't be checked instead of
    // loading forever (and draws no cards it can't match to a wallet).
    await window.evaluate(async () => {
      const { closeStampManager } = await import('./lib/wallet/stamp-manager.js');
      closeStampManager();
    });
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('swarm:setup-get-state');
      ipcMain.handle('swarm:setup-get-state', () => {
        throw new Error('setup state unavailable');
      });
    });
    await openStorage(window);
    await expect
      .poll(() => electronApp.evaluate(() => globalThis.__heldStamps.length))
      .toBeGreaterThan(0);
    await expect(loading).toHaveText('Loading your storage…');
    await electronApp.evaluate(() => {
      for (const release of globalThis.__heldStamps.splice(0)) release();
    });
    await expect(loading).toBeHidden();
    await expect(cards).toHaveCount(0);
    await expect(empty).toBeHidden();
    await expect(stale).toBeVisible();
    await shoot(window, 'storage-state-failed');
  });

  test('the storage screen shows the stalled-scan warning, with no claim that the wallet owns nothing', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, {
      walletScan: {
        state: 'retrying',
        from: FROM,
        scannedThrough: 24_000_000,
        head: HEAD,
        error: 'RPC quorum needs 2 endpoints',
      },
    });
    await wireRealService(electronApp);
    // A list read and empty: only the stalled search keeps "no storage yet" away.
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('swarm:get-stamps');
      ipcMain.handle('swarm:get-stamps', () => ({ success: true, stamps: [] }));
    });
    await openStorage(window);
    await expect(window.locator('#stamp-scan-status')).toHaveText(/trying again/);
    await expect(window.locator('#stamp-list-empty')).toBeHidden();
    await shoot(window, 'storage-retrying');

    await advanceClock(electronApp, 31 * 60_000);
    await expect(window.locator('#stamp-scan-warning-text')).toHaveText(
      /^The Swarm node could not finish looking for storage this wallet already owns/
    );
    await expect(window.locator('#stamp-scan-status')).toBeHidden();
    // A search that gave up is no proof of owning nothing (#1571).
    await expect(window.locator('#stamp-list-empty')).toBeHidden();
    await shoot(window, 'storage-stalled');
  });

  test('the node card shows the progress and opens setup', async ({ electronApp, window }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, { walletScan: scanning(32_000_000) });
    await wireRealService(electronApp);
    await openNodesTab(window);

    // Not a disabled "Checking Node Status…": the search can take minutes.
    const button = window.locator('#swarm-setup-btn');
    await expect(window.locator('#swarm-setup-hint')).toHaveText(
      'Looking for your existing storage… 48%'
    );
    await expect(button).toBeEnabled();
    await shoot(window, 'card-scanning');
    await button.click();
    await expect(window.locator('#sidebar-publish-setup')).toBeVisible();
    await expect(nodeText(window)).toHaveText(/48% checked/);
  });

  test('an Ant that does not report its scan (v0.5.58) falls back to a bounded hold', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, { version: 'antd/0.5.58' });
    await wireRealService(electronApp, { txCount: 7 });
    await openSetup(window);

    await expect(nodeText(window)).toHaveText('Looking for your existing storage…');
    await expect(planList(window)).toBeHidden();
    await shoot(window, 'fallback');
  });

  // A wallet that never sent a transaction skips the wait, yet a site may
  // have bought storage for it (Codex round 30): what the node lists now
  // first, then the plans by choice; the site's batch, once it appears, ready.
  test('a wallet that never sent a transaction skips the wait for the scan: what the node lists now, then the plans by choice', async ({
    electronApp,
    window,
  }) => {
    await startFakeAnt(electronApp);
    await setNode(electronApp, { walletScan: scanning(17_000_000) });
    await wireRealService(electronApp, { txCount: 0 });
    await openSetup(window);

    await expect(window.locator('#publish-setup-ready-text')).toHaveText(/^Your node lists no storage for this wallet now\. If this wallet had storage before, check Storage first/);
    await expect(planList(window)).toBeHidden();
    await shoot(window, 'new-wallet');
    await window.locator('#publish-setup-buy-more').click();
    await expect(planList(window)).toBeVisible();
    await expect(window.locator('#publish-plan-list .stamp-preset-btn')).toHaveCount(3);

    // The site's batch appears, with no purchase between: ready.
    await setNode(electronApp, {
      walletScan: scanning(17_000_000),
      stamps: [{ batchID: 'bb'.repeat(32), usable: true, utilization: 0, depth: 20 }],
    });
    await openSetup(window);
    await expect(window.locator('#publish-setup-ready-text')).toHaveText('Ready to publish. 1 storage batch available.');
  });
});

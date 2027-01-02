// Manual send with a hardware account — once Confirm is pressed the
// signature lives on the device and cannot be recalled, so the send screen
// owns the sidebar until the device answers, and no prompt covers it: while
// the Ledger signs, main holds the window's approvals panel
// (approvals-document.js `holdForDeviceWait`), and a site's request, or one
// of the wallet's own, waits off screen, counted on the wallet button, and
// shows once the Ledger is done, covering the sidebar as every prompt does.
// The panel never stands beside the sidebar.
//
// Driven through the real renderer screen and main's own
// `wallet:send-transaction`: the nonce reservation, the core Ledger
// backend's signer, the real freedom-cored's `sign.transaction` on its
// device lane, main's relay, and a fake HID device behind it
// (ledger-hid-fixture.js) that waits for the user at the transaction's last
// piece. The account's pending nonce and the broadcast are stand-ins, so
// nothing reaches a network. The send's own confirmation is decided in the
// window's approvals panel (freedom-core design 0011), which needs the
// Ledger account in main's wallet list.

const { Wallet } = require('ethers');
const {
  test,
  expect,
  approvalsPage,
  approvalsState,
  chromeWindowId,
  decideInPanel,
  inGuest,
  openTab,
  repoRoot,
} = require('./approvals-fixtures');
const { fakeLedgerHid, ledgerHidApprove, ledgerHidEvents, ledgerHidHeld, ledgerHidReject } = require('./ledger-hid-fixture');

const RECIPIENT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const PAGE = `bzz://${'c'.repeat(64)}`;

// Opens the send screen on a Ledger account with a recipient and amount
// pre-filled, exactly as the `ethereum:` tip-link entry point does.
async function openSendOnLedger(window, recipient, ledger) {
  await window.evaluate(async ({ ledger, recipient }) => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    const sidebar = await import('./lib/sidebar.js');
    const send = await import('./lib/wallet/send.js');
    sidebar.open();
    // The harness profile has no identity, so the setup CTA is up; the real
    // app shows the identity view here. Hide it so the screenshots show
    // what a user with a wallet would actually see.
    document.getElementById('sidebar-setup-cta')?.classList.add('hidden');

    walletState.viewMode = 'identity';
    walletState.fullAddresses.wallet = ledger.address;
    // The account type is what makes the screen skip the vault-unlock gate
    // and wait on the device instead of the network.
    walletState.derivedWallets = [ledger];
    walletState.activeWalletIndex = ledger.index;
    walletState.selectedChainId = 8453;
    walletState.registeredChains = {
      8453: { chainId: 8453, name: 'Base', nativeSymbol: 'ETH' },
    };
    walletState.registeredTokens = {
      'base-native': {
        chainId: 8453, symbol: 'ETH', name: 'Ether', decimals: 18, address: null, builtin: true,
      },
    };
    walletState.currentBalances = {
      'base-native': { formatted: '1.0', symbol: 'ETH' },
    };

    send.openSend({ recipient, chainId: 8453 });
  }, { ledger, recipient });

  await expect(window.locator('#sidebar-send')).toBeVisible();
  await window.fill('#send-amount', '0.001');
  await window.click('#send-continue-btn');
  await expect(window.locator('#send-review-view')).toBeVisible();
}

// LDG-3's PR 10 (freedom-core design 0016, "Deadlines, cancel and
// unplugging", deviation `cancel`): the send screen's Ledger state has a
// Cancel. Here the send is real from the
// screen to the device: main's own `wallet:send-transaction`, the nonce
// reservation, the core Ledger backend's signer, the real freedom-cored's
// `sign.transaction` on its device lane, main's relay, and a fake HID
// device behind it (ledger-hid-fixture.js) that waits for the user at the
// transaction's last piece. Only the account's pending nonce is read from a
// stand-in, so nothing reaches a network.
const LEDGER_KEY = '0x' + '4c'.repeat(32); // a test key, never funded
const CORE_LEDGER = {
  index: 1000000,
  name: 'Ledger 1',
  address: new Wallet(LEDGER_KEY).address,
  type: 'ledger',
  path: "44'/60'/0'/0/0",
};
const NOTICE = 'Cancelled. If your Ledger still shows the request, reject it there.';

// The renderer's quotes, as the other tests here stub them, but the send
// left to main; and in main, the account's pending nonce (7) and a record
// of the nonce each Ledger signature was asked with.
function stubQuotesAndNonce(electronApp) {
  return electronApp.evaluate(({ ipcMain }, args) => {
    const replace = (channel, handler) => {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handler);
    };
    replace('wallet:parse-amount', () => ({ success: true, value: '1000000000000000' }));
    replace('wallet:estimate-gas', () => ({ success: true, gasLimit: '21000' }));
    replace('wallet:get-gas-price', () => ({
      success: true,
      type: 'legacy',
      gasPrice: '1000000000',
      effectiveGasPrice: '1000000000',
    }));
    replace('ens:resolve-reverse', () => ({ success: false }));
    replace('identity:get-status', () => ({ isUnlocked: true }));
    // Send reads the balances afresh when it opens (#1585): answer with the
    // ones openSendOnLedger seeds, not whatever the network says.
    replace('wallet:get-balances', () => ({
      success: true,
      balances: { 'base-native': { formatted: '1.0', symbol: 'ETH' } },
    }));
    replace('wallet:clear-balance-cache', () => ({ success: true }));
    const chainData = process.mainModule.require(`${args.root}/src/main/networks/chain-data`);
    const read = chainData.request;
    chainData.request = (chainId, method, params, options) =>
      method === 'eth_getTransactionCount'
        ? Promise.resolve({ result: '0x7', source: 'e2e' })
        : read(chainId, method, params, options);
    // A signed send goes nowhere: its broadcast is answered here.
    const { keccak256 } = process.mainModule
      .require('module')
      .createRequire(`${args.root}/src/main/core/core-process.js`)('ethers');
    globalThis.__broadcasts = [];
    chainData.broadcastRawTransaction = (_chainId, raw) => {
      globalThis.__broadcasts.push(raw);
      return Promise.resolve({ result: keccak256(raw), source: 'e2e' });
    };
    const { vaultBackend } = process.mainModule.require(`${args.root}/src/main/core/vault-backend`);
    const sign = vaultBackend.sign.transaction;
    globalThis.__ledgerNonces = [];
    vaultBackend.sign.transaction = function (key, tx, options) {
      if (key?.kind === 'ledger') globalThis.__ledgerNonces.push(tx.nonce);
      return sign.call(this, key, tx, options);
    };
  }, { root: repoRoot });
}

test.describe('a Ledger through the core (LDG-3)', () => {
  test.use({
    vaultWallets: { wallets: [CORE_LEDGER], activeWalletIndex: CORE_LEDGER.index },
  });

  // A page's request goes through main to the panel, which covers the open
  // sidebar (0011 APS-2). While the Ledger signs, it waits off screen: the
  // send screen's "Confirm on your Ledger" and its Cancel are never covered.
  test('a prompt that comes while the Ledger signs shows only after it, covering the sidebar; the panel never stands beside it', async ({
    electronApp,
    window,
    harness,
  }) => {
    test.setTimeout(120_000);
    const space = window.locator('[data-test="approvals-space"]');
    const count = window.locator('[data-test="wallet-prompt-count"]');
    const sidebarInert = () => window.locator('#sidebar').evaluate((el) => el.inert);
    await stubQuotesAndNonce(electronApp);
    await fakeLedgerHid(electronApp, LEDGER_KEY);
    await openSendOnLedger(window, RECIPIENT, CORE_LEDGER);
    const windowId = await chromeWindowId(electronApp);
    const panelState = async () => (await approvalsState(electronApp))[windowId];

    // The send's own confirmation covers the sidebar: one column, not two.
    await window.click('#send-confirm-btn');
    const panel = await approvalsPage(electronApp);
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await expect(space).not.toHaveClass(/open/);
    await expect.poll(sidebarInert).toBe(true);
    await decideInPanel(electronApp, { panel });
    await expect(window.locator('#send-pending-view .send-pending-title')).toHaveText('Confirm on your Ledger');
    await expect.poll(() => ledgerHidHeld(electronApp), { timeout: 30_000 }).toBe(1);
    // Main's own send holds the window's panel while the device signs.
    await expect.poll(async () => (await panelState()).deviceWaits).toBe(1);
    await expect.poll(sidebarInert).toBe(false);

    // A page in front asks, through main, while the device waits.
    await harness.setContentFixture(`${PAGE}/`, {
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>page</title><script>
        window.__asked = {};
        window.__ask = (tag, view) => {
          window.__asked[tag] = { pending: true };
          window.swarm.request({ method: 'swarm_readChunk', params: { tag, view } }).then(
            (ok) => { window.__asked[tag] = { ok }; },
            (e) => { window.__asked[tag] = { code: e && e.code }; }
          );
          return true;
        };
        window.__ready = true;
      </script><h1>page</h1>`,
    });
    await electronApp.evaluate(() => {
      globalThis.__FREEDOM_TEST_PAGE_REQUESTS__.setDispatch(async (context) => {
        const { view } = context.params || {};
        const decision = await context.prompt({ kind: 'test.prompt', view });
        return decision.approve === true ? { result: 'approved' } : { error: { code: 4001, message: 'User rejected the request' } };
      });
    });
    const guest = await openTab(electronApp, window, `${PAGE}/`);
    await inGuest(electronApp, guest, `window.__ask('p1', ${JSON.stringify({ title: 'p1', message: 'About p1', rows: [] })})`);

    // It waits off screen: counted on the wallet button, the panel hidden,
    // nothing beside the sidebar, whose Cancel stays in view and in reach.
    await expect(count).toHaveText('1');
    await expect.poll(async () => (await panelState()).queued).not.toBeNull();
    expect(await panelState()).toMatchObject({ visible: false, shown: null });
    await expect(space).not.toHaveClass(/open/);
    expect(await sidebarInert()).toBe(false);
    await expect(window.locator('#send-pending-cancel')).toBeEnabled();
    expect(await inGuest(electronApp, guest, 'window.__asked.p1')).toEqual({ pending: true });

    // One of the wallet's own prompts while the device waits (as a Safe
    // execution's fee is asked, `guest: null`): it waits too.
    await window.evaluate(() => {
      window.wallet
        .confirmSigning(
          'wallet-send',
          null,
          {
            chainId: 100,
            to: '0x2222222222222222222222222222222222222222',
            value: '1000000000000000',
            data: '0x',
            gasLimit: '21000',
            gasPrice: '1000000000',
          },
          // The token its amount is in, as the Send form names it
          // (freedom-core #784): Gnosis Chain's native xDAI.
          { asset: { chainId: 100, address: null, decimals: 18, symbol: 'xDAI' } }
        )
        .catch(() => {});
    });
    await expect(count).toHaveText('2');
    expect(await panelState()).toMatchObject({ visible: false, shown: null });

    // Cancel: the device let go, and the oldest prompt shows, covering the
    // sidebar as always.
    await window.click('#send-pending-cancel');
    await expect(window.locator('#send-error-view .send-error-title')).toHaveText('Not sent');
    await expect(panel.locator('#body .field-value').first()).toHaveText('p1');
    await expect(space).not.toHaveClass(/open/);
    await expect.poll(sidebarInert).toBe(true);
    expect((await panelState()).deviceWaits).toBe(0);
    await decideInPanel(electronApp, { approve: false, panel });
    await expect.poll(() => inGuest(electronApp, guest, 'window.__asked.p1')).toEqual({ code: 4001 });
    // Then the wallet's own, in turn.
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await decideInPanel(electronApp, { approve: false, panel });
    await expect(count).toBeHidden();
    await expect.poll(sidebarInert).toBe(false);

    // The other way out: the user confirms on the device. A prompt that came
    // meanwhile shows once the device has signed.
    await window.click('#send-retry-btn');
    await expect(window.locator('#send-input-view')).toBeVisible();
    await window.click('#send-continue-btn');
    await expect(window.locator('#send-review-view')).toBeVisible();
    await window.click('#send-confirm-btn');
    await decideInPanel(electronApp, { panel, heading: 'Confirm Send' });
    await expect.poll(() => ledgerHidHeld(electronApp), { timeout: 30_000 }).toBe(2);
    await expect.poll(async () => (await panelState()).deviceWaits).toBe(1);
    await inGuest(electronApp, guest, `window.__ask('p2', ${JSON.stringify({ title: 'p2', message: 'About p2', rows: [] })})`);
    await expect(count).toHaveText('1');
    expect(await panelState()).toMatchObject({ visible: false, shown: null });
    await ledgerHidApprove(electronApp);
    await expect(window.locator('#send-success-view')).toBeVisible({ timeout: 30_000 });
    expect(await electronApp.evaluate(() => globalThis.__broadcasts.length)).toBe(1);
    await expect(panel.locator('#body .field-value').first()).toHaveText('p2');
    await expect(space).not.toHaveClass(/open/);
    await expect.poll(sidebarInert).toBe(true);
    await decideInPanel(electronApp, { approve: false, panel });
    await expect.poll(() => inGuest(electronApp, guest, 'window.__asked.p2')).toEqual({ code: 4001 });
    await expect.poll(sidebarInert).toBe(false);

    // And when the device ends it with an error (the user rejects it there):
    // the hold goes with the failed send, and the waiting prompt shows.
    await window.click('#send-done-btn').catch(() => {});
    await openSendOnLedger(window, RECIPIENT, CORE_LEDGER);
    await window.click('#send-confirm-btn');
    await decideInPanel(electronApp, { panel, heading: 'Confirm Send' });
    await expect.poll(() => ledgerHidHeld(electronApp), { timeout: 30_000 }).toBe(3);
    await inGuest(electronApp, guest, `window.__ask('p3', ${JSON.stringify({ title: 'p3', message: 'About p3', rows: [] })})`);
    await expect(count).toHaveText('1');
    expect(await panelState()).toMatchObject({ visible: false, shown: null });
    await ledgerHidReject(electronApp);
    await expect(window.locator('#send-error-view')).toBeVisible({ timeout: 30_000 });
    await expect(panel.locator('#body .field-value').first()).toHaveText('p3');
    expect((await panelState()).deviceWaits).toBe(0);
    await decideInPanel(electronApp, { approve: false, panel });
    await expect.poll(() => inGuest(electronApp, guest, 'window.__asked.p3')).toEqual({ code: 4001 });
  });

  test('Cancel while the Ledger waits: the device let go, nothing sent, the nonce released', async ({
    electronApp,
    window,
  }) => {
    test.setTimeout(120_000);
    await stubQuotesAndNonce(electronApp);
    await fakeLedgerHid(electronApp, LEDGER_KEY);
    await openSendOnLedger(window, RECIPIENT, CORE_LEDGER);

    await window.click('#send-confirm-btn');
    const panel = await approvalsPage(electronApp);
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await decideInPanel(electronApp, { panel });

    // The device waits for the user: the screen says so, and offers Cancel.
    await expect(window.locator('#send-pending-view .send-pending-title')).toHaveText('Confirm on your Ledger');
    await expect.poll(() => ledgerHidHeld(electronApp), { timeout: 30_000 }).toBe(1);
    const cancel = window.locator('#send-pending-cancel');
    await expect(cancel).toBeVisible();
    await expect(cancel).toHaveText('Cancel');
    await expect(window.locator('#send-back')).toBeDisabled();
    // Main's own send holds the window's panel while the device waits.
    const windowId = await chromeWindowId(electronApp);
    expect((await approvalsState(electronApp))[windowId].deviceWaits).toBe(1);
    await window.screenshot({ path: 'test-results/send-ledger-core-waiting.png' });

    await cancel.click();
    await expect(window.locator('#send-error-view')).toBeVisible();
    await expect(window.locator('#send-error-view .send-error-title')).toHaveText('Not sent');
    await expect(window.locator('#send-error-text')).toHaveText(NOTICE);
    await expect(window.locator('#send-back')).toBeEnabled();
    // The send has ended: the panel is free again.
    expect((await approvalsState(electronApp))[windowId].deviceWaits).toBe(0);
    await window.screenshot({ path: 'test-results/send-ledger-core-cancelled.png' });

    // Main let go of the device at once, with the exchange in flight, and
    // nothing reached it after.
    const events = await ledgerHidEvents(electronApp);
    const detach = events.findIndex((e) => e.type === 'detach');
    expect(events[detach]).toEqual({ type: 'detach', device: 1, inFlight: true });
    expect(events.slice(detach + 1).filter((e) => e.type === 'exchange')).toEqual([]);

    // The nonce went back: the same send again takes nonce 7 at once (a held
    // reservation would keep it waiting), on a fresh device; Cancel again.
    await window.click('#send-retry-btn');
    await expect(window.locator('#send-input-view')).toBeVisible();
    await window.click('#send-continue-btn');
    await expect(window.locator('#send-review-view')).toBeVisible();
    await window.click('#send-confirm-btn');
    await decideInPanel(electronApp, { panel });
    await expect.poll(() => ledgerHidHeld(electronApp), { timeout: 30_000 }).toBe(2);
    expect((await electronApp.evaluate(() => globalThis.__ledgerNonces.slice())).map(Number)).toEqual([7, 7]);
    expect((await ledgerHidEvents(electronApp)).filter((e) => e.type === 'open')).toHaveLength(2);
    await window.locator('#send-pending-cancel').click();
    await expect(window.locator('#send-error-text')).toHaveText(NOTICE);
  });
});

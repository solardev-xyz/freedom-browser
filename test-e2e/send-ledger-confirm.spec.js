// Manual send with a hardware account — once Confirm is pressed the
// signature lives on the device and cannot be recalled, so the send screen
// owns the sidebar until the device answers. Every other approval surface
// takes the sidebar over via hideAllSubscreens(), so without the shared
// lock a dApp request (personal_sign, a permissionless eth_requestAccounts)
// paints over "Confirm on your Ledger" with Reject/Sign fully enabled: the
// user rejects what they believe the device is showing, then clears the
// still-live device prompt and the send broadcasts with no visible feedback.
//
// Driven through the real renderer screen: the main-process IPC the screen
// talks to is replaced for this app instance, and the send handler is left
// hanging to hold the UI in the device-prompt state. The send's own
// confirmation is decided in the window's approvals panel (freedom-core
// design 0011), which needs the Ledger account in main's wallet list. The
// page prompts below are sent to the chrome's own screens, which main uses
// only with the panel off (FREEDOM_APPROVALS_DOCUMENT=0, the rollback): they
// still must not take the sidebar from a live device confirmation.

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
const { fakeLedgerHid, ledgerHidEvents, ledgerHidHeld } = require('./ledger-hid-fixture');

const LEDGER = {
  index: 1000000,
  name: 'Ledger 1',
  address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
  type: 'ledger',
  path: "44'/60'/0'/0/0",
};

const RECIPIENT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

function stubMainIpc(electronApp) {
  return electronApp.evaluate(({ ipcMain }) => {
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
    replace('wallet:get-derived-wallets', () => ({
      success: true,
      wallets: [{
        index: 1000000,
        name: 'Ledger 1',
        address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        type: 'ledger',
      }],
    }));
    // Never settles on its own: this is the window where the device prompt
    // is up and the user is deciding.
    globalThis.__resolveLedgerSend = null;
    replace('wallet:send-transaction', () => new Promise((resolve) => {
      globalThis.__resolveLedgerSend = resolve;
    }));
  });
}

const SITE = { key: 'https://swap.example', label: 'https://swap.example' };
const PAGE = `bzz://${'c'.repeat(64)}`;

// A prompt main shows the chrome for a page's request, as main sends it.
function sendPagePrompt(electronApp, prompt) {
  return electronApp.evaluate(({ BrowserWindow }, message) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('page:prompt', message);
  }, prompt);
}

// Opens the send screen on a Ledger account with a recipient and amount
// pre-filled, exactly as the `ethereum:` tip-link entry point does.
async function openSendOnLedger(window, recipient, ledger = LEDGER) {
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

test.describe('with the Ledger account in main\'s wallet list', () => {
  test.use({ vaultWallets: { wallets: [LEDGER], activeWalletIndex: LEDGER.index } });

  test('a dApp request cannot take the sidebar from an in-flight send confirmation', async ({
    electronApp,
    window,
  }) => {
    await stubMainIpc(electronApp);
    await openSendOnLedger(window, RECIPIENT);

    await window.click('#send-confirm-btn');
    // Approved in the panel, with main's view of the send.
    const panel = await approvalsPage(electronApp);
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await expect(panel.locator('#body')).toContainText(LEDGER.address);
    await decideInPanel(electronApp, { panel });

    // The device prompt is up: the screen says so and Back is closed off.
    await expect(window.locator('#send-pending-view')).toBeVisible();
    await expect(window.locator('#send-pending-view .send-pending-title'))
      .toHaveText('Confirm on your Ledger');
    await expect(window.locator('#send-back')).toBeDisabled();
    // The core drives the Ledger, so its wait can be cancelled from here
    // (LDG-3's PR 10; this spec's last test runs that Cancel end to end).
    await expect(window.locator('#send-pending-cancel')).toBeVisible();
    await window.screenshot({ path: 'test-results/send-ledger-in-flight.png' });

    // Main now shows a page's signature, then its connect, while the device
    // prompt for the send is still up: each waits for the sidebar.
    await sendPagePrompt(electronApp, {
      handle: 'a'.repeat(64),
      guest: 1,
      kind: 'eth.sign',
      site: SITE,
      view: {
        method: 'personal_sign',
        message: { hex: '0xdeadbeef', rawHash: false },
        account: { index: LEDGER.index, type: 'ledger' },
        chain: { id: 8453 },
      },
    });
    await sendPagePrompt(electronApp, {
      handle: 'b'.repeat(64),
      guest: 1,
      kind: 'eth.connect',
      site: SITE,
      view: { accounts: [LEDGER], defaultIndex: LEDGER.index },
    });
    // Several of the waiting prompts' retries pass.
    await window.waitForTimeout(1000);

    // Neither screen took the sidebar; the send confirmation is untouched.
    await expect(window.locator('#sidebar-dapp-sign')).toBeHidden();
    await expect(window.locator('#sidebar-dapp-connect')).toBeHidden();
    await expect(window.locator('#sidebar-send')).toBeVisible();
    await expect(window.locator('#send-pending-view')).toBeVisible();
    await expect(window.locator('#send-back')).toBeDisabled();
    await window.screenshot({ path: 'test-results/send-ledger-dapp-request-refused.png' });

    // A stray Back click (or a tab switch / sidebar close, which both land on
    // closeSend) must not tear the screen down either.
    await window.evaluate(async () => {
      document.getElementById('send-back').click();
      const send = await import('./lib/wallet/send.js');
      send.closeSend();
    });
    await expect(window.locator('#sidebar-send')).toBeVisible();
    await expect(window.locator('#send-pending-view')).toBeVisible();

    // The device approves: the send reports success on its own screen, where
    // the user can actually see it.
    await electronApp.evaluate(() => {
      globalThis.__resolveLedgerSend({
        success: true,
        hash: '0xfeedface',
        explorerUrl: 'https://basescan.org/tx/0xfeedface',
        recorded: true,
      });
    });
    await expect(window.locator('#send-success-view')).toBeVisible();
    await expect(window.locator('#sidebar-send')).toBeVisible();
    await expect(window.locator('#send-back')).toBeEnabled();
    // The page's prompt still waits: the sidebar isn't back on the wallet.
    await window.waitForTimeout(600);
    await expect(window.locator('#sidebar-dapp-connect')).toBeHidden();
    await expect(window.locator('#sidebar-send')).toBeVisible();
    await window.screenshot({ path: 'test-results/send-ledger-success-visible.png' });
  });

  // With the panel on, a page's request goes through main to the panel, which
  // covers the open sidebar (0011 APS-2). While the sidebar holds a live
  // device wait, though, the panel shows beside it: covering it would hide
  // "Confirm on your Ledger" and its Cancel behind a prompt whose Reject
  // answers only the page.
  test('any other prompt shows beside the sidebar while a Ledger send waits, so its Cancel stays in reach', async ({
    electronApp,
    window,
    harness,
  }) => {
    test.setTimeout(120_000);
    const space = window.locator('[data-test="approvals-space"]');
    const sidebarInert = () => window.locator('#sidebar').evaluate((el) => el.inert);
    await stubMainIpc(electronApp);
    await openSendOnLedger(window, RECIPIENT);
    const windowId = await chromeWindowId(electronApp);

    // The send's own confirmation covers the sidebar: one column, not two.
    await window.click('#send-confirm-btn');
    const panel = await approvalsPage(electronApp);
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await expect(space).not.toHaveClass(/open/);
    await expect.poll(sidebarInert).toBe(true);
    await decideInPanel(electronApp, { panel });
    await expect(window.locator('#send-pending-cancel')).toBeVisible();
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
    await expect(panel.locator('#body .field-value').first()).toHaveText('p1');

    // The page makes room: the panel shows beside the sidebar, whose device
    // wait and Cancel stay in view and in reach.
    await expect(space).toHaveClass(/open/);
    const bounds = (await approvalsState(electronApp))[windowId].bounds;
    await expect
      .poll(async () => {
        const box = await window.locator('#send-pending-cancel').boundingBox();
        return box ? Math.round(box.x + box.width) <= bounds.x : false;
      })
      .toBe(true);
    await expect(window.locator('#send-pending-cancel')).toBeEnabled();
    expect(await sidebarInert()).toBe(false);

    // The page's prompt answered, the panel and the room go.
    await decideInPanel(electronApp, { approve: false, panel });
    await expect.poll(() => inGuest(electronApp, guest, 'window.__asked.p1')).toEqual({ code: 4001 });
    await expect(space).not.toHaveClass(/open/);

    // Another of the wallet's own prompts while the device waits (as a Safe
    // execution's fee is asked, `guest: null`): not this send's, so it too
    // shows beside the sidebar, and Cancel still reaches main while it is up.
    await electronApp.evaluate(({ ipcMain }) => {
      globalThis.__cancels = 0;
      ipcMain.removeHandler('wallet:cancel-send');
      ipcMain.handle('wallet:cancel-send', () => {
        globalThis.__cancels += 1;
        return { success: true };
      });
    });
    await window.evaluate(() => {
      window.wallet
        .confirmSigning('wallet-send', null, {
          chainId: 100,
          to: '0x2222222222222222222222222222222222222222',
          value: '1000000000000000',
          data: '0x',
          gasLimit: '21000',
          gasPrice: '1000000000',
        })
        .catch(() => {});
    });
    await expect(panel.locator('#heading')).toHaveText('Confirm Send');
    await expect(space).toHaveClass(/open/);
    await expect
      .poll(async () => {
        const box = await window.locator('#send-pending-cancel').boundingBox();
        return box ? Math.round(box.x + box.width) <= bounds.x : false;
      })
      .toBe(true);
    expect(await sidebarInert()).toBe(false);
    // Not inert, so the click lands on the button itself.
    await window.click('#send-pending-cancel');
    await expect.poll(() => electronApp.evaluate(() => globalThis.__cancels)).toBe(1);
    await decideInPanel(electronApp, { approve: false, panel });
    await expect(space).not.toHaveClass(/open/);

    // The device's request ends: the hold goes with it, and a prompt covers
    // the sidebar again.
    await electronApp.evaluate(() => {
      globalThis.__resolveLedgerSend({
        success: true,
        hash: '0xfeedface',
        explorerUrl: 'https://basescan.org/tx/0xfeedface',
        recorded: true,
      });
    });
    await expect(window.locator('#send-pending-view')).toBeHidden();
    await inGuest(electronApp, guest, `window.__ask('p2', ${JSON.stringify({ title: 'p2', message: 'About p2', rows: [] })})`);
    await expect(panel.locator('#body .field-value').first()).toHaveText('p2');
    await expect(space).not.toHaveClass(/open/);
    await expect.poll(sidebarInert).toBe(true);
    await decideInPanel(electronApp, { approve: false, panel });
    await expect.poll(sidebarInert).toBe(false);
  });
});

// The other direction: an `ethereum:` tip link is page-reachable and routes
// straight into the send screen, so it must not paint over a live device
// confirmation owned by another surface either.
test('the send screen refuses to open over another surface\'s device confirmation', async ({
  electronApp,
  window,
}) => {
  await stubMainIpc(electronApp);
  // Main's answer to the approval never comes: this is the window where the
  // device signs the page's send (main signs it, after the decision).
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('page:decide');
    ipcMain.handle('page:decide', () => new Promise(() => {}));
  });

  // A page's transaction, main's send prompt (`eth.send`) on screen.
  await window.evaluate(async ({ ledger, site }) => {
    const { walletState } = await import('./lib/wallet/wallet-state.js');
    const { pagePromptRenderer } = await import('./lib/page-prompt-renderers.js');
    walletState.viewMode = 'identity';
    walletState.fullAddresses.wallet = ledger.address;
    walletState.derivedWallets = [ledger];
    walletState.activeWalletIndex = ledger.index;
    pagePromptRenderer('eth.send').show({
      handle: 'c'.repeat(64),
      guest: 1,
      kind: 'eth.send',
      site,
      view: {
        account: { index: ledger.index, name: ledger.name, address: ledger.address, type: 'ledger' },
        chain: { id: 8453, name: 'Base', symbol: 'ETH' },
        tx: { to: '0x4200000000000000000000000000000000000006', value: '0', data: '0x' },
        fee: { gasLimit: '21000', gasPrice: '1000000000', estimate: '21000000000000' },
        feeCheck: { maxCost: '21000000000000', comparable: true, ratio: '1', above: false, autoApprove: true },
        feeAskAgain: false,
        alwaysAllow: false,
      },
    });
  }, { ledger: LEDGER, site: SITE });

  await expect(window.locator('#sidebar-dapp-tx')).toBeVisible();
  await window.click('#dapp-tx-approve');
  await expect(window.locator('#dapp-tx-approve')).toHaveText('Confirm on your Ledger…');

  // The page follows a tip link into the send flow.
  await window.evaluate(async (recipient) => {
    const send = await import('./lib/wallet/send.js');
    send.openSend({ recipient, chainId: 8453 });
  }, RECIPIENT);

  await expect(window.locator('#sidebar-send')).toBeHidden();
  await expect(window.locator('#sidebar-dapp-tx')).toBeVisible();
  await expect(window.locator('#dapp-tx-approve')).toHaveText('Confirm on your Ledger…');
  await window.screenshot({ path: 'test-results/send-open-refused-during-dapp-confirm.png' });
});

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
    const chainData = process.mainModule.require(`${args.root}/src/main/networks/chain-data`);
    const read = chainData.request;
    chainData.request = (chainId, method, params, options) =>
      method === 'eth_getTransactionCount'
        ? Promise.resolve({ result: '0x7', source: 'e2e' })
        : read(chainId, method, params, options);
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
    await window.screenshot({ path: 'test-results/send-ledger-core-waiting.png' });

    await cancel.click();
    await expect(window.locator('#send-error-view')).toBeVisible();
    await expect(window.locator('#send-error-view .send-error-title')).toHaveText('Not sent');
    await expect(window.locator('#send-error-text')).toHaveText(NOTICE);
    await expect(window.locator('#send-back')).toBeEnabled();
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

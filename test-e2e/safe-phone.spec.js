// A phone owner co-signs a Safe transaction through the real stack, on
// freedom-cored (design 0016, "Phone owners"; the phone-owners plan's P2):
// 2-of-3 Safe (vault + phone + unreachable phone) on an anvil Gnosis
// fork. The core signs for the vault owner as it proposes the SafeTx; the
// board's phone row asks the core's `safe.sign_owner`, which opens a phone
// job bound to the SafeTx; main checks the core's request against its own
// and relays it to this window's QR, with Gnosis's chain descriptor; the
// "phone" (the bridge page in a plain Chromium context, signing with a
// real test key over openlv via a local relay) switches chain and signs;
// the core checks the signature and adds it; the board executes. Covers
// the signing board's phone owner end to end; since APS-3b the board is in
// the window's approvals panel, where the phone owner is picked.
//
// CI's e2e-settings-wallet job runs it against a pinned freedom-bridge
// checkout (the page speaks openlv 0.2.0 since freedom-bridge#2, #452),
// with FREEDOM_PHONE_E2E_REQUIRED=1: a missing checkout, anvil or fork RPC
// fails the spec there instead of skipping it.

const { Wallet, getAddress, getBytes, parseEther } = require('ethers');
const { bridgeE2eAvailable } = require('../scripts/serve-bridge');
const {
  test,
  expect,
  safePhoneE2eAvailable,
  VAULT_PASSWORD,
  PHONE_KEY,
} = require('./safe-phone-fixtures');
const { phonePanelPage, shownBridgeUrl } = require('./phone-panel');
const { approvalsPage, approvalsState, approveActivation, chromeWindowId, decideInPanel } = require('./approvals-fixtures');

test.skip(
  !bridgeE2eAvailable() || !safePhoneE2eAvailable(),
  'needs the freedom-bridge sibling checkout, anvil (foundry), and Gnosis fork RPC access'
);

/**
 * A bridge-page tab whose window.ethereum signs with the test key in Node;
 * each request it got is pushed to `asked`.
 */
async function openPhonePage(phoneBrowser, asked = []) {
  const page = await phoneBrowser.newPage();
  await page.exposeFunction('__phoneRequest', async (method, paramsJson) => {
    const params = JSON.parse(paramsJson || '[]');
    asked.push({ method, params });
    const wallet = new Wallet(PHONE_KEY);
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [wallet.address];
      case 'eth_chainId':
        return '0x64';
      case 'wallet_switchEthereumChain':
        return null;
      case 'personal_sign':
        return wallet.signMessage(getBytes(params[0]));
      case 'eth_signTypedData_v4': {
        // The core's request as main relayed it: JSON text or an object.
        const typed = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
        const types = { ...typed.types };
        delete types.EIP712Domain;
        return wallet.signTypedData(typed.domain, types, typed.message);
      }
      default:
        throw new Error(`Fake phone wallet: unsupported method ${method}`);
    }
  });
  await page.addInitScript(() => {
    window.ethereum = {
      isFreedomE2EFake: true,
      request: ({ method, params }) => window.__phoneRequest(method, JSON.stringify(params ?? [])),
    };
  });
  return page;
}

/**
 * An executor's fee asked in the panel ('Confirm the network fee'):
 * approved, and approved again while main asks again, until `done` holds
 * (as safe-accounts.spec.js confirms them).
 */
async function confirmFeesInPanel(electronApp, done) {
  const windowId = await chromeWindowId(electronApp);
  const panel = await approvalsPage(electronApp);
  for (let i = 0; i < 120 && !(await done()); i += 1) {
    const shown = (await approvalsState(electronApp))[windowId]?.shown;
    if (shown && (await panel.locator('#heading').textContent()) === 'Confirm the network fee') {
      await decideInPanel(electronApp, { panel, windowId });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  expect(await done()).toBe(true);
}

test('a phone owner co-signs a Safe send through the bridge page', async ({
  electronApp,
  window: win,
  anvil,
  services,
  phoneBrowser,
}) => {
  test.setTimeout(300_000);

  // --- Create + activate a 2/3 Safe (vault, phone, dead phone) ------------

  await win.click('#wallet-toggle-btn');
  await win.click('#wallet-selector-btn');
  await win.click('#wallet-create-safe-btn');

  await win.click('#safe-preset-resilient'); // 2 of 3
  const ownerRows = win.locator('#create-safe-owner-list .connect-ledger-account');
  await expect(ownerRows).toHaveCount(3);
  await ownerRows.nth(0).click();
  await ownerRows.nth(1).click();
  await ownerRows.nth(2).click();
  await win.fill('#create-safe-name-input', 'Phone Safe');
  await win.click('#create-safe-submit');
  await expect(win.locator('#create-safe-success')).toBeVisible({ timeout: 30_000 });
  const safeAddress = (await win.locator('#create-safe-result-address').textContent()).trim();
  await win.click('#create-safe-done');

  // Fund the executor; the card may have quoted before or after the
  // balance landed, so accept either state and nudge if needed
  // (needs-funds semantics are covered by the safe-accounts spec).
  const mainAddress = (await win.evaluate(() => window.wallet.getDerivedWallets()))
    .wallets.find((w) => w.index === 0).address;
  await anvil.rpc('anvil_setBalance', [mainAddress, '0x' + parseEther('1').toString(16)]);
  const activateBtn = win.locator('#safe-status-activate');
  const refreshBtn = win.locator('#safe-status-refresh');
  await expect(activateBtn.or(refreshBtn)).toBeVisible({ timeout: 60_000 });
  if (await refreshBtn.isVisible()) {
    await refreshBtn.click();
  }
  await expect(activateBtn).toBeVisible({ timeout: 60_000 });
  const unlock = await win.evaluate((pw) => window.identity.unlock(pw), VAULT_PASSWORD);
  expect(unlock.success).toBe(true);
  await win.click('#safe-status-activate');
  // Asked in the panel every time (SAFE-3).
  await approveActivation(electronApp);
  await expect(win.locator('#safe-status-card')).toBeHidden({ timeout: 90_000 });

  // --- Start a send: vault signs free, phone signature required -----------

  await anvil.rpc('anvil_setBalance', [safeAddress, '0x' + parseEther('1').toString(16)]);
  await win.evaluate(() => window.wallet.clearBalanceCache());
  await win.click('#wallet-selector-btn');
  await win.locator('.wallet-selector-item', { hasText: 'Main Wallet' }).click();
  await win.click('#wallet-selector-btn');
  await win.locator('.wallet-selector-item', { hasText: 'Phone Safe' }).click();
  await expect(win.locator('#asset-list')).toContainText('1', { timeout: 60_000 });

  const recipient = Wallet.createRandom().address;
  await win.click('#wallet-send-btn');
  await win.fill('#send-recipient', recipient);
  await win.fill('#send-amount', '0.5');
  await win.click('#send-continue-btn');
  await expect(win.locator('#send-confirm-btn')).toBeEnabled({ timeout: 30_000 });
  await win.click('#send-confirm-btn');
  // The core prepared the SafeTx; its confirmation, in the window's
  // approvals panel, mints the token the core's safe.propose spends.
  const panel = await approvalsPage(electronApp);
  await expect(panel.locator('#heading')).toHaveText('Confirm Transaction', { timeout: 30_000 });
  await expect(panel.locator('#body')).toContainText(recipient);
  await decideInPanel(electronApp, { panel });

  // The board, in the approvals panel since APS-3b (main's wallet.safe_board):
  // 1 of 2 collected (the vault owner's, signed by the core as it proposed),
  // the phone owner picked there.
  await expect(panel.locator('#heading')).toHaveText('Collect signatures', { timeout: 30_000 });
  const signatures = panel
    .locator('#body .field.own')
    .filter({ has: panel.locator('.field-label', { hasText: /^Signatures$/ }) })
    .locator('.field-value');
  await expect(signatures).toHaveText('1 of 2');
  await expect(panel.locator('#body')).toContainText('E2E Phone');
  await expect(win.locator('#sidebar-safe-signing')).toBeHidden();

  // --- The phone signs through the bridge page ----------------------------

  await decideInPanel(electronApp, { panel, heading: 'Collect signatures', check: ['Sign with E2E Phone'] });

  // The window's phone panel (freedom-core design 0012, PHN-3) publishes the
  // code's bridge URL for machines; the chrome never holds it.
  const bridgeUrl = await shownBridgeUrl(electronApp);
  const phonePanel = await phonePanelPage(electronApp);
  await expect(phonePanel.locator('#phone-request-label')).toHaveText(/multi-owner transaction/);
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);

  const phoneAsked = [];
  const phonePage = await openPhonePage(phoneBrowser, phoneAsked);
  const fragment = bridgeUrl.split('#')[1];
  await phonePage.goto(`${services.bridgeOrigin}/#${fragment}`);

  // Phone connects over openlv, switches to Gnosis (main's descriptor),
  // auto-signs the SafeTx typed data, the core adds it, the threshold is
  // met, and the board executes through the vault executor (its fee, if
  // the core asks, confirmed in the panel).
  await confirmFeesInPanel(
    electronApp,
    async () => (await win.locator('#safe-signing-title').textContent()) === 'Transaction sent'
  );
  await win.click('#safe-signing-done');

  // What the phone was asked: the chain switch first, then the core's
  // SafeTx for this Safe on Gnosis, as main relayed it.
  const methods = phoneAsked.map((one) => one.method);
  expect(methods.indexOf('wallet_switchEthereumChain')).toBeGreaterThanOrEqual(0);
  expect(methods.indexOf('wallet_switchEthereumChain')).toBeLessThan(methods.indexOf('eth_signTypedData_v4'));
  const signed = phoneAsked.find((one) => one.method === 'eth_signTypedData_v4');
  expect(signed.params).toHaveLength(2);
  const typed = typeof signed.params[1] === 'string' ? JSON.parse(signed.params[1]) : signed.params[1];
  expect(typed.primaryType).toBe('SafeTx');
  expect(Number(typed.domain.chainId)).toBe(100);
  expect(getAddress(typed.domain.verifyingContract)).toBe(getAddress(safeAddress));
  expect(getAddress(typed.message.to)).toBe(getAddress(recipient));

  await expect
    .poll(async () => BigInt(await anvil.rpc('eth_getBalance', [recipient, 'latest'])), {
      timeout: 30_000,
    })
    .toBe(parseEther('0.5'));

  // The phone's signature really was the second one (2/3 threshold, the
  // dead phone untouched) — sanity: the safe spent exactly 0.5.
  expect(BigInt(await anvil.rpc('eth_getBalance', [safeAddress, 'latest']))).toBe(
    parseEther('0.5')
  );
});

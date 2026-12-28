// End-to-end remote (phone) signing over the real openlv stack.
//
// Freedom (Electron) hosts the sessions and shows QR codes in the window's
// phone panel, a view main owns (freedom-core design 0012, PHN-3), never in
// the chrome; the "phone"
// is the bridge page (sibling freedom-bridge checkout) in a plain Chromium
// context with a faked window.ethereum that signs with an ethers test
// key. Signaling runs over an in-test local MQTT broker; transport is
// real WebRTC between the two browser stacks. Covers, through the real
// UI: connecting a phone account in one scan (vault locked), then a Safe
// with it as an owner, which the core refuses until the Safe screen's Check
// on Phone has the phone sign as the account. A page's personal_sign with a
// phone account is main's (freedom-core design 0011): the chrome has no
// signing call of its own since PRQ-9, so the second test drives it from a
// real page: the site connected to the phone account and its personal_sign
// approved in the window's approvals panel, the phone's code in the phone
// panel, the phone signing, and the page getting the phone's signature
// (#1539).

const { Wallet, getBytes, verifyMessage } = require('ethers');
const { bridgeE2eAvailable } = require('../scripts/serve-bridge');
const { test, expect } = require('./remote-signing-fixtures');
const { phonePanelPage, shownBridgeUrl, panelShows } = require('./phone-panel');
const { decideInPanel, inGuest, openTab } = require('./approvals-fixtures');
const { connectByPrompt } = require('./dapp-prompts');

// The "phone" side is the bridge page, which lives in its own repo —
// skip (don't fail) for contributors without the sibling checkout. CI's
// e2e-settings-wallet job checks out a pinned freedom-bridge commit and sets
// FREEDOM_PHONE_E2E_REQUIRED=1, which turns a missing checkout into a failure.
test.skip(
  !bridgeE2eAvailable(),
  'freedom-bridge checkout not found — clone github.com/solardev-xyz/freedom-bridge next to this repo'
);

// Anvil/Hardhat-default test key — well-known, never funded on mainnet.
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const phoneWallet = new Wallet(PHONE_KEY);

/** A bridge-page tab whose window.ethereum signs with the test key in Node; each request it got goes to `asked`. */
async function openPhonePage(phoneBrowser, asked = []) {
  const page = await phoneBrowser.newPage();

  await page.exposeFunction('__phoneRequest', async (method, paramsJson) => {
    const params = JSON.parse(paramsJson || '[]');
    asked.push({ method, params });
    switch (method) {
      case 'eth_requestAccounts':
      case 'eth_accounts':
        return [phoneWallet.address];
      case 'eth_chainId':
        return '0x64';
      case 'wallet_switchEthereumChain':
        return null;
      case 'personal_sign':
        return phoneWallet.signMessage(getBytes(params[0]));
      case 'eth_signTypedData_v4': {
        const typed = JSON.parse(params[1]);
        const types = { ...typed.types };
        delete types.EIP712Domain;
        return phoneWallet.signTypedData(typed.domain, types, typed.message);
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

/** Point the phone page at the local bridge server with the QR's session fragment. */
async function scanQr(phonePage, bridgeOrigin, bridgeUrl) {
  const fragment = bridgeUrl.split('#')[1];
  // Full reload each time — the bridge page reads the fragment at load,
  // and a hash-only navigation would not re-run it.
  await phonePage.goto('about:blank');
  await phonePage.goto(`${bridgeOrigin}/#${fragment}`);
}

test('connect a phone account and sign a message through the bridge page', async ({
  electronApp,
  window: win,
  phoneBrowser,
  services,
}) => {
  test.setTimeout(120_000);

  // --- Connect the phone account (vault stays locked throughout) ---------

  await win.click('#wallet-toggle-btn');
  await win.click('#wallet-selector-btn');
  await win.click('#wallet-connect-phone-btn');

  // The code shows in the phone panel, which publishes it for machines; the
  // chrome's connect screen has none.
  const connectUrl = await shownBridgeUrl(electronApp);
  const panel = await phonePanelPage(electronApp);
  await expect(panel.locator('#phone-request-label')).toHaveText(/to connect it/);
  expect(await win.locator('#sidebar-connect-phone').getAttribute('data-bridge-url')).toBeNull();
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);

  const phonePage = await openPhonePage(phoneBrowser);
  await scanQr(phonePage, services.bridgeOrigin, connectUrl);
  await expect(phonePage.locator('#flow')).toBeVisible();

  // Handshake → WebRTC → eth_requestAccounts → account list in freedom.
  await expect(win.locator('#connect-phone-accounts-step')).toBeVisible({ timeout: 45_000 });
  await expect(win.locator('#connect-phone-account-list .connect-ledger-account')).toHaveCount(1);

  await win.fill('#connect-phone-name-input', 'E2E Phone');
  await win.click('#connect-phone-submit');

  // One scan (freedom-core design 0012, "One scan"): main adds the account
  // the phone answered to its connect job, with no second code.
  await expect(win.locator('#connect-phone-success')).toBeVisible({ timeout: 15_000 });
  await expect(win.locator('#connect-phone-result-address')).toHaveText(phoneWallet.address);
  await win.click('#connect-phone-done');

  const active = await win.evaluate(() => window.wallet.getActiveIndex());
  expect(active.success).toBe(true);
  // Unchecked until the phone signs as it (Check on Phone, or its first signature).
  const listed = await win.evaluate(() => window.wallet.getDerivedWallets());
  expect(listed.wallets.find((wallet) => wallet.address === phoneWallet.address)).toMatchObject({
    type: 'remote',
    addressCheck: 'unchecked',
  });

  // The panel hides once no job of its own is open, and the chrome never held a code.
  await expect.poll(() => panelShows(electronApp), { timeout: 10_000 }).toBe(false);
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);

  // --- A Safe with the unchecked phone owner: Check on Phone right there ---
  // The core refuses it (REMOTE_ACCOUNT_UNCHECKED); the Safe screen offers
  // main's account check for that owner and keeps what was picked, and the
  // same Safe is created once the phone matched (#1078; design 0012, "One scan").

  await win.click('#wallet-selector-btn');
  await win.click('#wallet-create-safe-btn');
  const ownerRows = win.locator('#create-safe-owner-list .connect-ledger-account');
  await expect(ownerRows).toHaveCount(2);
  await expect(ownerRows.nth(1)).toContainText('not checked on your phone yet');
  await ownerRows.nth(0).click();
  await ownerRows.nth(1).click();
  await win.fill('#create-safe-name-input', 'Phone Safe');
  await win.click('#create-safe-submit');

  const phoneCheck = win.locator('#create-safe-phone-check-text');
  await expect(phoneCheck).toHaveText(
    'Your phone hasn\'t yet shown that it holds "E2E Phone", so it can\'t own a Safe. ' +
      'Check it once on your phone, then create the account.',
    { timeout: 15_000 }
  );
  await expect(win.locator('#create-safe-error')).toBeHidden();
  expect((await win.evaluate(() => window.wallet.getDerivedWallets())).wallets.some((w) => w.type === 'safe')).toBe(false);

  await win.click('#create-safe-phone-check-btn');
  const checkUrl = await shownBridgeUrl(electronApp, { previous: connectUrl });
  await expect(panel.locator('#phone-request-label')).toHaveText(/show this account is yours/);
  await scanQr(phonePage, services.bridgeOrigin, checkUrl);
  await expect(phoneCheck).toHaveText('Checked: your phone holds "E2E Phone". You can create the account now.', {
    timeout: 45_000,
  });
  await expect(ownerRows.nth(1)).not.toContainText('not checked');

  await win.click('#create-safe-submit');
  await expect(win.locator('#create-safe-success')).toBeVisible({ timeout: 30_000 });
  const wallets = (await win.evaluate(() => window.wallet.getDerivedWallets())).wallets;
  const phoneRecord = wallets.find((wallet) => wallet.address === phoneWallet.address);
  expect(phoneRecord).toMatchObject({ type: 'remote', addressCheck: 'matched' });
  expect(wallets.find((wallet) => wallet.type === 'safe')).toMatchObject({
    name: 'Phone Safe',
    owners: [0, phoneRecord.index],
    threshold: 1,
  });
  await win.click('#create-safe-done');
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);
});

// A dApp page in a tab: it asks through window.ethereum (dapp-prompts.js).
const DAPP = `bzz://${'d'.repeat(64)}`;
const DAPP_PAGE = {
  contentType: 'text/html; charset=utf-8',
  body: '<!doctype html><title>Phone dapp</title><script>window.__ready = true;</script><h1>Phone dapp</h1>',
};
const SIGNED_TEXT = 'Signed on the phone, for the page that asked';
const SIGNED_HEX = `0x${Buffer.from(SIGNED_TEXT, 'utf8').toString('hex')}`;

test("a page's personal_sign with the phone account: the panel asks, the phone signs, the page gets the signature", async ({
  electronApp,
  window: win,
  phoneBrowser,
  services,
}) => {
  test.setTimeout(180_000);

  // --- The phone account, connected in one scan (the vault stays locked) --
  await win.click('#wallet-toggle-btn');
  await win.click('#wallet-selector-btn');
  await win.click('#wallet-connect-phone-btn');
  const connectUrl = await shownBridgeUrl(electronApp);
  const asked = [];
  const phonePage = await openPhonePage(phoneBrowser, asked);
  await scanQr(phonePage, services.bridgeOrigin, connectUrl);
  await expect(win.locator('#connect-phone-accounts-step')).toBeVisible({ timeout: 45_000 });
  await win.fill('#connect-phone-name-input', 'E2E Phone');
  await win.click('#connect-phone-submit');
  await expect(win.locator('#connect-phone-success')).toBeVisible({ timeout: 15_000 });
  await win.click('#connect-phone-done');
  await expect.poll(() => panelShows(electronApp), { timeout: 10_000 }).toBe(false);

  // --- A real page, connected to it from the core's prompt ---------------
  await electronApp.evaluate((_electron, { url, fixture }) => globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(url, fixture), {
    url: `${DAPP}/`,
    fixture: DAPP_PAGE,
  });
  const guest = await openTab(electronApp, win, `${DAPP}/`);
  const run = (js) => inGuest(electronApp, guest, js);
  const address = await connectByPrompt(electronApp, run, { account: 'E2E Phone' });
  expect(address.toLowerCase()).toBe(phoneWallet.address.toLowerCase());

  // --- Its personal_sign: approved in the panel, signed on the phone ------
  await run(`
    window.__phoneSigned = null;
    window.ethereum
      .request({ method: 'personal_sign', params: [${JSON.stringify(SIGNED_HEX)}, ${JSON.stringify(address)}] })
      .then((ok) => { window.__phoneSigned = { ok }; }, (e) => { window.__phoneSigned = { code: e && e.code, message: String((e && e.message) || e) }; });
    true
  `);
  // A phone account's signature asks for no unlock: its prompt comes first.
  await decideInPanel(electronApp, { heading: 'Sign Message' });
  const signUrl = await shownBridgeUrl(electronApp, { previous: connectUrl });
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);
  expect(await run('window.__phoneSigned')).toBeNull();
  await scanQr(phonePage, services.bridgeOrigin, signUrl);

  await expect.poll(() => run('window.__phoneSigned'), { timeout: 60_000 }).not.toBeNull();
  const signed = await run('window.__phoneSigned');
  expect(signed).toEqual({ ok: expect.stringMatching(/^0x[0-9a-f]{130}$/i) });
  // The phone's own key signed the page's message, exactly as the page sent it.
  expect(verifyMessage(SIGNED_TEXT, signed.ok)).toBe(phoneWallet.address);
  const phoneSign = asked.filter((one) => one.method === 'personal_sign');
  expect(phoneSign).toHaveLength(1);
  expect(phoneSign[0].params[0].toLowerCase()).toBe(SIGNED_HEX.toLowerCase());
  expect(phoneSign[0].params[1].toLowerCase()).toBe(phoneWallet.address.toLowerCase());
  expect(await win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'))).toBe(false);
});

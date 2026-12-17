// End-to-end remote (phone) signing over the real openlv stack.
//
// Freedom (Electron) hosts the sessions and shows QR codes; the "phone"
// is the bridge page (sibling freedom-bridge checkout) in a plain Chromium
// context with a faked window.ethereum that signs with an ethers test
// key. Signaling runs over an in-test local MQTT broker; transport is
// real WebRTC between the two browser stacks. Covers, through the real
// UI: connecting a phone account (vault locked), then a dApp page's
// personal_sign approved in the sign screen and answered by the phone,
// with the signature checked where the dApp receives it.

const { Wallet, getBytes, verifyMessage } = require('ethers');
const { bridgeE2eAvailable } = require('../scripts/serve-bridge');
const { test, expect } = require('./remote-signing-fixtures');

// The "phone" side is the bridge page, which lives in its own repo —
// skip (don't fail) for contributors without the sibling checkout; CI sets
// FREEDOM_BRIDGE_E2E_REQUIRED=1, which makes a missing checkout a failure.
test.skip(
  !bridgeE2eAvailable(),
  'freedom-bridge checkout not found — clone github.com/solardev-xyz/freedom-bridge next to this repo'
);

// Anvil/Hardhat-default test key — well-known, never funded on mainnet.
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const phoneWallet = new Wallet(PHONE_KEY);

const DAPP_URL = `bzz://${'e'.repeat(64)}/`;

/** Run a script inside the active webview (the dApp page). */
function inWebview(win, script) {
  return win.evaluate(async (js) => {
    const wv = document.querySelector('webview:not(.hidden)');
    if (!wv || typeof wv.executeJavaScript !== 'function') return null;
    try {
      return await wv.executeJavaScript(js);
    } catch {
      return null;
    }
  }, script);
}

/** A bridge-page tab whose window.ethereum signs with the test key in Node. */
async function openPhonePage(phoneBrowser) {
  const page = await phoneBrowser.newPage();

  await page.exposeFunction('__phoneRequest', async (method, paramsJson) => {
    const params = JSON.parse(paramsJson || '[]');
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

  // The connect screen publishes the QR contents for machines.
  await expect(win.locator('#sidebar-connect-phone')).toHaveAttribute(
    'data-bridge-url',
    /#openlv:\/\//,
    { timeout: 30_000 }
  );
  const connectUrl = await win.locator('#sidebar-connect-phone').getAttribute('data-bridge-url');

  const phonePage = await openPhonePage(phoneBrowser);
  await scanQr(phonePage, services.bridgeOrigin, connectUrl);
  await expect(phonePage.locator('#flow')).toBeVisible();

  // Handshake → WebRTC → eth_requestAccounts → account list in freedom.
  await expect(win.locator('#connect-phone-accounts-step')).toBeVisible({ timeout: 45_000 });
  await expect(win.locator('#connect-phone-account-list .connect-ledger-account')).toHaveCount(1);

  await win.fill('#connect-phone-name-input', 'E2E Phone');
  await win.click('#connect-phone-submit');

  // Main has the phone sign a check as the account before adding it
  // (#1078): a fresh session, in the signing panel.
  await expect(win.locator('#sidebar-remote-signing')).toBeVisible({ timeout: 30_000 });
  await expect(win.locator('#remote-signing-request-label')).toHaveText(/show this account is yours/);
  await expect(win.locator('#sidebar-remote-signing')).toHaveAttribute(
    'data-bridge-url',
    /#openlv:\/\//
  );
  const checkUrl = await win.locator('#sidebar-remote-signing').getAttribute('data-bridge-url');
  expect(checkUrl).not.toBe(connectUrl);
  await scanQr(phonePage, services.bridgeOrigin, checkUrl);

  await expect(win.locator('#connect-phone-success')).toBeVisible({ timeout: 45_000 });
  await expect(win.locator('#connect-phone-result-address')).toHaveText(phoneWallet.address);
  await win.click('#connect-phone-done');

  // --- A dApp asks the phone account for a signature ----------------------
  //
  // Signing only happens behind an approval surface (main refuses a bare
  // wallet.signMessage without a confirmation token), so drive it the way
  // a user does: a harness-served bzz:// page connects, sends personal_sign,
  // the user presses Sign, and the phone answers in the signing panel.

  await electronApp.evaluate(
    (_electron, { url }) => {
      globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(url, {
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><title>e2e dapp</title><h1>e2e dapp</h1>',
      });
    },
    { url: DAPP_URL }
  );

  const address = win.locator('[data-test="address-input"]');
  await address.click();
  await address.fill(DAPP_URL);
  await address.press('Enter');
  await expect
    .poll(() => inWebview(win, 'Boolean(window.ethereum?.request)'), {
      message: 'waiting for the provider bridge in the dApp page',
      timeout: 30_000,
    })
    .toBe(true);

  await inWebview(
    win,
    `
    window.__acc = null; window.__accErr = null;
    window.ethereum.request({ method: 'eth_requestAccounts' })
      .then((a) => { window.__acc = a; })
      .catch((e) => { window.__accErr = String(e?.message || e); });
    true
  `
  );
  await expect(win.locator('#sidebar-dapp-connect')).toBeVisible({ timeout: 30_000 });
  // The phone account just added is the active one, so it is the default.
  await expect(win.locator('#dapp-connect-wallet-name')).toHaveText('E2E Phone');
  await win.click('#dapp-connect-approve');
  await expect
    .poll(() => inWebview(win, 'JSON.stringify(window.__acc || window.__accErr)'), {
      timeout: 30_000,
    })
    .toBe(JSON.stringify([phoneWallet.address]));

  const message = 'freedom remote-signing e2e';
  const messageHex = '0x' + Buffer.from(message, 'utf8').toString('hex');
  await inWebview(
    win,
    `
    window.__sig = null; window.__sigErr = null;
    window.ethereum.request({ method: 'personal_sign', params: ['${messageHex}', '${phoneWallet.address}'] })
      .then((s) => { window.__sig = s; })
      .catch((e) => { window.__sigErr = String(e?.message || e); });
    true
  `
  );
  await expect(win.locator('#sidebar-dapp-sign')).toBeVisible({ timeout: 30_000 });
  await expect(win.locator('#dapp-sign-message')).toHaveText(message);
  // A phone account has no vault gate: Sign is live with the vault locked.
  await expect(win.locator('#dapp-sign-approve')).toBeEnabled();
  await win.click('#dapp-sign-approve');

  // The signing QR panel appears with a fresh session.
  await expect(win.locator('#sidebar-remote-signing')).toBeVisible({ timeout: 30_000 });
  await expect(win.locator('#sidebar-remote-signing')).toHaveAttribute(
    'data-bridge-url',
    /#openlv:\/\//
  );
  const signUrl = await win.locator('#sidebar-remote-signing').getAttribute('data-bridge-url');
  // Per-request session, fresh secret.
  expect(signUrl).not.toBe(connectUrl);
  expect(signUrl).not.toBe(checkUrl);

  await scanQr(phonePage, services.bridgeOrigin, signUrl);

  await expect
    .poll(() => inWebview(win, 'window.__sig || window.__sigErr'), { timeout: 60_000 })
    .toMatch(/^0x[0-9a-f]{130}$/i);
  const signature = await inWebview(win, 'window.__sig');

  // The signature the dApp got is real and recovers to the phone account —
  // the same check main's remote signer already enforced before resolving.
  expect(verifyMessage(message, signature)).toBe(phoneWallet.address);

  // The panel cleans up after itself.
  await expect(win.locator('#sidebar-remote-signing')).toBeHidden({ timeout: 10_000 });
});

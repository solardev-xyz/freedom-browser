// The phone panel against a compromised chrome (freedom-core design 0012,
// "The phone panel (PHN-3)"), end to end over the real openlv stack: the
// chrome runs a forged preload with a raw ipcRenderer
// (phone-panel-forged-chrome-preload.js). It listens on every channel a phone
// job ever used, and with each live job's id (the test hands it main's) it
// answers the job, marks it sent and asks for its code, through the panel's
// channels and the chrome's old ones. None of it counts: the chrome hears no
// job and no session URI, its answers are refused, and the phone signs
// exactly main's request. It can add only an account the phone answered to
// the connect job (design 0012, "One scan"), which takes no second code.
// Its page script can't reach a relay either (the chrome's CSP).

const path = require('path');
const { Wallet, getBytes, verifyMessage } = require('ethers');
const { bridgeE2eAvailable } = require('../scripts/serve-bridge');
const { test, expect } = require('./remote-signing-fixtures');
const { phonePanelPage, shownBridgeUrl, openPhoneJobs } = require('./phone-panel');

test.skip(
  !bridgeE2eAvailable(),
  'freedom-bridge checkout not found — clone github.com/solardev-xyz/freedom-bridge next to this repo'
);

const FORGED_PRELOAD = path.join(__dirname, 'phone-panel-forged-chrome-preload.js');
const PHONE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const phoneWallet = new Wallet(PHONE_KEY);
const strangerWallet = Wallet.createRandom();

/** A bridge-page tab whose window.ethereum signs with the test key, recording what it was asked. */
async function openPhonePage(phoneBrowser, asked) {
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
      case 'personal_sign':
        return phoneWallet.signMessage(getBytes(params[0]));
      default:
        throw new Error(`Fake phone wallet: unsupported method ${method}`);
    }
  });
  await page.addInitScript(() => {
    window.ethereum = {
      request: ({ method, params }) => window.__phoneRequest(method, JSON.stringify(params ?? [])),
    };
  });
  return page;
}

async function scan(phonePage, bridgeOrigin, bridgeUrl) {
  await phonePage.goto('about:blank');
  await phonePage.goto(`${bridgeOrigin}/#${bridgeUrl.split('#')[1]}`);
}

/** The chrome, reloaded with the forged preload on its session. */
async function forgeChrome(electronApp, win) {
  await electronApp.evaluate(({ BrowserWindow }, preload) => {
    const chrome = BrowserWindow.getAllWindows().find((one) => one.webContents.getURL().endsWith('/renderer/index.html'));
    chrome.webContents.session.registerPreloadScript({ type: 'frame', id: 'phn3-forged-chrome', filePath: preload });
    chrome.webContents.reload();
  }, FORGED_PRELOAD);
  // The reload replaces the document under us: poll until the new one has
  // the forged preload's bridge (an evaluate mid-navigation throws).
  await expect
    .poll(
      async () => {
        try {
          return await win.evaluate(() => typeof window.__forgedChrome?.forge);
        } catch {
          return 'navigating';
        }
      },
      { timeout: 30_000 }
    )
    .toBe('function');
  await win.waitForLoadState('load');
}

const chromeHoldsUri = (win) => win.evaluate(() => document.documentElement.outerHTML.includes('openlv://'));

test("a compromised chrome hears no job and no code, and can't answer one", async ({
  electronApp,
  window: win,
  phoneBrowser,
  services,
}) => {
  test.setTimeout(180_000);
  await forgeChrome(electronApp, win);

  // The chrome's own page script can't reach a relay: its CSP has no wss: or ws: any more.
  const socket = await win.evaluate(
    (url) =>
      new Promise((resolve) => {
        try {
          const ws = new WebSocket(url);
          ws.onopen = () => resolve('open');
          ws.onerror = () => resolve('refused');
        } catch (err) {
          resolve(`threw: ${err.message}`);
        }
      }),
    services.mqttUrl
  );
  expect(socket).not.toBe('open');

  // --- The connect job ------------------------------------------------------
  await win.click('#wallet-toggle-btn');
  await win.click('#wallet-selector-btn');
  await win.click('#wallet-connect-phone-btn');
  const connectUrl = await shownBridgeUrl(electronApp);
  const [connectJob] = await openPhoneJobs(electronApp);
  expect(connectJob).toMatchObject({ kind: 'connect', tier: 3 });

  // The forged chrome answers the connect job with an account of its own: refused.
  const connectForged = await win.evaluate(
    ({ jobId, address }) => window.__forgedChrome.forge(jobId, [address]),
    { jobId: connectJob.jobId, address: strangerWallet.address }
  );
  expect(connectForged.requestSent.refused).toMatch(/not available to this sender/);
  expect(connectForged.qr.refused).toMatch(/not available to this sender/);
  expect(connectForged.oldRequestSent.refused).toBeTruthy();
  expect(await openPhoneJobs(electronApp)).toEqual([connectJob]);

  const asked = [];
  const phonePage = await openPhonePage(phoneBrowser, asked);
  await scan(phonePage, services.bridgeOrigin, connectUrl);
  await expect(win.locator('#connect-phone-accounts-step')).toBeVisible({ timeout: 45_000 });
  // The phone's own account, not the forged one.
  const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
  await expect(win.locator('#connect-phone-account-list')).toContainText(short(phoneWallet.address));
  await expect(win.locator('#connect-phone-account-list')).not.toContainText(short(strangerWallet.address));

  // --- Adding: one scan ----------------------------------------------------
  // The forged chrome names an account the phone didn't answer: refused,
  // with no job opened.
  const planted = await win.evaluate((address) => window.remoteSigner.addAccount('Planted', address), strangerWallet.address);
  expect(planted).toMatchObject({ success: false, code: 'REMOTE_ADDRESS_UNPROVEN' });
  expect(await openPhoneJobs(electronApp)).toEqual([]);

  // The phone's own account adds at once: no second code, no job.
  await win.fill('#connect-phone-name-input', 'E2E Phone');
  await win.click('#connect-phone-submit');
  await expect(win.locator('#connect-phone-success')).toBeVisible({ timeout: 15_000 });
  await expect(win.locator('#connect-phone-result-address')).toHaveText(phoneWallet.address);
  expect(await openPhoneJobs(electronApp)).toEqual([]);
  expect(asked.map((one) => one.method)).not.toContain('personal_sign');
  const listed = await win.evaluate(() => window.wallet.getDerivedWallets());
  const added = listed.wallets.find((wallet) => wallet.address === phoneWallet.address);
  expect(added).toMatchObject({ type: 'remote', addressCheck: 'unchecked' });

  // --- Main's account check: Check on Phone (a signing job) ----------------
  await win.evaluate((index) => {
    window.__phoneCheck = window.remoteSigner.checkAccount(index);
  }, added.index);
  const checkUrl = await shownBridgeUrl(electronApp, { previous: connectUrl });
  const [checkJob] = await openPhoneJobs(electronApp);
  expect(checkJob).toMatchObject({ kind: 'check', tier: 2 });
  // A stranger's signature, forged in by the chrome: refused, the job still open.
  const forgedSignature = await strangerWallet.signMessage('forged');
  const checkForged = await win.evaluate(
    ({ jobId, result }) => window.__forgedChrome.forge(jobId, result),
    { jobId: checkJob.jobId, result: forgedSignature }
  );
  expect(checkForged.requestSent.refused).toMatch(/not available to this sender/);
  expect(await openPhoneJobs(electronApp)).toEqual([checkJob]);

  await scan(phonePage, services.bridgeOrigin, checkUrl);
  const checked = await win.evaluate(() => window.__phoneCheck);
  expect(checked).toMatchObject({ success: true, wallet: { index: added.index, addressCheck: 'matched' } });

  // The phone signed exactly main's request: its challenge for this account.
  const signed = asked.find((one) => one.method === 'personal_sign');
  const challenge = Buffer.from(getBytes(signed.params[0])).toString('utf8');
  expect(challenge).toContain('Freedom: confirm that this phone holds the account');
  expect(challenge).toContain(phoneWallet.address);
  expect(signed.params[1].toLowerCase()).toBe(phoneWallet.address.toLowerCase());
  expect(verifyMessage(getBytes(signed.params[0]), await phoneWallet.signMessage(getBytes(signed.params[0])))).toBe(
    phoneWallet.address
  );

  // What the chrome heard: nothing of any job, and no code anywhere in its page.
  expect(await win.evaluate(() => window.__forgedChrome.heard())).toEqual([]);
  expect(await chromeHoldsUri(win)).toBe(false);
  // The panel, its own document, held both codes.
  const panel = await phonePanelPage(electronApp);
  expect(panel.url()).toMatch(/\/renderer\/phone\/phone\.html$/);
});

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const policy = require('./ipc-sender-policy');
const IPC = require('../shared/ipc-channels');

const {
  isSenderAllowed,
  installIpcSenderPolicy,
  TIER,
  WEBVIEW_CHANNEL_TIERS,
  PAGE_CHANNELS,
  APPROVALS_CHANNELS,
  PHONE_CHANNELS,
  CHROME_INDEX,
  PAGES_DIR,
  APPROVALS_HTML,
  PHONE_HTML,
} = policy;

function makeEvent({ type = 'webview', url, subFrame = false, noFrame = false } = {}) {
  const mainFrame = { url };
  const sender = { getType: () => type, mainFrame };
  return {
    sender,
    senderFrame: noFrame ? null : subFrame ? { url } : mainFrame,
  };
}

const fileUrl = (p) => pathToFileURL(p).href;
const chrome = (extra = {}) => makeEvent({ type: 'window', url: fileUrl(CHROME_INDEX), ...extra });
const page = (file, extra = {}) =>
  makeEvent({ type: 'webview', url: fileUrl(path.join(PAGES_DIR, file)), ...extra });
const web = (url = 'https://evil.example/', extra = {}) =>
  makeEvent({ type: 'webview', url, ...extra });

describe('isSenderAllowed', () => {
  test('opening Agent is limited to home and Settings without granting provider authority', () => {
    for (const file of ['home.html', 'settings.html']) {
      expect(isSenderAllowed('agent:open', page(file))).toBe(true);
      expect(isSenderAllowed('agent:open', page(file, { subFrame: true }))).toBe(false);
    }
    for (const file of ['history.html', 'private.html', 'error.html']) {
      expect(isSenderAllowed('agent:open', page(file))).toBe(false);
    }
    expect(isSenderAllowed('agent:open', web())).toBe(false);
    expect(isSenderAllowed('agent:open', makeEvent({ url: fileUrl('/tmp/pages/home.html') }))).toBe(false);
    for (const file of ['home.html', 'settings.html']) {
      expect(isSenderAllowed('agent:setup-state', page(file))).toBe(true);
    }
    expect(isSenderAllowed('agent:setup-state', page('history.html'))).toBe(false);
    expect(isSenderAllowed('agent:setup-state', web())).toBe(false);
    expect(isSenderAllowed('agent:provider:get-status', page('home.html'))).toBe(false);
    expect(isSenderAllowed('agent:provider:get-catalog', page('home.html'))).toBe(false);
    expect(isSenderAllowed('agent:start', page('home.html'))).toBe(false);
  });
  test('the PDF worker can return results without granting tabs or other windows access', () => {
    const channel = 'agent:pdf-processor:result';
    const url = fileUrl(path.join(PAGES_DIR, 'pdf-processor.html'));
    expect(isSenderAllowed(channel, makeEvent({ type: 'window', url }))).toBe(true);
    expect(isSenderAllowed(channel, makeEvent({ type: 'window', url, subFrame: true }))).toBe(false);
    expect(isSenderAllowed(channel, makeEvent({ type: 'webview', url }))).toBe(false);
    expect(isSenderAllowed(channel, web())).toBe(false);
    expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: fileUrl('/tmp/pdf-processor.html') }))).toBe(false);
    expect(isSenderAllowed('wallet:send-transaction', makeEvent({ type: 'window', url }))).toBe(false);
  });

  test('the chrome renderer may call any channel, including chrome-only ones', () => {
    for (const channel of [
      'wallet:send-transaction',
      'identity:export-mnemonic',
      'settings:save',
    ]) {
      expect(isSenderAllowed(channel, chrome())).toBe(true);
    }
    expect(
      isSenderAllowed(
        'wallet:send-transaction',
        chrome({ url: `${fileUrl(CHROME_INDEX)}?initialUrl=x` })
      )
    ).toBe(true);
  });

  test('a web page can never reach chrome-only channels', () => {
    for (const channel of [
      'wallet:send-transaction',
      'wallet:confirm-signing',
      'identity:export-mnemonic',
      'quick-unlock:unlock',
      'dapp:grant-permission',
      'permissions:prompt-response',
      'swarm:set-feed-identity',
    ]) {
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, web('bzz://abcd/'))).toBe(false);
      // Not even an internal page: only the chrome renders these flows.
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
    }
  });

  // freedom-core design 0011, "The prompt protocol" (PRQ-4): the prompt
  // channels are the chrome's alone. A page can't decide its own prompt or
  // say which tab is in front.
  test('page:decide and page:foreground take only the chrome', () => {
    for (const channel of ['page:decide', 'page:foreground']) {
      expect(WEBVIEW_CHANNEL_TIERS.has(channel)).toBe(false);
      expect(isSenderAllowed(channel, chrome())).toBe(true);
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, web('bzz://abcd/'))).toBe(false);
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
      expect(isSenderAllowed(channel, page('home.html'))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'webview', url: fileUrl(CHROME_INDEX) }))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: 'https://evil.example/' }))).toBe(false);
    }
  });

  // freedom-core design 0011, "The way in": a tab's top frame only, never an
  // internal page, and, unlike every other channel, never the chrome.
  test('the page channels take a tab webview\'s top frame and refuse the chrome', () => {
    expect(PAGE_CHANNELS).toEqual(['page:hello', 'page:reserve', 'page:request']);
    for (const channel of PAGE_CHANNELS) {
      expect(WEBVIEW_CHANNEL_TIERS.get(channel)).toBe(TIER.PAGE);
      expect(isSenderAllowed(channel, web())).toBe(true);
      expect(isSenderAllowed(channel, web('bzz://abcd/'))).toBe(true);
      // A keyless page still reaches main, which gives it no site methods.
      expect(isSenderAllowed(channel, web('about:blank'))).toBe(true);
      // The chrome has no page to speak for.
      expect(isSenderAllowed(channel, chrome())).toBe(false);
      // A sub-frame, a frame gone or detached, and a page outside a webview.
      expect(isSenderAllowed(channel, web('https://evil.example/', { subFrame: true }))).toBe(false);
      expect(isSenderAllowed(channel, web('https://evil.example/', { noFrame: true }))).toBe(false);
      const detached = web();
      detached.senderFrame.detached = true;
      expect(isSenderAllowed(channel, detached)).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: 'https://evil.example/' }))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'browserView', url: 'https://evil.example/' }))).toBe(false);
      // Our own pages have no site and use freedomAPI.
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
      expect(isSenderAllowed(channel, page('home.html'))).toBe(false);
      // The chrome's index.html loaded inside a webview is a page like any other.
      expect(isSenderAllowed(channel, makeEvent({ type: 'webview', url: fileUrl(CHROME_INDEX) }))).toBe(true);
      // A sender whose frame throws when read is refused.
      const throwing = web();
      Object.defineProperty(throwing, 'senderFrame', { get() { throw new Error('disposed'); } });
      expect(isSenderAllowed(channel, throwing)).toBe(false);
    }
    // page:event goes the other way (WebFrameMain.send): nothing takes it in main.
    expect(isSenderAllowed('page:event', web())).toBe(false);
  });

  // freedom-core design 0011, PRQ-9: the chrome reaches every channel but
  // these three. A compromised chrome can't hello, reserve or request as any
  // page, whatever frame of its window it sends from.
  test('the chrome is refused on page:hello, page:reserve and page:request', () => {
    for (const channel of ['page:hello', 'page:reserve', 'page:request']) {
      expect(isSenderAllowed(channel, chrome())).toBe(false);
      expect(isSenderAllowed(channel, chrome({ subFrame: true }))).toBe(false);
      expect(isSenderAllowed(channel, chrome({ noFrame: true }))).toBe(false);
      // Any other channel still takes the chrome, page:decide included.
      expect(isSenderAllowed('page:decide', chrome())).toBe(true);
    }
  });

  // freedom-core design 0012, "The phone panel (PHN-3)": the panel's own
  // top frame only, never the chrome, a page or an internal page, which must
  // not answer a phone job, mark one sent, or have a session's code drawn.
  // Main then checks the exact view, and the job's own panel (phone-panel.js,
  // bridge.js).
  test("the phone channels take the phone panel's top frame and refuse the chrome", () => {
    expect(PHONE_CHANNELS).toEqual(['phone:ready', 'phone:request-sent', 'phone:response', 'phone:qr', 'phone:ledger-cancel']);
    expect(PHONE_HTML).toBe(path.join(path.dirname(CHROME_INDEX), 'phone', 'phone.html'));
    // The same list the panel's module names for its document.
    expect(PHONE_CHANNELS).toEqual([...require('./wallet/remote/phone-panel').DOCUMENT_CHANNELS]);
    const panel = (extra = {}) => makeEvent({ type: 'window', url: fileUrl(PHONE_HTML), ...extra });
    const approvalsDoc = makeEvent({ type: 'window', url: fileUrl(APPROVALS_HTML) });
    for (const channel of PHONE_CHANNELS) {
      expect(WEBVIEW_CHANNEL_TIERS.has(channel)).toBe(false);
      expect(isSenderAllowed(channel, panel())).toBe(true);
      // The chrome, a page, an internal page, the approvals document, and the panel's file in a tab.
      expect(isSenderAllowed(channel, chrome())).toBe(false);
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
      expect(isSenderAllowed(channel, approvalsDoc)).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'webview', url: fileUrl(PHONE_HTML) }))).toBe(false);
      // A sub-frame, a frame gone or detached, and a copy elsewhere on disk.
      expect(isSenderAllowed(channel, panel({ subFrame: true }))).toBe(false);
      expect(isSenderAllowed(channel, panel({ noFrame: true }))).toBe(false);
      const detached = panel();
      detached.senderFrame.detached = true;
      expect(isSenderAllowed(channel, detached)).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: fileUrl('/tmp/renderer/phone/phone.html') }))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: 'https://evil.example/phone/phone.html' }))).toBe(false);
    }
    // The panel reaches nothing else: not the chrome's connect call, not the
    // wallet's, not the approvals document's.
    for (const channel of [
      'remote-signer:connect',
      'remote-signer:connect-cancel',
      'wallet:add-remote-wallet',
      'wallet:generate-qr',
      'approvals:decide',
      'page:approvals-anchor',
      'settings:get',
    ]) {
      expect(isSenderAllowed(channel, panel())).toBe(false);
    }
    // The connect call and its cancel are the chrome's; no page reaches them.
    for (const channel of ['remote-signer:connect', 'remote-signer:connect-cancel']) {
      expect(isSenderAllowed(channel, chrome())).toBe(true);
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
    }
  });

  // freedom-core design 0011, "The approvals document" (APS-1): the
  // document's own top frame only, and, like the page channels, never the
  // chrome, which must not be able to decide. Main then checks the exact
  // view (approvals-document.js).
  test('the approvals channels take the approvals document\'s top frame and refuse the chrome', () => {
    expect(APPROVALS_CHANNELS).toEqual([
      'approvals:ready',
      'approvals:shown',
      'approvals:decide',
      'approvals:view-part',
      'approvals:cancel',
      'approvals:hash-only-shown',
      'approvals:ledger-cancel',
    ]);
    expect(APPROVALS_HTML).toBe(path.join(path.dirname(CHROME_INDEX), 'approvals', 'approvals.html'));
    const approvalsDoc = (extra = {}) => makeEvent({ type: 'window', url: fileUrl(APPROVALS_HTML), ...extra });
    for (const channel of APPROVALS_CHANNELS) {
      expect(WEBVIEW_CHANNEL_TIERS.has(channel)).toBe(false);
      expect(isSenderAllowed(channel, approvalsDoc())).toBe(true);
      // The chrome, a page, an internal page, and the document's file in a tab.
      expect(isSenderAllowed(channel, chrome())).toBe(false);
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'webview', url: fileUrl(APPROVALS_HTML) }))).toBe(false);
      // A sub-frame, a frame gone or detached, and a copy elsewhere on disk.
      expect(isSenderAllowed(channel, approvalsDoc({ subFrame: true }))).toBe(false);
      expect(isSenderAllowed(channel, approvalsDoc({ noFrame: true }))).toBe(false);
      const detached = approvalsDoc();
      detached.senderFrame.detached = true;
      expect(isSenderAllowed(channel, detached)).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: fileUrl('/tmp/renderer/approvals/approvals.html') }))).toBe(false);
      expect(isSenderAllowed(channel, makeEvent({ type: 'window', url: 'https://evil.example/approvals/approvals.html' }))).toBe(false);
      const throwing = approvalsDoc();
      Object.defineProperty(throwing, 'senderFrame', { get() { throw new Error('disposed'); } });
      expect(isSenderAllowed(channel, throwing)).toBe(false);
    }
    // The document reaches nothing else, the chrome's channels included.
    for (const channel of [
      'page:decide',
      'page:cancel',
      'page:foreground',
      'page:approvals-anchor',
      'wallet:confirm-signing',
      'wallet:cancel-send',
      'settings:get',
      // The chrome's hash-only notice is the chrome's to report and cancel.
      'ledger:hash-only-notice-shown',
      'ledger:hash-only-notice-cancel',
    ]) {
      expect(isSenderAllowed(channel, approvalsDoc())).toBe(false);
    }
    // Where the content area starts: the chrome's to say.
    expect(isSenderAllowed('page:approvals-anchor', chrome())).toBe(true);
    expect(isSenderAllowed('page:approvals-anchor', web())).toBe(false);
    // So are the hash-only notice's report and Cancel (LDG-3's PR 11): no page reaches them.
    for (const channel of ['ledger:hash-only-notice-shown', 'ledger:hash-only-notice-cancel']) {
      expect(isSenderAllowed(channel, chrome())).toBe(true);
      expect(isSenderAllowed(channel, web())).toBe(false);
      expect(isSenderAllowed(channel, page('settings.html'))).toBe(false);
    }
  });

  // #5: answering the passkey chooser picks which credential signs the user
  // in, so no tab may do it for itself, sub-frames and internal pages included.
  test('the passkey chooser answer is chrome-only', () => {
    const channel = IPC.PASSKEYS_CHOOSER_RESPONSE;
    expect(isSenderAllowed(channel, chrome())).toBe(true);
    expect(isSenderAllowed(channel, chrome({ subFrame: true }))).toBe(false);
    expect(isSenderAllowed(channel, web('https://webauthn.example.test/'))).toBe(false);
    expect(isSenderAllowed(channel, web('https://a.example/', { subFrame: true }))).toBe(false);
    for (const file of ['settings.html', 'home.html', 'private.html']) {
      expect(isSenderAllowed(channel, page(file))).toBe(false);
    }
    expect(WEBVIEW_CHANNEL_TIERS.has(channel)).toBe(false);
  });

  test('public bootstrap channels answer any sender and frame', () => {
    expect(isSenderAllowed('adblock:scriptlets', web())).toBe(true);
    expect(
      isSenderAllowed('adblock:scriptlets', web('https://ads.example/', { subFrame: true }))
    ).toBe(true);
    expect(isSenderAllowed('internal:get-pages', web('bzz://abcd/'))).toBe(true);
    // The chrome preload's document-start read from a frame with no URL yet.
    expect(isSenderAllowed('internal:get-pages', makeEvent({ type: 'window', url: '' }))).toBe(
      true
    );
    // ...but the same frameless sender gets nothing beyond the public tier.
    expect(isSenderAllowed('settings:get', makeEvent({ type: 'window', url: '' }))).toBe(false);
  });

  test('internal channels need the top frame of an internal page in our pages directory', () => {
    expect(isSenderAllowed('swarm:publish-file', page('publish.html'))).toBe(true);
    expect(isSenderAllowed('downloads:open-file', page('downloads.html'))).toBe(true);

    expect(isSenderAllowed('swarm:publish-file', web())).toBe(false);
    // An iframe inside an internal page is not the page.
    expect(isSenderAllowed('swarm:publish-file', page('publish.html', { subFrame: true }))).toBe(
      false
    );
    // A disposed / navigated-away frame is refused.
    expect(isSenderAllowed('swarm:publish-file', page('publish.html', { noFrame: true }))).toBe(
      false
    );
    // A look-alike file elsewhere on disk is not an internal page (suffix match).
    expect(
      isSenderAllowed(
        'swarm:publish-file',
        makeEvent({ url: fileUrl('/home/u/Downloads/x/src/renderer/pages/publish.html') })
      )
    ).toBe(false);
    // A non-allowlisted file inside the pages directory is not either.
    expect(isSenderAllowed('swarm:publish-file', page('evil.html'))).toBe(false);
    // The chrome's index.html loaded inside a webview is not the chrome.
    expect(
      isSenderAllowed(
        'wallet:send-transaction',
        makeEvent({ type: 'webview', url: fileUrl(CHROME_INDEX) })
      )
    ).toBe(false);
  });

  test('settings-only and profile-manager channels are narrower than internal', () => {
    expect(isSenderAllowed('permissions:revoke-all', page('settings.html'))).toBe(true);
    expect(isSenderAllowed('permissions:revoke-all', page('history.html'))).toBe(false);
    expect(isSenderAllowed('profile:delete', page('profiles.html'))).toBe(true);
    expect(isSenderAllowed('profile:delete', page('settings.html'))).toBe(true);
    expect(isSenderAllowed('profile:delete', page('downloads.html'))).toBe(false);
  });

  test('only Settings or the chrome may write the AI master switch over settings:save', () => {
    const { refusedSettingsKeys } = policy;
    expect(refusedSettingsKeys(page('settings.html'), { enableAi: true })).toEqual([]);
    expect(refusedSettingsKeys(chrome(), { enableAi: true })).toEqual([]);
    for (const file of ['home.html', 'history.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { enableAi: true, theme: 'dark' })).toEqual(['enableAi']);
      expect(refusedSettingsKeys(page(file), { theme: 'dark' })).toEqual([]);
    }
    expect(refusedSettingsKeys(page('home.html'), { aiInvitationDismissed: 'enable' })).toEqual([]);
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), { enableAi: true })).toEqual(['enableAi']);
    expect(refusedSettingsKeys(makeEvent({ url: fileUrl('/tmp/pages/settings.html') }), { enableAi: true })).toEqual(['enableAi']);
    expect(refusedSettingsKeys(web(), { enableAi: true })).toEqual(['enableAi']);
  });

  test("no renderer, not even the chrome or Settings, may write main's pending-payment records over settings:save (#1568)", () => {
    const { refusedSettingsKeys } = policy;
    // And the warning of a buy that may have paid (round 30 on #1571).
    for (const key of ['antPendingTopUps', 'antPendingSwaps', 'antUnresolvedPurchases']) {
      expect(refusedSettingsKeys(chrome(), { [key]: [] })).toEqual([key]);
      expect(refusedSettingsKeys(page('settings.html'), { [key]: [], theme: 'dark' })).toEqual([key]);
      expect(refusedSettingsKeys(page('home.html'), { [key]: [] })).toEqual([key]);
    }
    expect(refusedSettingsKeys(chrome(), { theme: 'dark' })).toEqual([]);
  });

  test('only Settings or the chrome may write strict mode over settings:save', () => {
    const { refusedSettingsKeys } = policy;
    const off = { loadOnlyVerifiedContent: false };
    expect(refusedSettingsKeys(page('settings.html'), off)).toEqual([]);
    expect(refusedSettingsKeys(chrome(), off)).toEqual([]);
    for (const file of ['home.html', 'history.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { ...off, theme: 'dark' })).toEqual(['loadOnlyVerifiedContent']);
    }
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), off)).toEqual(['loadOnlyVerifiedContent']);
    expect(refusedSettingsKeys(web(), { enableAi: true, ...off })).toEqual(['enableAi', 'loadOnlyVerifiedContent']);
  });

  test('only Settings or the chrome may write Allow seeding from private windows over settings:save', () => {
    const { refusedSettingsKeys } = policy;
    const on = { allowPrivateRadicleSeeding: true };
    expect(refusedSettingsKeys(page('settings.html'), on)).toEqual([]);
    expect(refusedSettingsKeys(chrome(), on)).toEqual([]);
    for (const file of ['rad-browser.html', 'home.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { ...on, theme: 'dark' })).toEqual(['allowPrivateRadicleSeeding']);
    }
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), on)).toEqual(['allowPrivateRadicleSeeding']);
    expect(refusedSettingsKeys(web(), on)).toEqual(['allowPrivateRadicleSeeding']);
  });

  test("only Settings or the chrome may write Don't announce what I seed over settings:save", () => {
    const { refusedSettingsKeys } = policy;
    const on = { announceRadicleSeeds: true };
    expect(refusedSettingsKeys(page('settings.html'), on)).toEqual([]);
    expect(refusedSettingsKeys(chrome(), on)).toEqual([]);
    for (const file of ['rad-browser.html', 'home.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { ...on, theme: 'dark' })).toEqual(['announceRadicleSeeds']);
    }
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), on)).toEqual(['announceRadicleSeeds']);
    expect(refusedSettingsKeys(web(), on)).toEqual(['announceRadicleSeeds']);
  });

  // #472: another internal page must not switch Secure DNS off or send every
  // lookup to a resolver it picked.
  test('only Settings or the chrome may write Secure DNS over settings:save', () => {
    const { refusedSettingsKeys } = policy;
    const dns = {
      secureDnsMode: 'off',
      secureDnsProvider: 'custom',
      secureDnsCustomTemplate: 'https://doh.attacker.example/dns-query',
    };
    expect(refusedSettingsKeys(page('settings.html'), dns)).toEqual([]);
    expect(refusedSettingsKeys(chrome(), dns)).toEqual([]);
    for (const file of ['home.html', 'history.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { ...dns, theme: 'dark' })).toEqual(Object.keys(dns));
    }
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), dns)).toEqual(
      Object.keys(dns)
    );
    expect(refusedSettingsKeys(web(), { secureDnsMode: 'off' })).toEqual(['secureDnsMode']);
  });

  // #474: another internal page must not turn third-party cookie blocking off.
  test('only Settings or the chrome may write blockThirdPartyCookies over settings:save', () => {
    const { refusedSettingsKeys } = policy;
    const allow = { blockThirdPartyCookies: false };
    expect(refusedSettingsKeys(page('settings.html'), allow)).toEqual([]);
    expect(refusedSettingsKeys(chrome(), allow)).toEqual([]);
    for (const file of ['home.html', 'history.html', 'private.html', 'error.html']) {
      expect(refusedSettingsKeys(page(file), { ...allow, theme: 'dark' })).toEqual([
        'blockThirdPartyCookies',
      ]);
    }
    expect(refusedSettingsKeys(page('settings.html', { subFrame: true }), allow)).toEqual([
      'blockThirdPartyCookies',
    ]);
    expect(refusedSettingsKeys(web(), allow)).toEqual(['blockThirdPartyCookies']);
  });

  test('a chrome sender must be the top frame of our index.html in a window', () => {
    expect(isSenderAllowed('wallet:send-transaction', chrome({ subFrame: true }))).toBe(false);
    expect(isSenderAllowed('wallet:send-transaction', chrome({ noFrame: true }))).toBe(false);
    expect(
      isSenderAllowed(
        'wallet:send-transaction',
        makeEvent({ type: 'window', url: 'https://evil.example/' })
      )
    ).toBe(false);
    expect(
      isSenderAllowed(
        'wallet:send-transaction',
        makeEvent({ type: 'window', url: fileUrl('/tmp/index.html') })
      )
    ).toBe(false);
    expect(isSenderAllowed('wallet:send-transaction', {})).toBe(false);
    expect(isSenderAllowed('wallet:send-transaction', undefined)).toBe(false);
  });
});

describe('installIpcSenderPolicy', () => {
  function fakeIpcMain() {
    const ipc = new EventEmitter();
    ipc.handlers = new Map();
    ipc.handle = function (channel, fn) {
      this.handlers.set(channel, fn);
    };
    ipc.invoke = (channel, event, ...args) => ipc.handlers.get(channel)(event, ...args);
    return ipc;
  }

  test('wraps handle(): allowed senders reach the handler, others get a rejection', () => {
    const ipc = fakeIpcMain();
    const logger = { warn: jest.fn() };
    installIpcSenderPolicy(ipc, { logger });
    const handler = jest.fn(() => 'signed');
    ipc.handle('wallet:send-transaction', handler);

    expect(ipc.invoke('wallet:send-transaction', chrome(), { to: '0x1' })).toBe('signed');
    expect(() => ipc.invoke('wallet:send-transaction', web(), { to: '0x1' })).toThrow(
      /not available/
    );
    expect(handler).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('wallet:send-transaction'));
    // The log carries the scheme, never the URL.
    expect(logger.warn.mock.calls[0][0]).not.toContain('evil.example');
  });

  test('wraps on(): a refused sync message still gets an answer', () => {
    const ipc = fakeIpcMain();
    installIpcSenderPolicy(ipc, { logger: { warn: jest.fn() } });
    const listener = jest.fn((event) => {
      event.returnValue = 'secret';
    });
    ipc.on('identity:get-something', listener);

    const refused = web();
    ipc.emit('identity:get-something', refused);
    expect(listener).not.toHaveBeenCalled();
    expect(refused.returnValue).toBeNull();

    const allowed = chrome();
    ipc.emit('identity:get-something', allowed);
    expect(allowed.returnValue).toBe('secret');
  });

  test('removeListener with the original function still removes the wrapped one', () => {
    const ipc = fakeIpcMain();
    installIpcSenderPolicy(ipc, { logger: { warn: jest.fn() } });
    const listener = jest.fn();
    ipc.on('adblock:scriptlets', listener);
    expect(ipc.listenerCount('adblock:scriptlets')).toBe(1);
    ipc.removeListener('adblock:scriptlets', listener);
    expect(ipc.listenerCount('adblock:scriptlets')).toBe(0);
  });

  test('once() listeners are gated and removed after firing', () => {
    const ipc = fakeIpcMain();
    installIpcSenderPolicy(ipc, { logger: { warn: jest.fn() } });
    const listener = jest.fn();
    ipc.once('window:close', listener);
    ipc.emit('window:close', web());
    expect(listener).not.toHaveBeenCalled();
    ipc.emit('window:close', chrome());
    ipc.emit('window:close', chrome());
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('is idempotent', () => {
    const ipc = fakeIpcMain();
    installIpcSenderPolicy(ipc);
    const once = ipc.handle;
    installIpcSenderPolicy(ipc);
    expect(ipc.handle).toBe(once);
  });
});

// Drift guard: the webview tiers must mirror webview-preload.js exactly —
// every main-bound channel the preload uses has a tier here, the tier matches
// the freedomAPI guard wrapping it, and nothing here is a channel the preload
// no longer uses (which would be a stale grant).
describe('webview tiers mirror webview-preload.js', () => {
  const source = fs.readFileSync(path.join(__dirname, 'webview-preload.js'), 'utf8');
  const CALL = /ipcRenderer\.(invoke|send|sendSync)\(\s*'([^']+)'/g;
  const GUARD_TIERS = {
    guardInternal: TIER.INTERNAL,
    guardSettingsPage: TIER.SETTINGS,
    guardProfileManagerPage: TIER.PROFILE_MANAGER,
    guardAgentLauncherPage: TIER.AGENT_LAUNCHER,
  };

  function preloadTiers() {
    const start = source.indexOf("exposeInMainWorld('freedomAPI'");
    expect(start).toBeGreaterThan(0);
    // End of the freedomAPI object literal: first `});` at column 0 after it.
    const end = source.indexOf('\n});', start);
    expect(end).toBeGreaterThan(start);
    const tiers = new Map();
    const add = (channel, tier) => {
      const previous = tiers.get(channel);
      if (previous && previous !== tier) {
        throw new Error(`${channel} is used at two tiers (${previous}, ${tier})`);
      }
      tiers.set(channel, tier);
    };

    // Inside freedomAPI: attribute each call to the guard that opened the
    // chunk it sits in.
    const api = source.slice(start, end);
    const chunks = api.split(/\b(guard(?:Internal|SettingsPage|ProfileManagerPage|AgentLauncherPage))\(/);
    for (let i = 1; i < chunks.length; i += 2) {
      const tier = GUARD_TIERS[chunks[i]];
      for (const match of chunks[i + 1].matchAll(CALL)) add(match[2], tier);
    }
    // A call in freedomAPI that precedes any guard would be unguarded.
    expect([...chunks[0].matchAll(CALL)]).toEqual([]);

    // Outside freedomAPI: document-start bootstrap. internal:get-theme is only
    // issued from installInternalPageTheme (internal pages).
    const outside = source.slice(0, start) + source.slice(end);
    for (const match of outside.matchAll(CALL)) {
      const tier = match[2] === 'internal:get-theme'
        ? TIER.INTERNAL
        : PAGE_CHANNELS.includes(match[2]) ? TIER.PAGE : TIER.PUBLIC;
      add(match[2], tier);
    }
    return tiers;
  }

  test('every preload channel has the tier its preload guard implies, and nothing extra', () => {
    const fromPreload = preloadTiers();
    expect(fromPreload.size).toBeGreaterThan(50);
    expect(Object.fromEntries([...WEBVIEW_CHANNEL_TIERS].sort())).toEqual(
      Object.fromEntries([...fromPreload].sort())
    );
  });

  // CALL only recognises a single-quoted literal channel, so any other shape
  // (double quotes, a template literal, a constant, a computed name) would be
  // invisible to the tier comparison above — CI green, while the runtime
  // policy refuses the unlisted channel and the feature is dead in the app.
  // Every main-bound call must therefore name its channel as a plain
  // single-quoted literal. (sendToHost goes to the embedder, not ipcMain.)
  test('every main-bound preload call names its channel as a single-quoted literal', () => {
    // Dot, bracket, or optional-chaining (`?.`, `?.[`) access, with any
    // whitespace, newlines or comments (`/*…*/`, `//…`) around the accessor;
    // only the exact `ipcRenderer.<method>('…'` text is the form CALL reads,
    // so anything else — `ipcRenderer\n  .invoke(`, `ipcRenderer./*c*/invoke(`
    // — is an offender. (A comment after the method name is caught by the
    // `literal` check on what follows it.)
    const gap = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*`;
    const anyCall = new RegExp(
      String.raw`ipcRenderer${gap}(\?\.${gap}\[|\?\.|\.|\[)${gap}['"\`]?(invoke|send|sendSync|postMessage)\b`,
      'g'
    );
    const literal = /^\(\s*'[^'\\$`]+'\s*[,)]/;
    const offenders = [];
    let total = 0;
    for (const match of source.matchAll(anyCall)) {
      total += 1;
      const rest = source.slice(match.index + match[0].length, match.index + match[0].length + 200);
      if (
        match[0] !== `ipcRenderer.${match[2]}` ||
        match[2] === 'postMessage' ||
        !literal.test(rest)
      ) {
        const line = source.slice(0, match.index).split('\n').length;
        offenders.push(
          `webview-preload.js:${line}: ${source.slice(match.index, match.index + 80).split('\n')[0]}`
        );
      }
    }
    expect(total).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
    // Nor may ipcRenderer escape under another name the scan can't see.
    expect(source).not.toMatch(/=\s*ipcRenderer\s*[;,\n]/);
    expect(source).not.toMatch(/\{[^}]*\b(invoke|send|sendSync)\b[^}]*\}\s*=\s*ipcRenderer/);
  });

  // The two tests above enumerate *bad* call shapes, which can never be
  // complete: `(ipcRenderer).invoke('x')`, `ipcRenderer.invoke.call(…)` or
  // `fn(ipcRenderer)` hand the object to an invoke the scans don't read. Close
  // the class instead by allow-listing every `ipcRenderer` token in the file:
  // each must be the one import, a comment line, a main-bound call in exactly
  // the form CALL reads, or a host/listener call that never reaches ipcMain.
  test('every ipcRenderer occurrence in the preload is an allow-listed form', () => {
    const allowed = [
      /^ipcRenderer\.(?:invoke|send|sendSync)\(\s*'[^'\\$`]+'\s*[,)]/,
      /^ipcRenderer\.(?:on|removeListener|sendToHost)\(/,
    ];
    const IMPORT = "const { contextBridge, ipcRenderer } = require('electron');";
    const offenders = [];
    let imports = 0;
    for (const match of source.matchAll(/\bipcRenderer\b/g)) {
      const lineStart = source.lastIndexOf('\n', match.index) + 1;
      const lineEnd = source.indexOf('\n', match.index);
      const line = source.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      if (line === IMPORT) {
        imports += 1;
        continue;
      }
      if (/^\s*\/\//.test(line)) continue;
      const rest = source.slice(match.index, match.index + 200);
      if (allowed.some((re) => re.test(rest))) continue;
      const lineNo = source.slice(0, match.index).split('\n').length;
      offenders.push(`webview-preload.js:${lineNo}: ${line.trim()}`);
    }
    expect(imports).toBe(1);
    expect(offenders).toEqual([]);
  });

  test('get-theme is only read inside installInternalPageTheme', () => {
    const fn = source.indexOf('function installInternalPageTheme');
    const call = source.indexOf("sendSync('internal:get-theme')");
    expect(fn).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(fn);
    expect(source.indexOf("sendSync('internal:get-theme')", call + 1)).toBe(-1);
  });
});

// freedom-core design 0011, PRQ-9: a page's provider requests have one way
// in, page:request to main. No provider channel is left between a tab, the
// chrome and main: no sendToHost bridge or listener in the tab's preload,
// none in the chrome's preload, no constant, no handler and no webview tier.
describe('no provider channel is left', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const PROVIDER_CHANNEL = /^(?:dapp|swarm|radicle):provider/;
  const PROVIDER_LITERAL = /'(?:dapp|swarm|radicle):provider[^']*'/;

  test('the tab\'s preload sends no provider request to the chrome and hears none back', () => {
    const preload = read('main/webview-preload.js');
    expect(preload).not.toMatch(PROVIDER_LITERAL);
    // What the preload still sends its embedder is the chrome's own UI.
    const toHost = [...preload.matchAll(/ipcRenderer\.sendToHost\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(toHost.length).toBeGreaterThan(0);
    for (const channel of toHost) expect(channel).not.toMatch(/^(?:dapp|swarm|radicle|ethereum|page):/);
    // Every listener for a provider's answers and events is main's page:event.
    const heard = [...preload.matchAll(/ipcRenderer\.on\(\s*'([^']+)'/g)].map((m) => m[1]);
    for (const channel of heard) expect(channel).not.toMatch(PROVIDER_CHANNEL);
    expect(heard).toContain('page:event');
  });

  test('the chrome\'s preload exposes no provider route', () => {
    const preload = read('main/preload.js');
    expect(preload).not.toMatch(PROVIDER_LITERAL);
    expect(preload).not.toMatch(/\b(?:swarmProvider|radicleProvider|dappProvider)\b/);
  });

  test('main has no provider channel: no constant, no webview tier, no handler', () => {
    const IPC = require('../shared/ipc-channels');
    for (const channel of Object.values(IPC)) {
      expect({ channel, provider: PROVIDER_CHANNEL.test(String(channel)) }).toEqual({ channel, provider: false });
    }
    for (const channel of WEBVIEW_CHANNEL_TIERS.keys()) expect(channel).not.toMatch(PROVIDER_CHANNEL);
    // No main-process source registers or sends one (comments may name the
    // channels that are gone).
    const mainDir = __dirname;
    const sources = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) sources.push(full);
      }
    };
    walk(mainDir);
    expect(sources.length).toBeGreaterThan(50);
    const offenders = [];
    for (const file of sources) {
      const code = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
        .join('\n');
      if (PROVIDER_LITERAL.test(code)) offenders.push(path.relative(mainDir, file));
    }
    expect(offenders).toEqual([]);
  });
});

describe('installation', () => {
  test('main/index.js installs the policy before any module can register a handler', () => {
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    const install = index.indexOf('installIpcSenderPolicy(ipcMain');
    expect(install).toBeGreaterThan(0);
    // The only requires above the install are electron itself and the
    // threadpool sizing, which sets an env var and requires nothing.
    const before = index.slice(0, install);
    const requires = [...before.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
    expect(requires).toEqual(['./uv-threadpool', 'electron', './ipc-sender-policy']);
  });
});

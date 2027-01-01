// The page a Handshake answer waits on is the browser's own `file:` page.
// Outside it, only the name the user typed is shown, and nothing is recorded.

const { EventEmitter } = require('events');
const path = require('path');
const { pathToFileURL } = require('url');
const { loadMainModule } = require('../../../test/helpers/main-process-test-utils');

const NAME = 'hns://sample';
const query = `?name=${encodeURIComponent(NAME)}&uri=ipfs%3A%2F%2Fbafyone%2F&resolver=dns.test`;

const guest = (url, hostWebContents) =>
  Object.assign(new EventEmitter(), {
    id: 2,
    hostWebContents,
    getType: () => 'webview',
    getURL: () => url,
    getTitle: () => 'Resolver-attested',
    isDestroyed: () => false,
  });

test('the address bar shows the name, and history leaves the page out', async () => {
  const { window } = global;
  global.window = {
    location: { href: 'file:///app/index.html' },
    internalPages: { routable: {} },
  };
  try {
    const urls = await import('./page-urls.js');
    const page = `file:///app/pages/hns-attested.html${query}`;
    expect(urls.getInterstitialDisplayName(page)).toBe(NAME);
    expect(urls.isHistoryRecordable(NAME, page)).toBe(false);
    // Only the browser's own page stands for a name.
    const site = `https://site.test/hns-attested.html${query}`;
    expect(urls.getInterstitialDisplayName(site)).toBeNull();
  } finally {
    global.window = window;
  }
});

test('the screen-share picker lists the tab by the name', async () => {
  const host = Object.assign(new EventEmitter(), {
    id: 1,
    isDestroyed: () => false,
    getOSProcessId: () => 1,
    send: jest.fn(),
  });
  const file = path.resolve(__dirname, '../pages/hns-attested.html');
  const tab = guest(`${pathToFileURL(file).href}${query}`, host);
  const { mod } = loadMainModule(require.resolve('../../main/permissions/screen-share'), {
    webContents: { getAllWebContents: () => [tab], fromId: () => tab, fromFrame: () => tab },
    electronOverrides: { webFrameMain: { fromFrameToken: () => null } },
    extraMocks: {
      [require.resolve('../../main/logger')]: () => ({ info() {}, warn() {}, error() {} }),
      [require.resolve('../../main/private/private-windows')]: () => ({
        getPartitionForWebContents: () => null,
      }),
      [require.resolve('../../main/favicons')]: () => ({ getCachedFavicon: () => null }),
    },
  });
  require('../../main/external-protocol').trackUserGestures(tab);
  tab.emit('input-event', {}, { type: 'mouseDown' });
  mod.requestScreenShare({
    guest: tab,
    host,
    origin: 'https://meet.test',
    details: { mediaTypes: ['video'], requestingUrl: 'https://meet.test/', isMainFrame: true },
    callback: jest.fn(),
    privatePartition: null,
  });
  const [, { id }] = host.send.mock.calls[0];
  const { sources } = await mod.listSources({ id, kind: 'tab', senderId: host.id });
  expect(sources.map((source) => source.detail)).toEqual([NAME]);
});

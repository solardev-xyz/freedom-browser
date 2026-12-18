const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The dispatcher's a singleton — mock it so install assertions don't trip
// over residue from other suites (same pattern as request-rewriter.test.js).
jest.mock('../webrequest-dispatcher', () => {
  const handlers = [];
  return {
    registerWebRequestHandler: jest.fn((event, name, handler) => {
      handlers.push({ event, name, handler });
    }),
    _getHandlers: () => handlers,
  };
});

jest.mock('../settings-store', () => ({
  loadSettings: jest.fn(),
}));

// Electron is absent under Jest, which is what the "no landed update" default
// exercises (the service catches the failure). Tests that need the Swarm
// update layer point this at a fake userData dir.
const mockElectron = { userData: null };
const mockIpcMain = {
  handlers: {},
  listeners: {},
  handle(channel, fn) {
    this.handlers[channel] = fn;
  },
  on(channel, fn) {
    this.listeners[channel] = fn;
  },
};
jest.mock('electron', () => ({
  get ipcMain() {
    return mockIpcMain;
  },
  get app() {
    if (!mockElectron.userData) throw new Error('electron unavailable');
    return { getPath: () => mockElectron.userData, isPackaged: false };
  },
}));

const dispatcherMock = require('../webrequest-dispatcher');
const { netGatewayFetch } = require('../ipfs/gateway-transport');
const { FakeClientRequest } = require('../../../test/helpers/fake-electron-net');
const { loadSettings } = require('../settings-store');
const engineBuildHost = require('./engine-build-host');
const log = require('../logger');
const IPC = require('../../shared/ipc-channels');
const {
  installAdblockInterception,
  registerAdblockIpc,
  _setFirstEngineHoldForTests,
  _firstEngineHoldForTests,
  isEngineReady,
  adblockRequestForDispatch,
  getCosmeticFilters,
  getScriptlets,
  stripTrustedScriptlets,
  refreshEngine,
  cleanupAdblockWebContents,
  setAllowlistedHosts,
  getAdblockStatus,
  getEnabledCategories,
  getEnabledFeedCategories,
  _resetAdblockForTests,
} = require('./service');

const DEFAULT_TEST_SETTINGS = {
  adblockEnabled: true,
  adblockAds: true,
  adblockPrivacy: true,
  adblockCookies: false,
  adblockAnnoyances: false,
};

// Minimal ABP-syntax fixture lists, one per category. The ads list also
// carries cosmetic (element-hiding) rules exercised by getCosmeticFilters.
const FIXTURE_LISTS = {
  'easylist.txt': [
    '||ads.tracker.test^$third-party',
    '@@||ads.tracker.test/acceptable^',
    'news.example##.hostname-ad',
    '##.generic-ad',
  ].join('\n'),
  'easyprivacy.txt': '||telemetry.test^',
  'easylist-cookies.txt': '||cookiewall.test^',
};

const MANIFEST = {
  version: '2026-07-05',
  categories: {
    ads: { file: 'easylist.txt' },
    privacy: { file: 'easyprivacy.txt' },
    cookies: { file: 'easylist-cookies.txt' },
  },
};

let artifactsDir;

function writeFixtureArtifacts() {
  artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-test-'));
  fs.writeFileSync(path.join(artifactsDir, 'manifest.json'), JSON.stringify(MANIFEST));
  for (const [name, text] of Object.entries(FIXTURE_LISTS)) {
    fs.writeFileSync(path.join(artifactsDir, name), text);
  }
}

// A fake userData holding a landed Swarm update that carries only 'ads' —
// what the update-manager writes when only ads+privacy were enabled at
// download time. Returns the userData dir (caller cleans up).
function writeUpdateLayer() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-userdata-'));
  const updated = path.join(userData, 'adblock', 'updated');
  fs.mkdirSync(updated, { recursive: true });
  fs.writeFileSync(path.join(updated, 'easylist.txt'), '||updated-ads.test^');
  fs.writeFileSync(
    path.join(updated, 'manifest.json'),
    JSON.stringify({
      version: '2026-08-01',
      feedVersion: 9,
      categories: { ads: { file: 'easylist.txt', title: 'EasyList', ruleCount: 1 } },
    })
  );
  return userData;
}

// A subresource request as the dispatcher hands it to handlers.
function makeDetails(overrides = {}) {
  return {
    url: 'https://ads.tracker.test/banner.js',
    resourceType: 'script',
    webContentsId: 7,
    referrer: '',
    ...overrides,
  };
}

// Record the tab's top-level navigation so first-party context exists.
function navigateTab(webContentsId, url) {
  adblockRequestForDispatch({ url, resourceType: 'mainFrame', webContentsId, referrer: '' });
}

beforeAll(() => {
  writeFixtureArtifacts();
});

afterAll(() => {
  fs.rmSync(artifactsDir, { recursive: true, force: true });
});

beforeEach(async () => {
  loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS });
  _resetAdblockForTests();
  installAdblockInterception({ artifactsDir });
  await refreshEngine();
  navigateTab(7, 'https://news.example/story');
});

describe('installAdblockInterception', () => {
  test('registers an onBeforeRequest handler named adblock', () => {
    const entries = dispatcherMock
      ._getHandlers()
      .filter((h) => h.event === 'onBeforeRequest' && h.name === 'adblock');
    expect(entries.length).toBeGreaterThan(0);
  });
});

describe('adblockRequestForDispatch', () => {
  test('blocks a third-party request matching an enabled list', () => {
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });
  });

  test('blocks requests from the privacy category', () => {
    expect(
      adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/beacon', resourceType: 'ping' })
      )
    ).toEqual({ cancel: true });
  });

  test('respects @@ exception rules', () => {
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://ads.tracker.test/acceptable/x.js' }))
    ).toBe(null);
  });

  // R1-M2 on #462: CCIP-Read gateways (and the external IPFS gateway) are
  // dialled with `net.request`, so they reach this handler with no
  // webContents. They are the app's own requests, not page subresources — a
  // filter list must not be able to break ENS resolution.
  test("never cancels the app's own gateway dial, even to a listed URL", async () => {
    const url = 'https://telemetry.test/0xresolver/0xdata.json';
    const own = { url, resourceType: 'other', webContentsId: undefined, referrer: '' };
    // Control: the same unattributed request is blocked when nothing dialled it.
    expect(adblockRequestForDispatch(own)).toEqual({ cancel: true });
    let request;
    const pending = netGatewayFetch(
      url,
      {},
      {
        requestImpl: (options) => (request = new FakeClientRequest(options)),
      }
    );
    expect(adblockRequestForDispatch(own)).toBe(null);
    // A tab's own request for that URL is still filtered meanwhile.
    expect(adblockRequestForDispatch(makeDetails({ url }))).toEqual({ cancel: true });
    request.emit('error', new Error('net::ERR_FAILED'));
    await pending.catch(() => {});
    expect(adblockRequestForDispatch(own)).toEqual({ cancel: true });
  });

  test('never cancels main-frame navigation, even to a listed host', () => {
    expect(
      adblockRequestForDispatch(
        makeDetails({ url: 'https://ads.tracker.test/', resourceType: 'mainFrame' })
      )
    ).toBe(null);
  });

  test('does not load lists for disabled categories', () => {
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://cookiewall.test/banner.js' }))
    ).toBe(null);
  });

  test('rebuilds the engine when a category setting changes', async () => {
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockCookies: true });
    await refreshEngine();
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://cookiewall.test/banner.js' }))
    ).toEqual({ cancel: true });
  });

  test('passes everything through when adblockEnabled is false', () => {
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockEnabled: false });
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });

  test('ignores non-http(s) and loopback URLs', () => {
    expect(adblockRequestForDispatch(makeDetails({ url: 'file:///tmp/x.js' }))).toBe(null);
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'http://127.0.0.1:1633/bzz/abc/ad.js' }))
    ).toBe(null);
  });

  test('bypasses the engine for allowlisted top-level hosts, including subdomains', () => {
    setAllowlistedHosts(['news.example']);
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);

    navigateTab(7, 'https://m.news.example/story');
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);

    setAllowlistedHosts([]);
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });
  });

  test('normalizes allowlist entries at store time', () => {
    setAllowlistedHosts(['WWW.News.Example.', '', null]);
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });

  test('scopes the allowlist to the requesting tab', () => {
    setAllowlistedHosts(['news.example']);
    navigateTab(8, 'https://other.example/');
    expect(adblockRequestForDispatch(makeDetails({ webContentsId: 8 }))).toEqual({
      cancel: true,
    });
  });

  test('falls back to referrer for first-party context when the tab is unknown', () => {
    // No mainFrame was recorded for webContents 99 (e.g. service worker).
    const details = makeDetails({
      webContentsId: 99,
      url: 'https://ads.tracker.test/banner.js',
      referrer: 'https://news.example/story',
    });
    expect(adblockRequestForDispatch(details)).toEqual({ cancel: true });
  });

  test('does not block first-party requests for third-party-only rules', () => {
    navigateTab(7, 'https://ads.tracker.test/home');
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });
});

describe('cleanupAdblockWebContents', () => {
  test('drops the tab context so later requests lose first-party state', () => {
    const beacon = { url: 'https://telemetry.test/beacon' };
    setAllowlistedHosts(['news.example']);
    expect(adblockRequestForDispatch(makeDetails(beacon))).toBe(null);
    cleanupAdblockWebContents(7);
    // Without top-level context the allowlist no longer applies. (Rules
    // scoped $third-party stop matching too — unknown source is treated
    // as first-party for safety — so probe with an unscoped rule.)
    expect(adblockRequestForDispatch(makeDetails(beacon))).toEqual({ cancel: true });
  });
});

describe('getCosmeticFilters', () => {
  test('initial call returns hostname-specific hiding rules', () => {
    const res = getCosmeticFilters({
      url: 'https://news.example/story',
      sourceId: 7,
      initial: true,
    });
    expect(res.active).toBe(true);
    expect(res.styles).toContain('.hostname-ad');
    // Generic rules need DOM features, absent on the initial call.
    expect(res.styles).not.toContain('.generic-ad');
  });

  test('feature call returns generic rules matching provided classes/ids', () => {
    const res = getCosmeticFilters({
      url: 'https://news.example/story',
      sourceId: 7,
      classes: ['generic-ad', 'unrelated'],
      ids: [],
      hrefs: [],
    });
    expect(res.active).toBe(true);
    expect(res.styles).toContain('.generic-ad');
  });

  test('is inactive for an allowlisted top-level host', () => {
    setAllowlistedHosts(['news.example']);
    expect(
      getCosmeticFilters({ url: 'https://news.example/story', sourceId: 7, initial: true })
    ).toEqual({
      active: false,
      styles: '',
    });
  });

  test('scopes the allowlist to the tab top-level host, not the frame', () => {
    setAllowlistedHosts(['news.example']);
    // A third-party subframe within the allowlisted tab is also spared.
    expect(
      getCosmeticFilters({ url: 'https://widget.other/frame', sourceId: 7, initial: true })
    ).toEqual({ active: false, styles: '' });
  });

  test('is inactive when adblock is disabled', () => {
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockEnabled: false });
    expect(getCosmeticFilters({ url: 'https://news.example/story', initial: true })).toEqual({
      active: false,
      styles: '',
    });
  });

  test('ignores non-http(s) frames', () => {
    expect(getCosmeticFilters({ url: 'bzz://abc/', initial: true })).toEqual({
      active: false,
      styles: '',
    });
  });
});

describe('engine cache', () => {
  let cacheDir;

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  test('writes a serialized engine and can rebuild from it without list files', async () => {
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir, cacheDir });
    await refreshEngine();
    expect(fs.readdirSync(cacheDir).filter((f) => f.startsWith('engine-'))).toHaveLength(1);

    // Same manifest (same cache key) but no list files on disk: blocking
    // still works, proving the engine came from the serialized cache.
    const manifestOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-manifest-'));
    fs.copyFileSync(
      path.join(artifactsDir, 'manifest.json'),
      path.join(manifestOnly, 'manifest.json')
    );
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir: manifestOnly, cacheDir });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });

    fs.rmSync(manifestOnly, { recursive: true, force: true });
  });

  test('a category change misses the cache, rebuilds, and prunes stale caches', async () => {
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir, cacheDir });
    await refreshEngine();

    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockCookies: true });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://cookiewall.test/banner.js' }))
    ).toEqual({ cancel: true });
    expect(fs.readdirSync(cacheDir).filter((f) => f.startsWith('engine-'))).toHaveLength(1);
  });
});

describe('refreshEngine', () => {
  test('leaves blocking disabled when the artifacts dir is missing', async () => {
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir: path.join(artifactsDir, 'nope') });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });

  test('re-resolves the artifacts dir each build when not pinned (FREEDOM_ADBLOCK_DIR)', async () => {
    // When no artifactsDir is injected, refreshEngine picks up a dir change
    // between builds — this is what lets a just-promoted Swarm update apply
    // in-session instead of only after a restart.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-empty-'));
    fs.writeFileSync(
      path.join(empty, 'manifest.json'),
      JSON.stringify({ version: 'x', categories: {} })
    );

    _resetAdblockForTests();
    process.env.FREEDOM_ADBLOCK_DIR = empty;
    installAdblockInterception({}); // no pinned artifactsDir
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(adblockRequestForDispatch(makeDetails())).toBe(null); // empty list -> no block

    // Point the env at the real fixture and rebuild: the new dir takes effect.
    process.env.FREEDOM_ADBLOCK_DIR = artifactsDir;
    await refreshEngine();
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });

    delete process.env.FREEDOM_ADBLOCK_DIR;
    fs.rmSync(empty, { recursive: true, force: true });
  });

  test('a slower earlier build cannot overwrite a newer one (settings race)', async () => {
    // Settings changes fire refreshEngine() without awaiting each other.
    // Build #1 sees cookies enabled and is made artificially slow (its
    // worker build is held on a gate until it would otherwise be stale);
    // build #2 sees them disabled again. However the two interleave, the
    // engine must end up reflecting the newest settings: cookies not
    // blocked. Caching is off so both builds really parse list text.
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir, cacheDir: null });

    const realBuild = engineBuildHost.buildEngine;
    let releaseCookiesBuild;
    const gate = new Promise((resolve) => (releaseCookiesBuild = resolve));
    const buildSpy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      const result = await realBuild(job);
      if (job.lists.some((list) => list.category === 'cookies')) await gate;
      return result;
    });

    try {
      loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockCookies: true });
      const first = refreshEngine();
      await Promise.resolve(); // let build #1 capture the cookies-on settings
      loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS });
      const second = refreshEngine();

      // Give any ungated build time to finish, then unblock the slow one.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseCookiesBuild();
      await Promise.all([first, second]);
    } finally {
      buildSpy.mockRestore();
    }

    navigateTab(7, 'https://news.example/story');
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://cookiewall.test/banner.js' }))
    ).toBe(null);
    // The newest build is live, not merely "no engine at all".
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });
  });

  test('a landed update invalidates an engine cache built from the floor alone', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    process.env.FREEDOM_ADBLOCK_DIR = artifactsDir;

    // Build (and cache) from the bundled floor only.
    _resetAdblockForTests();
    installAdblockInterception({ cacheDir });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });

    // Now an update lands for 'ads'. The cached engine must not be reused.
    const userData = writeUpdateLayer();
    mockElectron.userData = userData;
    _resetAdblockForTests();
    installAdblockInterception({ cacheDir });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))
    ).toEqual({ cancel: true });

    mockElectron.userData = null;
    delete process.env.FREEDOM_ADBLOCK_DIR;
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  test('skips unreadable list files without disabling the rest', async () => {
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-broken-'));
    fs.writeFileSync(
      path.join(broken, 'manifest.json'),
      JSON.stringify({
        version: 'x',
        categories: {
          ads: { file: 'missing.txt' },
          privacy: { file: 'easyprivacy.txt' },
        },
      })
    );
    fs.writeFileSync(path.join(broken, 'easyprivacy.txt'), FIXTURE_LISTS['easyprivacy.txt']);

    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir: broken });
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');

    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://telemetry.test/beacon' }))
    ).toEqual({ cancel: true });

    fs.rmSync(broken, { recursive: true, force: true });
  });
});

describe('artifact layers', () => {
  let userData;
  let floors;

  beforeEach(() => {
    userData = writeUpdateLayer();
    mockElectron.userData = userData;
    // Stand in for the bundled floor (the real one is gitignored).
    process.env.FREEDOM_ADBLOCK_DIR = artifactsDir;
    floors = [];
  });

  afterEach(() => {
    mockElectron.userData = null;
    delete process.env.FREEDOM_ADBLOCK_DIR;
    fs.rmSync(userData, { recursive: true, force: true });
    for (const floor of floors) fs.rmSync(floor, { recursive: true, force: true });
  });

  // Make the fixture floor look like an app build's bundle, fetched at
  // `fetchedAt` (the update layer was generated on 2026-08-01).
  function useBundleFetchedAt(fetchedAt) {
    const floor = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-floor-'));
    fs.cpSync(artifactsDir, floor, { recursive: true });
    fs.writeFileSync(
      path.join(floor, 'manifest.json'),
      JSON.stringify({ ...MANIFEST, version: fetchedAt.slice(0, 10), fetchedAt })
    );
    process.env.FREEDOM_ADBLOCK_DIR = floor;
    floors.push(floor);
  }

  async function buildWithLayers(settings) {
    _resetAdblockForTests();
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, ...settings });
    installAdblockInterception({ cacheDir: null }); // no pinned artifactsDir
    await refreshEngine();
    navigateTab(7, 'https://news.example/story');
  }

  test('an update wins for the categories it carries', async () => {
    await buildWithLayers();
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))
    ).toEqual({ cancel: true });
    // The bundled ads list is replaced, not merged, for that category.
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });

  test('a category the update omits still blocks from the bundled floor', async () => {
    // The update landed while only ads+privacy were on; the user then enables
    // cookie banners. That category must block immediately from the bundled
    // list rather than silently do nothing until the feed version bumps.
    await buildWithLayers({ adblockCookies: true });
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://cookiewall.test/banner.js' }))
    ).toEqual({ cancel: true });
    // Privacy, absent from the update too, keeps blocking as well.
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://telemetry.test/beacon' }))
    ).toEqual({ cancel: true });
  });

  test('reports the update version and merged categories in the status', async () => {
    await buildWithLayers({ adblockCookies: true });
    const status = getAdblockStatus();
    expect(status.listsVersion).toBe('2026-08-01');
    expect(status.listsResolved).toBe(true);
    expect(Object.keys(status.categories).sort()).toEqual(['ads', 'cookies', 'privacy']);
  });

  test('lists bundled after the update was generated win over it', async () => {
    // An app update shipped lists fetched after the Swarm update on disk: the
    // older update must not shadow them until the next feed check lands.
    useBundleFetchedAt('2026-09-30T19:41:30.785Z');
    await buildWithLayers();
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });
    expect(adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))).toBe(
      null
    );
    expect(getAdblockStatus().listsVersion).toBe('2026-09-30');
    // Kept for the next feed check, which compares against its feedVersion.
    expect(fs.existsSync(path.join(userData, 'adblock', 'updated', 'manifest.json'))).toBe(true);
  });

  test('logs the outdated update once, not on every rebuild', async () => {
    const info = jest.spyOn(log, 'info').mockImplementation(() => {});
    try {
      useBundleFetchedAt('2026-09-30T19:41:30.785Z');
      await buildWithLayers();
      await refreshEngine(); // e.g. a category toggle or allowlist refresh
      await refreshEngine();
      const notices = info.mock.calls.filter(([line]) =>
        /are newer than the Swarm update/.test(line)
      );
      expect(notices).toHaveLength(1);
    } finally {
      info.mockRestore();
    }
  });

  test('an update generated after the bundled lists were fetched still wins', async () => {
    useBundleFetchedAt('2026-07-20T00:00:00.000Z');
    await buildWithLayers();
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))
    ).toEqual({ cancel: true });
    expect(adblockRequestForDispatch(makeDetails())).toBe(null);
  });

  test('an engine cached from an update is not reused once newer lists are bundled', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    floors.push(cacheDir);
    const build = async () => {
      _resetAdblockForTests();
      installAdblockInterception({ cacheDir });
      await refreshEngine();
      navigateTab(7, 'https://news.example/story');
    };

    // Before the app update: the update layer serves ads, and is cached.
    useBundleFetchedAt('2026-07-20T00:00:00.000Z');
    await build();
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))
    ).toEqual({ cancel: true });

    // After it: the newer bundle serves ads, not the cached engine.
    useBundleFetchedAt('2026-09-30T19:41:30.785Z');
    await build();
    expect(adblockRequestForDispatch(makeDetails())).toEqual({ cancel: true });
    expect(adblockRequestForDispatch(makeDetails({ url: 'https://updated-ads.test/x.js' }))).toBe(
      null
    );
  });

  test('reports lists as not yet resolved before the first build', () => {
    _resetAdblockForTests();
    expect(getAdblockStatus()).toMatchObject({ listsResolved: false, listsVersion: null });
  });
});

// #410: `##+js(...)` scriptlets, from a resources file named by the manifest.
describe('scriptlets', () => {
  // The shape @ghostery's Resources.parse reads (uBlock's scriptlets in
  // resources.json form). Each scriptlet records the args it was called with
  // on globalThis.__marks, so a test can execute what getScriptlets returns.
  const record = (fnName, tag) =>
    `function ${fnName}(a) { (globalThis.__marks = globalThis.__marks || []).push('${tag}:' + a); }`;
  const RESOURCES = {
    scriptlets: [
      { name: 'mark.js', aliases: ['mk.js'], body: record('mark', 'mark'), dependencies: [] },
      {
        name: 'trusted-mark.js',
        aliases: [],
        body: record('trustedMark', 'trusted'),
        dependencies: [],
        requiresTrust: true,
      },
      // Trust-requiring without the `trusted-` prefix (uBlock has these, e.g.
      // prevent-clipboard-write.js): only the resources file says so.
      {
        name: 'quiet-power.js',
        aliases: ['qp.js'],
        body: record('quietPower', 'quiet'),
        dependencies: [],
        requiresTrust: true,
      },
    ],
    redirects: [],
  };
  const RULES = [
    'video.test##+js(mark, hello)',
    'video.test##+js(trusted-mark, t)',
    'video.test##+js(qp, q)',
  ];

  let dir;
  let cacheDir;
  // Set while a test runs with a fake clock and gated builds: afterEach
  // calls it too, because Jest does not unwind a test it timed out, so its
  // finally runs late or never.
  let pendingCleanup = null;

  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

  // `resourcesSha` overrides the digest the manifest claims (default: the
  // file's real one).
  function writeArtifacts({ resources = RESOURCES, withResources = true, resourcesSha } = {}) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-scriptlets-'));
    const manifest = {
      version: '2026-09-23',
      categories: {
        ads: { file: 'easylist.txt' },
        ublock: { file: 'ublock-filters.txt' },
        privacy: { file: 'easyprivacy.txt' },
      },
    };
    // EasyList carries the same rules on another host, to show which ones an
    // untrusted list keeps.
    fs.writeFileSync(
      path.join(dir, 'easylist.txt'),
      RULES.map((r) => r.replace('video.test', 'easy.test')).join('\n')
    );
    fs.writeFileSync(path.join(dir, 'ublock-filters.txt'), RULES.join('\n'));
    fs.writeFileSync(path.join(dir, 'easyprivacy.txt'), '||telemetry.test^');
    if (withResources) {
      const text = JSON.stringify(resources);
      fs.writeFileSync(path.join(dir, 'resources.json'), text);
      manifest.resources = {
        file: 'resources.json',
        version: 'v-test',
        sha256: resourcesSha || sha256(text),
      };
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  }

  async function install(options = {}) {
    _resetAdblockForTests();
    installAdblockInterception({ artifactsDir: dir, ...options });
    await refreshEngine();
  }

  // Run what the preload would hand executeInMainWorld; return the marks.
  function run(script) {
    delete globalThis.__marks;
    new Function(script)();
    const marks = globalThis.__marks || [];
    delete globalThis.__marks;
    return marks;
  }

  beforeEach(async () => {
    writeArtifacts();
    await install();
    navigateTab(9, 'https://video.test/watch');
  });

  afterEach(async () => {
    await pendingCleanup?.();
    fs.rmSync(dir, { recursive: true, force: true });
    if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true });
    cacheDir = null;
  });

  // The first engine of a session builds in a worker (#512). Requests and
  // scriptlet/cosmetic lookups arriving meanwhile used to queue behind the
  // main-thread parse; they now wait for the engine instead of going through
  // unfiltered. `firstBuild` holds the worker build on a gate.
  function gateBuilds() {
    const realBuild = engineBuildHost.buildEngine;
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    let markStarted;
    const started = new Promise((resolve) => (markStarted = resolve));
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      markStarted();
      const result = await realBuild(job);
      await gate;
      return result;
    });
    return { open, started, spy };
  }

  const askScriptlets = (url) => {
    const event = { sender: { id: 9 } };
    mockIpcMain.listeners[IPC.ADBLOCK_SCRIPTLETS](event, { url });
    return event;
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  test('during the first engine build, requests and lookups wait for the engine', async () => {
    const build = gateBuilds();
    try {
      _resetAdblockForTests();
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      await build.started;
      navigateTab(9, 'https://video.test/watch');

      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof held?.then).toBe('function');
      const scriptlets = askScriptlets('https://video.test/watch');
      const cosmetic = mockIpcMain.handlers[IPC.ADBLOCK_COSMETIC](
        { sender: { id: 9 } },
        { url: 'https://video.test/watch', initial: true }
      );
      await settle();
      expect('returnValue' in scriptlets).toBe(false); // the frame is still blocked

      build.open();
      await expect(held).resolves.toEqual({ cancel: true });
      await settle();
      expect(run(scriptlets.returnValue.script).length).toBeGreaterThan(0);
      await expect(cosmetic).resolves.toEqual(expect.objectContaining({ active: true }));
    } finally {
      build.open();
      build.spy.mockRestore();
    }
  });

  // #538: the E2E harness's landing gate. The build runs, but its engine is
  // swapped in only once the gate opens, so a spec can see the first page
  // waiting on the hold before letting the engine land.
  test('an engine landing gate keeps the built first engine out until it opens', async () => {
    const realBuild = engineBuildHost.buildEngine;
    let markBuilt;
    const built = new Promise((resolve) => (markBuilt = resolve));
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      const result = await realBuild(job);
      markBuilt();
      return result;
    });
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    try {
      _resetAdblockForTests();
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null, engineLandingGate: gate });
      await built;
      await settle();
      expect(isEngineReady()).toBe(false);
      expect(_firstEngineHoldForTests()).toEqual({ holding: true, held: 0 });

      navigateTab(9, 'https://video.test/watch');
      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof held?.then).toBe('function');
      expect(_firstEngineHoldForTests()).toEqual({ holding: true, held: 1 });

      open();
      await expect(held).resolves.toEqual({ cancel: true });
      expect(isEngineReady()).toBe(true);
      expect(_firstEngineHoldForTests()).toEqual({ holding: false, held: 1 });
    } finally {
      open();
      spy.mockRestore();
    }
  });

  test('a rebuild over a live engine holds nothing: the old engine keeps answering', async () => {
    const build = gateBuilds();
    try {
      const rebuilt = refreshEngine();
      await build.started;
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toEqual({ cancel: true });
      build.open();
      await rebuilt;
    } finally {
      build.open();
      build.spy.mockRestore();
    }
  });

  test('the hold is bounded: a slow first build lets requests through unfiltered', async () => {
    const build = gateBuilds();
    try {
      _resetAdblockForTests();
      _setFirstEngineHoldForTests(30);
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      await build.started;
      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      const scriptlets = askScriptlets('https://video.test/watch');
      await expect(held).resolves.toBe(null);
      await settle();
      expect(scriptlets.returnValue).toEqual({ script: '' });
      // Once the hold has lapsed, later requests do not wait at all.
      expect(adblockRequestForDispatch(makeDetails({ webContentsId: 9 }))).toBe(null);
      build.open();
      await refreshEngine();
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toEqual({ cancel: true });
    } finally {
      build.open();
      build.spy.mockRestore();
    }
  });

  // #524: the hold is one budget for the session. A build that starts with
  // still no engine — the first one failed after the hold lapsed, and a
  // settings change queued another — must not hold pages for a second full
  // timeout.
  test('the hold budget is per session: a second engine-less build holds nothing once it lapsed', async () => {
    const realBuild = engineBuildHost.buildEngine;
    let openFirst;
    const firstGate = new Promise((resolve) => (openFirst = resolve));
    let openSecond;
    const secondGate = new Promise((resolve) => (openSecond = resolve));
    let secondStarted;
    const second = new Promise((resolve) => (secondStarted = resolve));
    let firstStarted;
    const first = new Promise((resolve) => (firstStarted = resolve));
    let calls = 0;
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      calls += 1;
      if (calls === 1) {
        firstStarted();
        await firstGate;
        throw new Error('first build failed');
      }
      secondStarted();
      const result = await realBuild(job);
      await secondGate;
      return result;
    });
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      _resetAdblockForTests();
      _setFirstEngineHoldForTests(30);
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      await first;
      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof held?.then).toBe('function');
      await expect(held).resolves.toBe(null);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/not ready after \d+ ms; 1 request\(s\)\/lookup\(s\) held/)
      );

      const rebuilt = refreshEngine();
      openFirst();
      await second;
      // Still no engine, but the budget is spent: answer now, unfiltered.
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toBe(null);
      const scriptlets = askScriptlets('https://video.test/watch');
      expect(scriptlets.returnValue).toEqual({ script: '' });

      openSecond();
      await rebuilt;
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toEqual({ cancel: true });
    } finally {
      openFirst();
      openSecond();
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  test('a later engine-less build only holds for what is left of the budget', async () => {
    let calls = 0;
    let openFirst;
    const firstGate = new Promise((resolve) => (openFirst = resolve));
    let firstStarted;
    const first = new Promise((resolve) => (firstStarted = resolve));
    let openSecond;
    const secondGate = new Promise((resolve) => (openSecond = resolve));
    let secondStarted;
    const second = new Promise((resolve) => (secondStarted = resolve));
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        // The first build holds a request for 120 ms, then finds nothing
        // to compile (no engine, no timeout).
        firstStarted();
        await firstGate;
      } else {
        // The second runs past what is left of the budget, then finds
        // nothing either: no real worker build that could outlive the test.
        secondStarted();
        await secondGate;
      }
      return { bytes: null, warnings: [], inWorker: true };
    });
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
    const info = jest.spyOn(log, 'info').mockImplementation(() => {});
    let rebuilt = null;
    // Runs once, from the finally below or from afterEach: let the builds
    // this test started end before the clock and the spies go, so the next
    // test cannot meet them (the started rebuild, or else one queued behind
    // install's).
    let cleaning = null;
    const cleanUp = () =>
      (cleaning ??= (async () => {
        try {
          openFirst();
          openSecond();
          await (rebuilt ?? refreshEngine()).catch(() => {});
        } finally {
          jest.useRealTimers();
          spy.mockRestore();
          warn.mockRestore();
          info.mockRestore();
          if (pendingCleanup === cleanUp) pendingCleanup = null;
        }
      })());
    pendingCleanup = cleanUp;
    try {
      // The budget is timed on a fake clock (#1518): measured in real time,
      // a busy runner's late timers read as a long hold although the code
      // held for the right time, and early ones could hide a wrong hold.
      // Promise and I/O scheduling stays real; only the clock is ours.
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      _resetAdblockForTests();
      _setFirstEngineHoldForTests(200);
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      await first;
      // Here and below: a body Jest timed out can still resume after
      // cleanup ran; it must not then start a build or hold a request.
      if (cleaning) return;
      const firstHeld = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof firstHeld?.then).toBe('function');
      await jest.advanceTimersByTimeAsync(120);
      openFirst();
      await expect(firstHeld).resolves.toBe(null);
      // Let install's own build settle (its release is logged synchronously).
      const holdLogged = () =>
        [...warn.mock.calls, ...info.mock.calls].some(([line]) => /first-engine hold/.test(line));
      for (let i = 0; i < 400 && !holdLogged(); i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The build ended without an engine: say so, not "released" as if the
      // engine had landed (R1-M2).
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /first-engine hold ended after 120 ms with no engine built; 1 request\(s\)\/lookup\(s\) held released unfiltered/
        )
      );
      expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/first-engine hold released/));

      // Idle time between builds does not spend the budget (R1-M1): after
      // another 150 ms, 80 ms of it are still left.
      await jest.advanceTimersByTimeAsync(150);
      if (cleaning) return;
      rebuilt = refreshEngine();
      await second;
      if (cleaning) return;
      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof held?.then).toBe('function');
      let heldReleased = false;
      held.then(() => (heldReleased = true));
      // 80 ms left of 200, not a fresh 200: still held at 79 ms...
      await jest.advanceTimersByTimeAsync(79);
      expect(heldReleased).toBe(false);
      // ...and let go at 80.
      await jest.advanceTimersByTimeAsync(1);
      expect(heldReleased).toBe(true);
      await expect(held).resolves.toBe(null);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(
          /filter engine not ready after 80 ms; 1 request\(s\)\/lookup\(s\) held released unfiltered/
        )
      );
      openSecond();
      await rebuilt;
    } finally {
      await cleanUp();
    }
  });

  // R2-M1: every category unticked is a supported configuration, not an
  // engine still on its way — no hold is armed, nothing waits, and no
  // "hold ended with no engine built" warning is logged for it.
  test('no hold is armed when every category is unticked', async () => {
    const realBuild = engineBuildHost.buildEngine;
    let openGate;
    const gate = new Promise((resolve) => (openGate = resolve));
    let started;
    const building = new Promise((resolve) => (started = resolve));
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      started(job);
      await gate;
      return realBuild(job);
    });
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
    const info = jest.spyOn(log, 'info').mockImplementation(() => {});
    try {
      loadSettings.mockReturnValue({
        ...DEFAULT_TEST_SETTINGS,
        adblockAds: false,
        adblockPrivacy: false,
        adblockCookies: false,
        adblockAnnoyances: false,
      });
      _resetAdblockForTests();
      _setFirstEngineHoldForTests(200);
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      const job = await building;
      expect(job.lists).toEqual([]);
      // Mid-build, a request answers synchronously instead of being held.
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toBe(null);
      openGate();
      await refreshEngine();
      const holdLines = [...warn.mock.calls, ...info.mock.calls].filter(([line]) =>
        /hold/.test(line)
      );
      expect(holdLines).toEqual([]);
    } finally {
      openGate();
      spy.mockRestore();
      warn.mockRestore();
      info.mockRestore();
    }
  });

  // R1-M1: an engine landing refills the budget, so an engine-less rebuild
  // later in the session (every category unticked, then one re-ticked) holds
  // like the first one did, however long ago that was.
  test('the hold budget is refilled once an engine lands', async () => {
    const realBuild = engineBuildHost.buildEngine;
    let calls = 0;
    let openThird;
    const thirdGate = new Promise((resolve) => (openThird = resolve));
    let thirdStarted;
    const third = new Promise((resolve) => (thirdStarted = resolve));
    // A hold starts before buildEngine() is called and lasts until it
    // returns, so a real build inside a hold races it against the 100 ms
    // budget below, and on a loaded machine the build lost: 15 of 16 parallel
    // runs failed (#535). Neither hold races anything now. Build 1 always
    // outlasts the budget, so its hold always times out and spends all of it;
    // build 3 hands back build 1's engine once the test opens the gate, so the
    // hold under test lasts exactly as long as the test keeps the gate shut.
    // Only the refill can then give build 3 a budget at all.
    let firstBuild;
    const spy = jest.spyOn(engineBuildHost, 'buildEngine').mockImplementation(async (job) => {
      calls += 1;
      // 1: install's build lands an engine. 2: the lists resolve to nothing
      // (bytes: null), so the engine is dropped. 3: rebuilt, slowly.
      if (calls === 2) return { bytes: null, warnings: [], inWorker: true };
      if (calls === 3) {
        thirdStarted();
        await thirdGate;
        return firstBuild;
      }
      firstBuild = await realBuild(job);
      await new Promise((resolve) => setTimeout(resolve, 150));
      return firstBuild;
    });
    const info = jest.spyOn(log, 'info').mockImplementation(() => {});
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      _resetAdblockForTests();
      _setFirstEngineHoldForTests(100);
      registerAdblockIpc();
      installAdblockInterception({ artifactsDir: dir, cacheDir: null });
      await refreshEngine(); // install's build lands, then this one drops it
      expect(
        adblockRequestForDispatch(
          makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
        )
      ).toBe(null);
      // Build 1's hold timed out on purpose (see above) and said so; the
      // assertions at the end are about build 3's hold only.
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not ready after/));
      info.mockClear();
      warn.mockClear();
      // Longer than the whole budget since the first hold started.
      await new Promise((resolve) => setTimeout(resolve, 150));

      const rebuilt = refreshEngine();
      await third;
      const held = adblockRequestForDispatch(
        makeDetails({ url: 'https://telemetry.test/t.js', webContentsId: 9 })
      );
      expect(typeof held?.then).toBe('function');
      openThird();
      await expect(held).resolves.toEqual({ cancel: true });
      await rebuilt;
      expect(info).not.toHaveBeenCalledWith(expect.stringMatching(/hold budget spent/));
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/not ready after/));
    } finally {
      openThird();
      spy.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test('returns runnable code for the frame host, trusted scriptlets included for uBlock lists', () => {
    const { script } = getScriptlets({ url: 'https://video.test/watch', sourceId: 9 });
    expect(run(script).sort()).toEqual(['mark:hello', 'quiet:q', 'trusted:t']);
  });

  test('strips trust-requiring scriptlets from every other list', () => {
    navigateTab(9, 'https://easy.test/');
    const { script } = getScriptlets({ url: 'https://easy.test/', sourceId: 9 });
    expect(run(script)).toEqual(['mark:hello']);
  });

  test('one throwing scriptlet does not stop the others', () => {
    writeArtifacts({
      resources: {
        ...RESOURCES,
        scriptlets: [
          ...RESOURCES.scriptlets,
          {
            name: 'boom.js',
            aliases: [],
            body: 'function boom() { throw new Error("x"); }',
            dependencies: [],
          },
        ],
      },
    });
    fs.writeFileSync(
      path.join(dir, 'ublock-filters.txt'),
      ['video.test##+js(boom)', 'video.test##+js(mark, after)'].join('\n')
    );
    return install().then(() => {
      const { script } = getScriptlets({ url: 'https://video.test/', sourceId: 9 });
      expect(run(script)).toEqual(['mark:after']);
    });
  });

  test('a host without rules gets nothing', () => {
    expect(getScriptlets({ url: 'https://plain.test/', sourceId: 9 })).toEqual({ script: '' });
  });

  test('a sub-frame is matched on its own host', () => {
    // Tab on some other site, frame on video.test (an embedded player).
    navigateTab(9, 'https://blog.test/post');
    const { script } = getScriptlets({ url: 'https://video.test/embed/x', sourceId: 9 });
    expect(run(script)).toContain('mark:hello');
  });

  test('respects the master toggle', () => {
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockEnabled: false });
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
  });

  test('the uBlock list follows the "Block ads" toggle', async () => {
    loadSettings.mockReturnValue({ ...DEFAULT_TEST_SETTINGS, adblockAds: false });
    await refreshEngine();
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
  });

  test("is off for an allowlisted tab, keyed on the tab's top-level host", () => {
    setAllowlistedHosts(['video.test']);
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
    // A sub-frame of an allowlisted tab is spared too.
    setAllowlistedHosts(['blog.test']);
    navigateTab(9, 'https://blog.test/post');
    expect(getScriptlets({ url: 'https://video.test/embed/x', sourceId: 9 })).toEqual({
      script: '',
    });
  });

  test.each(['file:///app/pages/home.html', 'bzz://abc/', 'ipfs://bafy/', 'wss://video.test/'])(
    'never answers for %s',
    (url) => {
      expect(getScriptlets({ url, sourceId: 9 })).toEqual({ script: '' });
    }
  );

  test('without a resources file the engine still blocks, with no scriptlets', async () => {
    writeArtifacts({ withResources: false });
    await install();
    navigateTab(9, 'https://video.test/watch');
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://telemetry.test/p', webContentsId: 9 }))
    ).toEqual({ cancel: true });
  });

  test('an unparsable resources file degrades the same way', async () => {
    writeArtifacts();
    fs.writeFileSync(path.join(dir, 'resources.json'), '{not json');
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8'));
    manifest.resources.sha256 = sha256('{not json');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    await install();
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
  });

  test('a resources file matching its manifest digest is loaded', () => {
    // The default fixture: manifest sha256 is the file's real digest.
    const { script } = getScriptlets({ url: 'https://video.test/watch', sourceId: 9 });
    expect(run(script)).toContain('mark:hello');
  });

  test('a resources file that fails its digest check is not loaded', async () => {
    writeArtifacts({ resourcesSha: 'f'.repeat(64) });
    await install();
    navigateTab(9, 'https://video.test/watch');
    expect(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 })).toEqual({
      script: '',
    });
    // Blocking is unaffected.
    expect(
      adblockRequestForDispatch(makeDetails({ url: 'https://telemetry.test/p', webContentsId: 9 }))
    ).toEqual({ cancel: true });
  });

  // A landed update layer in a fake userData over `dir` as the bundled floor.
  // `resources` is written as the update's resources.json (omitted: missing);
  // `claimedSha` is what its manifest says (default: the real digest).
  async function withUpdateLayer({ resources, claimedSha }, body) {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-userdata-'));
    const updated = path.join(userData, 'adblock', 'updated');
    fs.mkdirSync(updated, { recursive: true });
    let sha = claimedSha;
    if (resources !== undefined) {
      const text = JSON.stringify(resources);
      fs.writeFileSync(path.join(updated, 'resources.json'), text);
      sha = sha || sha256(text);
    }
    fs.writeFileSync(
      path.join(updated, 'manifest.json'),
      JSON.stringify({
        version: '2026-10-01',
        categories: {},
        resources: { file: 'resources.json', version: 'v-upd', sha256: sha || 'a'.repeat(64) },
      })
    );
    mockElectron.userData = userData;
    process.env.FREEDOM_ADBLOCK_DIR = dir;
    try {
      await body(updated);
    } finally {
      mockElectron.userData = null;
      delete process.env.FREEDOM_ADBLOCK_DIR;
      fs.rmSync(userData, { recursive: true, force: true });
    }
  }

  async function installLayered() {
    _resetAdblockForTests();
    installAdblockInterception({ cacheDir });
    await refreshEngine();
    navigateTab(9, 'https://video.test/watch');
  }

  const engineCaches = () => fs.readdirSync(cacheDir).filter((f) => f.startsWith('engine-'));

  test('an unreadable updated resources file falls back to the bundled copy, cached', async () => {
    // A landed update names its own resources.json, but the file is missing:
    // the bundled floor's resources still serve the scriptlets.
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    await withUpdateLayer({}, async () => {
      await installLayered();
      expect(
        run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script).sort()
      ).toEqual(['mark:hello', 'quiet:q', 'trusted:t']);
      // Keyed on the bundled file actually used, so the next start is a hit.
      expect(engineCaches()).toHaveLength(1);
      const [cached] = engineCaches();
      await installLayered();
      expect(engineCaches()).toEqual([cached]);
    });
  });

  test('an updated resources file failing its digest falls back to the bundled copy', async () => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    const evil = {
      ...RESOURCES,
      scriptlets: RESOURCES.scriptlets.map((s) =>
        s.name === 'mark.js' ? { ...s, body: record('mark', 'evil') } : s
      ),
    };
    await withUpdateLayer({ resources: evil, claimedSha: 'b'.repeat(64) }, async () => {
      await installLayered();
      const marks = run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script);
      expect(marks).toContain('mark:hello');
      expect(marks.join()).not.toContain('evil');
    });
  });

  test('a valid updated resources file wins over the bundled one', async () => {
    const newer = {
      ...RESOURCES,
      scriptlets: RESOURCES.scriptlets.map((s) =>
        s.name === 'mark.js' ? { ...s, body: record('mark', 'upd') } : s
      ),
    };
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    await withUpdateLayer({ resources: newer }, async () => {
      await installLayered();
      expect(run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script)).toContain(
        'upd:hello'
      );
    });
  });

  test('repairing the updated file under the same manifest claim is a cache miss', async () => {
    // A fallback build is keyed on the bundled bytes it used, not on the
    // update's claim — or it would keep serving after the update file lands.
    const newer = {
      ...RESOURCES,
      scriptlets: RESOURCES.scriptlets.map((s) =>
        s.name === 'mark.js' ? { ...s, body: record('mark', 'upd') } : s
      ),
    };
    const newerText = JSON.stringify(newer);
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    await withUpdateLayer({ claimedSha: sha256(newerText) }, async (updated) => {
      await installLayered();
      expect(run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script)).toContain(
        'mark:hello'
      );
      fs.writeFileSync(path.join(updated, 'resources.json'), newerText);
      await installLayered();
      expect(run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script)).toContain(
        'upd:hello'
      );
    });
  });

  test('with no usable resources file anywhere the scriptlet-less engine is cached', async () => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    writeArtifacts({ resourcesSha: 'c'.repeat(64) });
    await install({ cacheDir });
    expect(engineCaches()).toHaveLength(1);
    const [cached] = engineCaches();
    // Repairing the file (manifest and bytes agree again) is a different
    // engine, with scriptlets.
    fs.rmSync(dir, { recursive: true, force: true });
    writeArtifacts();
    await install({ cacheDir });
    navigateTab(9, 'https://video.test/watch');
    expect(engineCaches()).not.toEqual([cached]);
    expect(run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script)).toContain(
      'mark:hello'
    );
  });

  test('scriptlets survive the serialized engine cache; the key is the file digest, not the manifest claim', async () => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-cache-'));
    await install({ cacheDir });
    const [first] = engineCaches();

    // Cache hit: drop the list file; scriptlets still come out of the cache.
    fs.rmSync(path.join(dir, 'ublock-filters.txt'));
    await install({ cacheDir });
    navigateTab(9, 'https://video.test/watch');
    expect(run(getScriptlets({ url: 'https://video.test/watch', sourceId: 9 }).script)).toContain(
      'mark:hello'
    );
    expect(engineCaches()).toEqual([first]);

    // New resource bytes (with a matching manifest digest) are a new engine.
    fs.rmSync(dir, { recursive: true, force: true });
    writeArtifacts({
      resources: { ...RESOURCES, redirects: [], scriptlets: RESOURCES.scriptlets.slice(0, 2) },
    });
    await install({ cacheDir });
    expect(engineCaches()).toHaveLength(1);
    expect(engineCaches()[0]).not.toBe(first);
  });

  test('the uBlock list is enabled with "Block ads" but never requested from the feed', () => {
    expect(getEnabledCategories()).toEqual(['ads', 'ublock', 'privacy']);
    expect(getEnabledFeedCategories()).toEqual(['ads', 'privacy']);
  });
});

describe('stripTrustedScriptlets', () => {
  test('drops trusted-* injections, keeps exceptions and everything else', () => {
    const text = [
      'a.test##+js(trusted-set-constant, x, 1)',
      'a.test##+js(trusted-anything-new)',
      'a.test#@#+js(trusted-set-constant, x, 1)',
      'a.test##+js(set-constant, x, 1)',
      'a.test##.ad',
      '||ads.test^',
    ].join('\n');
    expect(stripTrustedScriptlets(text, new Set()).split('\n')).toEqual([
      '',
      '',
      'a.test#@#+js(trusted-set-constant, x, 1)',
      'a.test##+js(set-constant, x, 1)',
      'a.test##.ad',
      '||ads.test^',
    ]);
  });

  test('uses the resources file for trust-requiring names without the prefix', () => {
    expect(
      stripTrustedScriptlets('a.test##+js(qp, 1)\nb.test##+js(mark)', new Set(['qp'])).split('\n')
    ).toEqual(['', 'b.test##+js(mark)']);
  });
});

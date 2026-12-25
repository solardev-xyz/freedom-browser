const fs = require('fs');
const path = require('path');
const IPC = require('../shared/ipc-channels');
const {
  createIpcMainMock,
  createTempUserDataDir,
  loadMainModule,
  removeTempUserDataDir,
} = require('../../test/helpers/main-process-test-utils');

function loadSettingsStore(options = {}) {
  const logger = { error: jest.fn(), warn: jest.fn() };
  const loaded = loadMainModule(require.resolve('./settings-store'), {
    ...options,
    extraMocks: {
      ...(options.extraMocks || {}),
      [require.resolve('./logger')]: () => logger,
    },
  });
  return { ...loaded, logger };
}

describe('settings-store', () => {
  let userDataDir;

  beforeEach(() => {
    userDataDir = createTempUserDataDir();
  });

  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  test('loads defaults and applies the system theme when no file exists', () => {
    const { mod, nativeTheme } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings()).toEqual(
      expect.objectContaining({
        theme: 'system',
        enableAi: false,
        aiInvitationDismissed: false,
        enableIdentityWallet: true,
        startAntAtLaunch: true,
        startIpfsAtLaunch: true,
        startRadicleAtLaunch: false,
        enableTorIntegration: false,
        startTorAtLaunch: false,
        routeIpfsThroughTor: false,
        routeRadicleThroughTor: false,
        announceRadicleSeeds: true,
        allowPrivateRadicleSeeding: false,
        autoUpdate: true,
        showBookmarkBar: false,
        searchProvider: 'duckduckgo',
        customSearchProviders: [],
        sidebarOpen: false,
        sidebarWidth: 320,
        blockUnverifiedEns: true,
        openWithoutGateway: false,
        loadOnlyVerifiedContent: false,
        showIpfsProgressStatus: false,
      })
    );
    expect(mod.loadSettings()).not.toHaveProperty('antNodeMode');
    expect(nativeTheme.themeSource).toBe('system');
  });

  test.each([undefined, 'true', 1, null, false])('AI requires an explicit boolean opt-in (stored %p)', value => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ enableAi: value }));
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings().enableAi).toBe(false);
    mod.saveSettings({ enableAi: true, aiInvitationDismissed: 'connect' });
    expect(mod.loadSettings()).toMatchObject({ enableAi: true, aiInvitationDismissed: 'connect' });
    mod.saveSettings({ enableAi: 'false', aiInvitationDismissed: 0 });
    expect(mod.loadSettings()).toMatchObject({ enableAi: true, aiInvitationDismissed: 'connect' });
    mod.saveSettings({ enableAi: false });
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted).toMatchObject({ enableAi: false, aiInvitationDismissed: 'connect' });
  });

  test("main's pending-payment records persist through saveSettings, and through the service's stores (#1568)", () => {
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings()).toMatchObject({ antPendingTopUps: [], antPendingSwaps: [] });
    const { createPendingTopUpSettingsStore, createPendingSwapSettingsStore } = require('./swarm/publish-setup-service');
    const topUps = createPendingTopUpSettingsStore({ loadSettings: mod.loadSettings, saveSettings: mod.saveSettings });
    const swaps = createPendingSwapSettingsStore({ loadSettings: mod.loadSettings, saveSettings: mod.saveSettings });
    const record = { wallet: '0x' + '12'.repeat(20), chequebook: '0x' + 'ab'.repeat(20), at: 1, proof: 'none' };
    expect(topUps.save([record])).toBe(true);
    expect(swaps.save([{ wallet: record.wallet, at: 2 }])).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.antPendingTopUps).toEqual([record]);
    expect(persisted.antPendingSwaps).toEqual([{ wallet: record.wallet, at: 2 }]);
    expect(topUps.load()).toEqual([record]);
    expect(swaps.load()).toEqual([{ wallet: record.wallet, at: 2 }]);
    // The warning of a buy that may have paid, the same way (round 30 on #1571).
    expect(mod.loadSettings()).toMatchObject({ antUnresolvedPurchases: [] });
    const { createUnresolvedPurchaseSettingsStore } = require('./swarm/publish-setup-service');
    const unresolved = createUnresolvedPurchaseSettingsStore({ loadSettings: mod.loadSettings, saveSettings: mod.saveSettings });
    const warning = { wallet: record.wallet, id: 'run:3', at: 4 };
    expect(unresolved.save([warning])).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8')).antUnresolvedPurchases).toEqual([warning]);
    expect(unresolved.load()).toEqual([warning]);
  });

  // Strict mode (freedom-core design 0009): off unless the file holds `true`,
  // and a save takes only a boolean.
  test.each([undefined, 'true', 1, null, false])('strict mode is on only for an explicit boolean (stored %p)', value => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ loadOnlyVerifiedContent: value }));
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings().loadOnlyVerifiedContent).toBe(false);
    expect(mod.saveSettings({ loadOnlyVerifiedContent: true })).toBe(true);
    expect(mod.loadSettings().loadOnlyVerifiedContent).toBe(true);
    for (const junk of ['false', 0, null, {}]) {
      mod.saveSettings({ loadOnlyVerifiedContent: junk });
      expect(mod.loadSettings().loadOnlyVerifiedContent).toBe(true);
    }
    mod.saveSettings({ loadOnlyVerifiedContent: false });
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.loadOnlyVerifiedContent).toBe(false);
  });

  // Allow seeding from private windows (freedom-core design 0008, question
  // 11): off unless the file holds `true`, and a save takes only a boolean.
  test.each([undefined, 'true', 1, null, false])('Allow seeding from private windows is on only for an explicit boolean (stored %p)', value => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ allowPrivateRadicleSeeding: value }));
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings().allowPrivateRadicleSeeding).toBe(false);
    expect(mod.saveSettings({ allowPrivateRadicleSeeding: true })).toBe(true);
    expect(mod.loadSettings().allowPrivateRadicleSeeding).toBe(true);
    for (const junk of ['false', 0, null, {}]) {
      mod.saveSettings({ allowPrivateRadicleSeeding: junk });
      expect(mod.loadSettings().allowPrivateRadicleSeeding).toBe(true);
    }
    mod.saveSettings({ allowPrivateRadicleSeeding: false });
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.allowPrivateRadicleSeeding).toBe(false);
    expect(loadSettingsStore({ userDataDir }).mod.loadSettings().allowPrivateRadicleSeeding).toBe(false);
  });

  // Don't announce what I seed (freedom-core design 0008, question 12):
  // announcing unless the file holds `false`, and a save takes only a boolean.
  test.each([undefined, 'false', 0, null, true])("the node announces what it seeds unless the file holds false (stored %p)", value => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ announceRadicleSeeds: value }));
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings().announceRadicleSeeds).toBe(true);
    expect(mod.saveSettings({ announceRadicleSeeds: false })).toBe(true);
    expect(mod.loadSettings().announceRadicleSeeds).toBe(false);
    for (const junk of ['true', 1, null, {}]) {
      mod.saveSettings({ announceRadicleSeeds: junk });
      expect(mod.loadSettings().announceRadicleSeeds).toBe(false);
    }
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.announceRadicleSeeds).toBe(false);
    expect(loadSettingsStore({ userDataDir }).mod.loadSettings().announceRadicleSeeds).toBe(false);
    mod.saveSettings({ announceRadicleSeeds: true });
    expect(loadSettingsStore({ userDataDir }).mod.loadSettings().announceRadicleSeeds).toBe(true);
  });

  test("the inventory setting's change reaches the change listeners, with the value before it", () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const heard = [];
    mod.onSettingsChanged((merged, previous) =>
      heard.push([merged.announceRadicleSeeds, previous.announceRadicleSeeds])
    );
    expect(mod.saveSettings({ announceRadicleSeeds: false })).toBe(true);
    expect(mod.saveSettings({ announceRadicleSeeds: 'true' })).toBe(true);
    expect(mod.saveSettings({ announceRadicleSeeds: true })).toBe(true);
    expect(heard).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  // #881: a dismissal records the setup step it hid, so later steps still show.
  test.each([
    [true, 'enable'],
    ['enable', 'enable'],
    ['connect', 'connect'],
    ['resume', 'resume'],
    [false, false],
    [undefined, false],
    ['true', false],
    ['other', false],
    [1, false],
    [null, false],
  ])('the dismissed start-page step loads from %p as %p', (stored, loaded) => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ aiInvitationDismissed: stored }));
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.loadSettings().aiInvitationDismissed).toBe(loaded);
  });

  test('only a setup step or false can be saved as the dismissed start-page step', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    for (const step of ['enable', 'connect', 'resume']) {
      mod.saveSettings({ aiInvitationDismissed: step });
      expect(mod.loadSettings().aiInvitationDismissed).toBe(step);
    }
    for (const invalid of [true, 'other', 1, null, {}]) {
      mod.saveSettings({ aiInvitationDismissed: invalid });
      expect(mod.loadSettings().aiInvitationDismissed).toBe('resume');
    }
    mod.saveSettings({ aiInvitationDismissed: false });
    expect(mod.loadSettings().aiInvitationDismissed).toBe(false);
  });

  test('merges persisted settings with defaults and applies the saved theme', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({ theme: 'dark', autoUpdate: false }),
      'utf-8'
    );

    const { mod, nativeTheme } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings()).toEqual(
      expect.objectContaining({
        theme: 'dark',
        autoUpdate: false,
        startAntAtLaunch: true,
        showBookmarkBar: false,
      })
    );
    expect(nativeTheme.themeSource).toBe('dark');
  });

  test('migrates bee-era keys to ant-named keys and drops the old keys', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ theme: 'dark', startBeeAtLaunch: false }),
      'utf-8'
    );

    const { mod } = loadSettingsStore({ userDataDir });

    const loaded = mod.loadSettings();
    expect(loaded.startAntAtLaunch).toBe(false);
    expect(loaded).not.toHaveProperty('startBeeAtLaunch');

    // Live file is rewritten with the new keys and no old keys.
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(persisted.startAntAtLaunch).toBe(false);
    expect(persisted).not.toHaveProperty('startBeeAtLaunch');
  });

  test('does not overwrite an ant-named key already present when migrating', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({ startBeeAtLaunch: false, startAntAtLaunch: true }),
      'utf-8'
    );

    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings().startAntAtLaunch).toBe(true);
  });

  // The ultra-light/light switch is gone: the node always starts able to
  // publish. A saved mode, under either name, is dropped from the live file.
  test.each([
    [{ antNodeMode: 'light' }],
    [{ antNodeMode: 'ultraLight' }],
    [{ beeNodeMode: 'light' }],
    [{ beeNodeMode: 'light', antNodeMode: 'ultraLight' }],
  ])('drops the retired Swarm node mode setting %j', (saved) => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', ...saved }), 'utf-8');

    const { mod } = loadSettingsStore({ userDataDir });

    const loaded = mod.loadSettings();
    expect(loaded).not.toHaveProperty('antNodeMode');
    expect(loaded).not.toHaveProperty('beeNodeMode');
    expect(loaded.theme).toBe('dark');
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(persisted).toEqual({ theme: 'dark' });
  });

  test('removes the obsolete Radicle feature gate without changing startup intent', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ enableRadicleIntegration: false, startRadicleAtLaunch: true }),
      'utf-8'
    );

    const { mod } = loadSettingsStore({ userDataDir });

    const loaded = mod.loadSettings();
    expect(loaded).not.toHaveProperty('enableRadicleIntegration');
    expect(loaded.startRadicleAtLaunch).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(persisted).not.toHaveProperty('enableRadicleIntegration');
    expect(persisted.startRadicleAtLaunch).toBe(true);
  });

  // Main peeks before it holds the profile gate (index.js): nothing may be
  // written to the profile before the holder says `locked` (freedom-core
  // design 0013).
  test('peekSettings gives the migrated settings without writing them back or caching them', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    const stored = JSON.stringify({ theme: 'dark', enableAi: true, startBeeAtLaunch: false, antNodeMode: 'light' });
    fs.writeFileSync(settingsPath, stored, 'utf-8');

    const { mod, nativeTheme } = loadSettingsStore({ userDataDir });

    const peeked = mod.peekSettings();
    expect(peeked).toEqual(expect.objectContaining({ theme: 'dark', enableAi: true, startAntAtLaunch: false }));
    expect(peeked).not.toHaveProperty('antNodeMode');
    expect(peeked).not.toHaveProperty('startBeeAtLaunch');
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(stored);
    expect(nativeTheme.themeSource).toBe('system');

    // The first load writes the migrations back.
    expect(mod.loadSettings()).toEqual(expect.objectContaining({ theme: 'dark', startAntAtLaunch: false }));
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))).toEqual({
      theme: 'dark',
      enableAi: true,
      startAntAtLaunch: false,
    });
    expect(nativeTheme.themeSource).toBe('dark');
  });

  test('peekSettings falls back to defaults on an invalid file and leaves it alone', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{not-valid-json', 'utf-8');

    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.peekSettings()).toEqual(expect.objectContaining({ theme: 'system', enableAi: false }));
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{not-valid-json');
  });

  test('falls back to defaults when the settings file is invalid', () => {
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), '{not-valid-json', 'utf-8');

    const { mod, nativeTheme } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings()).toEqual(
      expect.objectContaining({
        theme: 'system',
        autoUpdate: true,
      })
    );
    expect(nativeTheme.themeSource).toBe('system');
  });

  // PowerShell 5's `Set-Content -Encoding UTF8` and some Windows editors
  // save UTF-8 with a byte-order mark (seen on a real Windows 11 desktop,
  // 2026-12-05). Built at run time so the file holds the mark's bytes.
  test('reads a settings file saved with a UTF-8 byte-order mark', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    const bom = String.fromCharCode(0xfeff);
    fs.writeFileSync(settingsPath, bom + JSON.stringify({ theme: 'dark', startRadicleAtLaunch: true }), 'utf-8');
    expect(fs.readFileSync(settingsPath).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));

    const { mod, logger } = loadSettingsStore({ userDataDir });

    expect(mod.peekSettings()).toEqual(expect.objectContaining({ theme: 'dark', startRadicleAtLaunch: true }));
    expect(mod.loadSettings()).toEqual(expect.objectContaining({ theme: 'dark', startRadicleAtLaunch: true }));
    expect(logger.error).not.toHaveBeenCalled();
    expect(fs.readdirSync(userDataDir).filter((name) => name.includes('malformed'))).toEqual([]);
  });

  const malformedCopies = () =>
    fs.readdirSync(userDataDir).filter((name) => name.startsWith('settings.json.malformed-'));

  test.each([
    ['text that is not JSON', '{not-valid-json'],
    ['a JSON array', '[]'],
    ['JSON null', 'null'],
    ['a JSON number', '5'],
  ])('keeps a copy of a malformed settings file (%s) before a save replaces it', (_label, stored) => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, stored, 'utf-8');

    const { mod, logger } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings()).toEqual(expect.objectContaining({ theme: 'system' }));
    const copies = malformedCopies();
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^settings\.json\.malformed-[0-9a-f]{16}$/);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(copies[0]));

    expect(mod.saveSettings({ theme: 'light' })).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).theme).toBe('light');
    expect(fs.readFileSync(path.join(userDataDir, copies[0]), 'utf-8')).toBe(stored);
  });

  test('a file left malformed across starts is copied once', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{not-valid-json', 'utf-8');

    loadSettingsStore({ userDataDir }).mod.loadSettings();
    const { mod, logger } = loadSettingsStore({ userDataDir });
    mod.loadSettings();

    expect(malformedCopies()).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('already holds it'));

    fs.writeFileSync(settingsPath, '{also-not-json', 'utf-8');
    loadSettingsStore({ userDataDir }).mod.loadSettings();
    expect(malformedCopies()).toHaveLength(2);
  });

  const copyNameFor = (stored) =>
    `settings.json.malformed-${require('crypto')
      .createHash('sha256')
      .update(Buffer.from(stored, 'utf-8'))
      .digest('hex')
      .slice(0, 16)}`;

  test('a malformed file no copy could be kept for is never replaced by a save', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{not-valid-json', 'utf-8');
    // A directory where the copy goes: the copy can't be written.
    fs.mkdirSync(path.join(userDataDir, copyNameFor('{not-valid-json')));

    const { mod, logger } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings()).toEqual(expect.objectContaining({ theme: 'system' }));
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("it won't be replaced"),
      expect.anything()
    );
    expect(mod.saveSettings({ theme: 'light' })).toBe(false);
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe('{not-valid-json');

    // The next start keeps it once it can, and saves work again.
    fs.rmdirSync(path.join(userDataDir, copyNameFor('{not-valid-json')));
    const next = loadSettingsStore({ userDataDir }).mod;
    next.loadSettings();
    expect(malformedCopies()).toEqual([copyNameFor('{not-valid-json')]);
    expect(next.saveSettings({ theme: 'light' })).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).theme).toBe('light');
  });

  test('a copy under the name that does not hold the bytes (a torn write) is replaced', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{not-valid-json', 'utf-8');
    const copyPath = path.join(userDataDir, copyNameFor('{not-valid-json'));
    fs.writeFileSync(copyPath, '{not-va', 'utf-8');

    const { mod, logger } = loadSettingsStore({ userDataDir });
    mod.loadSettings();

    expect(fs.readFileSync(copyPath, 'utf-8')).toBe('{not-valid-json');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a copy is kept as'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('already holds it'));
    expect(mod.saveSettings({ theme: 'light' })).toBe(true);
  });

  test('at most three malformed copies are kept, the newest', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    const contents = ['{a', '{b', '{c', '{d', '{e'];
    for (const stored of contents) {
      // Every copy there ages a minute per start: each is a minute older
      // than the one kept after it.
      for (const name of malformedCopies()) {
        const copyPath = path.join(userDataDir, name);
        const at = new Date(fs.statSync(copyPath).mtimeMs - 60_000);
        fs.utimesSync(copyPath, at, at);
      }
      fs.writeFileSync(settingsPath, stored, 'utf-8');
      loadSettingsStore({ userDataDir }).mod.loadSettings();
    }

    expect(malformedCopies().sort()).toEqual(['{c', '{d', '{e'].map(copyNameFor).sort());
    for (const stored of ['{c', '{d', '{e']) {
      expect(fs.readFileSync(path.join(userDataDir, copyNameFor(stored)), 'utf-8')).toBe(stored);
    }
  });

  test('peekSettings keeps no copy of a malformed file; a valid file gets none', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, '{not-valid-json', 'utf-8');
    loadSettingsStore({ userDataDir }).mod.peekSettings();
    expect(malformedCopies()).toEqual([]);

    fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }), 'utf-8');
    loadSettingsStore({ userDataDir }).mod.loadSettings();
    expect(malformedCopies()).toEqual([]);
  });

  test('saveSettings persists a merged payload and updates the theme', () => {
    const { mod, nativeTheme } = loadSettingsStore({ userDataDir });

    // A page still sending the retired mode setting cannot write it back.
    expect(mod.saveSettings({ theme: 'light', autoUpdate: false, antNodeMode: 'light' })).toBe(
      true
    );

    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted).toEqual(
      expect.objectContaining({
        theme: 'light',
        autoUpdate: false,
        startAntAtLaunch: true,
      })
    );
    expect(persisted).not.toHaveProperty('antNodeMode');
    expect(nativeTheme.themeSource).toBe('light');
  });

  test('saveSettings persists the search provider and it survives a reload', () => {
    const { mod } = loadSettingsStore({ userDataDir });

    expect(
      mod.saveSettings({
        searchProvider: 'custom:searx',
        customSearchProviders: [
          {
            id: 'searx',
            name: 'SearxNG',
            searchUrlTemplate: 'https://search.example/?q=%s',
          },
        ],
      })
    ).toBe(true);

    const { mod: reloaded } = loadSettingsStore({ userDataDir });
    expect(reloaded.loadSettings()).toEqual(
      expect.objectContaining({
        searchProvider: 'custom:searx',
        customSearchProviders: [
          {
            id: 'searx',
            name: 'SearxNG',
            searchUrlTemplate: 'https://search.example/?q={searchTerms}',
          },
        ],
      })
    );
  });

  test('normalizes malformed custom providers loaded from disk', () => {
    const settingsPath = path.join(userDataDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        customSearchProviders: [
          {
            id: 'valid',
            name: ' Valid Search ',
            searchUrlTemplate: 'https://search.example/?q=%s',
          },
          {
            id: 'unsafe',
            name: 'Unsafe',
            searchUrlTemplate: 'javascript:{searchTerms}',
          },
          {
            id: 'valid',
            name: 'Duplicate',
            searchUrlTemplate: 'https://duplicate.example/?q={searchTerms}',
          },
        ],
      }),
      'utf-8'
    );

    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings().customSearchProviders).toEqual([
      {
        id: 'valid',
        name: 'Valid Search',
        searchUrlTemplate: 'https://search.example/?q={searchTerms}',
      },
    ]);
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf-8')).customSearchProviders).toEqual(
      mod.loadSettings().customSearchProviders
    );
  });

  test('saveSettings broadcasts settings:updated to all webContents', () => {
    const send = jest.fn();
    const webContents = {
      getAllWebContents: jest.fn(() => [{ send }, { send }]),
    };
    const { mod } = loadSettingsStore({ userDataDir, webContents });

    expect(mod.saveSettings({ theme: 'light' })).toBe(true);

    expect(webContents.getAllWebContents).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(
      IPC.SETTINGS_UPDATED,
      expect.objectContaining({ theme: 'light' })
    );
  });

  test('saveSettings is a no-op when the merged payload is unchanged', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({ theme: 'dark', autoUpdate: true }),
      'utf-8'
    );
    const send = jest.fn();
    const webContents = {
      getAllWebContents: jest.fn(() => [{ send }]),
    };
    const { mod } = loadSettingsStore({ userDataDir, webContents });
    mod.loadSettings();

    const filePath = path.join(userDataDir, 'settings.json');
    const sizeBefore = fs.statSync(filePath).size;

    expect(mod.saveSettings({ theme: 'dark' })).toBe(true);

    expect(send).not.toHaveBeenCalled();
    expect(fs.statSync(filePath).size).toBe(sizeBefore);
  });

  test('saveSettings treats an equivalent custom provider list as unchanged', () => {
    const providers = [
      {
        id: 'searx',
        name: 'SearxNG',
        searchUrlTemplate: 'https://search.example/?q={searchTerms}',
      },
    ];
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({ customSearchProviders: providers }),
      'utf-8'
    );
    const send = jest.fn();
    const webContents = { getAllWebContents: jest.fn(() => [{ send }]) };
    const { mod } = loadSettingsStore({ userDataDir, webContents });
    mod.loadSettings();

    expect(
      mod.saveSettings({ customSearchProviders: providers.map((entry) => ({ ...entry })) })
    ).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  test('saveSettings drops keys that are not part of DEFAULT_SETTINGS', () => {
    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.saveSettings({ theme: 'light', injected: 'value', extra: 1 })).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.theme).toBe('light');
    expect(persisted).not.toHaveProperty('injected');
    expect(persisted).not.toHaveProperty('extra');
  });

  // #579: the Swarm cache size is one of a fixed set; null until chosen.
  test('the Swarm cache size starts unset and stores only a size Freedom offers', () => {
    const GIB = 1024 * 1024 * 1024;
    const { mod } = loadSettingsStore({ userDataDir });
    const persisted = () =>
      JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));

    expect(mod.loadSettings().antCacheCapacityBytes).toBeNull();

    expect(mod.saveSettings({ antCacheCapacityBytes: 5 * GIB })).toBe(true);
    expect(persisted().antCacheCapacityBytes).toBe(5 * GIB);

    for (const bad of [3 * GIB, '1073741824', -1, 1.5, { bytes: GIB }]) {
      expect(mod.saveSettings({ antCacheCapacityBytes: bad, theme: 'light' })).toBe(true);
      expect(persisted().antCacheCapacityBytes).toBe(5 * GIB);
    }
  });

  // #472: Secure DNS defaults to Automatic with Quad9; a save stores only a
  // known mode or provider and a usable https:// address, and "custom" only
  // with one.
  test('Secure DNS starts on Automatic with Quad9 and stores only valid values', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const persisted = () =>
      JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    const custom = 'https://doh.example.org/dns-query';

    expect(mod.loadSettings()).toMatchObject({
      secureDnsMode: 'automatic',
      secureDnsProvider: 'quad9',
      secureDnsCustomTemplate: '',
    });

    expect(mod.saveSettings({ secureDnsMode: 'secure', secureDnsProvider: 'mullvad' })).toBe(true);
    expect(persisted()).toMatchObject({ secureDnsMode: 'secure', secureDnsProvider: 'mullvad' });

    // Refused values leave the stored ones, and the rest of the save lands.
    expect(
      mod.saveSettings({
        secureDnsMode: 'strict',
        secureDnsProvider: 'google',
        secureDnsCustomTemplate: 'http://doh.example.org/dns-query',
        theme: 'light',
      })
    ).toBe(true);
    expect(persisted()).toMatchObject({
      secureDnsMode: 'secure',
      secureDnsProvider: 'mullvad',
      secureDnsCustomTemplate: '',
      theme: 'light',
    });

    // "custom" waits for its address...
    expect(mod.saveSettings({ secureDnsProvider: 'custom' })).toBe(true);
    expect(persisted().secureDnsProvider).toBe('mullvad');
    // ...and takes it in the same save, trimmed.
    expect(
      mod.saveSettings({ secureDnsProvider: 'custom', secureDnsCustomTemplate: ` ${custom} ` })
    ).toBe(true);
    expect(persisted()).toMatchObject({
      secureDnsProvider: 'custom',
      secureDnsCustomTemplate: custom,
    });
    // The address in use can't be cleared out from under it.
    expect(mod.saveSettings({ secureDnsCustomTemplate: '' })).toBe(true);
    expect(persisted().secureDnsCustomTemplate).toBe(custom);
    // Nor by a save whose new provider is itself refused.
    expect(mod.saveSettings({ secureDnsProvider: 'google', secureDnsCustomTemplate: '' })).toBe(
      true
    );
    expect(persisted()).toMatchObject({
      secureDnsProvider: 'custom',
      secureDnsCustomTemplate: custom,
    });
    // An address Chromium would refuse once expanded is not stored.
    expect(mod.saveSettings({ secureDnsCustomTemplate: 'https://{?dns}' })).toBe(true);
    expect(persisted().secureDnsCustomTemplate).toBe(custom);
  });

  // #474: third-party cookies are blocked unless the user turns it off, and
  // only a boolean is stored, so a stray value can't read as "allow".
  test('third-party cookies start blocked and store only a boolean', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const persisted = () =>
      JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));

    expect(mod.loadSettings().blockThirdPartyCookies).toBe(true);

    expect(mod.saveSettings({ blockThirdPartyCookies: false })).toBe(true);
    expect(persisted().blockThirdPartyCookies).toBe(false);

    for (const value of ['true', 1, null, {}]) {
      expect(mod.saveSettings({ blockThirdPartyCookies: value, theme: 'light' })).toBe(true);
      expect(persisted()).toMatchObject({ blockThirdPartyCookies: false, theme: 'light' });
    }

    expect(mod.saveSettings({ blockThirdPartyCookies: true })).toBe(true);
    expect(persisted().blockThirdPartyCookies).toBe(true);
  });

  test('saveSettings rebuilds the adblock engine only when an adblock key changes', () => {
    const refreshEngine = jest.fn(() => Promise.resolve());
    const { mod } = loadSettingsStore({
      userDataDir,
      extraMocks: {
        [require.resolve('./adblock/service')]: () => ({ refreshEngine }),
      },
    });

    expect(mod.saveSettings({ adblockCookies: true })).toBe(true);
    expect(refreshEngine).toHaveBeenCalledTimes(1);

    expect(mod.saveSettings({ theme: 'dark' })).toBe(true);
    expect(refreshEngine).toHaveBeenCalledTimes(1);
  });

  test('saveSettings swallows send errors from destroyed webContents', () => {
    const webContents = {
      getAllWebContents: jest.fn(() => [
        {
          send: () => {
            throw new Error('Object has been destroyed');
          },
        },
      ]),
    };
    const { mod } = loadSettingsStore({ userDataDir, webContents });

    expect(mod.saveSettings({ theme: 'dark' })).toBe(true);
  });

  test('persists sanitized shortcut overrides and notifies main-process listeners', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const listener = jest.fn();
    mod.onSettingsChanged(listener);

    expect(
      mod.saveSettings({
        shortcutOverrides: {
          'tab.new': 'Shift+Ctrl+u', // valid → normalized
          'devtools.toggle': 'Ctrl+U', // non-editable → dropped
          bogus: 'Ctrl+U', // unknown id → dropped
          'page.reload': 'F12', // reserved → dropped
        },
      })
    ).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.shortcutOverrides).toEqual({ 'tab.new': 'Ctrl+Shift+U' });

    expect(listener).toHaveBeenCalledTimes(1);
    const [merged, previous] = listener.mock.calls[0];
    expect(merged.shortcutOverrides).toEqual({ 'tab.new': 'Ctrl+Shift+U' });
    expect(previous.shortcutOverrides).toEqual({});

    // Saving the identical overrides again is a no-op — no second notify.
    expect(mod.saveSettings({ shortcutOverrides: { 'tab.new': 'Ctrl+Shift+U' } })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('Route IPFS through Tor persists, survives a reload, and its change reaches main-process listeners', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const listener = jest.fn();
    mod.onSettingsChanged(listener);

    expect(mod.saveSettings({ routeIpfsThroughTor: true })).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.routeIpfsThroughTor).toBe(true);
    const [merged, previous] = listener.mock.calls[0];
    expect(merged.routeIpfsThroughTor).toBe(true);
    expect(previous.routeIpfsThroughTor).toBe(false);

    const reloaded = loadSettingsStore({ userDataDir });
    expect(reloaded.mod.loadSettings().routeIpfsThroughTor).toBe(true);
  });

  test('Route Radicle through Tor persists apart from IPFS, survives a reload, and its change reaches main-process listeners', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    const listener = jest.fn();
    mod.onSettingsChanged(listener);

    expect(mod.saveSettings({ routeRadicleThroughTor: true })).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.routeRadicleThroughTor).toBe(true);
    const [merged, previous] = listener.mock.calls[0];
    expect(merged.routeRadicleThroughTor).toBe(true);
    expect(previous.routeRadicleThroughTor).toBe(false);
    // A switch of its own: IPFS's stays off.
    expect(merged.routeIpfsThroughTor).toBe(false);

    const reloaded = loadSettingsStore({ userDataDir });
    expect(reloaded.mod.loadSettings().routeRadicleThroughTor).toBe(true);
    expect(reloaded.mod.loadSettings().routeIpfsThroughTor).toBe(false);
  });

  test('sanitizes shortcut overrides already on disk at load time', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        shortcutOverrides: {
          'tab.new': 'Ctrl+Shift+U',
          'devtools.toggle': 'Ctrl+U',
          garbage: true,
        },
      }),
      'utf-8'
    );

    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings().shortcutOverrides).toEqual({ 'tab.new': 'Ctrl+Shift+U' });
    expect(mod.getRevertedShortcutOverrides()).toEqual({});
  });

  test('reverts a stored remap whose chord a newer default has claimed', () => {
    const chord = process.platform === 'darwin' ? 'Cmd+0' : 'Ctrl+0';
    // Recorded when Ctrl+0 was free — the zoom entries claimed it later, so
    // keeping it would fire two actions on one press.
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        shortcutOverrides: { 'view.focusAddressBar': chord, 'tab.new': 'Ctrl+Shift+U' },
      }),
      'utf-8'
    );

    const { mod, logger } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings().shortcutOverrides).toEqual({ 'tab.new': 'Ctrl+Shift+U' });
    expect(mod.getRevertedShortcutOverrides()).toEqual({
      'view.focusAddressBar': {
        accelerator: chord,
        conflictId: 'page.zoomReset',
        conflict: 'Actual size',
      },
    });
    // One log line, at load, naming both sides.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('view.focusAddressBar');
    expect(logger.warn.mock.calls[0][0]).toContain('Actual size');
    // Cached: a second read does not re-log.
    mod.loadSettings();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // The next settings write persists the sanitized map, so the stale
    // override leaves the file for good, and the notice stops once the user
    // rebinds something.
    expect(mod.saveSettings({ shortcutOverrides: { 'tab.new': 'Ctrl+Shift+X' } })).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.shortcutOverrides).toEqual({ 'tab.new': 'Ctrl+Shift+X' });
    expect(mod.getRevertedShortcutOverrides()).toEqual({});
  });

  test('a Reset that hands a default back never drops a sibling remap silently', () => {
    const chord = process.platform === 'darwin' ? 'Cmd+R' : 'Ctrl+R';
    const { mod, logger } = loadSettingsStore({ userDataDir });

    // Two remaps the interactive path allows: Reload moves off Ctrl+R and
    // New Tab takes the freed chord.
    expect(
      mod.saveSettings({
        shortcutOverrides: { 'page.reload': 'Ctrl+Shift+U', 'tab.new': chord },
      })
    ).toBe(true);
    expect(mod.loadSettings().shortcutOverrides).toEqual({
      'page.reload': 'Ctrl+Shift+U',
      'tab.new': chord,
    });
    expect(mod.getRevertedShortcutOverrides()).toEqual({});
    logger.warn.mockClear();

    // Reset on Reload's row — resetOverride saves the map minus that entry.
    // Ctrl+R goes back to Reload, so New Tab's remap cannot stay.
    expect(mod.saveSettings({ shortcutOverrides: { 'tab.new': chord } })).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.shortcutOverrides).toEqual({});
    // Not silent: same record and same log line as the load path, so
    // getShortcutState puts the notice on the New Tab row.
    expect(mod.getRevertedShortcutOverrides()).toEqual({
      'tab.new': {
        accelerator: chord,
        conflictId: 'page.reload',
        conflict: 'Reload this page',
      },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('tab.new');
    expect(logger.warn.mock.calls[0][0]).toContain('Reload this page');

    // The next conflict-free save clears the notice again.
    expect(mod.saveSettings({ shortcutOverrides: { 'tab.new': 'Ctrl+Shift+U' } })).toBe(true);
    expect(mod.getRevertedShortcutOverrides()).toEqual({});
  });

  test('AI off frees the AI shortcuts\' chords and keeps their remaps for when AI is back', () => {
    const agentChord = process.platform === 'darwin' ? 'Cmd+K' : 'Ctrl+K';
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        enableAi: false,
        // Show Agent was moved to Ctrl+Shift+Y while AI was on; then AI went
        // off and New Tab took both Show Agent chords.
        shortcutOverrides: { 'view.toggleAgent': 'Ctrl+Shift+Y', 'tab.new': 'Ctrl+Shift+Y' },
      }),
      'utf-8'
    );
    const { mod } = loadSettingsStore({ userDataDir });

    expect(mod.loadSettings().shortcutOverrides).toEqual({
      'view.toggleAgent': 'Ctrl+Shift+Y',
      'tab.new': 'Ctrl+Shift+Y',
    });
    expect(mod.getRevertedShortcutOverrides()).toEqual({});
    // A remap onto Show Agent's default while AI is off is not a conflict.
    expect(
      mod.saveSettings({
        shortcutOverrides: { 'view.toggleAgent': 'Ctrl+Shift+Y', 'tab.new': agentChord },
      })
    ).toBe(true);
    expect(mod.loadSettings().shortcutOverrides).toEqual({
      'view.toggleAgent': 'Ctrl+Shift+Y',
      'tab.new': agentChord,
    });

    // Turning AI on brings Show Agent's remap back untouched; New Tab is on
    // a chord nothing else uses now, so it stays too.
    expect(mod.saveSettings({ enableAi: true })).toBe(true);
    expect(mod.loadSettings().shortcutOverrides).toEqual({
      'view.toggleAgent': 'Ctrl+Shift+Y',
      'tab.new': agentChord,
    });

    // Off again, New Tab takes Show Agent's remapped chord; on again, that
    // collision is settled visibly rather than both firing on one press.
    expect(mod.saveSettings({ enableAi: false })).toBe(true);
    expect(
      mod.saveSettings({
        shortcutOverrides: { 'view.toggleAgent': 'Ctrl+Shift+Y', 'tab.new': 'Ctrl+Shift+Y' },
      })
    ).toBe(true);
    expect(mod.saveSettings({ enableAi: true })).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf-8'));
    expect(persisted.shortcutOverrides).toEqual({ 'view.toggleAgent': 'Ctrl+Shift+Y' });
    expect(mod.getRevertedShortcutOverrides()).toEqual({
      'tab.new': { accelerator: 'Ctrl+Shift+Y', conflictId: 'view.toggleAgent', conflict: 'Show Agent' },
    });
  });

  test('registers IPC handlers for loading and saving settings', async () => {
    const ipcMain = createIpcMainMock();
    const { mod, nativeTheme } = loadSettingsStore({ userDataDir, ipcMain });

    mod.registerSettingsIpc();

    await expect(ipcMain.invoke(IPC.SETTINGS_GET)).resolves.toEqual(
      expect.objectContaining({
        theme: 'system',
        startAntAtLaunch: true,
      })
    );
    await expect(ipcMain.invoke(IPC.SETTINGS_SAVE, { theme: 'dark' })).resolves.toBe(true);

    expect(nativeTheme.themeSource).toBe('dark');
  });

  // #777: the AI master switch is the consent step, so only Settings (or the
  // chrome) may write it; the start page may still dismiss its invitation.
  test('only Settings or the chrome can change enableAi over IPC', async () => {
    const { pathToFileURL } = require('url');
    const { CHROME_INDEX, PAGES_DIR } = require('./ipc-sender-policy');
    const ipcMain = createIpcMainMock();
    const { mod, logger } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();
    const save = ipcMain.handlers.get(IPC.SETTINGS_SAVE);
    const sender = (type, file) => {
      const mainFrame = { url: pathToFileURL(file).href };
      return { sender: { getType: () => type, mainFrame }, senderFrame: mainFrame };
    };
    const page = (name) => sender('webview', path.join(PAGES_DIR, name));

    for (const name of ['home.html', 'history.html', 'downloads.html', 'error.html']) {
      expect(save(page(name), { enableAi: true })).toBe(false);
      // Nothing else in a refused request is applied either.
      expect(save(page(name), { enableAi: true, showBookmarkBar: true })).toBe(false);
    }
    expect(mod.loadSettings()).toMatchObject({ enableAi: false, showBookmarkBar: false });
    expect(fs.existsSync(path.join(userDataDir, 'settings.json'))).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('[settings] refused enableAi from webview/file');

    expect(save(page('home.html'), { aiInvitationDismissed: 'enable' })).toBe(true);
    expect(save(page('history.html'), { showBookmarkBar: true })).toBe(true);
    expect(mod.loadSettings()).toMatchObject({ enableAi: false, aiInvitationDismissed: 'enable' });

    expect(save(page('settings.html'), { enableAi: true })).toBe(true);
    expect(mod.loadSettings().enableAi).toBe(true);
    expect(save(page('history.html'), { enableAi: false })).toBe(false);
    expect(save(sender('window', CHROME_INDEX), { enableAi: false })).toBe(true);
    expect(mod.loadSettings().enableAi).toBe(false);
  });

  // Strict mode (freedom-core design 0009) is a protection: no internal page
  // but Settings may switch it, on or off.
  test('only Settings or the chrome can change strict mode over IPC', async () => {
    const { pathToFileURL } = require('url');
    const { CHROME_INDEX, PAGES_DIR } = require('./ipc-sender-policy');
    const ipcMain = createIpcMainMock();
    const { mod, logger } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();
    const save = ipcMain.handlers.get(IPC.SETTINGS_SAVE);
    const sender = (type, file) => {
      const mainFrame = { url: pathToFileURL(file).href };
      return { sender: { getType: () => type, mainFrame }, senderFrame: mainFrame };
    };
    const page = (name) => sender('webview', path.join(PAGES_DIR, name));

    expect(save(page('settings.html'), { loadOnlyVerifiedContent: true })).toBe(true);
    expect(mod.loadSettings().loadOnlyVerifiedContent).toBe(true);
    for (const name of ['home.html', 'history.html', 'downloads.html', 'error.html']) {
      expect(save(page(name), { loadOnlyVerifiedContent: false })).toBe(false);
      expect(save(page(name), { loadOnlyVerifiedContent: false, showBookmarkBar: true })).toBe(false);
    }
    expect(mod.loadSettings()).toMatchObject({ loadOnlyVerifiedContent: true, showBookmarkBar: false });
    expect(logger.warn).toHaveBeenCalledWith('[settings] refused loadOnlyVerifiedContent from webview/file');
    expect(save(sender('window', CHROME_INDEX), { loadOnlyVerifiedContent: false })).toBe(true);
    expect(mod.loadSettings().loadOnlyVerifiedContent).toBe(false);
  });

  // Allow seeding from private windows (freedom-core design 0008, question
  // 11) lets a private window's seed outlive it: no internal page but
  // Settings may switch it, the Radicle viewer included.
  test('only Settings or the chrome can change Allow seeding from private windows over IPC', async () => {
    const { pathToFileURL } = require('url');
    const { CHROME_INDEX, PAGES_DIR } = require('./ipc-sender-policy');
    const ipcMain = createIpcMainMock();
    const { mod, logger } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();
    const save = ipcMain.handlers.get(IPC.SETTINGS_SAVE);
    const sender = (type, file) => {
      const mainFrame = { url: pathToFileURL(file).href };
      return { sender: { getType: () => type, mainFrame }, senderFrame: mainFrame };
    };
    const page = (name) => sender('webview', path.join(PAGES_DIR, name));

    for (const name of ['rad-browser.html', 'home.html', 'history.html', 'error.html']) {
      expect(save(page(name), { allowPrivateRadicleSeeding: true })).toBe(false);
      expect(save(page(name), { allowPrivateRadicleSeeding: true, showBookmarkBar: true })).toBe(false);
    }
    expect(mod.loadSettings()).toMatchObject({ allowPrivateRadicleSeeding: false, showBookmarkBar: false });
    expect(logger.warn).toHaveBeenCalledWith('[settings] refused allowPrivateRadicleSeeding from webview/file');
    expect(save(page('settings.html'), { allowPrivateRadicleSeeding: true })).toBe(true);
    expect(mod.loadSettings().allowPrivateRadicleSeeding).toBe(true);
    expect(save(page('rad-browser.html'), { allowPrivateRadicleSeeding: false })).toBe(false);
    expect(save(sender('window', CHROME_INDEX), { allowPrivateRadicleSeeding: false })).toBe(true);
    expect(mod.loadSettings().allowPrivateRadicleSeeding).toBe(false);
  });

  // Don't announce what I seed (freedom-core design 0008, question 12):
  // turned off again, the node tells its peers what it seeds, so no internal
  // page but Settings may switch it, the Radicle viewer included.
  test("only Settings or the chrome can change Don't announce what I seed over IPC", async () => {
    const { pathToFileURL } = require('url');
    const { CHROME_INDEX, PAGES_DIR } = require('./ipc-sender-policy');
    const ipcMain = createIpcMainMock();
    const { mod, logger } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();
    const save = ipcMain.handlers.get(IPC.SETTINGS_SAVE);
    const sender = (type, file) => {
      const mainFrame = { url: pathToFileURL(file).href };
      return { sender: { getType: () => type, mainFrame }, senderFrame: mainFrame };
    };
    const page = (name) => sender('webview', path.join(PAGES_DIR, name));

    expect(save(page('settings.html'), { announceRadicleSeeds: false })).toBe(true);
    expect(mod.loadSettings().announceRadicleSeeds).toBe(false);
    for (const name of ['rad-browser.html', 'home.html', 'history.html', 'error.html']) {
      expect(save(page(name), { announceRadicleSeeds: true })).toBe(false);
      expect(save(page(name), { announceRadicleSeeds: true, showBookmarkBar: true })).toBe(false);
    }
    expect(mod.loadSettings()).toMatchObject({ announceRadicleSeeds: false, showBookmarkBar: false });
    expect(logger.warn).toHaveBeenCalledWith('[settings] refused announceRadicleSeeds from webview/file');
    expect(save(sender('window', CHROME_INDEX), { announceRadicleSeeds: true })).toBe(true);
    expect(mod.loadSettings().announceRadicleSeeds).toBe(true);
  });

  // #233: the sandboxed webview preload reads the Appearance theme
  // synchronously at document-start so internal pages can paint the right
  // scheme before their first frame.
  test('serves the Appearance theme to internal pages over a sync channel', () => {
    const ipcMain = createIpcMainMock();
    const { mod } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();

    const read = () => {
      const event = {};
      ipcMain.emit(IPC.GET_THEME, event);
      return event.returnValue;
    };

    expect(read()).toBe('system');
    expect(mod.saveSettings({ theme: 'dark' })).toBe(true);
    expect(read()).toBe('dark');
    expect(mod.saveSettings({ theme: 'light' })).toBe(true);
    expect(read()).toBe('light');
  });

  test('always answers with a theme, even when settings cannot be read', () => {
    const ipcMain = createIpcMainMock();
    const { mod, logger } = loadSettingsStore({ userDataDir, ipcMain });
    mod.registerSettingsIpc();

    // The internal page blocks on this sendSync, so an unanswered (throwing)
    // handler would hang its renderer before first paint.
    jest.spyOn(fs, 'existsSync').mockImplementation(() => {
      throw new Error('disk gone');
    });
    const event = {};
    expect(() => ipcMain.emit(IPC.GET_THEME, event)).not.toThrow();

    expect(event.returnValue).toBe('system');
    expect(logger.error).toHaveBeenCalled();
  });
});

// The search-template validator exists in three copies: here (main), the
// renderer's search-utils.js, and inline in settings.html. If the renderer
// copy drifts looser than this one, a template the form accepts is silently
// dropped by normalizeCustomSearchProviders while the UI reports "saved".
// This parity suite pins main vs search-utils over the tricky vectors (the
// settings.html inline copy has no import seam — keep it in sync by hand).
describe('normalizeSearchUrlTemplate parity (main vs renderer)', () => {
  const {
    normalizeSearchUrlTemplate: rendererNormalize,
  } = require('../renderer/lib/search-utils.js');

  let userDataDir;
  beforeEach(() => {
    userDataDir = createTempUserDataDir();
  });
  afterEach(() => {
    removeTempUserDataDir(userDataDir);
  });

  const VECTORS = [
    'https://example.com/search?q={searchTerms}',
    'https://example.com/search?q=%s',
    '  https://example.com/?q={searchTerms}  ',
    'https://example.com/search', // no placeholder
    'https://example.com/?a={searchTerms}&b={searchTerms}', // two placeholders
    'https://example.com/?a={searchTerms}&b=%s', // mixed placeholder forms
    'http://example.com/?q={searchTerms}', // http non-loopback
    'http://localhost:3000/?q={searchTerms}',
    'http://127.0.0.1/?q={searchTerms}',
    'http://[::1]:8080/?q={searchTerms}',
    'https://user:pass@example.com/?q={searchTerms}', // credentials
    'ftp://example.com/?q={searchTerms}',
    'not a url {searchTerms}',
    '{searchTerms}',
    '',
    'https://example.com/?q={SEARCHTERMS}', // wrong case
    `https://example.com/?q={searchTerms}&pad=${'x'.repeat(2048)}`, // over length cap
  ];

  test.each(VECTORS.map((v) => [v]))('agrees on %s', (vector) => {
    const { mod } = loadSettingsStore({ userDataDir });
    expect(mod.normalizeSearchUrlTemplate(vector)).toBe(rendererNormalize(vector));
  });

  test('agrees on non-string inputs', () => {
    const { mod } = loadSettingsStore({ userDataDir });
    for (const vector of [null, undefined, 42, {}, []]) {
      expect(mod.normalizeSearchUrlTemplate(vector)).toBe(rendererNormalize(vector));
    }
  });
});

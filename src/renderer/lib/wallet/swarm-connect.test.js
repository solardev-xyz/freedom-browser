const originalWindow = global.window;
const originalDocument = global.document;

class FakeClassList {
  constructor() {
    this.classes = new Set();
  }

  add(...names) {
    for (const name of names) this.classes.add(name);
  }

  remove(...names) {
    for (const name of names) this.classes.delete(name);
  }

  contains(name) {
    return this.classes.has(name);
  }

  toggle(name, force) {
    const shouldAdd = force === undefined ? !this.classes.has(name) : !!force;
    if (shouldAdd) this.classes.add(name);
    else this.classes.delete(name);
    return shouldAdd;
  }
}

class FakeElement {
  constructor() {
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.textContent = '';
    this.innerHTML = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
  }

  addEventListener(event, handler) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(handler);
  }

  async fire(event, detail = {}) {
    for (const handler of this.listeners.get(event) || []) {
      await handler({ type: event, target: this, ...detail });
    }
  }
}

const elementIds = [
  'sidebar-swarm-connect',
  'swarm-connect-back',
  'swarm-connect-site',
  'swarm-connect-reject',
  'swarm-connect-approve',
  'swarm-connection-banner',
  'swarm-connection-site',
  'swarm-connection-disconnect',
  'swarm-auto-approve-badge',
  'swarm-connection-manage',
  'swarm-connection-label',
  'swarm-connection-notice',
  'sidebar-swarm-publish-approve',
  'swarm-publish-back',
  'swarm-publish-site',
  'swarm-publish-type',
  'swarm-publish-size',
  'swarm-publish-name-row',
  'swarm-publish-name',
  'swarm-publish-paths-row',
  'swarm-publish-paths',
  'swarm-publish-owner-row',
  'swarm-publish-owner',
  'swarm-publish-reject',
  'swarm-publish-confirm',
  'swarm-publish-auto-approve',
  'sidebar-swarm-messaging-approve',
  'swarm-messaging-back',
  'swarm-messaging-title',
  'swarm-messaging-site',
  'swarm-messaging-wants',
  'swarm-messaging-topic-row',
  'swarm-messaging-topic',
  'swarm-messaging-size-row',
  'swarm-messaging-size',
  'swarm-messaging-warning',
  'swarm-messaging-auto-approve-label',
  'swarm-messaging-auto-approve',
  'swarm-messaging-reject',
  'swarm-messaging-confirm',
  'sidebar-swarm-storage-approve',
  'swarm-storage-back',
  'swarm-storage-title',
  'swarm-storage-site',
  'swarm-storage-wants',
  'swarm-storage-details',
  'swarm-storage-size-row',
  'swarm-storage-size',
  'swarm-storage-expiry-row',
  'swarm-storage-expiry',
  'swarm-storage-relay-row',
  'swarm-storage-relay',
  'swarm-storage-check-row',
  'swarm-storage-check',
  'swarm-storage-warning',
  'swarm-storage-auto-approve-label',
  'swarm-storage-auto-approve',
  'swarm-storage-reject',
  'swarm-storage-confirm',
  'sidebar-swarm-act-approve',
  'swarm-act-back',
  'swarm-act-site',
  'swarm-act-publisher',
  'swarm-act-publisher-address',
  'swarm-act-reference',
  'swarm-act-path-row',
  'swarm-act-path',
  'swarm-act-auto-approve',
  'swarm-act-reject',
  'swarm-act-confirm',
  'sidebar-swarm-feed-approve',
  'swarm-feed-back',
  'swarm-feed-title',
  'swarm-feed-site',
  'swarm-feed-wants',
  'swarm-feed-detail-label',
  'swarm-feed-name',
  'swarm-feed-identity-choice',
  'swarm-feed-identity-selector',
  'swarm-feed-reject',
  'swarm-feed-approve',
  'swarm-feed-auto-approve',
  'swarm-feed-auto-approve-label',
  'swarm-feed-warning',
  'swarm-feed-unlock',
  'address-input',
];

function createDocument() {
  const elements = {};
  for (const id of elementIds) {
    elements[id] = new FakeElement();
    elements[id].classList.add('hidden');
  }
  return {
    elements,
    getElementById: jest.fn((id) => elements[id] || null),
    addEventListener: jest.fn(),
  };
}

async function loadSwarmConnect() {
  jest.resetModules();

  const document = createDocument();
  const identityView = new FakeElement();
  const openSidebarPanel = jest.fn();

  // Real screen-hider wiring: hideAllSubscreens() runs every registered
  // hider, which is what made concurrent prompts clobber each other.
  const screenHiders = [];
  const hideAllSubscreens = jest.fn(() => screenHiders.forEach((fn) => fn()));

  global.document = document;
  global.window = {
    swarmPermissions: {
      // Main's mirror, the banner's first look (#1629): empty unless a test
      // puts the site there.
      getAllPermissions: jest.fn().mockResolvedValue([]),
      // The site as the core holds it, for a site the mirror lacks.
      getPermission: jest.fn().mockResolvedValue(null),
      setAutoApprove: jest.fn().mockResolvedValue({ success: true }),
      // The read that says whether it was made: as the plain read answers
      // (#1599).
      readPermission: jest.fn(async (origin) => ({ read: true, permission: await global.window.swarmPermissions.getPermission(origin) })),
    },
    pagePrompts: {
      decide: jest.fn().mockResolvedValue({ ok: true }),
    },
    identity: {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }),
    },
    swarmFeedStore: {
      getOriginIdentities: jest.fn().mockResolvedValue({
        activeIdentityId: 'ident-1',
        identities: [{ id: 'ident-1', mode: 'app-scoped', stored: true }],
      }),
      activateFeedIdentity: jest.fn().mockResolvedValue({ success: true }),
    },
  };

  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView },
    registerScreenHider: (fn) => screenHiders.push(fn),
    hideAllSubscreens,
  }));
  jest.doMock('../sidebar.js', () => ({
    open: openSidebarPanel,
    isVisible: jest.fn(() => false),
  }));
  jest.doMock('../origin-utils.js', () => ({
    ...jest.requireActual('../origin-utils.js'),
    getPermissionKey: jest.fn((url) => url),
  }));
  jest.doMock('../dapp-provider.js', () => ({
    getActiveWebview: jest.fn(() => null),
    getActivePageUrl: jest.fn(() => ''),
  }));
  const manage = { showSwarmPermissions: jest.fn() };
  jest.doMock('./permission-manage.js', () => manage);
  const renderPublisherIdentitySelector = jest.fn();
  jest.doMock('./publisher-identity-selector.js', () => ({
    BEE_WALLET_IDENTITY_ID: 'bee-wallet',
    getActivePublisherIdentity: jest.fn(
      (state) =>
        state?.identities?.find((identity) => identity.id === state.activeIdentityId) ?? null
    ),
    identityLabel: jest.fn((identity) => identity?.label || identity?.mode || 'Publisher identity'),
    renderPublisherIdentitySelector,
  }));

  const mod = await import('./swarm-connect.js');
  mod.initSwarmConnect();

  return {
    mod,
    elements: document.elements,
    hideAllSubscreens,
    openSidebarPanel,
    renderPublisherIdentitySelector,
    manage,
  };
}

describe('disconnectSwarmApp', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // A key from the permissions list can name a site in another tab: revoking
  // it must leave the visible, still-connected site's banner alone; revoking
  // the visible site hides the banner. Main tells the site's pages, every
  // one of them (freedom-core design 0011, PRQ-7b): the chrome sends no
  // event into a page.
  test('hides the banner only when the revoked site is the one it shows', async () => {
    const ctx = await loadSwarmConnect();
    const provider = await import('../dapp-provider.js');
    const visible = { send: jest.fn() };
    provider.getActivePageUrl.mockReturnValue('bzz://visible');
    provider.getActiveWebview.mockReturnValue(visible);
    global.window.swarmPermissions.getAllPermissions.mockResolvedValue([{ origin: 'bzz://visible', autoApprove: {} }]);
    global.window.swarmPermissions.revokePermission = jest.fn().mockResolvedValue({ success: true });
    const banner = ctx.elements['swarm-connection-banner'];

    await ctx.mod.updateSwarmConnectionBanner();
    expect(banner.classList.contains('hidden')).toBe(false);

    await ctx.mod.disconnectSwarmApp('bzz://background');
    expect(global.window.swarmPermissions.revokePermission).toHaveBeenCalledWith('bzz://background');
    expect(banner.classList.contains('hidden')).toBe(false);
    expect(visible.send).not.toHaveBeenCalled();

    await ctx.mod.disconnectSwarmApp('bzz://visible');
    expect(banner.classList.contains('hidden')).toBe(true);
    expect(visible.send).not.toHaveBeenCalled();
  });

  // Codex's ninth review of #1599, §4: a Disconnect main doesn't confirm
  // resolves false, and the banner stays.
  test.each([
    ['the manifest disconnect refused', (w) => { w.swarmManifest = { disconnect: jest.fn().mockRejectedValue(new Error('core away')) }; }],
    ['the plain revoke answering false', (w) => { w.swarmPermissions.revokePermission = jest.fn().mockResolvedValue(false); }],
  ])('%s: false, and the banner stays', async (_label, fail) => {
    const ctx = await loadSwarmConnect();
    const provider = await import('../dapp-provider.js');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    provider.getActivePageUrl.mockReturnValue('bzz://visible');
    provider.getActiveWebview.mockReturnValue({ send: jest.fn() });
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
    await ctx.mod.updateSwarmConnectionBanner();
    fail(global.window);
    expect(await ctx.mod.disconnectSwarmApp('bzz://visible')).toBe(false);
    expect(ctx.elements['swarm-connection-banner'].classList.contains('hidden')).toBe(false);
  });
});

// Codex's tenth review of #1599: the Swarm banner reads its site with the
// read that says whether it could be made, keeps to the site in front, and
// says when a Disconnect or a Manage didn't go through.
describe('the Swarm banner', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // freedom-cored 0.49.0: a feed or signing rule that covers no active
  // signer answers nothing, so the badge doesn't count it; one the core
  // can't check now (the vault locked) still counts.
  test.each([
    ['its own publisher', { feedsSigner: '0xab', feedsSignerMatches: true }, true],
    ['another publisher', { feedsSigner: '0xab', feedsSignerMatches: false }, false],
    ['no publisher', { feedsSignerMatches: false }, false],
    ["a match the core can't tell", { feedsSigner: '0xab' }, true],
  ])('the auto-approve badge for a feed rule on for %s', async (_what, fields, shown) => {
    const ctx = await loadSwarmConnect();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue('bzz://visible');
    global.window.swarmPermissions.getAllPermissions.mockResolvedValue([
      { origin: 'bzz://visible', autoApprove: { publish: false, feeds: true, signing: false }, ...fields },
    ]);
    await ctx.mod.updateSwarmConnectionBanner();
    expect(ctx.elements['swarm-connection-banner'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-auto-approve-badge'].classList.contains('hidden')).toBe(!shown);
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  async function onSite(site = 'bzz://visible') {
    const ctx = await loadSwarmConnect();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue(site);
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
    await ctx.mod.updateSwarmConnectionBanner();
    expect(ctx.elements['swarm-connection-banner'].classList.contains('hidden')).toBe(false);
    return { ...ctx, provider, banner: ctx.elements['swarm-connection-banner'], label: ctx.elements['swarm-connection-label'] };
  }

  test.each([
    ['refused', (w) => { w.swarmPermissions.revokePermission = jest.fn().mockResolvedValue(false); }],
    ['thrown', (w) => { w.swarmManifest = { disconnect: jest.fn().mockRejectedValue(new Error('core away')) }; }],
  ])("its own Disconnect %s: the banner stays and says so, until one goes through", async (_label, fail) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite();
    fail(global.window);
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(ctx.banner.classList.contains('hidden')).toBe(false);
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
    // Read again, still connected: the note stays.
    await ctx.mod.updateSwarmConnectionBanner();
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
    delete global.window.swarmManifest;
    global.window.swarmPermissions.revokePermission = jest.fn().mockResolvedValue(true);
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(ctx.banner.classList.contains('hidden')).toBe(true);
  });

  test("a refresh after a failed write, the mirror answering none and the site unreadable: the banner stays", async () => {
    const ctx = await onSite();
    global.window.swarmPermissions.getPermission.mockResolvedValue(null);
    global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: false }));
    await ctx.mod.updateSwarmConnectionBanner('bzz://visible');
    expect(ctx.banner.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-connection-site'].textContent).toBe('bzz://visible');
  });

  test("a read for A answering after B came in front paints nothing of A", async () => {
    const ctx = await loadSwarmConnect();
    const provider = await import('../dapp-provider.js');
    provider.getActivePageUrl.mockReturnValue('bzz://aaaa');
    // The banner's first look is main's mirror (#1629): A's answer from it
    // comes back late.
    let readA;
    global.window.swarmPermissions.getAllPermissions = jest.fn(() => new Promise((resolve) => (readA = resolve)));
    const reading = ctx.mod.updateSwarmConnectionBanner();
    provider.getActivePageUrl.mockReturnValue('bzz://bbbb');
    readA([{ origin: 'bzz://aaaa', autoApprove: {} }]);
    await reading;
    expect(ctx.elements['swarm-connection-banner'].classList.contains('hidden')).toBe(true);
  });

  test("a banner still showing A when B is in front: Manage and Disconnect act on nothing, and it is read again for B", async () => {
    const ctx = await onSite('bzz://aaaa');
    global.window.swarmPermissions.revokePermission = jest.fn().mockResolvedValue(true);
    ctx.provider.getActivePageUrl.mockReturnValue('bzz://bbbb');
    ctx.elements['swarm-connection-disconnect'].listeners.get('click')[0]();
    ctx.elements['swarm-connection-manage'].listeners.get('click')[0]();
    expect(ctx.manage.showSwarmPermissions).not.toHaveBeenCalled();
    expect(global.window.swarmPermissions.revokePermission).not.toHaveBeenCalled();
    await flush();
    expect(global.window.swarmPermissions.readPermission).toHaveBeenLastCalledWith('bzz://bbbb');
    expect(ctx.elements['swarm-connection-site'].textContent).toBe('bzz://bbbb');
    // B's banner now: its buttons act on B.
    await ctx.elements['swarm-connection-manage'].fire('click');
    expect(ctx.manage.showSwarmPermissions).toHaveBeenCalledWith('bzz://bbbb');
    expect(ctx.manage.showSwarmPermissions).not.toHaveBeenCalledWith('bzz://aaaa');
  });

  // cored 0.48.0 (freedom-core #701, #704): a Disconnect that didn't simply
  // go through says what main said came of it: still connected and why
  // (Swarm starting, an unread store, a change that must wait), not known (the
  // site read again, no second Disconnect), or disconnected with the rest
  // unfinished or not saved (the banner goes, the note kept for the screen).
  const wrapped = (message) => new Error(`Error invoking remote method 'swarm:manifest-disconnect': Error: ${message}`);
  test.each([
    [
      "The site is still connected: Freedom can't read the permission files right now. Try again in a moment.",
      "Couldn't disconnect: Freedom can't read the permission files right now. Try again in a moment.",
    ],
    [
      "The site is still connected: Swarm couldn't apply this change yet. Check the site's permissions and try again.",
      "Couldn't disconnect: Swarm couldn't apply the change yet. Check the site's permissions and try again.",
    ],
    [
      'The site is still connected: Swarm is still starting. Try again in a moment.',
      "Couldn't disconnect: Swarm is still starting. Try again in a moment.",
    ],
  ])('a Disconnect refused, still connected (%s): the banner says why', async (refused, label) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite();
    global.window.swarmManifest = { disconnect: jest.fn().mockRejectedValue(wrapped(refused)) };
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(ctx.banner.classList.contains('hidden')).toBe(false);
    expect(ctx.label.textContent).toBe(label);
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBe(label);
    // Any other failure after it says the plain note, and no note of its own.
    global.window.swarmManifest.disconnect.mockRejectedValue(new Error('core away'));
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBeNull();
  });

  test("a Disconnect main couldn't confirm either way: said, and the site read again, with no second Disconnect", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite();
    global.window.swarmManifest = {
      disconnect: jest.fn().mockRejectedValue(wrapped("Freedom couldn't confirm whether the site was disconnected. Check again in a moment.")),
    };
    const reads = global.window.swarmPermissions.getPermission.mock.calls.length + (global.window.swarmPermissions.readPermission?.mock?.calls.length ?? 0);
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBe("Couldn't confirm the site was disconnected. Check again in a moment.");
    const after = global.window.swarmPermissions.getPermission.mock.calls.length + (global.window.swarmPermissions.readPermission?.mock?.calls.length ?? 0);
    expect(after).toBeGreaterThan(reads);
    expect(global.window.swarmManifest.disconnect).toHaveBeenCalledTimes(1);
  });

  // Codex's second look: a Disconnect that took effect with a warning
  // (its manifest's removal unfinished, or the revoke not saved, its owed
  // feed revoke among them), pressed on the banner: the banner goes, the
  // warning shows in the notice under it, and a banner read after it (no
  // grant) keeps it; one IPC change per click, and the next clean click
  // clears it.
  test.each([
    [
      'manifest',
      "The site was disconnected, but Freedom couldn't finish removing its manifest permissions or confirm the disconnect was saved: the connection could come back after a restart. Try again in a moment.",
      "Disconnected, but Freedom couldn't finish removing this site's manifest permissions or confirm it was saved: the connection could come back after a restart.",
    ],
    // The Swarm grants' own write failing: known not saved (main's words).
    [
      'manifest',
      "The site was disconnected, but the change couldn't be saved: it would come back at the next start",
      'Disconnected, but not saved: the connection may come back after a restart.',
    ],
    [
      'grants',
      "The site was disconnected, but Freedom couldn't save it yet: its feed access could come back after a restart until Freedom finishes the disconnect",
      "Disconnected, but not saved yet: the site's feed access could come back after a restart until Freedom finishes.",
    ],
    [
      'grants',
      "The site was disconnected, but the change couldn't be saved: it would come back at the next start",
      'Disconnected, but not saved: the connection may come back after a restart.',
    ],
  ])('the banner\'s Disconnect, taking effect with a warning (%s route): the banner goes and the notice says it', async (route, refused, note) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite();
    const change = jest.fn().mockRejectedValueOnce(wrapped(refused));
    if (route === 'manifest') global.window.swarmManifest = { disconnect: change };
    else {
      global.window.swarmManifest = undefined;
      global.window.swarmPermissions.revokePermission = change;
    }
    const notice = ctx.elements['swarm-connection-notice'];
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(change).toHaveBeenCalledTimes(1);
    expect(ctx.banner.classList.contains('hidden')).toBe(true);
    expect([notice.classList.contains('hidden'), notice.textContent]).toEqual([false, note]);
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBe(note);
    // The site read again, no grant: the notice stays.
    global.window.swarmPermissions.getPermission.mockResolvedValue(null);
    await ctx.mod.updateSwarmConnectionBanner();
    expect([notice.classList.contains('hidden'), notice.textContent]).toEqual([false, note]);
    // Connected again: no warning of the earlier Disconnect.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
    await ctx.mod.updateSwarmConnectionBanner();
    expect(notice.classList.contains('hidden')).toBe(true);
    expect(change).toHaveBeenCalledTimes(1);
  });

  // Codex's third look at #1634 (C): the notice is the site in front's,
  // painted before the banner's read: a page with no key, or another site
  // whose read waits or fails, shows none of A's; A shows it again on
  // return.
  test("A's notice after a Disconnect with a warning: gone on a keyless page and on B, whatever B's read does, back on A", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite('bzz://aaaa');
    global.window.swarmManifest = {
      disconnect: jest.fn().mockRejectedValue(wrapped("The site was disconnected, but the change couldn't be saved: it would come back at the next start")),
    };
    const notice = ctx.elements['swarm-connection-notice'];
    const shown = () => (notice.classList.contains('hidden') ? null : notice.textContent);
    const NOTE = 'Disconnected, but not saved: the connection may come back after a restart.';
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    expect(shown()).toBe(NOTE);
    // A page with no key.
    ctx.provider.getActivePageUrl.mockReturnValue('');
    await ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBeNull();
    // B, its read still out: nothing of A's meanwhile.
    ctx.provider.getActivePageUrl.mockReturnValue('bzz://bbbb');
    let readB;
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => (readB = resolve)));
    const reading = ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBeNull();
    await flush();
    expect(shown()).toBeNull();
    // B's read couldn't be made: still nothing of A's.
    readB({ read: false });
    await reading;
    expect(shown()).toBeNull();
    // Back on A: A's own notice again.
    ctx.provider.getActivePageUrl.mockReturnValue('bzz://aaaa');
    global.window.swarmPermissions.readPermission = jest.fn(async () => ({ read: true, permission: null }));
    await ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBe(NOTE);
    expect(ctx.mod.swarmDisconnectNote('bzz://aaaa')).toBe(NOTE);
  });

  // Codex's third look at #1634 (C): a Disconnect main couldn't confirm, and
  // the banner's read after it finds the site gone: it did disconnect, its
  // cleanup and save unknown, said in the notice until a clean Disconnect
  // or the site connects again.
  test("a Disconnect main couldn't confirm, then a read that finds no grant: the notice says cleanup and saving aren't confirmed, until a clean Disconnect or reconnection", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = await onSite();
    const UNCONFIRMED = "Disconnected. Freedom couldn't confirm that cleanup and saving finished.";
    const notice = ctx.elements['swarm-connection-notice'];
    const shown = () => (notice.classList.contains('hidden') ? null : notice.textContent);
    global.window.swarmManifest = {
      disconnect: jest.fn().mockRejectedValue(wrapped("Freedom couldn't confirm whether the site was disconnected. Check again in a moment.")),
    };
    // The removal took effect: the read the outcome asks finds no grant.
    global.window.swarmPermissions.getPermission.mockResolvedValue(null);
    await ctx.elements['swarm-connection-disconnect'].fire('click');
    await flush();
    await flush();
    expect(global.window.swarmManifest.disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.banner.classList.contains('hidden')).toBe(true);
    expect(shown()).toBe(UNCONFIRMED);
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBe(UNCONFIRMED);
    // Read again, still no grant: it stays.
    await ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBe(UNCONFIRMED);
    // Connected again: gone, and a later read with no grant brings it back no more.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
    await ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBeNull();
    global.window.swarmPermissions.getPermission.mockResolvedValue(null);
    await ctx.mod.updateSwarmConnectionBanner();
    expect(shown()).toBeNull();
    // Unconfirmed again, then a clean Disconnect clears it.
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
    await ctx.mod.updateSwarmConnectionBanner();
    global.window.swarmPermissions.getPermission.mockResolvedValue(null);
    await ctx.mod.disconnectSwarmApp('bzz://visible');
    await flush();
    expect(shown()).toBe(UNCONFIRMED);
    global.window.swarmManifest.disconnect.mockResolvedValue(undefined);
    await ctx.mod.disconnectSwarmApp('bzz://visible');
    expect(shown()).toBeNull();
    expect(ctx.mod.swarmDisconnectNote('bzz://visible')).toBeNull();
  });

  // Codex's eleventh review of #1599: back on A before A's Disconnect fails,
  // A's fresh read set aside by that answer: A is read again, and says so.
  test("A → B → A, A's Disconnect failing after the return: A's banner comes back, saying so", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await onSite('bzz://aaaa');
    let revokeA;
    global.window.swarmPermissions.revokePermission = jest.fn(() => new Promise((resolve) => (revokeA = resolve)));
    ctx.elements['swarm-connection-disconnect'].listeners.get('click')[0]();
    ctx.provider.getActivePageUrl.mockReturnValue('bzz://bbbb');
    await ctx.mod.updateSwarmConnectionBanner();
    expect(ctx.elements['swarm-connection-site'].textContent).toBe('bzz://bbbb');
    ctx.provider.getActivePageUrl.mockReturnValue('bzz://aaaa');
    const reads = [];
    global.window.swarmPermissions.readPermission = jest.fn(() => new Promise((resolve) => reads.push(resolve)));
    const refreshing = ctx.mod.updateSwarmConnectionBanner();
    expect(ctx.banner.classList.contains('hidden')).toBe(true);
    revokeA(false);
    await flush();
    for (const resolve of reads) resolve({ read: true, permission: { autoApprove: {} } });
    await refreshing;
    await flush();
    expect(ctx.banner.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-connection-site'].textContent).toBe('bzz://aaaa');
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
  });

  // Codex's twelfth review of #1599: two failures on one banner: the most
  // recent is the one said.
  test('a failed Disconnect, then a Manage that couldn\'t read the site, then another failed Disconnect: the banner says the latest each time', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = await onSite();
    global.window.swarmPermissions.revokePermission = jest.fn().mockResolvedValue(false);
    await ctx.mod.disconnectSwarmApp('bzz://visible');
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
    ctx.mod.noteSwarmManageRead('bzz://visible', false);
    expect(ctx.label.textContent).toBe("Couldn't read this site's permissions. Try again.");
    await ctx.mod.disconnectSwarmApp('bzz://visible');
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
    // A Manage that reads it again: the Disconnect's failure still stands.
    ctx.mod.noteSwarmManageRead('bzz://visible', true);
    expect(ctx.label.textContent).toBe("Couldn't disconnect. Try again.");
  });

  test("a Manage that couldn't read the site: its banner says so until one can", async () => {
    const ctx = await onSite();
    ctx.mod.noteSwarmManageRead('bzz://visible', false);
    expect(ctx.label.textContent).toBe("Couldn't read this site's permissions. Try again.");
    ctx.mod.noteSwarmManageRead('bzz://visible', true);
    expect(ctx.label.textContent).toBe('Publishing via Swarm');
  });
});

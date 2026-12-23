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
      getPermission: jest.fn().mockResolvedValue(null),
      setAutoApprove: jest.fn().mockResolvedValue({ success: true }),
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
  jest.doMock('./permission-manage.js', () => ({ showSwarmPermissions: jest.fn() }));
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
    global.window.swarmPermissions.getPermission.mockResolvedValue({ autoApprove: {} });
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

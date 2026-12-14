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
  'swarm-feed-touchid-btn',
  'swarm-feed-password-link',
  'swarm-feed-password-section',
  'swarm-feed-password-input',
  'swarm-feed-password-submit',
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
      grantPermission: jest.fn().mockResolvedValue({ success: true }),
      grantAct: jest.fn().mockResolvedValue(true),
      revokeAct: jest.fn().mockResolvedValue(true),
    },
    swarmProvider: {
      execute: jest.fn().mockResolvedValue({ result: {} }),
    },
    identity: {
      getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }),
    },
    swarmFeedStore: {
      getOriginIdentities: jest.fn().mockResolvedValue({
        activeIdentityId: 'ident-1',
        identities: [{ id: 'ident-1', mode: 'app-scoped', stored: true }],
      }),
      previewAppScopedIdentity: jest.fn().mockResolvedValue({
        id: 'ident-1',
        mode: 'app-scoped',
        stored: true,
      }),
      activateFeedIdentity: jest.fn().mockResolvedValue({ success: true }),
      setFeedIdentity: jest.fn().mockResolvedValue({ identityMode: 'app-scoped' }),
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
  jest.doMock('../dapp-provider.js', () => ({
    getPermissionKey: jest.fn((url) => url),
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
  const signatureFlight = await import('./signature-flight.js');
  mod.initSwarmConnect();

  return {
    mod,
    signatureFlight,
    elements: document.elements,
    hideAllSubscreens,
    openSidebarPanel,
    renderPublisherIdentitySelector,
  };
}

// Track settlement without leaving unhandled rejections around.
function trackedPrompt(show) {
  const state = { resolved: false, rejected: null };
  const promise = new Promise((resolve, reject) => {
    show(
      (value) => {
        state.resolved = true;
        resolve(value);
      },
      (err) => {
        state.rejected = err;
        reject(err);
      }
    );
  });
  promise.catch(() => {});
  state.promise = promise;
  return state;
}

// A freshly presented prompt ignores clicks for its input-protection window
// (PROMPT_ARM_DELAY_MS) so a double-click cannot settle a prompt the user has
// not seen. Tests step past it explicitly.
async function armPrompt() {
  jest.advanceTimersByTime(600);
  await Promise.resolve();
}

describe('swarm approval prompts queue concurrent requests', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // Sibling parity with showSwarmConnect / showSwarmPublishApproval /
  // showSwarmFeedApproval (and the manifest sheet): none of these may repaint
  // over a sidebar a live device confirmation owns.
  test('every swarm prompt refuses to open while a signature is in flight', async () => {
    const ctx = await loadSwarmConnect();
    const signer = {};
    ctx.signatureFlight.beginSignatureFlight(signer);

    try {
      const prompts = [
        trackedPrompt((resolve, reject) =>
          ctx.mod.showSwarmConnect('https://a.example', 'https://a.example', resolve, reject, null)),
        trackedPrompt((resolve, reject) =>
          ctx.mod.showSwarmPublishApproval('https://a.example', {}, resolve, reject, 'swarm_uploadFile')),
        trackedPrompt((resolve, reject) =>
          ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'alpha' }, resolve, reject, {
            method: 'swarm_subscribe',
            grantMode: true,
          })),
        trackedPrompt((resolve, reject) =>
          ctx.mod.showSwarmFeedApproval('https://a.example', {}, resolve, reject, { method: 'swarm_setFeed' })),
        trackedPrompt((resolve, reject) =>
          ctx.mod.showSwarmActApproval('https://a.example', {}, { publicKey: '02ab' }, resolve, reject)),
      ];

      for (const prompt of prompts) {
        await expect(prompt.promise).rejects.toMatchObject({ code: -32002 });
      }
      expect(ctx.hideAllSubscreens).not.toHaveBeenCalled();
      for (const id of [
        'sidebar-swarm-connect',
        'sidebar-swarm-publish-approve',
        'sidebar-swarm-messaging-approve',
        'sidebar-swarm-feed-approve',
        'sidebar-swarm-act-approve',
      ]) {
        expect(ctx.elements[id].classList.contains('hidden')).toBe(true);
      }
    } finally {
      ctx.signatureFlight.endSignatureFlight(signer);
    }
  });

  test('a second messaging request waits its turn instead of clobbering the first', async () => {
    const ctx = await loadSwarmConnect();
    const screen = ctx.elements['sidebar-swarm-messaging-approve'];

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'alpha' }, resolve, reject, {
        method: 'swarm_subscribe',
        grantMode: true,
      })
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'beta' }, resolve, reject, {
        method: 'swarm_subscribe',
        grantMode: false,
      })
    );

    // Only the first request is on screen; the second is queued, not rejected.
    expect(screen.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-messaging-topic'].textContent).toBe('alpha');
    expect(ctx.elements['swarm-messaging-title'].textContent).toBe('Messaging Access');
    expect(first.rejected).toBe(null);
    expect(second.rejected).toBe(null);
    expect(second.resolved).toBe(false);

    // Allow settles the first request only, then shows the queued one.
    await armPrompt();
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    await first.promise;
    expect(first.resolved).toBe(true);
    expect(second.resolved).toBe(false);
    expect(second.rejected).toBe(null);
    expect(screen.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-messaging-topic'].textContent).toBe('beta');
    expect(ctx.elements['swarm-messaging-title'].textContent).toBe('Confirm Message');

    // Allow settles the second request and leaves the screen closed.
    await armPrompt();
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    await second.promise;
    expect(second.resolved).toBe(true);
    expect(screen.classList.contains('hidden')).toBe(true);
  });

  test('cancelling a messaging prompt rejects only that request and shows the next', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'alpha' }, resolve, reject, {
        method: 'swarm_sendPss',
      })
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'beta' }, resolve, reject, {
        method: 'swarm_sendPss',
      })
    );

    await armPrompt();
    await ctx.elements['swarm-messaging-reject'].fire('click');

    expect(first.rejected).toEqual({ code: 4001, message: 'User rejected the request' });
    expect(second.rejected).toBe(null);
    expect(ctx.elements['sidebar-swarm-messaging-approve'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-messaging-topic'].textContent).toBe('beta');

    await armPrompt();
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    await second.promise;
    expect(second.resolved).toBe(true);
  });

  test('dismissing the messaging screen rejects the queued requests too', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', {}, resolve, reject, {
        method: 'swarm_sendPss',
      })
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', {}, resolve, reject, {
        method: 'swarm_sendPss',
      })
    );

    // Another screen taking over the sidebar fires every screen hider.
    ctx.hideAllSubscreens();

    expect(first.rejected).toEqual({ code: 4001, message: 'User dismissed prompt' });
    expect(second.rejected).toEqual({ code: 4001, message: 'User dismissed prompt' });
    expect(ctx.elements['sidebar-swarm-messaging-approve'].classList.contains('hidden')).toBe(true);
  });

  test("storage prompts: the grant, then add-storage with main's description and always-allow", async () => {
    const ctx = await loadSwarmConnect();
    const screen = ctx.elements['sidebar-swarm-storage-approve'];

    const grant = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval('https://shop.example', null, resolve, reject, {
        method: 'swarm_getStorageOwner',
        grantMode: true,
      })
    );
    expect(screen.classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-storage-title'].textContent).toBe('Storage Access');
    expect(ctx.elements['swarm-storage-wants'].textContent).toBe('wants to provide storage for your node');
    expect(ctx.elements['swarm-storage-warning'].textContent).toContain('wallet address');
    // The grant itself is never auto-approved.
    expect(ctx.elements['swarm-storage-auto-approve-label'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-storage-size-row'].classList.contains('hidden')).toBe(true);
    // No rows to show, so no empty details box either (#1491).
    expect(ctx.elements['swarm-storage-details'].classList.contains('hidden')).toBe(true);
    await armPrompt();
    await ctx.elements['swarm-storage-confirm'].fire('click');
    await grant.promise;
    expect(grant.resolved).toBe(true);

    const add = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval(
        'https://shop.example',
        {
          capacityBytes: 7_700_000_000,
          expiresAt: '2026-12-31T00:00:00.000Z',
          relayHost: 'relay.shop.example',
          verified: true,
        },
        resolve,
        reject,
        { method: 'swarm_addBatch', grantMode: false }
      )
    );
    expect(ctx.elements['swarm-storage-title'].textContent).toBe('Add Storage');
    expect(ctx.elements['swarm-storage-details'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-storage-size-row'].classList.contains('hidden')).toBe(false);
    // Decimal units, as the plans and the storage screen show this batch (#1490).
    expect(ctx.elements['swarm-storage-size'].textContent).toBe('7.7 GB');
    expect(ctx.elements['swarm-storage-relay'].textContent).toBe('relay.shop.example');
    expect(ctx.elements['swarm-storage-expiry-row'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-storage-check'].textContent).toBe('Verified');
    expect(ctx.elements['swarm-storage-warning'].textContent).not.toContain('not verified');
    expect(ctx.elements['swarm-storage-auto-approve-label'].classList.contains('hidden')).toBe(false);
    ctx.elements['swarm-storage-auto-approve'].checked = true;
    await armPrompt();
    await ctx.elements['swarm-storage-confirm'].fire('click');
    await add.promise;
    expect(global.window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('https://shop.example', 'storage', true);
    expect(screen.classList.contains('hidden')).toBe(true);
  });

  test('an add-storage prompt says when main read the batch from a single unverified source', async () => {
    const ctx = await loadSwarmConnect();
    const add = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval(
        'https://shop.example',
        { capacityBytes: 7_700_000_000, expiresAt: '2026-12-31T00:00:00.000Z', relayHost: null, verified: false },
        resolve,
        reject,
        { method: 'swarm_addBatch', grantMode: false }
      )
    );
    expect(ctx.elements['swarm-storage-check-row'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-storage-check'].textContent).toBe('One source, not verified');
    expect(ctx.elements['swarm-storage-warning'].textContent).toContain('size and date above are not verified');
    await armPrompt();
    await ctx.elements['swarm-storage-reject'].fire('click');
    expect(add.rejected).toMatchObject({ code: 4001 });
  });

  test('an add-storage prompt sizes a Starter batch as the plans do (#1490)', async () => {
    const ctx = await loadSwarmConnect();
    const add = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval(
        'https://shop.example',
        { capacityBytes: 687_620_000, expiresAt: '2026-12-31T00:00:00.000Z', verified: true },
        resolve,
        reject,
        { method: 'swarm_addBatch', grantMode: false }
      )
    );
    expect(ctx.elements['swarm-storage-size'].textContent).toBe('688 MB');
    await armPrompt();
    await ctx.elements['swarm-storage-reject'].fire('click');
    expect(add.rejected).toEqual({ code: 4001, message: 'User rejected the request' });
  });

  test('an add-storage prompt sizes the smallest (depth 17) batch in kB, not "0 MB"', async () => {
    const ctx = await loadSwarmConnect();
    const add = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval(
        'https://shop.example',
        { capacityBytes: 44_700, expiresAt: '2026-12-31T00:00:00.000Z', verified: true },
        resolve,
        reject,
        { method: 'swarm_addBatch', grantMode: false }
      )
    );
    expect(ctx.elements['swarm-storage-size'].textContent).toBe('45 kB');
    await armPrompt();
    await ctx.elements['swarm-storage-reject'].fire('click');
    expect(add.rejected).toEqual({ code: 4001, message: 'User rejected the request' });
  });

  test('rejecting a sign-in prompt is 4001', async () => {
    const ctx = await loadSwarmConnect();
    const signIn = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmStorageApproval('https://shop.example', null, resolve, reject, {
        method: 'swarm_signIn',
        grantMode: false,
      })
    );
    expect(ctx.elements['swarm-storage-title'].textContent).toBe('Sign In');
    expect(ctx.elements['swarm-storage-details'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-storage-warning'].textContent).toContain('cannot choose what you sign');
    await armPrompt();
    await ctx.elements['swarm-storage-reject'].fire('click');
    expect(signIn.rejected).toEqual({ code: 4001, message: 'User rejected the request' });
  });

  test('concurrent publish requests queue as well', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmPublishApproval(
        'https://a.example',
        { contentType: 'text/plain', data: 'one', name: 'first.txt' },
        resolve,
        reject,
        'swarm_publishData'
      )
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmPublishApproval(
        'https://a.example',
        { contentType: 'text/plain', data: 'two', name: 'second.txt' },
        resolve,
        reject,
        'swarm_publishData'
      )
    );

    expect(ctx.elements['swarm-publish-name'].textContent).toBe('first.txt');
    expect(second.rejected).toBe(null);

    await armPrompt();
    await ctx.elements['swarm-publish-confirm'].fire('click');
    await first.promise;
    expect(first.resolved).toBe(true);
    expect(ctx.elements['sidebar-swarm-publish-approve'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-publish-name'].textContent).toBe('second.txt');

    await armPrompt();
    await ctx.elements['swarm-publish-confirm'].fire('click');
    await second.promise;
    expect(second.resolved).toBe(true);
  });

  test('a page-signed SOC names its signer, and the next prompt hides it (#647)', async () => {
    const ctx = await loadSwarmConnect();
    const owner = 'ab'.repeat(20);

    const signed = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmPublishApproval(
        'https://a.example',
        { owner, identifier: 'cd'.repeat(32), signature: 'ef'.repeat(65), data: 'hello' },
        resolve,
        reject,
        'swarm_publishSingleOwnerChunk'
      )
    );
    const chunk = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmPublishApproval('https://a.example', { data: 'x' }, resolve, reject, 'swarm_publishChunk')
    );

    expect(ctx.elements['swarm-publish-type'].textContent).toBe('Single Owner Chunk');
    expect(ctx.elements['swarm-publish-size'].textContent).toBe('5 B');
    expect(ctx.elements['swarm-publish-owner'].textContent).toBe(`0x${owner}`);
    expect(ctx.elements['swarm-publish-owner-row'].classList.contains('hidden')).toBe(false);

    await armPrompt();
    await ctx.elements['swarm-publish-confirm'].fire('click');
    await signed.promise;
    expect(ctx.elements['swarm-publish-type'].textContent).toBe('Swarm chunk');
    expect(ctx.elements['swarm-publish-owner-row'].classList.contains('hidden')).toBe(true);

    await armPrompt();
    await ctx.elements['swarm-publish-reject'].fire('click');
    await chunk.promise.catch(() => {});
    expect(chunk.rejected).toMatchObject({ code: 4001 });
  });

  test('concurrent connect requests queue as well', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmConnect('https://a.example', 'https://a.example', resolve, reject, null)
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmConnect('https://b.example', 'https://b.example', resolve, reject, null)
    );

    expect(ctx.elements['swarm-connect-site'].textContent).toBe('https://a.example');
    expect(second.rejected).toBe(null);

    await armPrompt();
    await ctx.elements['swarm-connect-approve'].fire('click');
    await first.promise;
    expect(first.resolved).toBe(true);
    expect(ctx.elements['sidebar-swarm-connect'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-connect-site'].textContent).toBe('https://b.example');

    await armPrompt();
    await ctx.elements['swarm-connect-reject'].fire('click');
    expect(second.rejected).toEqual({ code: 4001, message: 'User rejected Swarm access' });
  });

  test('double-clicking Approve settles one request and leaves the queued one on screen', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmConnect('https://a.example', 'https://a.example', resolve, reject, null)
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmConnect('https://b.example', 'https://b.example', resolve, reject, null)
    );

    await armPrompt();
    // Two clicks landing before the first approval finishes: the second must
    // not settle the request again (which used to null the queue entry for
    // https://b.example without ever resolving or showing it).
    const doubleClick = Promise.all([
      ctx.elements['swarm-connect-approve'].fire('click'),
      ctx.elements['swarm-connect-approve'].fire('click'),
    ]);
    await doubleClick;
    await first.promise;

    expect(first.resolved).toBe(true);
    expect(second.resolved).toBe(false);
    expect(second.rejected).toBe(null);
    // The queued request is on screen, not silently dropped.
    expect(ctx.elements['sidebar-swarm-connect'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-connect-site'].textContent).toBe('https://b.example');

    await armPrompt();
    await ctx.elements['swarm-connect-approve'].fire('click');
    await second.promise;
    expect(second.resolved).toBe(true);
  });

  test('a click landing on a just-presented prompt is ignored until the user can read it', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'grant' }, resolve, reject, {
        method: 'swarm_subscribe',
        grantMode: true,
      })
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmMessagingApproval('https://a.example', { topic: 'send' }, resolve, reject, {
        method: 'swarm_sendGsoc',
      })
    );

    await armPrompt();
    // The click that approves the grant prompt also presents the send prompt.
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    await first.promise;
    expect(ctx.elements['swarm-messaging-topic'].textContent).toBe('send');

    // The second half of a double-click lands on the send prompt's buttons.
    expect(ctx.elements['swarm-messaging-confirm'].disabled).toBe(true);
    expect(ctx.elements['swarm-messaging-reject'].disabled).toBe(true);
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    expect(second.resolved).toBe(false);
    expect(second.rejected).toBe(null);
    expect(ctx.elements['sidebar-swarm-messaging-approve'].classList.contains('hidden')).toBe(false);

    // Once the window has elapsed the same click settles it normally.
    await armPrompt();
    expect(ctx.elements['swarm-messaging-confirm'].disabled).toBe(false);
    await ctx.elements['swarm-messaging-confirm'].fire('click');
    await second.promise;
    expect(second.resolved).toBe(true);
  });

  test('the feed Always-allow choice survives a queued prompt resetting the checkbox', async () => {
    const ctx = await loadSwarmConnect();

    const first = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmFeedApproval('https://a.example', { name: 'first-feed' }, resolve, reject, {
        method: 'swarm_createFeed',
        autoApproveType: 'feeds',
      })
    );
    const second = trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmFeedApproval('https://a.example', { name: 'second-feed' }, resolve, reject, {
        method: 'swarm_updateFeed',
        autoApproveType: 'feeds',
      })
    );

    await armPrompt();
    await Promise.resolve();
    ctx.elements['swarm-feed-auto-approve'].checked = true;

    await ctx.elements['swarm-feed-approve'].fire('click');
    await first.promise;

    // Presenting the queued prompt reset the shared checkbox — the choice the
    // user actually made must still have been persisted.
    expect(ctx.elements['swarm-feed-auto-approve'].checked).toBe(false);
    expect(global.window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith(
      'https://a.example',
      'feeds',
      true
    );
    expect(second.resolved).toBe(false);
    expect(second.rejected).toBe(null);
    expect(ctx.elements['swarm-feed-name'].textContent).toBe('second-feed');
  });

  test('the feed Allow button stays disabled while the vault is locked', async () => {
    const ctx = await loadSwarmConnect();
    global.window.identity.getStatus.mockResolvedValue({ isUnlocked: false });
    global.window.quickUnlock = {
      canUseTouchId: jest.fn().mockResolvedValue(false),
      isEnabled: jest.fn().mockResolvedValue(false),
    };
    global.window.identity.getVaultMeta = jest.fn().mockResolvedValue({ userKnowsPassword: true });

    trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmFeedApproval('https://a.example', { name: 'locked-feed' }, resolve, reject, {
        method: 'swarm_createFeed',
        autoApproveType: 'feeds',
      })
    );

    await armPrompt();
    await Promise.resolve();
    await Promise.resolve();

    // The arm window elapsing must not hand out Allow on a locked vault.
    expect(ctx.elements['swarm-feed-approve'].disabled).toBe(true);
  });
});

describe('Single Owner Chunk prompt under a shared identity (SW-1)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };

  async function showSigning(method, identities) {
    const ctx = await loadSwarmConnect();
    global.window.swarmFeedStore.getOriginIdentities.mockResolvedValue({
      activeIdentityId: identities[0].id,
      identities,
    });
    trackedPrompt((resolve, reject) =>
      ctx.mod.showSwarmFeedApproval('https://a.example', { identifier: 'ab'.repeat(32) }, resolve, reject, {
        method,
        autoApproveType: 'signing',
      })
    );
    await armPrompt();
    await settle();
    return ctx;
  }

  test('says the identity is shared and keeps Allow off until another is chosen', async () => {
    const ctx = await showSigning('swarm_writeSingleOwnerChunk', [
      { id: 'bee-wallet', mode: 'bee-wallet', label: 'Ant wallet identity', shared: true },
      { id: 'app-scoped:3', mode: 'app-scoped', label: 'App-scoped identity 4', shared: false },
    ]);

    const warning = ctx.elements['swarm-feed-warning'].textContent;
    expect(warning).toContain('Ant wallet identity is also used by other sites');
    expect(warning).toContain('cannot write Single Owner Chunks');
    expect(ctx.elements['swarm-feed-approve'].disabled).toBe(true);

    // The user picks the identity only this site uses.
    const { onSelect } = ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[2];
    await onSelect({ id: 'app-scoped:3', mode: 'app-scoped', shared: false });
    expect(ctx.elements['swarm-feed-warning'].textContent).toBe(
      'Publisher signing can create Single Owner Chunks and reveal the active publisher owner for this site.'
    );
    expect(ctx.elements['swarm-feed-approve'].disabled).toBe(false);
  });

  test('disclosing a shared signing identity is allowed, with the notice', async () => {
    const ctx = await showSigning('swarm_getSigningIdentity', [
      { id: 'ethereum-wallet:0', mode: 'ethereum-wallet', label: 'Main Wallet', shared: true },
    ]);

    expect(ctx.elements['swarm-feed-warning'].textContent).toBe(
      'Main Wallet is also used by other sites: they sign as the same owner address.'
    );
    expect(ctx.elements['swarm-feed-approve'].disabled).toBe(false);
  });

  test("the encryption key's prompt keeps its own warning under a shared identity (#991)", async () => {
    for (const method of ['swarm_getEncryptionKey', 'swarm_deriveSharedSecrets']) {
      const ctx = await showSigning(method, [
        { id: 'bee-wallet', mode: 'bee-wallet', label: 'Ant wallet identity', shared: true },
      ]);
      expect(ctx.elements['swarm-feed-warning'].textContent).toBe(
        'This key belongs to this site only. Using it lets the site read what others encrypted to it.'
      );
      expect(ctx.elements['swarm-feed-approve'].disabled).toBe(false);
    }
  });
});

describe('disconnectSwarmApp', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  // A key from the permissions list can name a site in another tab: revoking
  // it must leave the visible, still-connected site's banner alone; revoking
  // the visible site hides the banner. Pages hear `disconnect` from main's
  // revoke broadcast (swarm-provider.js notifySiteDisconnected), not from
  // here, so no tab is told twice.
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
});

describe('ACT prompt (#648)', () => {
  const ORIGIN = 'https://inbox.example';
  const KEY = `02${'ab'.repeat(32)}`;
  const OTHER_KEY = `03${'cd'.repeat(32)}`;
  const share = { reference: 'AA'.repeat(32), publisher: `0x${KEY.toUpperCase()}`, historyAddress: 'bb'.repeat(32) };
  const publisher = (granted, publicKey = KEY) => ({ valid: true, publicKey, address: '0xAbC', granted });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  const show = (ctx, params, described) =>
    trackedPrompt((resolve, reject) => ctx.mod.showSwarmActApproval(ORIGIN, params, described, resolve, reject));

  test("names the site, main's normalised publisher key and its address", async () => {
    const ctx = await loadSwarmConnect();
    show(ctx, share, publisher(false));
    expect(ctx.elements['sidebar-swarm-act-approve'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-act-site'].textContent).toBe(ORIGIN);
    expect(ctx.elements['swarm-act-publisher'].textContent).toBe(KEY);
    expect(ctx.elements['swarm-act-publisher-address'].textContent).toBe('0xAbC');
    expect(ctx.elements['swarm-act-reference'].textContent).toBe('aa'.repeat(32));
    expect(ctx.elements['swarm-act-path-row'].classList.contains('hidden')).toBe(true);
    expect(ctx.elements['swarm-act-auto-approve'].checked).toBe(false);
  });

  test('Open with "always allow" stores a rule for this publisher only', async () => {
    const ctx = await loadSwarmConnect();
    const prompt = show(ctx, { ...share, path: '' }, publisher(false));
    expect(ctx.elements['swarm-act-path-row'].classList.contains('hidden')).toBe(false);
    expect(ctx.elements['swarm-act-path'].textContent).toBe('/');
    ctx.elements['swarm-act-auto-approve'].checked = true;
    await armPrompt();
    await ctx.elements['swarm-act-confirm'].fire('click');
    await prompt.promise;
    expect(prompt.resolved).toBe(true);
    expect(window.swarmPermissions.grantAct).toHaveBeenCalledWith(ORIGIN, KEY);
    expect(window.swarmPermissions.revokeAct).not.toHaveBeenCalled();
  });

  test('Open without it stores nothing', async () => {
    const ctx = await loadSwarmConnect();
    const prompt = show(ctx, share, publisher(false));
    await armPrompt();
    await ctx.elements['swarm-act-confirm'].fire('click');
    await prompt.promise;
    expect(window.swarmPermissions.grantAct).not.toHaveBeenCalled();
  });

  test('Reject never turns a rule on, whatever the checkbox says', async () => {
    const ctx = await loadSwarmConnect();
    for (const button of ['swarm-act-reject', 'swarm-act-back']) {
      const prompt = show(ctx, share, publisher(false));
      ctx.elements['swarm-act-auto-approve'].checked = true;
      await armPrompt();
      await ctx.elements[button].fire('click');
      await expect(prompt.promise).rejects.toEqual({ code: 4001, message: 'User rejected the request' });
    }
    expect(window.swarmPermissions.grantAct).not.toHaveBeenCalled();
  });

  test('an existing rule (an Agent-held tab is still asked) shows ticked; unticking it removes it on any exit', async () => {
    const ctx = await loadSwarmConnect();

    // Reject with the box unticked: the rule goes, the page still gets 4001.
    const rejected = show(ctx, share, publisher(true));
    expect(ctx.elements['swarm-act-auto-approve'].checked).toBe(true);
    ctx.elements['swarm-act-auto-approve'].checked = false;
    await armPrompt();
    await ctx.elements['swarm-act-reject'].fire('click');
    await expect(rejected.promise).rejects.toMatchObject({ code: 4001 });
    expect(window.swarmPermissions.revokeAct).toHaveBeenCalledWith(ORIGIN, KEY);

    // Left ticked, Open keeps it as it is.
    window.swarmPermissions.revokeAct.mockClear();
    const kept = show(ctx, share, publisher(true));
    await armPrompt();
    await ctx.elements['swarm-act-confirm'].fire('click');
    await kept.promise;
    expect(window.swarmPermissions.grantAct).not.toHaveBeenCalled();
    expect(window.swarmPermissions.revokeAct).not.toHaveBeenCalled();
  });

  test('a dismissed screen applies the on-screen checkbox, and only to the request it showed', async () => {
    const ctx = await loadSwarmConnect();
    const first = show(ctx, share, publisher(true));
    const queued = show(ctx, { ...share, publisher: OTHER_KEY }, publisher(true, OTHER_KEY));
    ctx.elements['swarm-act-auto-approve'].checked = false;

    ctx.hideAllSubscreens();
    await expect(first.promise).rejects.toEqual({ code: 4001, message: 'User dismissed prompt' });
    await expect(queued.promise).rejects.toEqual({ code: 4001, message: 'User dismissed prompt' });
    expect(window.swarmPermissions.revokeAct).toHaveBeenCalledTimes(1);
    expect(window.swarmPermissions.revokeAct).toHaveBeenCalledWith(ORIGIN, KEY);
  });

  test('a rule that fails to save still answers the page', async () => {
    const ctx = await loadSwarmConnect();
    window.swarmPermissions.grantAct.mockRejectedValueOnce(new Error('disk full'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const prompt = show(ctx, share, publisher(false));
    ctx.elements['swarm-act-auto-approve'].checked = true;
    await armPrompt();
    await ctx.elements['swarm-act-confirm'].fire('click');
    await prompt.promise;
    expect(prompt.resolved).toBe(true);
  });
});

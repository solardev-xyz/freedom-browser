/**
 * The sidebar's Radicle banner and Radicle Permissions screen: the chrome's
 * way to switch a site's "always allow writes" rule (autoApprove.signing,
 * R-6) off at any time, without waiting for the rate limiter to raise a
 * fallback prompt. Driven from the real triggers (banner click, toggle
 * change) against a stateful stand-in for main's permission store.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const ORIGIN = 'https://forge.example';

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const ELEMENT_IDS = [
  'radicle-connection-banner',
  'radicle-connection-site',
  'radicle-auto-approve-badge',
  'radicle-connection-manage',
  'radicle-connection-disconnect',
  'radicle-connection-label',
  'sidebar-radicle-permissions',
  'radicle-perms-back',
  'radicle-perms-site',
  'radicle-perms-writes-toggle',
  'radicle-perms-writes-note',
  'radicle-perms-disconnect',
  'radicle-perms-error',
  'sidebar-setup-cta',
];

async function load({ viewMode = 'identity', activeUrl = ORIGIN, rule = true } = {}) {
  jest.resetModules();

  const elementsById = Object.fromEntries(ELEMENT_IDS.map((id) => [id, createElement('div')]));
  for (const id of [
    'radicle-connection-banner',
    'sidebar-radicle-permissions',
    'radicle-auto-approve-badge',
  ]) {
    elementsById[id].classList.add('hidden');
  }
  if (viewMode !== 'setup') elementsById['sidebar-setup-cta'].classList.add('hidden');
  const identityView = createElement('div');
  if (viewMode !== 'identity') identityView.classList.add('hidden');

  global.document = createDocument({ elementsById });

  const store = {
    [ORIGIN]: { origin: ORIGIN, signing: true, autoApprove: { node: false, signing: rule } },
  };
  const revokePermission = jest.fn(async (key) => delete store[key]);
  global.window = {
    radiclePermissions: {
      getPermission: jest.fn(async (key) => (store[key] ? structuredClone(store[key]) : null)),
      // Main's (radicle/radicle-permissions.js): the chrome only narrows.
      setAutoApprove: jest.fn(async (key, type, enabled) => {
        if (enabled !== false) throw new Error('turned on only from a write prompt');
        if (!store[key]) return false;
        store[key].autoApprove[type] = false;
        return true;
      }),
      revokePermission,
      // The read that says whether it could be made: as the plain read
      // answers, and a failed one as unreadable (#1599).
      readPermission: jest.fn(async (key) => {
        try {
          return { read: true, permission: await global.window.radiclePermissions.getPermission(key) };
        } catch {
          return { read: false };
        }
      }),
    },
  };

  const state = { activeUrl, turn: 0 };
  const hideAllSubscreens = jest.fn();
  const registerScreenHider = jest.fn();
  const openSidebarPanel = jest.fn();
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView, viewMode },
    hideAllSubscreens,
    registerScreenHider,
    takeSidebar: jest.fn(() => { state.turn += 1; identityView.classList.add('hidden'); return true; }),
    currentSidebarTurn: jest.fn(() => state.turn),
    startNavigation: jest.fn(() => ++state.turn),
  }));
  jest.doMock('./signature-flight.js', () => ({ isSignatureInFlight: () => false }));
  jest.doMock('../sidebar.js', () => ({ open: openSidebarPanel, isVisible: () => true }));
  jest.doMock('../dapp-provider.js', () => ({ getActiveDisplayUrl: () => state.activeUrl }));

  const mod = await import('./radicle-connection.js');
  mod.initRadicleConnection();

  const el = (id) => elementsById[id];
  const fireDocument = async (event, payload = {}) => {
    global.document.handlers[event]?.(payload);
    await flush();
  };
  const openFromBanner = async () => {
    await fireDocument('sidebar-opened');
    el('radicle-connection-manage').dispatch('click');
    await flush();
  };
  const switchToggle = async (checked) => {
    el('radicle-perms-writes-toggle').checked = checked;
    el('radicle-perms-writes-toggle').dispatch('change');
    await flush();
  };

  return {
    mod,
    el,
    store,
    state,
    identityView,
    hideAllSubscreens,
    registerScreenHider,
    openSidebarPanel,
    revokePermission,
    fireDocument,
    openFromBanner,
    switchToggle,
  };
}

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  jest.restoreAllMocks();
});

describe('Radicle connection banner', () => {
  test('shows the visible tab\'s connected site, with "auto" while the writes rule is on', async () => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-site').textContent).toBe(ORIGIN);
    expect(t.el('radicle-auto-approve-badge').classList.contains('hidden')).toBe(false);
  });

  test('stays hidden for a site that is not connected', async () => {
    const t = await load({ activeUrl: 'https://other.example' });
    await t.fireDocument('sidebar-opened');
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  test('a prompt changing the rule repaints the badge', async () => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    t.store[ORIGIN].autoApprove.signing = false;
    await t.mod.refreshRadicleConnection();
    expect(t.el('radicle-auto-approve-badge').classList.contains('hidden')).toBe(true);
  });
});

describe('Radicle Permissions screen', () => {
  test('clicking the banner opens it with the writes rule shown on', async () => {
    const t = await load();
    await t.openFromBanner();
    expect(t.hideAllSubscreens).toHaveBeenCalled();
    expect(t.openSidebarPanel).toHaveBeenCalled();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(false);
    expect(t.identityView.classList.contains('hidden')).toBe(true);
    expect(t.el('radicle-perms-site').textContent).toBe(ORIGIN);
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(true);
    expect(t.el('radicle-perms-writes-note').textContent).toMatch(/^On:/);
  });

  test('switching the toggle off turns the rule off in main', async () => {
    const t = await load();
    await t.openFromBanner();
    await t.switchToggle(false);

    expect(window.radiclePermissions.setAutoApprove).toHaveBeenCalledWith(ORIGIN, 'signing', false);
    expect(t.store[ORIGIN].autoApprove.signing).toBe(false);
    // The connection and the signing grant stay; only the rule goes.
    expect(t.store[ORIGIN].signing).toBe(true);
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(false);
    expect(t.el('radicle-perms-writes-note').textContent).toMatch(/^Off:/);
    expect(t.el('radicle-auto-approve-badge').classList.contains('hidden')).toBe(true);
  });

  test('a failed save never shows "off" over a rule that is still on', async () => {
    const t = await load();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    window.radiclePermissions.setAutoApprove.mockRejectedValueOnce(new Error('ipc down'));
    await t.openFromBanner();
    await t.switchToggle(false);

    expect(t.store[ORIGIN].autoApprove.signing).toBe(true);
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(true);
    expect(t.el('radicle-perms-writes-note').textContent).toMatch(/^On:/);
    expect(t.el('radicle-auto-approve-badge').classList.contains('hidden')).toBe(false);
    expect(error).toHaveBeenCalled();
  });

  test('a rule that is off is turned on only from a write prompt', async () => {
    const t = await load({ rule: false });
    await t.openFromBanner();
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(false);
    expect(t.el('radicle-perms-writes-toggle').disabled).toBe(true);
    await t.switchToggle(true);
    expect(window.radiclePermissions.setAutoApprove).not.toHaveBeenCalled();
  });

  test('a site that disconnected itself takes its banner down when it is clicked', async () => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    delete t.store[ORIGIN];
    t.el('radicle-connection-manage').dispatch('click');
    await flush();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  test('reachable without a wallet: Back returns to the set-up view', async () => {
    const t = await load({ viewMode: 'setup' });
    await t.openFromBanner();
    expect(t.el('sidebar-setup-cta').classList.contains('hidden')).toBe(true);
    await t.switchToggle(false);
    expect(t.store[ORIGIN].autoApprove.signing).toBe(false);

    t.el('radicle-perms-back').dispatch('click');
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(t.el('sidebar-setup-cta').classList.contains('hidden')).toBe(false);
    expect(t.identityView.classList.contains('hidden')).toBe(true);
  });

  test('a rule change from a prompt while the screen is open repaints the toggle', async () => {
    const t = await load();
    await t.openFromBanner();
    t.store[ORIGIN].autoApprove.signing = false;
    await t.mod.refreshRadicleConnection();
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(false);
  });

  test("Disconnect revokes the site's connection and closes the screen", async () => {
    const t = await load();
    await t.openFromBanner();
    t.el('radicle-perms-disconnect').dispatch('click');
    await flush();
    expect(t.revokePermission).toHaveBeenCalledWith(ORIGIN);
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(t.identityView.classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  // #1599: the screen is read first. A screen that took the sidebar
  // meanwhile (a Send), or a dismissal (a tab picked, the sidebar closed),
  // wins: no screen is hidden for it, and nothing opens.
  test.each([
    ['a screen took the sidebar', (t) => (t.state.turn += 1)],
    ['the user left for a tab', (t) => (t.state.turn += 1)],
  ])('a permissions read that lands after %s hides nothing and opens nothing', async (_label, meanwhile) => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    let answer;
    window.radiclePermissions.getPermission = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    t.el('radicle-connection-manage').dispatch('click');
    await flush();
    meanwhile(t);
    answer({ origin: ORIGIN, signing: true, autoApprove: { node: false, signing: true } });
    await flush();
    expect(t.hideAllSubscreens).not.toHaveBeenCalled();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(t.openSidebarPanel).not.toHaveBeenCalled();
  });

  test('of two permission requests, only the later one opens', async () => {
    const t = await load();
    const answers = [];
    window.radiclePermissions.getPermission = jest.fn(() => new Promise((resolve) => answers.push(resolve)));
    const first = t.mod.showRadiclePermissions(ORIGIN);
    const second = t.mod.showRadiclePermissions(ORIGIN);
    answers[1]({ origin: ORIGIN, signing: true, autoApprove: { node: false, signing: false } });
    await second;
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(false);
    expect(t.hideAllSubscreens).toHaveBeenCalledTimes(1);
    answers[0]({ origin: ORIGIN, signing: true, autoApprove: { node: false, signing: true } });
    await first;
    expect(t.hideAllSubscreens).toHaveBeenCalledTimes(1);
    expect(t.el('radicle-perms-writes-toggle').checked).toBe(false);
  });

  test("the banner's × disconnects too", async () => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    expect(t.revokePermission).toHaveBeenCalledWith(ORIGIN);
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

});

// Codex's twelfth review of #1599: the Radicle banner, like its siblings,
// acts only on the site in front and says when a Disconnect fails.
describe('the Radicle banner and the site in front', () => {
  test("a banner still showing A when B is in front: Manage and × act on nothing, and it is read again for B", async () => {
    const t = await load();
    await t.fireDocument('sidebar-opened');
    expect(t.el('radicle-connection-site').textContent).toBe(ORIGIN);
    t.store['https://other.example'] = { origin: 'https://other.example', signing: true, autoApprove: { node: false, signing: false } };
    t.state.activeUrl = 'https://other.example';
    const opens = window.radiclePermissions.getPermission.mock.calls.length;
    t.el('radicle-connection-disconnect').dispatch('click');
    t.el('radicle-connection-manage').dispatch('click');
    await flush();
    expect(t.revokePermission).not.toHaveBeenCalled();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(window.radiclePermissions.getPermission.mock.calls.length).toBeGreaterThan(opens);
    expect(window.radiclePermissions.getPermission).toHaveBeenLastCalledWith('https://other.example');
    expect(t.el('radicle-connection-site').textContent).toBe('https://other.example');
  });

  test.each([
    ['refused', async () => false],
    ['thrown', async () => { throw new Error('core away'); }],
  ])("its × %s: the banner stays and says so, until one goes through", async (_label, revoke) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.fireDocument('sidebar-opened');
    const real = window.radiclePermissions.revokePermission;
    window.radiclePermissions.revokePermission = jest.fn(revoke);
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-label').textContent).toBe("Couldn't disconnect. Try again.");
    // Read again, still connected: the note stays.
    await t.mod.updateRadicleConnectionBanner();
    expect(t.el('radicle-connection-label').textContent).toBe("Couldn't disconnect. Try again.");
    window.radiclePermissions.revokePermission = real;
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  // Codex's thirteenth review of #1599: after a failed ×, a read that
  // can't be made keeps the warning and the ×; only a read finding the site
  // gone, or a × that goes through, clears it.
  test("its × refused, then an unreadable read, then a read finding the site gone: the warning stays, then the banner goes", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.fireDocument('sidebar-opened');
    window.radiclePermissions.revokePermission = jest.fn(async () => false);
    window.radiclePermissions.readPermission = jest.fn(async () => ({ read: false }));
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    expect(window.radiclePermissions.readPermission).toHaveBeenCalledWith(ORIGIN);
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-label').textContent).toBe("Couldn't disconnect. Try again.");
    // Another refresh, still unreadable: the same.
    await t.mod.updateRadicleConnectionBanner();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-label').textContent).toBe("Couldn't disconnect. Try again.");
    // A read finding the site gone: the banner goes.
    window.radiclePermissions.readPermission = jest.fn(async () => ({ read: true, permission: null }));
    await t.mod.updateRadicleConnectionBanner();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  test("its × refused, then main's mirror answering none while the core read can't be made: the warning and the × stay", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.fireDocument('sidebar-opened');
    window.radiclePermissions.revokePermission = jest.fn(async () => false);
    window.radiclePermissions.getPermission = jest.fn(async () => null);
    window.radiclePermissions.readPermission = jest.fn(async () => ({ read: false }));
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    await t.mod.updateRadicleConnectionBanner();
    await t.mod.updateRadicleConnectionBanner();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-connection-label').textContent).toBe("Couldn't disconnect. Try again.");
    // The × still there: a retry that goes through clears it.
    window.radiclePermissions.revokePermission = jest.fn(async () => true);
    window.radiclePermissions.readPermission = jest.fn(async () => ({ read: true, permission: null }));
    t.el('radicle-connection-disconnect').dispatch('click');
    await flush();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });

  test.each([
    ['refused, the site read still connected', async () => false, (t) => async () => ({ read: true, permission: structuredClone(t.store[ORIGIN]) })],
    ['refused, the site unreadable', async () => false, () => async () => ({ read: false })],
    ['thrown, the site unreadable', async () => { throw new Error('core away'); }, () => async () => ({ read: false })],
  ])("Radicle Permissions' Disconnect %s: the screen stays open and says so", async (_label, revoke, read) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.openFromBanner();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(false);
    window.radiclePermissions.revokePermission = jest.fn(revoke);
    window.radiclePermissions.readPermission = jest.fn(read(t));
    t.el('radicle-perms-disconnect').dispatch('click');
    await flush();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(false);
    expect(t.el('radicle-perms-error').textContent).toMatch(/Couldn't disconnect this site/);
    expect(t.el('radicle-perms-error').classList.contains('hidden')).toBe(false);
  });

  test("Radicle Permissions' Disconnect refused, the site read gone (removed elsewhere): the screen closes", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.openFromBanner();
    window.radiclePermissions.revokePermission = jest.fn(async () => false);
    window.radiclePermissions.readPermission = jest.fn(async () => ({ read: true, permission: null }));
    t.el('radicle-perms-disconnect').dispatch('click');
    await flush();
    expect(t.el('sidebar-radicle-permissions').classList.contains('hidden')).toBe(true);
    expect(t.el('radicle-perms-error').classList.contains('hidden')).toBe(true);
  });

  test("a read that fails for another site than the banner's: that banner goes", async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const t = await load();
    await t.fireDocument('sidebar-opened');
    t.state.activeUrl = 'https://other.example';
    window.radiclePermissions.getPermission = jest.fn(async () => { throw new Error('core away'); });
    await t.mod.updateRadicleConnectionBanner();
    expect(t.el('radicle-connection-banner').classList.contains('hidden')).toBe(true);
  });
});

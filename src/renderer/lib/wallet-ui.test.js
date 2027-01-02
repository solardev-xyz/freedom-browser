/**
 * The coordinator's view switch (showView, through updateIdentityState) and
 * the sidebar's screens (#1599): leaving the identity view hands the
 * sidebar over, closing the identity's screens and ending the Send session;
 * entering it leaves a screen that took the sidebar meanwhile in charge.
 *
 * Everything wallet-ui.js imports is a stub here but the wallet state, the
 * identity gate and the signature flight, which are what the switch uses.
 */

const fs = require('fs');
const path = require('path');
const { createElement } = require('../../../test/helpers/fake-dom.js');

const ADDRESS = '0x' + '12'.repeat(20);
const REAL = new Set(['./wallet/wallet-state.js', './wallet/identity-gate.js', './wallet/signature-flight.js']);
const SCREEN_UP = '#sidebar .sidebar-subscreen:not(.hidden)';
const PROMPT_UP = '#sidebar .sidebar-modal:not(.hidden)';

// Each stubbed module: every named export is a jest.fn, the same one each time.
const stubs = {};
const stubModule = (spec) => {
  const fns = (stubs[spec] = {});
  return new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === '__esModule') return true;
        if (typeof key === 'symbol' || key === 'then') return undefined;
        return (fns[key] ||= jest.fn());
      },
    }
  );
};

async function loadWalletUi({ screenUp = false, promptUp = false, tabs = [], elements = [] } = {}) {
  jest.resetModules();
  const source = fs.readFileSync(path.join(__dirname, 'wallet-ui.js'), 'utf8');
  const specs = [...new Set([...source.matchAll(/from '(\.[^']+)'/g)].map((match) => match[1]))];
  for (const spec of specs) if (!REAL.has(spec)) jest.doMock(spec, () => stubModule(spec));
  // A sidebar screen (a site's prompt, a wallet screen), up or not.
  const screen = createElement('div', { classes: screenUp || promptUp ? [] : ['hidden'] });
  // A prompt a page waits on (a sidebar-modal screen), up or not.
  const prompt = createElement('div', { classes: promptUp ? [] : ['hidden'] });
  const tabBar = createElement('div', { classes: ['hidden'] });
  const documentListeners = {};
  const home = createElement('div', { classes: ['hidden'] });
  // The home's own elements a test reads, by id (none otherwise).
  const els = Object.fromEntries(elements.map((id) => [id, createElement('div')]));
  global.document = {
    getElementById: (id) => (id === 'sidebar-identity' ? home : els[id] ?? null),
    querySelector: (selector) => {
      if (selector === SCREEN_UP) return screen.classList.contains('hidden') ? null : screen;
      if (selector === PROMPT_UP) return prompt.classList.contains('hidden') ? null : prompt;
      if (selector === '.sidebar-tabs') return tabBar;
      return null;
    },
    querySelectorAll: (selector) => (selector === '.sidebar-tab' ? tabs : []),
    addEventListener: jest.fn((type, fn) => (documentListeners[type] = fn)),
  };
  // Mutation observers, run by hand.
  const observers = [];
  global.MutationObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.live = false;
      observers.push(this);
    }
    observe() {
      this.live = true;
    }
    disconnect() {
      this.live = false;
    }
  };
  global.window = { identity: { getStatus: jest.fn(), getVaultMeta: jest.fn().mockResolvedValue({}) } };
  const state = await import('./wallet/wallet-state.js');
  state.walletState.identityView = home;
  const flight = await import('./wallet/signature-flight.js');
  const ui = await import('./wallet-ui.js');
  // The coordinator's own start, for the tests that need its listeners.
  const init = async (status) => {
    stubs['./wallet/balance-display.js'].loadChainRegistry = jest.fn().mockResolvedValue();
    stubs['./wallet/recent-payments.js'].refreshRecentPayments = jest.fn().mockResolvedValue();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    stubs['./sidebar.js'].isFeatureEnabled = jest.fn(() => true);
    window.identity.getStatus.mockResolvedValue(status);
    ui.initWalletUi();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  const mutate = () => observers.filter((observer) => observer.live).forEach((observer) => observer.callback([]));
  return { ui, state, flight, screen, prompt, tabBar, init, documentListeners, mutate, els };
}

beforeEach(() => {
  // loadIdentityData paints elements this harness doesn't have; it logs that.
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const spec of Object.keys(stubs)) jest.dontMock(spec);
  delete global.document;
  delete global.window;
  delete global.MutationObserver;
  jest.restoreAllMocks();
});

const identityStatus = { hasVault: true, isUnlocked: true, addresses: { userWallet: ADDRESS } };
const lockedLegacyStatus = { hasVault: true, isUnlocked: false, addresses: {} };

test("entering the identity view while a site's prompt has the sidebar leaves that screen in charge: the home stays hidden", async () => {
  const { ui, state, tabBar } = await loadWalletUi({ screenUp: true });
  window.identity.getStatus.mockResolvedValue(identityStatus);
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('identity');
  expect(state.walletState.identityView.classList.contains('hidden')).toBe(true);
  expect(tabBar.classList.contains('hidden')).toBe(false);
});

test('entering the identity view with no screen up shows the home, as before', async () => {
  const { ui, state } = await loadWalletUi();
  window.identity.getStatus.mockResolvedValue(identityStatus);
  await ui.updateIdentityState();
  expect(state.walletState.identityView.classList.contains('hidden')).toBe(false);
});

test("leaving the identity view hands the sidebar over: the identity's screens close and a Send still opening ends", async () => {
  const { ui, state } = await loadWalletUi();
  state.walletState.viewMode = 'identity';
  state.walletState.identityView.classList.remove('hidden');
  const endSend = jest.fn();
  state.registerSendSessionEnder(endSend);
  window.identity.getStatus.mockResolvedValue(lockedLegacyStatus);
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('unlock');
  for (const close of ['closeSend', 'closeReceive', 'closePublishSetup', 'closeStampManager', 'closeChequebookDeposit', 'closeCreateWallet', 'closeHeldPayments']) {
    expect(Object.values(stubs).find((fns) => fns[close])?.[close]).toHaveBeenCalled();
  }
  // Through the handoff (takeSidebar), which ends the Send session.
  expect(endSend).toHaveBeenCalled();
  expect(state.walletState.identityView.classList.contains('hidden')).toBe(true);
});

test('a view switch that stays off the identity view hands nothing over', async () => {
  const { ui, state } = await loadWalletUi();
  state.walletState.viewMode = 'setup';
  const endSend = jest.fn();
  state.registerSendSessionEnder(endSend);
  window.identity.getStatus.mockResolvedValue(lockedLegacyStatus);
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('unlock');
  expect(endSend).not.toHaveBeenCalled();
  expect(stubs['./wallet/send.js']?.closeSend ?? jest.fn()).not.toHaveBeenCalled();
});

// Codex round 19 on #1599, the view switches' gaps.
test('leaving the identity view closes Radicle permissions with its siblings, and answers the prompts a page waits on (their hiders)', async () => {
  const { ui, state } = await loadWalletUi();
  state.walletState.viewMode = 'identity';
  const promptHider = jest.fn();
  state.registerScreenHider(promptHider);
  window.identity.getStatus.mockResolvedValue(lockedLegacyStatus);
  await ui.updateIdentityState();
  expect(stubs['./wallet/radicle-connection.js'].closeRadiclePerms).toHaveBeenCalled();
  expect(promptHider).toHaveBeenCalled();
});

test('a switch away from the identity view waits while a device confirmation owns the sidebar, then goes ahead once it is answered', async () => {
  const { ui, state, flight, init } = await loadWalletUi();
  await init(identityStatus);
  expect(state.walletState.viewMode).toBe('identity');
  const closeSend = (stubs['./wallet/send.js'].closeSend = jest.fn());
  const token = {};
  flight.beginSignatureFlight(token);
  window.identity.getStatus.mockResolvedValue(lockedLegacyStatus);
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('identity');
  expect(closeSend).not.toHaveBeenCalled();
  flight.endSignatureFlight(token);
  expect(state.walletState.viewMode).toBe('unlock');
  expect(closeSend).toHaveBeenCalled();
});

test("a page's request queued before the identity was ready waits while a prompt a page waits on is up, then opens once the home shows again", async () => {
  const { ui, state, prompt, init, documentListeners, mutate } = await loadWalletUi();
  await init({ hasVault: false });
  expect(state.walletState.viewMode).toBe('setup');
  expect(ui.openPublishSetupFromPage('storage')).toBe(true);
  const openStampManager = (stubs['./wallet/stamp-manager.js'].openStampManager = jest.fn());
  // A site's vault unlock comes up; then the identity becomes ready.
  prompt.classList.remove('hidden');
  window.identity.getStatus.mockResolvedValue(identityStatus);
  await documentListeners['identity-ready']();
  expect(state.walletState.viewMode).toBe('identity');
  expect(openStampManager).not.toHaveBeenCalled();
  // The prompt answered: the home shows again, and the request goes there.
  prompt.classList.add('hidden');
  state.walletState.identityView.classList.remove('hidden');
  mutate();
  expect(openStampManager).toHaveBeenCalledTimes(1);
});

// #1599: an ethereum: link while a prompt a page waits on has the sidebar.
test("an ethereum: link while a prompt a page waits on has the sidebar opens no Send under it: busy, the sidebar shown, no tab switched", async () => {
  const { ui, state, prompt, init } = await loadWalletUi();
  await init(identityStatus);
  const openLinkSend = (stubs['./wallet/send.js'].openLinkSend = jest.fn());
  const closeSend = (stubs['./wallet/send.js'].closeSend = jest.fn());
  const openPanel = (stubs['./sidebar.js'].open = jest.fn());
  prompt.classList.remove('hidden');
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_BUSY);
  expect(openLinkSend).not.toHaveBeenCalled();
  expect(closeSend).not.toHaveBeenCalled();
  expect(openPanel).toHaveBeenCalled();
  // The prompt answered: the next link opens Send.
  prompt.classList.add('hidden');
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_OK);
  expect(openLinkSend).toHaveBeenCalledWith({ recipient: ADDRESS, chainId: 100, amount: '1' });
  expect(state.walletState.viewMode).toBe('identity');
});

// Codex's second review of #1599, B: a dismissal (a tab picked, the sidebar
// closed) moves the sidebar's turn on even with no screen up, so an opener
// still reading (a permission screen, a list) shows nothing over the tab
// or reopens no closed sidebar.
test.each([
  ['the sidebar is closed', ({ documentListeners }) => documentListeners['sidebar-closed']()],
  ['a tab is picked', ({ tab }) => tab.dispatch('click')],
])('an opener still reading when %s, with no other screen up, is overtaken', async (_label, dismiss) => {
  const tab = createElement('button', { dataset: { tab: 'nodes' } });
  const ctx = await loadWalletUi({ tabs: [tab] });
  await ctx.init(identityStatus);
  ctx.state.walletState.viewMode = 'identity';
  const turn = ctx.state.currentSidebarTurn();
  dismiss({ ...ctx, tab });
  expect(ctx.state.currentSidebarTurn()).not.toBe(turn);
});

test("an ethereum: link while a site's card has claimed the sidebar and is still reading is refused as busy, and goes through once it is released", async () => {
  const { ui, state, init } = await loadWalletUi();
  await init(identityStatus);
  const openLinkSend = (stubs['./wallet/send.js'].openLinkSend = jest.fn());
  const release = state.holdPromptClaim();
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_BUSY);
  release();
  release(); // once only
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_OK);
  expect(openLinkSend).toHaveBeenCalledTimes(1);
});

// Codex's second review of #1599, view changes.
test("a page's request queued before the identity was ready waits while the user's own screen (a Send) is up, then opens once the home shows", async () => {
  const { ui, state, screen, init, documentListeners, mutate } = await loadWalletUi();
  await init({ hasVault: false });
  expect(ui.openPublishSetupFromPage('storage')).toBe(true);
  const openStampManager = (stubs['./wallet/stamp-manager.js'].openStampManager = jest.fn());
  // A Send the user opened is up; then the identity becomes ready.
  screen.classList.remove('hidden');
  window.identity.getStatus.mockResolvedValue(identityStatus);
  await documentListeners['identity-ready']();
  expect(state.walletState.viewMode).toBe('identity');
  expect(openStampManager).not.toHaveBeenCalled();
  screen.classList.add('hidden');
  state.walletState.identityView.classList.remove('hidden');
  mutate();
  expect(openStampManager).toHaveBeenCalledTimes(1);
});

test('of two identity status reads, the older one answering last changes nothing: a locked answer from before an unlock leaves the identity view', async () => {
  const { ui, state } = await loadWalletUi();
  let older;
  window.identity.getStatus
    .mockImplementationOnce(() => new Promise((resolve) => (older = resolve)))
    .mockResolvedValueOnce(identityStatus);
  const first = ui.updateIdentityState();
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('identity');
  older(lockedLegacyStatus);
  await first;
  expect(state.walletState.viewMode).toBe('identity');
});

// Codex's third review of #1599, 4: a page's card claim released with the
// home already showing still lets a queued destination go, and a link too.
test("a page's request queued behind a card's claim goes once the claim is released, the home already showing", async () => {
  const { ui, state, init } = await loadWalletUi();
  await init(identityStatus);
  const openStampManager = (stubs['./wallet/stamp-manager.js'].openStampManager = jest.fn());
  stubs['./sidebar.js'].isFeatureEnabled = jest.fn(() => true);
  state.walletState.identityView.classList.remove('hidden');
  const release = state.holdPromptClaim();
  expect(ui.openPublishSetupFromPage('storage')).toBe(true);
  expect(openStampManager).not.toHaveBeenCalled();
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_BUSY);
  // The card is displaced (a tab picked): its claim goes, the home stays;
  // the request goes once that handoff is over.
  release();
  await Promise.resolve();
  expect(openStampManager).toHaveBeenCalledTimes(1);
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_OK);
});

test('closing the sidebar in the setup view moves the turn on too: an opener reading there (Radicle Manage) reopens nothing', async () => {
  const { state, init, documentListeners } = await loadWalletUi();
  await init({ hasVault: false });
  expect(state.walletState.viewMode).toBe('setup');
  const turn = state.currentSidebarTurn();
  documentListeners['sidebar-closed']();
  expect(state.currentSidebarTurn()).not.toBe(turn);
});

test("a site's automatic route to Setup waits while a page's card has claimed the sidebar and is still reading", async () => {
  const { ui, state, init } = await loadWalletUi();
  await init(identityStatus);
  const openPublishSetup = (stubs['./wallet/publish-setup.js'].openPublishSetup = jest.fn(() => true));
  const release = state.holdPromptClaim();
  expect(ui.routeToPublishSetup('https://site.example')).toBe(false);
  expect(openPublishSetup).not.toHaveBeenCalled();
  release();
});

test("a page's request queued before the identity was ready, then the user picks a tab: it no longer moves them", async () => {
  const tab = createElement('button', { dataset: { tab: 'wallet' } });
  const { ui, state, init, documentListeners, mutate } = await loadWalletUi({ tabs: [tab] });
  await init({ hasVault: false });
  expect(ui.openPublishSetupFromPage('storage')).toBe(true);
  const openStampManager = (stubs['./wallet/stamp-manager.js'].openStampManager = jest.fn());
  window.identity.getStatus.mockResolvedValue(identityStatus);
  state.walletState.viewMode = 'identity';
  tab.dispatch('click');
  await documentListeners['identity-ready']();
  state.walletState.identityView.classList.remove('hidden');
  mutate();
  expect(openStampManager).not.toHaveBeenCalled();
});

// Codex's fourth review of #1599, §4: a card's claim counts only on the
// turn it was taken in, and waiters hear it once a handoff is over.
test("the sidebar closed while a card still reads: its claim no longer makes a link busy, or keeps a site's route to Setup out", async () => {
  const { ui, state, init, documentListeners } = await loadWalletUi();
  await init(identityStatus);
  stubs['./wallet/send.js'].openLinkSend = jest.fn();
  stubs['./wallet/publish-setup.js'].openPublishSetup = jest.fn(() => true);
  state.holdPromptClaim(); // never released: the card's read hangs
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_BUSY);
  documentListeners['sidebar-closed']();
  expect(ui.openSendFlow({ recipient: ADDRESS, chainId: 100, amount: '1' })).toBe(ui.SEND_FLOW_OK);
});

test.each([
  ['storage', 'stamp-manager.js', 'openStampManager'],
  ['setup', 'publish-setup.js', 'openPublishSetup'],
])("a page's %s request queued behind card A: B replacing A doesn't take it; it opens once, after B ends", async (target, module, opener) => {
  const { ui, state, init } = await loadWalletUi();
  await init(identityStatus);
  const open = (stubs[`./wallet/${module}`][opener] = jest.fn(() => true));
  const releaseA = state.holdPromptClaim();
  expect(ui.openPublishSetupFromPage(target)).toBe(true);
  expect(open).not.toHaveBeenCalled();
  // B's handoff, in one turn: A's hider gives the home back and releases
  // A's claim, then B takes the sidebar and claims it.
  state.walletState.identityView.classList.remove('hidden');
  releaseA();
  state.takeSidebar();
  const releaseB = state.holdPromptClaim();
  await Promise.resolve();
  await Promise.resolve();
  expect(open).not.toHaveBeenCalled();
  // B answered: the home is back, and its claim goes.
  state.walletState.identityView.classList.remove('hidden');
  releaseB();
  await Promise.resolve();
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
});

test("leaving the identity view while its data is read: that read writes nothing", async () => {
  const { ui, state } = await loadWalletUi();
  const loadDerivedWallets = (stubs['./wallet/wallet-selector.js'].loadDerivedWallets = jest.fn(async () => {}));
  let data;
  window.identity.getStatus
    .mockResolvedValueOnce(identityStatus) // the view's status read
    .mockImplementationOnce(() => new Promise((resolve) => (data = resolve))) // the identity data read
    .mockResolvedValue(lockedLegacyStatus);
  const first = ui.updateIdentityState();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  expect(state.walletState.viewMode).toBe('identity');
  await ui.updateIdentityState();
  expect(state.walletState.viewMode).toBe('unlock');
  data(identityStatus);
  await first;
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  expect(loadDerivedWallets).not.toHaveBeenCalled();
});

// Codex's fifth review of #1599, §4: an obsolete hold ending with the home
// showing under a page's prompt, and a destination queued: the notice ends,
// the destination stays queued, and it opens once, after the prompt.
test("a hold ending with the home showing under a page's prompt: the queued destination waits, without spinning, and opens once after the prompt", async () => {
  const { ui, state, prompt, init, mutate } = await loadWalletUi();
  await init(identityStatus);
  const openStampManager = (stubs['./wallet/stamp-manager.js'].openStampManager = jest.fn(() => true));
  state.walletState.identityView.classList.remove('hidden');
  prompt.classList.remove('hidden');
  expect(ui.openPublishSetupFromPage('storage')).toBe(true);
  // One hold whose turn has gone, one still counting: both end.
  const stale = state.holdSidebar();
  state.startNavigation();
  const live = state.holdSidebar();
  stale();
  live();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  expect(openStampManager).not.toHaveBeenCalled();
  // The prompt answered: the home shows, and the destination goes, once.
  prompt.classList.add('hidden');
  state.walletState.identityView.classList.remove('hidden');
  mutate();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  expect(openStampManager).toHaveBeenCalledTimes(1);
  mutate();
  expect(openStampManager).toHaveBeenCalledTimes(1);
});

// Codex's fifth and sixth reviews of #1599, identity: a security status read,
// and the Radicle DID, are written only by the latest of the reads that
// write them.
describe("the identity view's status writes", () => {
  const flushAll = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  };
  const withDid = (did) => ({ ...identityStatus, radicle: { did } });

  async function identityView() {
    const ctx = await loadWalletUi({ elements: ['sidebar-radicle-id', 'sidebar-touchid-value', 'sidebar-ipfs-id', 'sidebar-swarm-id'] });
    stubs['./wallet/wallet-selector.js'].loadDerivedWallets = jest.fn(async () => {});
    stubs['./wallet/radicle-identity.js'].describeRadicleIdentity = jest.fn((status) => ({
      did: status?.radicle?.did ?? null,
      text: status?.radicle?.did ?? '--',
      title: '',
    }));
    let radicleStatus = null;
    window.radicle = { onStatusUpdate: jest.fn((fn) => (radicleStatus = fn)) };
    window.quickUnlock = { canUseTouchId: jest.fn(async () => true), isEnabled: jest.fn(async () => true) };
    await ctx.init(withDid('did:key:first'));
    await flushAll();
    return { ...ctx, radicleStatus: () => radicleStatus() };
  }

  test("an older load's Touch ID read failing after a newer load wrote it: the newer answer stays", async () => {
    const ctx = await identityView();
    let failOlder;
    window.quickUnlock.canUseTouchId = jest
      .fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => (failOlder = reject)))
      .mockResolvedValue(true);
    const older = ctx.ui.updateIdentityState();
    await flushAll();
    await ctx.ui.updateIdentityState();
    await flushAll();
    expect(ctx.els['sidebar-touchid-value'].textContent).toBe('Enabled');
    failOlder(new Error('quick unlock gone'));
    await older;
    await flushAll();
    expect(ctx.els['sidebar-touchid-value'].textContent).toBe('Enabled');
  });

  test("a Radicle refresh from before the view was left answering after its next load: the next load's DID stays", async () => {
    const ctx = await identityView();
    let oldStatus;
    window.identity.getStatus.mockImplementationOnce(() => new Promise((resolve) => (oldStatus = resolve)));
    void ctx.radicleStatus();
    // Left (the vault locked), then back, the view's load finished.
    window.identity.getStatus.mockResolvedValue(lockedLegacyStatus);
    await ctx.ui.updateIdentityState();
    expect(ctx.state.walletState.viewMode).toBe('unlock');
    window.identity.getStatus.mockResolvedValue(withDid('did:key:next'));
    await ctx.ui.updateIdentityState();
    await flushAll();
    expect(ctx.els['sidebar-radicle-id'].textContent).toBe('did:key:next');
    oldStatus(withDid('did:key:old'));
    await flushAll();
    expect(ctx.els['sidebar-radicle-id'].textContent).toBe('did:key:next');
    expect(ctx.state.walletState.identityData.radicle.did).toBe('did:key:next');
  });

  test("a full load waiting on the account list, a Radicle refresh answering meanwhile: the load doesn't paint its older DID over it", async () => {
    const ctx = await identityView();
    let listed;
    stubs['./wallet/wallet-selector.js'].loadDerivedWallets = jest.fn(() => new Promise((resolve) => (listed = resolve)));
    window.identity.getStatus.mockResolvedValue(withDid('did:key:older'));
    const loading = ctx.ui.updateIdentityState();
    await flushAll();
    window.identity.getStatus.mockResolvedValue(withDid('did:key:newer'));
    await ctx.radicleStatus();
    await flushAll();
    expect(ctx.els['sidebar-radicle-id'].textContent).toBe('did:key:newer');
    listed();
    await loading;
    await flushAll();
    expect(ctx.els['sidebar-radicle-id'].textContent).toBe('did:key:newer');
  });
});

// freedom-core #784: the identity core's built-in list can come after the
// wallet loaded (its start retried); main then says the network config
// changed, and the wallet reads its chains, tokens and balances again.
test('a network config change in main reads the registry and the balances again', async () => {
  const { init } = await loadWalletUi();
  const windowListeners = {};
  window.addEventListener = jest.fn((type, fn) => (windowListeners[type] = fn));
  await init(identityStatus);
  const display = stubs['./wallet/balance-display.js'];
  display.loadChainRegistry.mockClear();
  windowListeners['settings:updated']({ detail: { theme: 'dark' } });
  await Promise.resolve();
  expect(display.loadChainRegistry).not.toHaveBeenCalled();
  windowListeners['settings:updated']({ detail: { networkConfigUpdated: true } });
  for (let i = 0; i < 3; i += 1) await Promise.resolve();
  expect(display.loadChainRegistry).toHaveBeenCalledTimes(1);
  expect(display.refreshBalances).toHaveBeenLastCalledWith(true);
});

// Codex on freedom-browser #1663 (A2, A5): a new token snapshot in main drops
// the balances shown at once, and reads the registry and balances again.
test('a new token snapshot forgets the balances shown, then reads everything again', async () => {
  const { init } = await loadWalletUi();
  const windowListeners = {};
  window.addEventListener = jest.fn((type, fn) => (windowListeners[type] = fn));
  await init(identityStatus);
  const display = stubs['./wallet/balance-display.js'];
  display.loadChainRegistry.mockClear();
  windowListeners['tokens:changed']({ detail: { version: 7 } });
  expect(display.forgetBalances).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 3; i += 1) await Promise.resolve();
  expect(display.loadChainRegistry).toHaveBeenCalledTimes(1);
  expect(display.refreshBalances).toHaveBeenLastCalledWith(true);
});

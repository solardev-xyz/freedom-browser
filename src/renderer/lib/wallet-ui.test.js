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

async function loadWalletUi({ screenUp = false } = {}) {
  jest.resetModules();
  const source = fs.readFileSync(path.join(__dirname, 'wallet-ui.js'), 'utf8');
  const specs = [...new Set([...source.matchAll(/from '(\.[^']+)'/g)].map((match) => match[1]))];
  for (const spec of specs) if (!REAL.has(spec)) jest.doMock(spec, () => stubModule(spec));
  // A sidebar screen (a site's prompt, a wallet screen), up or not.
  const screen = createElement('div', { classes: screenUp ? [] : ['hidden'] });
  const tabBar = createElement('div', { classes: ['hidden'] });
  global.document = {
    getElementById: () => null,
    querySelector: (selector) => {
      if (selector === SCREEN_UP) return screen.classList.contains('hidden') ? null : screen;
      if (selector === '.sidebar-tabs') return tabBar;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: jest.fn(),
  };
  global.window = { identity: { getStatus: jest.fn(), getVaultMeta: jest.fn().mockResolvedValue({}) } };
  const state = await import('./wallet/wallet-state.js');
  state.walletState.identityView = createElement('div', { classes: ['hidden'] });
  const ui = await import('./wallet-ui.js');
  return { ui, state, screen, tabBar };
}

beforeEach(() => {
  // loadIdentityData paints elements this harness doesn't have; it logs that.
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const spec of Object.keys(stubs)) jest.dontMock(spec);
  delete global.document;
  delete global.window;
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

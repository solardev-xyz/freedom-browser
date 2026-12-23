/**
 * One sidebar handoff (Codex round 18 on #1571): every screen that takes the
 * sidebar goes through wallet-state.js takeSidebar(), which ends the Send
 * session, so an older Send's opening, preparation, MAX or unlock writes
 * nothing and opens nothing over it. A screen that hid the wallet home
 * itself would bypass that, as Create Wallet, Connect Ledger and Phone,
 * Create Safe, Held Payments, the Safe pending list, Setup, Manage Storage
 * and Deposit did. The active account is likewise set in one place
 * (wallet-selector.js setActiveAccount), where a real change ends the
 * session too.
 */

const fs = require('fs');
const path = require('path');

const walletModules = () =>
  fs
    .readdirSync(__dirname)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))
    .map((name) => ({ name, source: fs.readFileSync(path.join(__dirname, name), 'utf8') }));

test('no wallet screen hides the wallet home itself: each takes the sidebar through takeSidebar()', () => {
  const offenders = walletModules()
    .filter(({ name }) => name !== 'wallet-state.js')
    .filter(({ source }) => /identityView\??\.classList\.add\(\s*['"]hidden['"]\s*\)/.test(source))
    .map(({ name }) => name);
  expect(offenders).toEqual([]);
});

test('the screens named in round 18 call it', () => {
  const callers = new Set(walletModules().filter(({ source }) => /\btakeSidebar\(\)/.test(source)).map(({ name }) => name));
  for (const name of [
    'create-wallet.js',
    'connect-ledger.js',
    'connect-phone.js',
    'create-safe.js',
    'held-payments.js',
    'safe-pending-list.js',
    'publish-setup.js',
    'stamp-manager.js',
    'chequebook-deposit.js',
    'receive.js',
    'wallet-settings.js',
    'send.js',
  ]) {
    expect(callers).toContain(name);
  }
});

test('no module but the selector assigns the active account: activation, a reload and a switch all go through setActiveAccount', () => {
  const offenders = walletModules()
    .filter(({ name }) => name !== 'wallet-selector.js' && name !== 'wallet-state.js')
    .filter(({ source }) => /activeWalletIndex\s*=(?!=)/.test(source))
    .map(({ name }) => name);
  expect(offenders).toEqual([]);
});

test('takeSidebar ends the Send session, hides the home and moves the sidebar turn on', async () => {
  jest.resetModules();
  const state = await import('./wallet-state.js');
  const ender = jest.fn();
  state.registerSendSessionEnder(ender);
  const add = jest.fn();
  state.walletState.identityView = { classList: { add } };
  const turn = state.currentSidebarTurn();
  state.takeSidebar();
  expect(ender).toHaveBeenCalledWith({ account: false });
  expect(add).toHaveBeenCalledWith('hidden');
  expect(state.currentSidebarTurn()).toBe(turn + 1);
});

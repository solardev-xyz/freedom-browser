/**
 * One sidebar handoff (Codex rounds 18 and 19 on #1571 and #1599): every
 * screen that takes the sidebar goes through wallet-state.js takeSidebar(),
 * which ends the Send session (a Send screen still up goes with its opener's
 * callback) and hides the wallet home, and is refused while a signature is
 * in flight. A screen that hid the home itself would bypass all of that, as
 * Create Wallet, Connect Ledger and Phone, Create Safe, Held Payments, the
 * Safe pending list, Setup, Manage Storage and Deposit once did. The active
 * account is likewise set in one place (wallet-selector.js
 * setActiveAccount), where a real change ends the session too.
 *
 * The scans read every renderer module, not just this folder, and look for
 * the ways a home hide can hide: an alias of the element, a toggle, the
 * `hidden` property or attribute, a lookup by its id.
 */

const fs = require('fs');
const path = require('path');

const RENDERER = path.join(__dirname, '..', '..');

function rendererModules(dir = RENDERER) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'vendor' || entry.name === 'node_modules' ? [] : rendererModules(full);
    if (!entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) return [];
    return [{ name: path.relative(RENDERER, full).split(path.sep).join('/'), source: fs.readFileSync(full, 'utf8') }];
  });
}

const modules = rendererModules();
const source = (name) => modules.find((module) => module.name === name).source;

// The writes that may hide the home, each with why it isn't a takeover.
const ALLOWED_HOME_WRITES = new Map([
  // The handoff itself.
  ['lib/wallet/wallet-state.js', ["walletState.identityView?.classList.add('hidden');"]],
  // The coordinator's view mode: setup, unlock and private views have no
  // home, and entering the identity view leaves a screen that is up alone.
  // A screen that took the sidebar and is still loading keeps it too.
  ['lib/wallet-ui.js', ["walletState.identityView?.classList.toggle('hidden', view !== 'identity' || sidebarScreenUp() || sidebarClaimPending());"]],
  // A close: back to the view the sidebar shows (no home in the setup view).
  ['lib/wallet/radicle-connection.js', ["walletState.identityView?.classList.toggle('hidden', walletState.viewMode !== 'identity');"]],
]);

test('no renderer module hides the wallet home but the handoff (and two view-mode toggles, allowed by line)', () => {
  const offenders = [];
  for (const { name, source: text } of modules) {
    const allowed = ALLOWED_HOME_WRITES.get(name) || [];
    text.split('\n').forEach((line, i) => {
      const hides =
        /identityView\??\.classList\.(add|toggle)\(\s*['"]hidden['"]/.test(line) ||
        /identityView\??\.(hidden\s*=|setAttribute\(\s*['"]hidden['"])/.test(line);
      if (hides && !allowed.includes(line.trim())) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
});

test('nothing holds the home element under another name, or looks it up by id, but the places that only read it', () => {
  const ALLOWED = new Map([
    ['lib/wallet-ui.js', ["walletState.identityView = document.getElementById('sidebar-identity');", 'const home = walletState.identityView;']],
    ['lib/sidebar.js', ["watchHomeView(document.getElementById('sidebar-identity'));"]],
  ]);
  const offenders = [];
  for (const { name, source: text } of modules) {
    const allowed = ALLOWED.get(name) || [];
    text.split('\n').forEach((line, i) => {
      const aliases = /=\s*walletState\.identityView\b/.test(line) || /['"]#?sidebar-identity['"]/.test(line);
      if (aliases && !line.trim().startsWith('*') && !allowed.includes(line.trim())) offenders.push(`${name}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
});

test('every handoff is checked: a refused one (a signature in flight) shows nothing, except right after hideAllSubscreens(), which already refused', () => {
  const bare = [];
  for (const { name, source: text } of modules) {
    text.split('\n').forEach((line, i) => {
      if (/^\s*takeSidebar\(\);/.test(line)) {
        const before = text.split('\n').slice(Math.max(0, i - 12), i).join('\n');
        if (!/hideAllSubscreens\(\);/.test(before)) bare.push(`${name}:${i + 1}`);
      }
    });
  }
  expect(bare).toEqual([]);
});

// The body of function `fn` in `text`, up to its closing brace at column 0.
function functionBody(text, fn) {
  const start = text.search(new RegExp(`(async\\s+)?function\\s+${fn}\\s*\\(`));
  if (start < 0) return null;
  const end = text.indexOf('\n}\n', start);
  return text.slice(start, end < 0 ? undefined : end);
}

test.each([
  ['lib/wallet/create-wallet.js', 'openCreateWallet'],
  ['lib/wallet/connect-ledger.js', 'openConnectLedger'],
  ['lib/wallet/connect-phone.js', 'openConnectPhone'],
  ['lib/wallet/create-safe.js', 'openCreateSafe'],
  ['lib/wallet/held-payments.js', 'openHeldPayments'],
  ['lib/wallet/safe-pending-list.js', 'openSafePendingList'],
  ['lib/wallet/publish-setup.js', 'openPublishSetup'],
  ['lib/wallet/stamp-manager.js', 'openStampManager'],
  ['lib/wallet/chequebook-deposit.js', 'openChequebookDeposit'],
  ['lib/wallet/receive.js', 'openReceive'],
  ['lib/wallet/wallet-settings.js', 'openWalletSettings'],
  ['lib/wallet/send.js', 'openSend'],
  ['lib/wallet/export-mnemonic.js', 'openExportMnemonic'],
  ['lib/wallet/account-list.js', 'openSubscreen'],
  ['lib/wallet/publisher-identities.js', 'openPublisherIdentities'],
  ['lib/wallet/publisher-identities.js', 'openOriginIdentityDetail'],
  ['lib/wallet/publisher-identities.js', 'createAppScopedIdentityForDetail'],
  ['lib/wallet/publisher-identity-create.js', 'showPublisherIdentityCreate'],
  ['lib/wallet/permission-manage.js', 'showDappPermissions'],
  ['lib/wallet/permission-manage.js', 'showSwarmPermissions'],
  ['lib/wallet/permission-manage.js', 'showX402Permissions'],
  ['lib/wallet/permission-manage.js', 'createSwarmAppScopedIdentity'],
  // showApproval takes its turn and hands the read to lookUpAndShow, which
  // takes the sidebar once it has read (#1599).
  ['lib/wallet/dapp-x402.js', 'lookUpAndShow'],
  ['lib/wallet/siwe-signin.js', 'show'],
  ['lib/wallet/vault-unlock.js', 'showVaultUnlock'],
  ['lib/wallet/safe-signing.js', 'openPanelBoard'],
  ['lib/wallet/radicle-connection.js', 'showRadiclePermissions'],
])('%s %s takes the sidebar through takeSidebar()', (name, fn) => {
  const body = functionBody(source(name), fn);
  expect(body).not.toBeNull();
  expect(body).toMatch(/\btakeSidebar\(\)/);
});

// #1599: an opener that reads before it shows takes its turn when it starts
// (startNavigation), so a newer request or a dismissal overtakes it.
test.each([
  ['lib/wallet/held-payments.js', 'openHeldPayments'],
  ['lib/wallet/safe-pending-list.js', 'openSafePendingList'],
  ['lib/wallet/send.js', 'openSend'],
  ['lib/wallet/account-list.js', 'chooseAccountListFile'],
  ['lib/wallet/publisher-identities.js', 'openPublisherIdentities'],
  ['lib/wallet/publisher-identities.js', 'openOriginIdentityDetail'],
  ['lib/wallet/permission-manage.js', 'showDappPermissions'],
  ['lib/wallet/permission-manage.js', 'showSwarmPermissions'],
  ['lib/wallet/dapp-x402.js', 'showApproval'],
  ['lib/wallet/radicle-connection.js', 'showRadiclePermissions'],
])('%s %s takes its turn before its first read', (name, fn) => {
  const body = functionBody(source(name), fn);
  expect(body).not.toBeNull();
  // Code lines only; a wait whose own line takes the turn counts as after it.
  const lines = body.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
  const start = lines.findIndex((line) => /\bstartNavigation\(\)/.test(line));
  const firstWait = lines.findIndex((line) => /\bawait\b/.test(line) && !/\bstartNavigation\(\)/.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(firstWait === -1 || start < firstWait).toBe(true);
});

test('the active account (index and address) is written in setActiveAccount alone', () => {
  const writes = [];
  for (const { name, source: text } of modules) {
    text.split('\n').forEach((line, i) => {
      if (/\b(activeWalletIndex|fullAddresses\.wallet)\s*=(?!=)/.test(line)) writes.push({ name, line: line.trim(), at: i });
    });
  }
  const selector = source('lib/wallet/wallet-selector.js');
  const body = functionBody(selector, 'setActiveAccount');
  expect(writes.length).toBeGreaterThan(0);
  for (const write of writes) {
    expect(write.name).toBe('lib/wallet/wallet-selector.js');
    expect(body).toContain(write.line);
  }
  expect(selector.split(/\b(?:activeWalletIndex|fullAddresses\.wallet)\s*=(?!=)/).length - 1).toBe(writes.length);
});

test('takeSidebar ends the Send session as a takeover, hides the home and moves the sidebar turn on; refused in flight', async () => {
  jest.resetModules();
  const state = await import('./wallet-state.js');
  const flight = await import('./signature-flight.js');
  const ender = jest.fn();
  state.registerSendSessionEnder(ender);
  const add = jest.fn();
  state.walletState.identityView = { classList: { add } };
  const turn = state.currentSidebarTurn();
  expect(state.takeSidebar()).toBe(true);
  // A takeover: Send's own screen goes too, its opener told it was handed off.
  expect(ender).toHaveBeenCalledWith({ account: false, takeover: true });
  expect(add).toHaveBeenCalledWith('hidden');
  expect(state.currentSidebarTurn()).toBe(turn + 1);

  const token = {};
  flight.beginSignatureFlight(token);
  ender.mockClear();
  add.mockClear();
  expect(state.takeSidebar()).toBe(false);
  expect(ender).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
  expect(state.currentSidebarTurn()).toBe(turn + 1);
  flight.endSignatureFlight(token);
});

// Codex's fourth review of #1599, §4: the home comes back only when nothing
// has the sidebar: no screen up, and no screen that took it and is still
// loading on this turn.
test('showHomeIfUnowned: not over a screen still loading on this turn; yes once its turn has gone', async () => {
  jest.resetModules();
  const state = await import('./wallet-state.js');
  const home = { classList: { hidden: true, remove() { this.hidden = false; }, add() { this.hidden = true; }, contains() { return this.hidden; } } };
  state.walletState.identityView = home;
  state.walletState.viewMode = 'identity';
  global.document = { querySelector: () => null };
  try {
    state.takeSidebar();
    const release = state.holdSidebar();
    expect(state.showHomeIfUnowned()).toBe(false);
    expect(home.classList.hidden).toBe(true);
    // An account change moves the turn: the loading screen's hold no
    // longer counts, and the home comes back.
    state.noteAccountChange();
    expect(state.showHomeIfUnowned()).toBe(true);
    expect(home.classList.hidden).toBe(false);
    release();
  } finally {
    delete global.document;
  }
});

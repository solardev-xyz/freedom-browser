/**
 * Tests for the Connect Ledger screen (freedom-core design 0016, LDG-3's
 * PRs 8 and 14: the core drives the Ledger): `window.ledger` reaches main's
 * own IPC handlers (wallet/ledger/ipc.js, identity-manager.js, through
 * core-accounts.js and vault-backend.js's `ledgerCall`), with a scripted
 * core that plays `ledger.accounts` and `ledger.add`
 * (test/helpers/fake-ledger-accounts-core.js), main's relay, and a seeded
 * device behind it; the core and main share one vault-meta.json. A few
 * cases of the screen alone use a scripted bridge.
 *
 * The detect step: the spinner beside the status text is the screen's only
 * claim that detection is still running. When a detection attempt fails
 * the line reports the device error, so the spinner has to stop —
 * otherwise the screen reads as failed and still working at the same time
 * (#241). The accounts step: the wallet's Ledger accounts the device
 * doesn't hold (#1065), and adding the chosen account, during which the
 * screen asks for no discovery (the core answers it LEDGER_BUSY while
 * `ledger.add` waits for the user on the device).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');
const { loadMainModule } = require('../../../../test/helpers/main-process-test-utils.js');
const { settle, until } = require('../../../../test/helpers/fake-ledger-core.js');
const {
  HARDWARE_INDEX_BASE,
  addressAnswer,
  deviceAccount,
  startAccountsCore,
} = require('../../../../test/helpers/fake-ledger-accounts-core.js');

const originalWindow = global.window;
const originalDocument = global.document;
const originalIdentityData = process.env.FREEDOM_IDENTITY_DATA;

const restoreIdentityData = () => {
  if (originalIdentityData === undefined) delete process.env.FREEDOM_IDENTITY_DATA;
  else process.env.FREEDOM_IDENTITY_DATA = originalIdentityData;
};

const LOCKED = 'Ledger is locked. Unlock it with your PIN.';
const BUSY = 'Ledger is busy with another request. Finish or dismiss it on the device.';
const MAIN = {
  index: 0,
  name: 'Main Wallet',
  address: '0x0000000000000000000000000000000000000001',
};
const live = (i) => `44'/60'/${i}'/0/0`;
const silent = { info() {}, warn() {}, error() {}, debug() {} };

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

/**
 * The core's world: a scripted core and a seeded device behind main's
 * relay, sharing `identityDir`'s vault-meta.json with main.
 */
async function startCoreWorld() {
  const identityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-ledger-core-'));
  const writeMeta = (wallets = []) =>
    fs.writeFileSync(
      path.join(identityDir, 'vault-meta.json'),
      JSON.stringify({ activeWalletIndex: 0, derivedWallets: [MAIN, ...wallets] }, null, 2)
    );
  writeMeta();
  const world = await startAccountsCore({ identityDir, log: silent });
  return {
    ...world,
    identityDir,
    writeMeta,
    readMeta: () => JSON.parse(fs.readFileSync(path.join(identityDir, 'vault-meta.json'), 'utf8')),
    async dispose() {
      await world.stop();
      fs.rmSync(identityDir, { recursive: true, force: true });
    },
  };
}

/**
 * Main's handlers, loaded into this test's module
 * registry with the world's client and relay as core-process.js's, and the
 * bridge the chrome's preload gives the screen over them.
 */
function mainBridge(world) {
  const silentLogger = () => ({ ...silent, log() {} });
  process.env.FREEDOM_IDENTITY_DATA = world.identityDir;
  const main = loadMainModule(require.resolve('../../../main/identity-manager'), {
    userDataDir: world.identityDir,
    extraMocks: {
      [require.resolve('../../../main/logger')]: silentLogger,
      [require.resolve('../../../main/core/core-process')]: () => ({
        getCoreClient: () => world.client,
        getLedgerRelay: () => world.relay,
      }),
    },
  });
  main.mod.registerIdentityIpc();
  require('../../../main/wallet/ledger/ipc').registerLedgerIpc();
  const { ipcMain } = main;
  // preload.js's `ledger` bridge, counting the requests still unanswered.
  let inFlight = 0;
  const counted = (promise) => {
    inFlight += 1;
    return promise.finally(() => {
      inFlight -= 1;
    });
  };
  return {
    getAccounts: jest.fn((options) => counted(ipcMain.invoke('ledger:get-accounts', options))),
    addAccount: jest.fn((name, scheme, index) =>
      counted(ipcMain.invoke('wallet:add-ledger-wallet', name, scheme, index))
    ),
    inFlight: () => inFlight,
  };
}

const loadScreen = async ({ world = null } = {}) => {
  jest.resetModules();

  const screen = createElement('div', { classes: ['hidden'] });
  const statusEl = createElement('div', { classes: ['connect-ledger-status'] });
  const statusSpinner = createElement('span', { classes: ['connect-ledger-status-spinner'] });
  const statusText = createElement('span', { textContent: 'Looking for your Ledger…' });
  const detectView = createElement('div', { classes: ['hidden'] });
  const accountsView = createElement('div', { classes: ['hidden'] });
  const schemeSelect = createElement('select', { value: 'live' });
  const loadMoreBtn = createElement('button');
  const nameInput = createElement('input');
  const submitBtn = createElement('button');
  const successView = createElement('div', { classes: ['hidden'] });
  const resultName = createElement('div');
  const resultAddress = createElement('div');
  const confirmEl = createElement('div', { classes: ['connect-ledger-status', 'hidden'] });
  const confirmText = createElement('span');

  const elementsById = {
    'sidebar-connect-ledger': screen,
    'connect-ledger-back': createElement('button'),
    'connect-ledger-detect': detectView,
    'connect-ledger-status': statusEl,
    'connect-ledger-status-spinner': statusSpinner,
    'connect-ledger-status-text': statusText,
    'connect-ledger-accounts-step': accountsView,
    'connect-ledger-scheme': schemeSelect,
    'connect-ledger-account-list': createElement('div'),
    'connect-ledger-load-more': loadMoreBtn,
    'connect-ledger-name-input': nameInput,
    'connect-ledger-submit': submitBtn,
    'connect-ledger-error': createElement('div', { classes: ['hidden'] }),
    'connect-ledger-success': successView,
    'connect-ledger-result-name': resultName,
    'connect-ledger-result-address': resultAddress,
    'connect-ledger-done': createElement('button'),
    'connect-ledger-confirm': confirmEl,
    'connect-ledger-confirm-text': confirmText,
  };

  const bridge = world
    ? mainBridge(world)
    : {
        getAccounts: jest.fn(async () => ({ success: true, accounts: [] })),
        addAccount: jest.fn(),
      };
  global.window = { ledger: bridge };
  global.document = createDocument({ elementsById });

  jest.doMock('./wallet-state.js', () => {
    const walletState = { identityView: createElement('div'), derivedWallets: [], fullAddresses: {} };
    return {
      walletState,
      registerScreenHider: jest.fn(),
      takeSidebar: jest.fn(() => { walletState.identityView.classList.add('hidden'); return true; }),
    };
  });
  jest.doMock('./signature-flight.js', () => ({
    refuseSubscreenWhileInFlight: jest.fn(() => false),
  }));
  jest.doMock('./wallet-selector.js', () => ({
    loadDerivedWallets: jest.fn(async () => {}),
    activateAddedWallet: jest.fn(async () => {}),
    selectionMark: jest.fn(() => 0),
  }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
  jest.doMock('./wallet-utils.js', () => ({
    showInlineError: jest.fn(),
    hideInlineError: jest.fn(),
  }));
  jest.doMock('./device-account-list.js', () => ({
    renderDeviceAccountList: jest.fn(),
    existingWalletAddresses: jest.fn(() => new Set()),
  }));

  const mod = await import('./connect-ledger.js');
  mod.initConnectLedger();
  const { showInlineError } = await import('./wallet-utils.js');
  const { loadDerivedWallets, activateAddedWallet } = await import('./wallet-selector.js');
  const { renderDeviceAccountList } = await import('./device-account-list.js');

  return {
    mod,
    screen,
    statusEl,
    statusSpinner,
    statusText,
    detectView,
    accountsView,
    schemeSelect,
    loadMoreBtn,
    nameInput,
    submitBtn,
    successView,
    resultName,
    resultAddress,
    confirmEl,
    confirmText,
    getAccounts: bridge.getAccounts,
    addAccount: bridge.addAccount,
    inFlight: bridge.inFlight,
    showInlineError,
    loadDerivedWallets,
    activateAddedWallet,
    /** The accounts the list shows, and choosing one as the user would. */
    listed: () => renderDeviceAccountList.mock.calls.at(-1)?.[1] ?? [],
    choose: (account) => renderDeviceAccountList.mock.calls.at(-1)[2].onSelect(account),
  };
};

/**
 * The way to script the device and to let the screen run: `failsLocked()`,
 * `waits()`, `ready()`, and `settled()` once the screen's requests are
 * answered. A request runs through main, the core, the relay and the
 * device, in real turns of the event loop (setTimeout alone is faked, for
 * the poll).
 */
const CORE = {
  useTimers: () => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }),
  async start() {
    return { world: await startCoreWorld() };
  },
  failsLocked: (ctx) => {
    ctx.world.device.script = () => '5515';
  },
  waits: (ctx) => {
    ctx.world.device.script = () => ({ hold: true });
  },
  failsBusy: (ctx) => {
    ctx.world.device.script = () => ({ fail: 'busy' });
  },
  ready: (ctx) => {
    ctx.world.device.script = null;
  },
  async settled(ctx) {
    // Every request the screen made has its answer, and the relay holds no parent.
    await flushMicrotasks();
    await until(() => ctx.inFlight() === 0 && ctx.world.relay.stats().parents === 0, 'the core to answer');
    await settle();
    await flushMicrotasks();
  },
};

describe('connect ledger, through main and the core', () => {
  const driver = CORE;
  let ctx;

  const open = async ({ seed } = {}) => {
    const { world } = await driver.start();
    if (world && seed) seed(world);
    ctx = { ...(await loadScreen({ world })), world };
    return ctx;
  };

  beforeEach(() => {
    driver.useTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    ctx = null;
  });

  afterEach(async () => {
    if (ctx?.world) {
      try {
        expect(ctx.world.core().faults).toEqual([]);
        await ctx.mod.closeConnectLedger();
      } finally {
        await ctx.world.dispose();
        // What the core's exit ends (a held poll) settles before the mocks go.
        await settle();
      }
    }
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    restoreIdentityData();
    jest.restoreAllMocks();
  });

  describe('detect status rendering', () => {
    test('a device error stops the spinner and marks the status line failed', async () => {
      await open();
      driver.failsLocked(ctx);

      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);

      expect(ctx.statusText.textContent).toBe(LOCKED);
      expect(ctx.statusSpinner.classList.contains('hidden')).toBe(true);
      expect(ctx.statusEl.classList.contains('connect-ledger-status-failed')).toBe(true);
    });

    test('while waiting for the device the spinner keeps running', async () => {
      await open();
      // A poll that never settles: the screen is genuinely still working.
      driver.waits(ctx);

      await ctx.mod.openConnectLedger();
      await until(() => ctx.world.devices.held.length === 1, 'the held APDU');
      await flushMicrotasks();

      expect(ctx.statusText.textContent).toBe('Looking for your Ledger…');
      expect(ctx.statusSpinner.classList.contains('hidden')).toBe(false);
      expect(ctx.statusEl.classList.contains('connect-ledger-status-failed')).toBe(false);
    });

    // LDG-3's PR 10 (design 0016, deviation `discovery-busy`): on the
    // core's discovery answers LEDGER_BUSY at once while another
    // request holds the device (a signature waiting): a wait, not a failure.
    test('a busy Ledger keeps the spinner, says so, and polls on until it is free', async () => {
      await open();
      driver.failsBusy(ctx);

      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);
      expect(ctx.statusText.textContent).toBe(BUSY);
      expect(ctx.statusSpinner.classList.contains('hidden')).toBe(false);
      expect(ctx.statusEl.classList.contains('connect-ledger-status-failed')).toBe(false);

      driver.ready(ctx);
      await jest.advanceTimersByTimeAsync(1500);
      await driver.settled(ctx);
      expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
    });

    test('detection keeps polling after a failure and clears the error state on reopen', async () => {
      await open();
      driver.failsLocked(ctx);

      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);
      expect(ctx.statusSpinner.classList.contains('hidden')).toBe(true);

      // The poll loop survives the error: the device showing up later still
      // moves the screen on, which is the screen's retry affordance.
      const calls = ctx.getAccounts.mock.calls.length;
      driver.ready(ctx);
      await jest.advanceTimersByTimeAsync(1500);
      await driver.settled(ctx);
      expect(ctx.getAccounts.mock.calls.length).toBeGreaterThan(calls);
      expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
      expect(ctx.detectView.classList.contains('hidden')).toBe(true);

      // Reopening resets the line: waiting text, spinner back, error styling gone.
      await ctx.mod.closeConnectLedger();
      driver.waits(ctx);
      await ctx.mod.openConnectLedger();
      await until(() => ctx.world.devices.held.length === 1, 'the held APDU');
      await flushMicrotasks();

      expect(ctx.statusText.textContent).toBe('Looking for your Ledger…');
      expect(ctx.statusSpinner.classList.contains('hidden')).toBe(false);
      expect(ctx.statusEl.classList.contains('connect-ledger-status-failed')).toBe(false);
    });
  });

  describe('wallet accounts the device does not hold (#1065)', () => {
    const OLD = {
      index: HARDWARE_INDEX_BASE + 1,
      name: 'Old Ledger',
      address: deviceAccount('device-b', live(1)).address,
      path: live(1),
    };

    test('the user is told which accounts, and the wallet list is reloaded', async () => {
      await open({ seed: (world) => world.writeMeta([{ ...OLD, type: 'ledger' }]) });

      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);

      expect(ctx.showInlineError).toHaveBeenCalledWith(
        expect.anything(),
        'This Ledger doesn\'t hold "Old Ledger" at its path. It stays in your wallet list, ' +
          "but can't sign or own a Safe until you connect the Ledger that holds it."
      );
      expect(ctx.loadDerivedWallets).toHaveBeenCalled();
      // The core checked the record after discovery's APDUs and kept the result.
      expect(ctx.world.readMeta().derivedWallets[1].addressCheck).toBe('mismatched');
    });

    test('when every account matches nothing is said, and the wallet list is reloaded', async () => {
      const held = { ...OLD, name: 'Held', address: deviceAccount('device-a', live(1)).address };
      await open({ seed: (world) => world.writeMeta([{ ...held, type: 'ledger' }]) });

      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);

      expect(ctx.showInlineError).not.toHaveBeenCalled();
      expect(ctx.world.readMeta().derivedWallets[1].addressCheck).toBe('matched');
      // The record changed: the list's warnings about it go.
      expect(ctx.loadDerivedWallets).toHaveBeenCalledTimes(1);
    });
  });

  describe('adding the chosen account', () => {
    const toAccountsStep = async () => {
      driver.ready(ctx);
      await ctx.mod.openConnectLedger();
      await driver.settled(ctx);
      expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
    };

    // Codex round 19 on #1599, finding 4: an add finishing after the user
    // left keeps its account, and no longer selects it.
    test('leaving the screen while an add waits keeps the account added, and no longer wants it selected', async () => {
      await open();
      await toAccountsStep();
      let stillWanted = null;
      ctx.activateAddedWallet.mockImplementation(async (_wallet, options) => {
        stillWanted = options.stillWanted;
        return false;
      });
      ctx.choose(ctx.listed()[0]);
      ctx.submitBtn.dispatch('click');
      await ctx.mod.closeConnectLedger();
      await driver.settled(ctx);
      await flushMicrotasks();
      expect(ctx.addAccount).toHaveBeenCalled();
      expect(ctx.activateAddedWallet).toHaveBeenCalledTimes(1);
      expect(stillWanted()).toBe(false);
    });

    test('the account is added, and the success step shows its address', async () => {
      const onDevice = deviceAccount('device-a', live(0)).address;
      await open();
      await toAccountsStep();

      ctx.choose(ctx.listed()[0]);
      ctx.nameInput.value = ' My Stax ';
      ctx.submitBtn.dispatch('click');
      await driver.settled(ctx);
      await flushMicrotasks();

      // The account by its scheme and index, never an address.
      expect(ctx.addAccount).toHaveBeenCalledWith('My Stax', 'live', 0);
      expect(ctx.successView.classList.contains('hidden')).toBe(false);
      expect(ctx.resultName.textContent).toBe('My Stax');
      expect(ctx.resultAddress.textContent).toBe(onDevice);
      expect(ctx.activateAddedWallet).toHaveBeenCalledWith(
        expect.objectContaining({ address: onDevice }),
        // Selected only while this visit still wants it (#1599).
        expect.objectContaining({ since: 0, stillWanted: expect.any(Function) })
      );
      // The device showed the address for the user to confirm, and the
      // core wrote the record.
      expect(ctx.world.devices.bytes().at(-1).slice(0, 8)).toBe('e0020100');
      expect(ctx.world.readMeta().derivedWallets[1]).toEqual({
        index: HARDWARE_INDEX_BASE,
        name: 'My Stax',
        address: onDevice,
        type: 'ledger',
        path: live(0),
        addressCheck: 'matched',
      });
      expect(ctx.world.core().requests('accounts.add_ledger')).toEqual([]);
    });

    test('no discovery while the add waits; the success step stays after it', async () => {
      await open();
      await toAccountsStep();
      // The user hasn't confirmed the address on the device yet.
      ctx.world.device.script = (apdu) => (apdu[2] === 0x01 ? { hold: true } : undefined);
      const asked = ctx.getAccounts.mock.calls.length;

      ctx.choose(ctx.listed()[0]);
      ctx.submitBtn.dispatch('click');
      await until(() => ctx.world.devices.held.length === 1, 'the add on the device');
      await flushMicrotasks();

      // The device shows the address: the screen says to confirm it there
      // (LDG-3's PR 10).
      const chosen = ctx.listed()[0].address;
      expect(ctx.submitBtn.textContent).toBe('Confirm on your Ledger…');
      expect(ctx.confirmEl.classList.contains('hidden')).toBe(false);
      expect(ctx.confirmText.textContent).toBe(`Check that your Ledger shows ${chosen}, and approve it there.`);
      expect(ctx.schemeSelect.disabled).toBe(true);
      expect(ctx.loadMoreBtn.disabled).toBe(true);
      ctx.schemeSelect.dispatch('change');
      ctx.loadMoreBtn.dispatch('click');
      await jest.advanceTimersByTimeAsync(10 * 1500);
      await flushMicrotasks();
      expect(ctx.getAccounts.mock.calls.length).toBe(asked);
      expect(ctx.world.core().requests('ledger.accounts')).toHaveLength(asked);

      const address = deviceAccount('device-a', live(0)).address;
      ctx.world.devices.release(addressAnswer('device-a', live(0)).toString('hex'));
      await driver.settled(ctx);
      await flushMicrotasks();
      expect(ctx.successView.classList.contains('hidden')).toBe(false);
      expect(ctx.resultAddress.textContent).toBe(address);
      expect(ctx.confirmEl.classList.contains('hidden')).toBe(true);

      // Nothing polls behind the success step.
      await jest.advanceTimersByTimeAsync(10 * 1500);
      await flushMicrotasks();
      expect(ctx.getAccounts.mock.calls.length).toBe(asked);
      expect(ctx.successView.classList.contains('hidden')).toBe(false);
      expect(ctx.schemeSelect.disabled).toBe(false);
    });

    // Codex's second review of #1599: an add's screen writes belong to its
    // visit; reopened while it waits, the new visit is the user's.
    test('reopened while an add waits: the add finishing shows no success on the new visit', async () => {
      await open();
      await toAccountsStep();
      ctx.world.device.script = (apdu) => (apdu[2] === 0x01 ? { hold: true } : undefined);
      ctx.choose(ctx.listed()[0]);
      ctx.submitBtn.dispatch('click');
      await until(() => ctx.world.devices.held.length === 1, 'the add on the device');
      await flushMicrotasks();
      await ctx.mod.closeConnectLedger();
      void ctx.mod.openConnectLedger();
      await flushMicrotasks();
      ctx.world.devices.release(addressAnswer('device-a', live(0)).toString('hex'));
      await driver.settled(ctx);
      await flushMicrotasks();
      expect(ctx.addAccount).toHaveBeenCalledTimes(1);
      expect(ctx.successView.classList.contains('hidden')).toBe(true);
      expect(ctx.resultAddress.textContent).not.toBe(deviceAccount('device-a', live(0)).address);
    });

    test('a failed add hands the controls back', async () => {
      await open();
      await toAccountsStep();
      ctx.world.device.script = (apdu) => (apdu[2] === 0x01 ? '6985' : undefined);

      ctx.choose(ctx.listed()[0]);
      ctx.submitBtn.dispatch('click');
      await driver.settled(ctx);
      await flushMicrotasks();

      expect(ctx.showInlineError).toHaveBeenLastCalledWith(
        expect.anything(),
        'Request rejected on the Ledger device.'
      );
      expect(ctx.successView.classList.contains('hidden')).toBe(true);
      expect(ctx.submitBtn.disabled).toBe(false);
      expect(ctx.submitBtn.textContent).toBe('Add Account');
      expect(ctx.schemeSelect.disabled).toBe(false);
      expect(ctx.loadMoreBtn.disabled).toBe(false);
      expect(ctx.world.readMeta().derivedWallets).toEqual([MAIN]);
    });
  });
});

describe('connect ledger: the address is the device’s', () => {
  let ctx;

  beforeEach(() => {
    CORE.useTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    try {
      expect(ctx.world.core().faults).toEqual([]);
      await ctx.mod.closeConnectLedger();
    } finally {
      await ctx.world.dispose();
    }
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    restoreIdentityData();
    jest.restoreAllMocks();
  });

  test('a chrome listing another address adds the one the device holds, never its own', async () => {
    const world = await startCoreWorld();
    ctx = { ...(await loadScreen({ world })), world };
    await ctx.mod.openConnectLedger();
    await CORE.settled(ctx);
    const planted = deviceAccount('device-b', live(0)).address;
    // The account as the chrome holds it, its address changed.
    ctx.choose({ ...ctx.listed()[0], address: planted });

    ctx.submitBtn.dispatch('click');
    await CORE.settled(ctx);
    await flushMicrotasks();

    const onDevice = deviceAccount('device-a', live(0)).address;
    expect(ctx.addAccount).toHaveBeenCalledWith('', 'live', 0);
    expect(
      ctx.world
        .core()
        .requests('ledger.add')
        .map((m) => m.params)
    ).toEqual([{ scheme: 'live', index: 0, name: '' }]);
    expect(ctx.resultAddress.textContent).toBe(onDevice);
    expect(ctx.world.readMeta().derivedWallets[1].address).toBe(onDevice);
    expect(JSON.stringify(ctx.world.readMeta())).not.toContain(planted.slice(2));
  });
});

describe('connect ledger: the screen alone', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    global.window = originalWindow;
    global.document = originalDocument;
    jest.restoreAllMocks();
  });

  test('a failure with no message still stops the spinner', async () => {
    const { mod, statusEl, statusSpinner, statusText, getAccounts } = await loadScreen();
    getAccounts.mockResolvedValue({ success: false });

    await mod.openConnectLedger();
    await flushMicrotasks();

    expect(statusText.textContent).toBe('Failed to read accounts from the device');
    expect(statusSpinner.classList.contains('hidden')).toBe(true);
    expect(statusEl.classList.contains('connect-ledger-status-failed')).toBe(true);
  });

  test('a thrown bridge error is rendered the same way', async () => {
    const { mod, statusEl, statusSpinner, statusText, getAccounts } = await loadScreen();
    getAccounts.mockRejectedValue(new Error('Ledger bridge unavailable'));

    await mod.openConnectLedger();
    await flushMicrotasks();

    expect(statusText.textContent).toBe('Ledger bridge unavailable');
    expect(statusSpinner.classList.contains('hidden')).toBe(true);
    expect(statusEl.classList.contains('connect-ledger-status-failed')).toBe(true);
  });

  // Codex's fifth review of #1599: a scheme reload of an earlier visit,
  // answered after the screen was opened again, is nothing of the new
  // visit's: no step, list, status or second discovery.
  test.each([
    ['answered', (resolve) => resolve({ success: true, accounts: [{ address: '0x' + 'ee'.repeat(20), index: 0 }] })],
    ['refused', (_resolve, reject) => reject(new Error('Ledger unplugged'))],
    ['answered with a failure', (resolve) => resolve({ success: false, error: 'Ledger busy', code: 'LEDGER_BUSY' })],
  ])("an earlier visit's scheme reload %s after the screen was opened again changes nothing on the new visit", async (_label, answer) => {
    const ctx = await loadScreen();
    const page = { success: true, accounts: [{ address: '0x' + 'aa'.repeat(20), index: 0 }] };
    ctx.getAccounts.mockResolvedValue(page);
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
    let held;
    ctx.getAccounts.mockImplementationOnce(() => new Promise((resolve, reject) => (held = { resolve, reject })));
    ctx.schemeSelect.value = 'legacy';
    ctx.schemeSelect.dispatch('change');
    await flushMicrotasks();
    await ctx.mod.closeConnectLedger();
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
    const calls = ctx.getAccounts.mock.calls.length;
    const listedBefore = ctx.listed();
    const statusBefore = ctx.statusText.textContent;
    answer(held.resolve, held.reject);
    await flushMicrotasks();
    jest.advanceTimersByTime(5000);
    await flushMicrotasks();
    expect(ctx.accountsView.classList.contains('hidden')).toBe(false);
    expect(ctx.detectView.classList.contains('hidden')).toBe(true);
    expect(ctx.listed()).toEqual(listedBefore);
    expect(ctx.statusText.textContent).toBe(statusBefore);
    expect(ctx.getAccounts.mock.calls.length).toBe(calls);
  });

  test('two scheme changes in one visit: the earlier answering last changes nothing', async () => {
    const ctx = await loadScreen();
    ctx.getAccounts.mockResolvedValue({ success: true, accounts: [{ address: '0x' + 'aa'.repeat(20), index: 0 }] });
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    const held = [];
    ctx.getAccounts.mockImplementation(() => new Promise((resolve) => held.push(resolve)));
    ctx.schemeSelect.value = 'legacy';
    ctx.schemeSelect.dispatch('change');
    ctx.schemeSelect.value = 'live';
    ctx.schemeSelect.dispatch('change');
    await flushMicrotasks();
    held[1]({ success: true, accounts: [{ address: '0x' + 'bb'.repeat(20), index: 0 }] });
    await flushMicrotasks();
    held[0]({ success: true, accounts: [{ address: '0x' + 'cc'.repeat(20), index: 0 }] });
    await flushMicrotasks();
    expect(ctx.listed().map((a) => a.address)).toEqual(['0x' + 'bb'.repeat(20)]);
  });

  // Codex's sixth review of #1599: a page asked for under the scheme before
  // (Load More's under Live, the user then picking Legacy) writes nothing:
  // not its rows, its error, nor Load More's state; and Add is never bound
  // to a row no longer shown.
  const row = (scheme, index, byte) => ({ scheme, index, address: '0x' + byte.repeat(20), path: `44'/60'/${index}'/0/0` });
  async function loadMoreThenLegacy(ctx, liveAnswer) {
    ctx.getAccounts.mockResolvedValue({ success: true, accounts: [row('live', 0, 'aa')] });
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    const held = [];
    ctx.getAccounts.mockImplementation(() => new Promise((resolve, reject) => held.push({ resolve, reject })));
    ctx.loadMoreBtn.dispatch('click');
    await flushMicrotasks();
    expect(ctx.loadMoreBtn.disabled).toBe(true);
    ctx.schemeSelect.value = 'legacy';
    ctx.schemeSelect.dispatch('change');
    await flushMicrotasks();
    const listedBefore = ctx.listed();
    liveAnswer(held[0]);
    await flushMicrotasks();
    return { held, listedBefore };
  }

  test.each([
    ['answered', (page) => page.resolve({ success: true, accounts: [row('live', 1, 'bb')] })],
    ['refused', (page) => page.resolve({ success: false, error: 'Ledger busy' })],
    ['thrown', (page) => page.reject(new Error('Ledger unplugged'))],
  ])("Load More under the scheme before, %s after a scheme change: nothing written, and the new scheme's page is the list", async (_label, liveAnswer) => {
    const ctx = await loadScreen();
    const { held, listedBefore } = await loadMoreThenLegacy(ctx, liveAnswer);
    // Still reading Legacy: no Live rows, no error, Load More still off.
    expect(ctx.listed()).toBe(listedBefore);
    expect(ctx.showInlineError).not.toHaveBeenCalled();
    expect(ctx.loadMoreBtn.disabled).toBe(true);
    expect(ctx.submitBtn.disabled).toBe(true);
    held[1].resolve({ success: true, accounts: [row('legacy', 0, 'cc')] });
    await flushMicrotasks();
    expect(ctx.listed().map((a) => a.address)).toEqual(['0x' + 'cc'.repeat(20)]);
    expect(ctx.loadMoreBtn.disabled).toBe(false);
  });

  test("a row chosen while the scheme's page was read, the new page not listing it: Add is off, and names nothing", async () => {
    const ctx = await loadScreen();
    const { held } = await loadMoreThenLegacy(ctx, (page) => page.resolve({ success: true, accounts: [row('live', 1, 'bb')] }));
    // A Live row picked in that interval, as the user could from a list
    // still on screen.
    ctx.choose(row('live', 1, 'bb'));
    held[1].resolve({ success: true, accounts: [row('legacy', 0, 'cc')] });
    await flushMicrotasks();
    expect(ctx.submitBtn.disabled).toBe(true);
    ctx.submitBtn.disabled = false;
    ctx.submitBtn.dispatch('click');
    await flushMicrotasks();
    expect(ctx.addAccount).not.toHaveBeenCalled();
  });

  // Codex's seventh review of #1599, §6: Add names only a row the list
  // shows, on its own; and an old append landing after the new scheme's
  // page writes nothing over it.
  test('a choice of a row the list no longer shows, with nothing replaced since: Add names nothing', async () => {
    const ctx = await loadScreen();
    ctx.getAccounts.mockResolvedValue({ success: true, accounts: [row('live', 0, 'aa')] });
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    ctx.choose(row('live', 7, 'ee'));
    expect(ctx.submitBtn.disabled).toBe(false);
    ctx.submitBtn.dispatch('click');
    await flushMicrotasks();
    expect(ctx.addAccount).not.toHaveBeenCalled();
  });

  test("Load More under Live answering after Legacy's page: the Legacy list stays, and Load More with it", async () => {
    const ctx = await loadScreen();
    ctx.getAccounts.mockResolvedValue({ success: true, accounts: [row('live', 0, 'aa')] });
    await ctx.mod.openConnectLedger();
    await flushMicrotasks();
    const held = [];
    ctx.getAccounts.mockImplementation(() => new Promise((resolve) => held.push(resolve)));
    ctx.loadMoreBtn.dispatch('click');
    await flushMicrotasks();
    ctx.schemeSelect.value = 'legacy';
    ctx.schemeSelect.dispatch('change');
    await flushMicrotasks();
    held[1]({ success: true, accounts: [row('legacy', 0, 'cc')] });
    await flushMicrotasks();
    const legacy = ctx.listed();
    expect(legacy.map((a) => a.address)).toEqual(['0x' + 'cc'.repeat(20)]);
    expect(ctx.loadMoreBtn.disabled).toBe(false);
    held[0]({ success: true, accounts: [row('live', 1, 'bb')] });
    await flushMicrotasks();
    expect(ctx.listed()).toBe(legacy);
    expect(ctx.loadMoreBtn.disabled).toBe(false);
  });

  test('several accounts are named together', async () => {
    const { mod } = await loadScreen();
    expect(mod.mismatchNotice([{ name: 'A' }, { name: 'B' }])).toBe(
      'This Ledger doesn\'t hold "A", "B" at their paths. They stay in your wallet list, ' +
        "but can't sign or own a Safe until you connect the Ledger that holds them."
    );
  });
});

/**
 * The Safe account card's activation (design 0005, A): main judges the
 * executor's activation fee as it signs. One that needs the user stops
 * before signing; the card shows it, and the activation is signed only
 * with the fee the user confirms there.
 *
 * And its error state (#1112): a status check that failed shows its
 * error with Try again, which runs the check again.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

const SAFE = { index: 7, type: 'safe', name: 'Team', deployed: {} };
// The activation rejected in the approvals panel (safe/core-accounts.js).
const rejected = () => ({ success: false, code: 'USER_REJECTED', error: 'User rejected the request' });
const STATUS = {
  deployed: false,
  chainId: 100,
  executorIndex: 0,
  executorAddress: '0xexecutor',
  estimatedCost: '500000000000000',
  needsFunds: false,
};
const READY = { success: true, status: STATUS };
const DEPLOYED = {
  success: true,
  status: { ...STATUS, deployed: true, estimatedCost: null, setup: { state: 'unchanged' } },
};
const UNVERIFIED = {
  success: false,
  error:
    "Freedom couldn't verify on Gnosis whether this account is activated. " +
    'Try again, or add an RPC provider in Settings.',
};
// The core's `safe_unverified` and `safe_changed` texts (design 0016).
const SETUP_UNVERIFIED =
  "Freedom couldn't verify this account on Gnosis, so it won't sign. " +
  'Try again, or add an RPC provider in Settings.';
const SETUP_CHANGED = "This account was changed outside Freedom, so Freedom can't sign for it.";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * `status`: getSafeStatus's answer to the card's first check (the core's,
 * `safe.status`). `marked`: the Safe's record already says deployed on
 * Gnosis.
 */
async function loadCard({ status = READY, marked = false, owners, wallets = [] } = {}) {
  jest.resetModules();
  const buttons = {
    'safe-status-activate': createElement('button'),
    'safe-status-retry': createElement('button'),
  };
  const elementsById = {
    'safe-status-card': createElement('div'),
    'safe-status-error': createElement('div', { classes: ['hidden'] }),
    ...buttons,
  };
  global.document = createDocument({ elementsById });
  const wallet = {
    getSafeStatus: jest.fn(async () => READY),
    activateSafe: jest.fn(async () => rejected()),
    confirmSigning: jest.fn(async () => ({ success: true, token: 'token-1' })),
  };
  wallet.getSafeStatus.mockResolvedValueOnce(status);
  global.window = { wallet };
  const safe = { ...SAFE, deployed: marked ? { 100: true } : {}, ...(owners && { owners }) };
  let active = safe;
  // wallet-utils.js's unsettled setups, by wallet index; Send's button is
  // judged from them (send.js), so each re-evaluation records what it saw.
  const unsettledSafes = new Map();
  const sendSaw = [];
  const updateSendAvailability = jest.fn(() => {
    sendSaw.push(unsettledSafes.get(active?.index) ?? null);
  });

  // The sidebar's turn: one more each time a screen takes it.
  const sidebar = { turn: 0 };
  jest.doMock('./wallet-state.js', () => ({
    walletState: { derivedWallets: [{ index: 0, name: 'Main Wallet' }, ...wallets] },
    accountKeyOf: (index, address) => `${index}:${address || ''}`,
    activeAccountKey: () => (active ? `${active.index}:${active.address || ''}` : ''),
    currentSidebarTurn: () => sidebar.turn,
  }));
  jest.doMock('./wallet-utils.js', () => ({
    escapeHtml: (text) => String(text ?? ''),
    truncateAddress: (address) => String(address ?? ''),
    formatRawTokenBalance: () => '0.0005',
    walletRecord: () => active,
    isSafeDeployed: (wallet) => Boolean(wallet?.deployed?.[100]),
    setSafeSetupUnsettled: (index, reason) => {
      if (reason) unsettledSafes.set(index, reason);
      else unsettledSafes.delete(index);
    },
    showInlineError: (el, message) => {
      if (el) {
        el.textContent = message;
        el.classList.remove('hidden');
      }
    },
  }));
  jest.doMock('./send.js', () => ({ updateSendAvailability }));
  const showVaultUnlock = jest.fn(async () => {});
  jest.doMock('./vault-unlock.js', () => ({ showVaultUnlock }));

  const mod = await import('./safe-status.js');
  await mod.refreshSafeStatusCard();
  const card = elementsById['safe-status-card'];
  const click = async (id) => {
    buttons[id].dispatch('click');
    await flushMicrotasks();
  };
  return {
    wallet,
    card,
    click,
    buttons,
    safe,
    sidebar,
    showVaultUnlock,
    updateSendAvailability,
    // Why Send is blocked for the Safe (null: it isn't), and what Send's
    // last re-evaluation saw.
    unsettled: () => unsettledSafes.get(safe.index) ?? null,
    lastSendSaw: () => (sendSaw.length ? sendSaw[sendSaw.length - 1] : undefined),
    refresh: mod.refreshSafeStatusCard,
    setActive: (record) => {
      active = record;
    },
    errorEl: elementsById['safe-status-error'],
  };
}

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  jest.restoreAllMocks();
});

// A Safe made before new Safes refused them can list a Ledger owner no
// device has shown to hold its address (#1065).
describe('a Ledger owner no device has matched', () => {
  const owner = (addressCheck) => ({
    owners: [0, 1000001],
    wallets: [{ index: 1000001, type: 'ledger', name: 'Old <Ledger>', addressCheck }],
  });

  test.each([
    ['unchecked', 'not checked on its Ledger yet'],
    ['mismatched', 'not on the Ledger last connected'],
  ])('%s: the card warns above the activation', async (check, text) => {
    const { card } = await loadCard(owner(check));
    expect(card.innerHTML).toContain('Check this owner before adding funds');
    expect(card.innerHTML).toContain(text);
    expect(card.innerHTML).toContain('Receive-only until activated');
  });

  test('a deployed Safe shows the warning alone', async () => {
    for (const marked of [true, false]) {
      const { card } = await loadCard({ ...owner('unchecked'), status: DEPLOYED, marked });
      expect(card.classList.contains('hidden')).toBe(false);
      expect(card.innerHTML).toContain('Check this owner before adding funds');
      expect(card.innerHTML).not.toContain('safe-status-btn');
    }
  });

  test('a matched one, or another kind of owner, warns of nothing', async () => {
    for (const wallets of [
      owner('matched').wallets,
      [{ index: 1000001, type: 'remote', name: 'Phone', addressCheck: 'unchecked' }],
    ]) {
      const { card } = await loadCard({ owners: [0, 1000001], wallets, status: DEPLOYED, marked: true });
      expect(card.classList.contains('hidden')).toBe(true);
    }
  });

  test('switching to another account drops it', async () => {
    const { card, refresh, setActive } = await loadCard({ ...owner('unchecked'), status: DEPLOYED, marked: true });
    setActive({ ...SAFE, index: 8, deployed: { 100: true }, owners: [0] });
    await refresh();
    expect(card.innerHTML).not.toContain('Check this owner');
  });
});

// SAFE-3: main asks in the approvals panel every time; the card passes
// nothing of the fee or the deployment, and mints nothing.
test('Activate asks main with the account alone; rejected in the panel, the card again, with no error', async () => {
  const { wallet, card, click, errorEl } = await loadCard();
  await click('safe-status-activate');
  expect(wallet.activateSafe.mock.calls).toEqual([[7]]);
  expect(card.innerHTML).toContain('Receive-only until activated');
  expect(card.innerHTML).toContain('id="safe-status-activate"');
  expect(errorEl.textContent).toBe('');
  await click('safe-status-activate');
  // (The fake DOM keeps each render's listener on its one button.) Every
  // activation is a new one, with nothing riding along.
  expect(wallet.activateSafe.mock.calls.every((call) => call.length === 1 && call[0] === 7)).toBe(true);
  expect(wallet.confirmSigning).not.toHaveBeenCalled();
});

// Codex's third review of #1599, 6: a locked activation unlocks and
// retries only for the Safe it was pressed for, still active, with the
// sidebar as it was; never for a record read again.
describe('a locked activation', () => {
  const LOCKED = { success: false, code: 'VAULT_LOCKED', error: 'Vault is locked' };
  const OTHER = { index: 8, type: 'safe', name: 'Other Safe', deployed: {} };

  test.each([
    ['another Safe selected', (ctx) => ctx.setActive(OTHER)],
    ['a Send opened (the sidebar taken)', (ctx) => (ctx.sidebar.turn += 1)],
  ])('answered after %s: no unlock, and nothing asked for the other Safe', async (_label, meanwhile) => {
    const ctx = await loadCard();
    let answer;
    ctx.wallet.activateSafe.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const pressing = ctx.click('safe-status-activate');
    meanwhile(ctx);
    answer(LOCKED);
    await pressing;
    await flushMicrotasks();
    expect(ctx.showVaultUnlock).not.toHaveBeenCalled();
    expect(ctx.wallet.activateSafe.mock.calls).toEqual([[7]]);
  });

  test('answered locked after a Send took the sidebar: its Activate button is usable again, not left "Activating…"', async () => {
    const ctx = await loadCard();
    let answer;
    ctx.wallet.activateSafe.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const pressing = ctx.click('safe-status-activate');
    expect(ctx.buttons['safe-status-activate'].textContent).toBe('Activating…');
    ctx.sidebar.turn += 1;
    answer(LOCKED);
    await pressing;
    await flushMicrotasks();
    expect(ctx.buttons['safe-status-activate'].disabled).toBe(false);
    expect(ctx.buttons['safe-status-activate'].textContent).toBe('Activate');
  });

  test('another Safe selected during its unlock: no retry', async () => {
    const ctx = await loadCard();
    ctx.wallet.activateSafe.mockResolvedValueOnce(LOCKED);
    ctx.showVaultUnlock.mockImplementationOnce(async () => {
      ctx.setActive(OTHER);
    });
    await ctx.click('safe-status-activate');
    await flushMicrotasks();
    expect(ctx.showVaultUnlock).toHaveBeenCalledTimes(1);
    expect(ctx.wallet.activateSafe.mock.calls).toEqual([[7]]);
  });

  test('unlocked with its Safe still active: retried for that Safe', async () => {
    const ctx = await loadCard();
    ctx.wallet.activateSafe.mockResolvedValueOnce(LOCKED);
    await ctx.click('safe-status-activate');
    await flushMicrotasks();
    expect(ctx.showVaultUnlock).toHaveBeenCalledTimes(1);
    expect(ctx.wallet.activateSafe.mock.calls).toEqual([[7], [7]]);
  });
});

// #1077: an activation that was sent, but that no verified source confirms.
describe('an activation sent but unverified', () => {
  const SENT = {
    success: false,
    code: 'SAFE_UNVERIFIED',
    hash: '0xdead',
    error: "Freedom sent the activation, but couldn't verify on Gnosis that it went through.",
  };
  const sendIt = async (options) => {
    const loaded = await loadCard(options);
    loaded.wallet.activateSafe.mockResolvedValueOnce(SENT);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await loaded.click('safe-status-activate');
    return loaded;
  };
  const expectRecheckOnly = (card) => {
    expect(card.innerHTML).toContain(SENT.error);
    expect(card.innerHTML).toContain('Check again');
    expect(card.innerHTML).not.toContain('id="safe-status-activate"');
    expect(card.innerHTML).not.toContain('id="safe-status-refresh"');
  };

  test('shows its own message with a re-check, and no Activate', async () => {
    const { wallet, card } = await sendIt();
    expectRecheckOnly(card);
    // No status read replaced the message.
    expect(wallet.getSafeStatus).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['ready to activate', READY],
    ['short of funds', { success: true, status: { ...STATUS, needsFunds: true } }],
    ['with no executor', { success: true, status: { ...STATUS, executorIndex: null } }],
    ['unverified', { ...UNVERIFIED, code: 'SAFE_UNVERIFIED' }],
  ])('a lagging read says %s: still the re-check', async (_label, answer) => {
    const { wallet, card, click } = await sendIt();
    wallet.getSafeStatus.mockResolvedValueOnce(answer);
    await click('safe-status-retry');
    expectRecheckOnly(card);
  });

  test('a check that finds it deployed ends it', async () => {
    const { wallet, card, click, refresh } = await sendIt();
    wallet.getSafeStatus.mockResolvedValueOnce(DEPLOYED);
    await click('safe-status-retry');
    expect(card.classList.contains('hidden')).toBe(true);
    wallet.getSafeStatus.mockResolvedValueOnce(READY);
    await refresh();
    expect(card.innerHTML).not.toContain(SENT.error);
  });

  test("isn't painted on another account's card", async () => {
    const loaded = await loadCard();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const answer = deferred();
    loaded.wallet.activateSafe.mockReturnValueOnce(answer.promise);
    await loaded.click('safe-status-activate');
    loaded.setActive({ ...SAFE, index: 8 });
    await loaded.refresh();
    answer.resolve(SENT);
    await flushMicrotasks();
    expect(loaded.card.innerHTML).not.toContain(SENT.error);
  });

  test('an activation sent before the fee was confirmed is another error, and keeps Activate', async () => {
    const { wallet, card, click, errorEl } = await loadCard();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    wallet.activateSafe.mockResolvedValueOnce({ ...SENT, hash: undefined });
    await click('safe-status-activate');
    expect(card.innerHTML).toContain('id="safe-status-activate"');
    expect(errorEl.textContent).toBe(SENT.error);
  });
});

test.each([
  ['short of funds', { success: true, status: { ...STATUS, needsFunds: true } }],
  ['with no executor', { success: true, status: { ...STATUS, executorIndex: null } }],
])('an activation error landing on the card %s has its slot there', async (_label, answer) => {
  const { wallet, card, click } = await loadCard();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  wallet.activateSafe.mockResolvedValueOnce({ success: false, error: 'reverted' });
  wallet.getSafeStatus.mockResolvedValueOnce(answer);
  await click('safe-status-activate');
  expect(card.innerHTML).toContain('id="safe-status-error"');
});

test('a failed status check: its error, and Try again', async () => {
  const { card } = await loadCard({ status: UNVERIFIED });
  expect(card.classList.contains('hidden')).toBe(false);
  expect(card.innerHTML).toContain(UNVERIFIED.error);
  expect(card.innerHTML).toMatch(
    /<button type="button" class="safe-status-btn" id="safe-status-retry">Try again<\/button>/
  );
});

test('Try again with a verified answer: the Safe is marked, and the error is gone', async () => {
  const { wallet, card, click, safe, updateSendAvailability } = await loadCard({
    status: UNVERIFIED,
  });
  updateSendAvailability.mockClear();
  wallet.getSafeStatus.mockResolvedValueOnce(DEPLOYED);
  await click('safe-status-retry');
  expect(wallet.getSafeStatus).toHaveBeenCalledTimes(2);
  expect(wallet.getSafeStatus).toHaveBeenLastCalledWith(7);
  expect(safe.deployed).toEqual({ 100: true });
  expect(updateSendAvailability).toHaveBeenCalled();
  expect(card.classList.contains('hidden')).toBe(true);
});

test('Try again on a Safe not yet activated: the card offers Activate', async () => {
  const { wallet, card, click, safe } = await loadCard({ status: UNVERIFIED });
  wallet.getSafeStatus.mockResolvedValueOnce(READY);
  await click('safe-status-retry');
  expect(safe.deployed).toEqual({});
  expect(card.innerHTML).not.toContain(UNVERIFIED.error);
  expect(card.innerHTML).toContain('Receive-only until activated');
  expect(card.innerHTML).toContain('id="safe-status-activate"');
});

test('a failed retry: the error and an enabled Try again, which runs once more', async () => {
  const { wallet, card, click } = await loadCard({ status: UNVERIFIED });
  const failed = { success: false, error: 'All chain sources failed for eth_getCode' };
  wallet.getSafeStatus.mockResolvedValueOnce(failed);
  await click('safe-status-retry');
  expect(wallet.getSafeStatus).toHaveBeenCalledTimes(2);
  expect(card.classList.contains('hidden')).toBe(false);
  expect(card.innerHTML).toContain(failed.error);
  expect(card.innerHTML).toContain('id="safe-status-retry"');
  // A fresh button: what the press disabled is gone with the old card.
  expect(card.innerHTML).not.toContain('disabled');

  // (The fake DOM keeps each render's listener on its one button, so this
  // press reaches both; the check in flight keeps it to one.)
  wallet.getSafeStatus.mockResolvedValueOnce(DEPLOYED);
  await click('safe-status-retry');
  expect(wallet.getSafeStatus).toHaveBeenCalledTimes(3);
  expect(card.classList.contains('hidden')).toBe(true);
});

test('Try again while its check runs: disabled, and a second press starts nothing', async () => {
  const { wallet, card, buttons } = await loadCard({ status: UNVERIFIED });
  const pending = deferred();
  wallet.getSafeStatus.mockReturnValueOnce(pending.promise);
  const retry = buttons['safe-status-retry'];

  retry.dispatch('click');
  retry.dispatch('click'); // the fake DOM delivers a press to a disabled button
  await flushMicrotasks();
  expect(wallet.getSafeStatus).toHaveBeenCalledTimes(2);
  expect(retry.disabled).toBe(true);
  expect(retry.textContent).toBe('Checking…');
  expect(card.innerHTML).toContain(UNVERIFIED.error);

  pending.resolve(DEPLOYED);
  await flushMicrotasks();
  expect(wallet.getSafeStatus).toHaveBeenCalledTimes(2);
  expect(card.classList.contains('hidden')).toBe(true);
});

test("another account shown during Try again: the old check's answer paints nothing", async () => {
  const { wallet, card, buttons, refresh, setActive } = await loadCard({ status: UNVERIFIED });
  const pending = deferred();
  wallet.getSafeStatus.mockReturnValueOnce(pending.promise);
  buttons['safe-status-retry'].dispatch('click');
  await flushMicrotasks();

  setActive({ index: 0, type: 'mnemonic', name: 'Main Wallet' });
  await refresh();
  expect(card.classList.contains('hidden')).toBe(true);

  pending.resolve(READY);
  await flushMicrotasks();
  expect(card.classList.contains('hidden')).toBe(true);
  expect(card.innerHTML).not.toContain('Receive-only until activated');
});

describe("the core's Safe (freedom-core design 0016, SAFE-3)", () => {
  test('reported deployed from an unverified answer only: not marked, and the card says so, with Try again', async () => {
    const session = {
      success: true,
      status: {
        ...STATUS,
        deployed: true,
        estimatedCost: null,
        setup: { state: 'unverified', read: 'code', why: 'unverified' },
      },
    };
    const { wallet, card, click, safe } = await loadCard({ status: session });
    expect(safe.deployed).toEqual({});
    expect(card.classList.contains('hidden')).toBe(false);
    expect(card.innerHTML).toContain(UNVERIFIED.error);
    expect(card.innerHTML).toContain('id="safe-status-retry"');

    // A verified read since: marked, and the card is gone.
    wallet.getSafeStatus.mockResolvedValueOnce({
      success: true,
      status: { ...DEPLOYED.status, setup: { state: 'unchanged' } },
    });
    await click('safe-status-retry');
    expect(safe.deployed).toEqual({ 100: true });
    expect(card.classList.contains('hidden')).toBe(true);
  });

  test("deployed with its owners changed: not taken as active; the card says it can't sign, with Try again", async () => {
    const { card, safe, updateSendAvailability } = await loadCard({
      status: {
        success: true,
        status: { ...DEPLOYED.status, setup: { state: 'changed', changed: ['owners'] } },
      },
    });
    expect(safe.deployed).toEqual({});
    expect(updateSendAvailability).toHaveBeenCalledTimes(1);
    expect(card.classList.contains('hidden')).toBe(false);
    expect(card.innerHTML).toContain(
      "This account was changed outside Freedom, so Freedom can't sign for it."
    );
    expect(card.innerHTML).toContain('id="safe-status-retry"');
  });

  test('deployed with its owners read unverified: not taken as active; the card says so, with Try again', async () => {
    const { wallet, card, click, safe } = await loadCard({
      status: {
        success: true,
        status: {
          ...DEPLOYED.status,
          setup: { state: 'unverified', read: 'owners', why: 'unverified' },
        },
      },
    });
    expect(safe.deployed).toEqual({});
    expect(card.classList.contains('hidden')).toBe(false);
    expect(card.innerHTML).toContain(
      "Freedom couldn't verify this account on Gnosis, so it won't sign."
    );
    expect(card.innerHTML).toContain('id="safe-status-retry"');

    // Every other setup state stays unmarked too; only unchanged marks it.
    for (const setup of [
      { state: 'changed', changed: ['threshold', 'module'] },
      { state: 'unverified', read: 'modules', why: 'failed' },
      { state: 'not_deployed' },
      null,
      { state: 'something new' },
    ]) {
      wallet.getSafeStatus.mockResolvedValueOnce({
        success: true,
        status: { ...DEPLOYED.status, setup },
      });
      await click('safe-status-retry');
      expect(safe.deployed).toEqual({});
      expect(card.classList.contains('hidden')).toBe(false);
    }
    wallet.getSafeStatus.mockResolvedValueOnce({
      success: true,
      status: { ...DEPLOYED.status, setup: { state: 'unchanged' } },
    });
    await click('safe-status-retry');
    expect(safe.deployed).toEqual({ 100: true });
    expect(card.classList.contains('hidden')).toBe(true);
  });

  test('not deployed, its code read unverified: Activate is offered, as today', async () => {
    const { card, safe } = await loadCard({
      status: {
        success: true,
        status: { ...STATUS, setup: { state: 'unverified', read: 'code', why: 'unverified' } },
      },
    });
    expect(safe.deployed).toEqual({});
    expect(card.innerHTML).toContain('id="safe-status-activate"');
  });

  // A Safe whose record already says deployed (`safe.deployed` verified its
  // activation, kept across restarts): its owners can still change
  // elsewhere, or a read come back unverified, so the core's setup is read
  // again each time it's shown, and only an unchanged one keeps it as is.
  describe('a Safe already marked deployed', () => {
    const withSetup = (setup) => ({ success: true, status: { ...DEPLOYED.status, setup } });
    const UNCHANGED = withSetup({ state: 'unchanged' });

    test('unchanged: safe.status is asked, no card while it runs or after, and Send stays', async () => {
      const pending = deferred();
      const { wallet, card, safe, unsettled, lastSendSaw, refresh } = await loadCard({
        marked: true,
        status: UNCHANGED,
      });
      expect(wallet.getSafeStatus).toHaveBeenCalledTimes(1);
      expect(wallet.getSafeStatus).toHaveBeenCalledWith(7);
      expect(card.classList.contains('hidden')).toBe(true);
      expect(card.innerHTML).toBe('');
      expect(safe.deployed).toEqual({ 100: true });
      expect(unsettled()).toBeNull();
      expect(lastSendSaw()).toBeNull();

      // Shown again: read again, with no "Checking" card meanwhile.
      wallet.getSafeStatus.mockReturnValueOnce(pending.promise);
      const again = refresh();
      await flushMicrotasks();
      expect(wallet.getSafeStatus).toHaveBeenCalledTimes(2);
      expect(card.classList.contains('hidden')).toBe(true);
      expect(card.innerHTML).not.toContain('Checking account status');
      pending.resolve(UNCHANGED);
      await again;
      expect(card.classList.contains('hidden')).toBe(true);
      expect(unsettled()).toBeNull();
    });

    test("its owners changed: the card says it can't sign, with Try again, and Send is blocked until a check finds it unchanged", async () => {
      const { wallet, card, click, safe, unsettled, lastSendSaw, refresh } = await loadCard({
        marked: true,
        status: withSetup({ state: 'changed', changed: ['owners'] }),
      });
      expect(wallet.getSafeStatus).toHaveBeenCalledTimes(1);
      expect(card.classList.contains('hidden')).toBe(false);
      expect(card.innerHTML).toContain(SETUP_CHANGED);
      expect(card.innerHTML).toContain('id="safe-status-retry"');
      expect(card.innerHTML).not.toContain('id="safe-status-activate"');
      expect(unsettled()).toBe(SETUP_CHANGED);
      expect(lastSendSaw()).toBe(SETUP_CHANGED);

      // Shown again: still blocked while the new check runs.
      const pending = deferred();
      wallet.getSafeStatus.mockReturnValueOnce(pending.promise);
      const again = refresh();
      await flushMicrotasks();
      expect(lastSendSaw()).toBe(SETUP_CHANGED);
      pending.resolve(withSetup({ state: 'changed', changed: ['owners'] }));
      await again;
      expect(card.innerHTML).toContain(SETUP_CHANGED);
      expect(unsettled()).toBe(SETUP_CHANGED);

      // Try again, now unchanged: the card goes and Send is back.
      wallet.getSafeStatus.mockResolvedValueOnce(UNCHANGED);
      await click('safe-status-retry');
      expect(wallet.getSafeStatus).toHaveBeenCalledTimes(3);
      expect(card.classList.contains('hidden')).toBe(true);
      expect(unsettled()).toBeNull();
      expect(lastSendSaw()).toBeNull();
      expect(safe.deployed).toEqual({ 100: true });
    });

    test('its owners read unverified: the card says so, with Try again, and Send is blocked', async () => {
      const { wallet, card, click, unsettled, lastSendSaw } = await loadCard({
        marked: true,
        status: withSetup({ state: 'unverified', read: 'owners', why: 'unverified' }),
      });
      expect(card.classList.contains('hidden')).toBe(false);
      expect(card.innerHTML).toContain(SETUP_UNVERIFIED);
      expect(card.innerHTML).toContain('id="safe-status-retry"');
      expect(unsettled()).toBe(SETUP_UNVERIFIED);
      expect(lastSendSaw()).toBe(SETUP_UNVERIFIED);

      // Every answer but deployed and unchanged keeps it so: other setups,
      // none at all, not deployed, and a check that failed.
      const failed = { success: false, error: 'All chain sources failed for eth_getCode' };
      for (const [answer, says] of [
        [withSetup({ state: 'changed', changed: ['threshold', 'module'] }), SETUP_CHANGED],
        [withSetup({ state: 'unverified', read: 'code', why: 'unverified' }), UNVERIFIED.error],
        [withSetup({ state: 'unverified', read: 'modules', why: 'failed' }), SETUP_UNVERIFIED],
        [withSetup({ state: 'something new' }), SETUP_UNVERIFIED],
        [withSetup(null), SETUP_UNVERIFIED],
        [{ success: true, status: { ...STATUS, deployed: true, estimatedCost: null } }, SETUP_UNVERIFIED],
        [
          { success: true, status: { ...STATUS, setup: { state: 'not_deployed' } } },
          SETUP_UNVERIFIED,
        ],
        [failed, failed.error],
      ]) {
        wallet.getSafeStatus.mockResolvedValueOnce(answer);
        await click('safe-status-retry');
        expect(card.classList.contains('hidden')).toBe(false);
        expect(card.innerHTML).toContain(says);
        expect(card.innerHTML).not.toContain('id="safe-status-activate"');
        expect(unsettled()).toBe(says);
        expect(lastSendSaw()).toBe(says);
      }
    });

    test('a failed first check: its error, with Try again, and Send is blocked', async () => {
      const { card, unsettled, lastSendSaw } = await loadCard({
        marked: true,
        status: UNVERIFIED,
      });
      expect(card.classList.contains('hidden')).toBe(false);
      expect(card.innerHTML).toContain(UNVERIFIED.error);
      expect(card.innerHTML).toContain('id="safe-status-retry"');
      expect(unsettled()).toBe(UNVERIFIED.error);
      expect(lastSendSaw()).toBe(UNVERIFIED.error);
    });
  });
});

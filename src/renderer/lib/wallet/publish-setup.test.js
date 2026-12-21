/**
 * The publish setup screen's own routing: which view a readiness state
 * shows, and how the pay step hands over to the Send screen and back.
 */

const NODE_WALLET = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';

class FakeClassList {
  constructor(classes = []) {
    this.set = new Set(classes);
  }
  add(c) {
    this.set.add(c);
  }
  remove(c) {
    this.set.delete(c);
  }
  contains(c) {
    return this.set.has(c);
  }
  toggle(c, force) {
    const on = force === undefined ? !this.set.has(c) : force;
    if (on) this.set.add(c);
    else this.set.delete(c);
    return on;
  }
}

class FakeElement {
  constructor(classes = []) {
    this.classList = new FakeClassList(classes);
    this.listeners = {};
    this.children = [];
    this.textContent = '';
    this.disabled = false;
  }
  set innerHTML(value) {
    if (value === '') this.children = [];
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type) {
    (this.listeners[type] || []).forEach((fn) => fn({ type }));
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  appendChild(node) {
    this.children.push(node);
  }
  removeAttribute() {}
  querySelector() {
    return null;
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function readiness(key) {
  return { key, ok: key === 'ready', message: `readiness ${key}` };
}

function payState() {
  return {
    canBuy: true,
    readiness: readiness('needs-storage'),
    plans: [],
    operation: {
      phase: 'awaiting-funds',
      request: { kind: 'buy', planId: 'starter' },
      quote: {
        walletAddress: NODE_WALLET,
        send: { wei: '450000000000000000', display: '0.45' },
        xdaiToSendWei: '447000000000000000',
        sufficientFunds: false,
      },
    },
  };
}

async function load({ state, openSendResult = { opened: true } }) {
  jest.resetModules();
  jest.useFakeTimers();

  const elements = {};
  global.document = {
    getElementById: (id) => (elements[id] ||= new FakeElement(['hidden'])),
    createElement: () => new FakeElement(),
  };
  const windowListeners = {};
  global.window = {
    addEventListener: (type, fn) => (windowListeners[type] ||= []).push(fn),
    publishSetup: {
      onState: jest.fn(),
      watch: jest.fn().mockResolvedValue(),
      getState: jest.fn().mockResolvedValue(state),
      getPlans: jest.fn().mockResolvedValue({ plans: [] }),
      trackFundingTx: jest.fn().mockResolvedValue(),
      arm: jest.fn(),
      cancel: jest.fn(),
      dismiss: jest.fn(),
    },
  };

  const identityView = new FakeElement();
  const walletState = { identityView };
  const openSend = jest.fn().mockResolvedValue(openSendResult);
  jest.doMock('./wallet-state.js', () => ({ walletState, registerScreenHider: jest.fn() }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false }));
  jest.doMock('./send.js', () => ({ openSend }));
  const openChequebookDeposit = jest.fn();
  jest.doMock('./chequebook-deposit.js', () => ({ openChequebookDeposit }));
  jest.doMock('./receive.js', () => ({ generateThemedQr: jest.fn().mockResolvedValue(null) }));
  const openStampManager = jest.fn();
  jest.doMock('./stamp-manager.js', () => ({ openStampManager }));
  jest.doMock('./funding-actions.js', () => ({
    GNOSIS_CHAIN_ID: 100,
    XDAI_TOKEN_KEY: '100:native',
  }));
  jest.doMock('../tabs.js', () => ({ createTab: jest.fn() }));
  jest.doMock('../sidebar.js', () => ({ isVisible: () => true }));

  const mod = await import('./publish-setup.js');
  mod.initPublishSetup();
  const visible = (id) => !elements[id].classList.contains('hidden');
  const emit = (type, detail) => (windowListeners[type] || []).forEach((fn) => fn({ detail }));
  return { mod, elements, identityView, openSend, openChequebookDeposit, openStampManager, visible, emit };
}

afterEach(() => {
  for (const name of [
    './wallet-state.js',
    './signature-flight.js',
    './send.js',
    './receive.js',
    './stamp-manager.js',
    './funding-actions.js',
    '../tabs.js',
    '../sidebar.js',
  ]) {
    jest.dontMock(name);
  }
  delete global.document;
  delete global.window;
  jest.useRealTimers();
});

describe('views', () => {
  test('a site whose write found no room is told why, not "Ready to publish"', async () => {
    const { mod, elements, visible } = await load({
      state: { canBuy: true, readiness: readiness('ready'), plans: [] },
    });
    await mod.openPublishSetup({ origin: 'app.eth', reason: 'no-usable-stamps' });
    expect(visible('publish-setup-ready')).toBe(true);
    expect(visible('publish-setup-origin')).toBe(true);
    expect(elements['publish-setup-origin-text'].textContent).toBe(
      'app.eth tried to publish more than your storage has room for.'
    );
    expect(elements['publish-setup-ready-text'].textContent).toMatch(
      /has room for that upload\. Make one bigger under Manage Storage, or buy more storage\./
    );

    // Any other reason, or no site, keeps the readiness wording.
    await mod.openPublishSetup({ origin: 'app.eth', reason: 'node-not-ready' });
    expect(elements['publish-setup-origin-text'].textContent).toBe(
      'app.eth wants to publish on Swarm. Set up publishing to let it.'
    );
    expect(elements['publish-setup-ready-text'].textContent).toBe('readiness ready');
    await mod.openPublishSetup({ reason: 'no-usable-stamps' });
    expect(visible('publish-setup-origin')).toBe(false);
    expect(elements['publish-setup-ready-text'].textContent).toBe('readiness ready');
  });

  test('a site sent for no storage at all still gets the setup wording', async () => {
    const { mod, elements, visible } = await load({
      state: { canBuy: true, readiness: readiness('needs-storage'), plans: [] },
    });
    await mod.openPublishSetup({ origin: 'app.eth', reason: 'no-usable-stamps' });
    expect(visible('publish-setup-plans')).toBe(true);
    expect(elements['publish-setup-origin-text'].textContent).toBe(
      'app.eth wants to publish on Swarm. Set up publishing to let it.'
    );
  });

  test.each(['ready', 'storage-pending'])(
    'Buy More Storage from %s shows the plan list',
    async (key) => {
      const { mod, elements, visible } = await load({
        state: { canBuy: true, readiness: readiness(key), plans: [] },
      });
      await mod.openPublishSetup();
      expect(visible('publish-setup-ready')).toBe(true);

      elements['publish-setup-buy-more'].dispatch('click');
      // A pending batch may be one the peers never accept: a new plan must
      // still be reachable, not the node view with no action.
      expect(visible('publish-setup-plans')).toBe(true);
      expect(visible('publish-setup-node')).toBe(false);
      expect(visible('publish-setup-ready')).toBe(false);
    }
  );

  test.each(['ready', 'storage-pending'])(
    "the storage screen's Buy button opens on the plan list from %s",
    async (key) => {
      const { mod, visible } = await load({
        state: { canBuy: true, readiness: readiness(key), plans: [] },
      });
      await mod.openPublishSetup({ plans: true });
      expect(visible('publish-setup-plans')).toBe(true);
      expect(visible('publish-setup-ready')).toBe(false);

      // Only for that visit: the next plain open lands on "Ready" again.
      mod.closePublishSetup();
      await mod.openPublishSetup();
      expect(visible('publish-setup-ready')).toBe(true);
      expect(visible('publish-setup-plans')).toBe(false);
    }
  );
});

describe('the pay step offers a payment only while the wallet is short now', () => {
  test.each([
    ['quoting', { phase: 'quoting' }],
    ['a quote whose wallet holds enough', { quote: { ...payState().operation.quote, sufficientFunds: true, xdaiToSendWei: '0' } }],
    ['nothing left to send', { quote: { ...payState().operation.quote, xdaiToSendWei: '0' } }],
  ])('%s: no amount, no QR, no way to pay', async (_name, change) => {
    const state = payState();
    state.operation = { ...state.operation, ...change };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-setup-pay')).toBe(true);
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('Getting a price…');
    expect(ctx.elements['publish-pay-wallet'].disabled).toBe(true);
    expect(ctx.elements['publish-pay-copy'].disabled).toBe(true);
    expect(ctx.elements['publish-pay-fund-link'].disabled).toBe(true);
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.openSend).not.toHaveBeenCalled();
  });

  test('awaiting funds with a shortfall: the amount and the ways to pay', async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('0.45 xDAI');
    expect(ctx.elements['publish-pay-wallet'].disabled).toBe(false);
  });
});

describe('while the approvals panel asks (#1561, one sidebar)', () => {
  // Nothing holds the sidebar beside the panel any more (sidebar-hold.js is
  // gone, #1567); that the panel covers it is approvals-space.test.js's.
  test('the purchase keeps its Cancel while the panel asks, for windows the panel is not over', async () => {
    const state = payState();
    state.operation = { ...state.operation, id: 3, phase: 'approving' };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-executing-cancel')).toBe(true);
  });
});

describe('an unconfirmed top-up (round 6 on #1565)', () => {
  test('Check Deposit closes this screen, then opens the chequebook deposit: one screen at a time', async () => {
    const state = payState();
    state.operation = { id: 9, phase: 'failed', uncertain: true, error: "Freedom couldn't confirm the top-up", request: { kind: 'deposit', amountPlur: '1000000000000000' }, quote: null };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
    expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
    // Closed (its watch dropped) before the deposit opened.
    const unwatched = window.publishSetup.watch.mock.calls.findIndex(([surface, on]) => surface === 'publish-setup' && on === false);
    expect(unwatched).toBeGreaterThanOrEqual(0);
    expect(window.publishSetup.watch.mock.invocationCallOrder[unwatched]).toBeLessThan(ctx.openChequebookDeposit.mock.invocationCallOrder[0]);
  });
});

describe("a top-up's Try Again is a linked retry (round 13 on #1568)", () => {
  const failedTopUp = (overrides = {}) => {
    const state = payState();
    state.operation = {
      id: 12,
      phase: 'failed',
      uncertain: false,
      error: "The top-up's transfer reverted on Gnosis Chain, so it added nothing.",
      request: { kind: 'deposit', amountPlur: '1000000000000000' },
      quote: null,
      retryOf: null,
      earlier: null,
      ...overrides,
    };
    return state;
  };

  test('Try Again repeats the operation on screen, and names it', async () => {
    const ctx = await load({ state: failedTopUp() });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Try Again');
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', amountPlur: '1000000000000000', retryOf: 12 });
  });

  test('a retry that added nothing while the top-up it repeats may still land: Check Deposit first, as a caution, and Try Again second, linked', async () => {
    const error =
      "The top-up's transfer reverted on Gnosis Chain, so it added nothing. The earlier top-up you retried may still land: check the chequebook deposit before you try again.";
    const ctx = await load({ state: failedTopUp({ id: 13, retryOf: 12, earlier: 'unconfirmed', error }) });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Try Again');
    expect(ctx.visible('publish-failed-uncertain')).toBe(true);
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toBe(error);
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', amountPlur: '1000000000000000', retryOf: 13 });
    expect(window.publishSetup.cancel).not.toHaveBeenCalled();
  });

  test('Check Deposit there opens the deposit, and arms nothing', async () => {
    const ctx = await load({ state: failedTopUp({ id: 13, retryOf: 12, earlier: 'unconfirmed' }) });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
    expect(window.publishSetup.arm).not.toHaveBeenCalled();
  });

  test('with the earlier top-up known to have added nothing, Try Again is first again', async () => {
    const ctx = await load({ state: failedTopUp({ id: 13, retryOf: 12, earlier: 'nothing' }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Try Again');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Cancel');
  });

  test.each([
    ['withdrawn before it was sent', { deposit: true, earlierLanded: true, withdrawn: true }, "Your earlier top-up of 0.1 xBZZ landed, so Freedom didn't send this retry."],
    ['sent, and it added nothing', { deposit: true, earlierLanded: true }, 'Your earlier top-up of 0.1 xBZZ landed, so this one, which didn\'t go through, isn\'t needed.'],
  ])('a retry done because the earlier top-up landed (%s): the done view says so, with no Try Again', async (_label, result, text) => {
    const state = failedTopUp({ id: 13, retryOf: 12, earlier: 'landed', phase: 'done', result, error: null });
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-setup-done')).toBe(true);
    expect(ctx.visible('publish-setup-failed')).toBe(false);
    expect(ctx.elements['publish-done-text'].textContent).toContain(text);
  });
});

describe('a swap that may still land (rounds 14–15 on #1568)', () => {
  const swapFailed = (pendingSwap) => {
    const state = payState();
    state.pendingSwap = pendingSwap;
    state.operation = {
      id: 11,
      phase: 'failed',
      uncertain: true,
      check: 'wallet',
      error: "Topping up the deposit failed while your Swarm node was swapping xDAI for xBZZ, and Freedom couldn't tell whether the swap went through.",
      request: { kind: 'deposit', amountPlur: '1000000000000000' },
      quote: null,
    };
    return state;
  };

  test('Check Node Wallet opens the Nodes card to the node wallet, and asks for nothing', async () => {
    const revealSwarmWallet = jest.fn();
    jest.doMock('./node-status.js', () => ({ revealSwarmWallet }));
    try {
      const ctx = await load({ state: swapFailed({ since: 1, until: Date.now() + 15 * 60_000 }) });
      await ctx.mod.openPublishSetup();
      expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Node Wallet');
      ctx.elements['publish-failed-retry'].dispatch('click');
      await flush();
      await flush();
      expect(ctx.visible('sidebar-publish-setup')).toBe(false);
      expect(revealSwarmWallet).toHaveBeenCalledTimes(1);
      expect(ctx.openChequebookDeposit).not.toHaveBeenCalled();
      expect(window.publishSetup.arm).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('./node-status.js');
    }
  });

  test('a screen left open across the hold end is drawn again: the label and the click change together (round 16)', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      for (const [kind, label] of [['deposit', 'Check Deposit'], ['buy', 'Check Storage']]) {
        const state = swapFailed({ since: 1, until: Date.now() + 1000 });
        state.operation.request = { kind };
        const ctx = await load({ state });
        // The hold's end from the clock as the test's load left it.
        state.pendingSwap.until = Date.now() + 1000;
        await ctx.mod.openPublishSetup();
        expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Node Wallet');
        jest.advanceTimersByTime(1100);
        expect(ctx.elements['publish-failed-retry'].textContent).toBe(label);
        ctx.elements['publish-failed-retry'].dispatch('click');
        await flush();
        await flush();
        if (kind === 'deposit') expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
        else expect(ctx.openStampManager).toHaveBeenCalledTimes(1);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test('a click just past the end, before the screen is drawn again, does what the button still says (round 17)', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    const revealSwarmWallet = jest.fn();
    jest.doMock('./node-status.js', () => ({ revealSwarmWallet }));
    try {
      const state = swapFailed({ since: 1, until: 0 });
      const ctx = await load({ state });
      state.pendingSwap.until = Date.now() + 1000;
      await ctx.mod.openPublishSetup();
      expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Node Wallet');
      // One millisecond past the end; the redraw comes 50 ms later.
      jest.advanceTimersByTime(1001);
      expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Node Wallet');
      ctx.elements['publish-failed-retry'].dispatch('click');
      await flush();
      await flush();
      expect(revealSwarmWallet).toHaveBeenCalledTimes(1);
      expect(ctx.openChequebookDeposit).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('./node-status.js');
      jest.useRealTimers();
    }
  });

  test("past the swap's hold, the label and the click agree: Check Deposit opens the deposit screen", async () => {
    const ctx = await load({ state: swapFailed(null) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
  });
});

describe('paying from the Freedom wallet', () => {
  async function openPay(options) {
    const ctx = await load({ state: payState(), ...options });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-setup-pay')).toBe(true);
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    return ctx;
  }

  test('tracks only a transaction that pays the node', async () => {
    const { emit } = await openPay();
    const paid = { chainId: 100, asset: null, to: NODE_WALLET, value: '450000000000000000' };

    emit('wallet:tx-success', { ...paid, hash: '0x01', to: OTHER });
    emit('wallet:tx-success', { ...paid, hash: '0x02', value: '100' });
    emit('wallet:tx-success', { ...paid, hash: '0x03', chainId: 1 });
    emit('wallet:tx-success', { ...paid, hash: '0x04', asset: '0xtoken' });
    expect(window.publishSetup.trackFundingTx).not.toHaveBeenCalled();

    emit('wallet:tx-success', {
      ...paid,
      hash: '0x05',
      to: NODE_WALLET.toUpperCase().replace('0X', '0x'),
    });
    expect(window.publishSetup.trackFundingTx).toHaveBeenCalledWith('0x05');
  });

  test('a transaction outside the pay step is not tracked', async () => {
    const { emit } = await load({ state: payState() });
    emit('wallet:tx-success', {
      hash: '0x01',
      chainId: 100,
      asset: null,
      to: NODE_WALLET,
      value: '450000000000000000',
    });
    expect(window.publishSetup.trackFundingTx).not.toHaveBeenCalled();
  });

  test('comes back after Send closes', async () => {
    const { openSend, visible } = await openPay();
    expect(visible('sidebar-publish-setup')).toBe(false);

    openSend.mock.calls[0][0].onClose({ handedOff: false });
    await jest.advanceTimersByTimeAsync(0);
    expect(visible('sidebar-publish-setup')).toBe(true);
  });

  test('stays away when a Safe send hands the sidebar to its signing board', async () => {
    const { openSend, visible } = await openPay();

    // send.js closes with handedOff, then the board takes the sidebar.
    // The close alone settles it: no timer is left to race the board.
    openSend.mock.calls[0][0].onClose({ handedOff: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  test('stays away when another screen took the sidebar before the timer', async () => {
    const { openSend, visible, identityView } = await openPay();

    openSend.mock.calls[0][0].onClose({ handedOff: false });
    identityView.classList.add('hidden');
    await jest.advanceTimersByTimeAsync(0);
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  test('does not paint over a Safe board that openSend opened instead', async () => {
    const ctx = await load({
      state: payState(),
      openSendResult: { opened: false, reason: 'This Safe already has a transaction waiting.' },
    });
    await ctx.mod.openPublishSetup();
    ctx.openSend.mockImplementation(async () => {
      ctx.identityView.classList.add('hidden'); // the board's open
      return { opened: false, reason: 'This Safe already has a transaction waiting.' };
    });
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
  });
});

describe('finished operations and refusals', () => {
  const finished = (phase, extra = {}) => ({
    canBuy: true,
    readiness: readiness('ready'),
    plans: [],
    operation: {
      id: 7,
      phase,
      kind: 'extend',
      request: { kind: 'extend', batchId: 'a'.repeat(64), days: 30, depth: null },
      result: phase === 'done' ? { batchId: 'a'.repeat(64) } : null,
      error: phase === 'failed' ? 'The extension failed.' : null,
      ...extra,
    },
  });

  test.each(['done', 'failed'])(
    'leaving a %s result the user saw dismisses it, and only that one',
    async (phase) => {
      const { mod, elements, visible } = await load({ state: finished(phase) });
      window.publishSetup.dismiss.mockResolvedValue({ ok: true });
      await mod.openPublishSetup();
      expect(visible(`publish-setup-${phase}`)).toBe(true);

      elements['publish-setup-back'].dispatch('click');
      expect(window.publishSetup.dismiss).toHaveBeenCalledWith(7);
      // A dismissal, not a cancel: main keeps the result while another
      // window's setup screen still shows it.
      expect(window.publishSetup.cancel).not.toHaveBeenCalled();
    }
  );

  test('a result this window left stays hidden here while main still holds it', async () => {
    const state = finished('failed', { uncertain: true });
    const { mod, elements, visible } = await load({ state });
    // Main keeps the operation: another window is showing it.
    window.publishSetup.dismiss.mockResolvedValue({ ok: true, state });
    await mod.openPublishSetup();
    expect(visible('publish-setup-failed')).toBe(true);

    elements['publish-setup-back'].dispatch('click');
    await flush();
    await mod.openPublishSetup();
    expect(visible('publish-setup-failed')).toBe(false);
    expect(visible('publish-setup-ready')).toBe(true);

    // A new operation armed later shows as usual.
    window.publishSetup.getState.mockResolvedValue({
      ...state,
      operation: { ...state.operation, id: 8, phase: 'failed', uncertain: false },
    });
    await mod.openPublishSetup();
    expect(visible('publish-setup-failed')).toBe(true);
  });

  test('leaving the pay step keeps the purchase armed', async () => {
    const { mod, elements } = await load({
      state: { ...payState(), operation: { ...payState().operation, id: 3 } },
    });
    await mod.openPublishSetup();
    elements['publish-setup-back'].dispatch('click');
    expect(window.publishSetup.cancel).not.toHaveBeenCalled();
  });

  test('a refused Try Again says why over the failed view', async () => {
    const { mod, elements, visible } = await load({ state: finished('failed') });
    window.publishSetup.arm.mockResolvedValue({
      ok: false,
      error: 'Freedom is already buying storage. Wait for it to finish.',
    });
    await mod.openPublishSetup();
    expect(visible('publish-setup-error')).toBe(false);

    elements['publish-failed-retry'].dispatch('click');
    await flush();
    expect(visible('publish-setup-failed')).toBe(true);
    expect(visible('publish-setup-error')).toBe(true);
    expect(elements['publish-setup-error'].textContent).toBe(
      'Freedom is already buying storage. Wait for it to finish.'
    );
  });

  test('an opener’s refusal (storage, deposit screens) shows on arrival, and not on the next visit', async () => {
    const { mod, elements, visible } = await load({ state: payState() });
    await mod.openPublishSetup({ error: 'Your new storage is still reaching the network.' });
    expect(visible('publish-setup-error')).toBe(true);
    expect(elements['publish-setup-error'].textContent).toMatch(/still reaching/);

    mod.closePublishSetup();
    await mod.openPublishSetup();
    expect(visible('publish-setup-error')).toBe(false);
  });

  test('a stale "Send screen could not open" is gone on the next visit', async () => {
    const ctx = await load({
      state: payState(),
      openSendResult: { opened: false, reason: 'The Send screen could not open.' },
    });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.visible('publish-pay-wallet-error')).toBe(true);

    ctx.mod.closePublishSetup();
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-pay-wallet-error')).toBe(false);
  });

  test('a failed price fetch is retried once it is stale', async () => {
    const state = { canBuy: true, readiness: readiness('needs-storage'), plans: [] };
    const { mod } = await load({ state });
    window.publishSetup.getPlans.mockRejectedValueOnce(new Error('node busy'));
    await mod.openPublishSetup();
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);

    // The next state push re-renders; a fresh failure is not refetched yet.
    const push = window.publishSetup.onState.mock.calls[0][0];
    push(state);
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);

    jest.setSystemTime(Date.now() + 10_000);
    push(state);
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(2);
  });
});

describe('custom size and duration (#1257)', () => {
  const SIZES = [
    { depth: 19, usableBytes: 112_060_000 },
    { depth: 20, usableBytes: 687_620_000 },
    { depth: 23, usableBytes: 19_940_000_000 },
  ];
  const plansState = () => ({
    canBuy: true,
    readiness: readiness('needs-storage'),
    plans: [],
    sizes: SIZES,
    maxDays: 3650,
  });

  async function openCustom() {
    const ctx = await load({ state: plansState() });
    // The price names the request it was for, so a test can tell replies apart.
    window.publishSetup.quote = jest.fn(async ({ depth, days }) => ({
      request: { kind: 'buy', depth, days },
      quote: { price: { display: `${depth}/${days}` } },
      error: null,
    }));
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    await flush();
    const el = (id) => ctx.elements[`publish-custom${id}`];
    el('').open = true;
    el('').dispatch('toggle');
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    const type = async (days) => {
      el('-days').value = days;
      el('-days').dispatch('input');
      await jest.advanceTimersByTimeAsync(400);
      await flush();
    };
    return { ...ctx, el, type };
  }

  test('prices the default choice when opened, and buys exactly that', async () => {
    const { el } = await openCustom();
    expect(el('-size').children.map((o) => [o.value, o.textContent])).toEqual([
      ['19', 'Depth 19 · up to 112 MB'],
      ['20', 'Depth 20 · up to 688 MB'],
      ['23', 'Depth 23 · up to 19.9 GB'],
    ]);
    expect(el('-size').value).toBe('20');
    expect(window.publishSetup.quote).toHaveBeenCalledWith({ kind: 'buy', depth: 20, days: 30 });
    expect(el('-label').textContent).toBe('Custom · 20/30 xDAI');
    expect(el('-desc').textContent).toBe('Up to 688 MB for 1 month');
    expect(el('-choice').disabled).toBe(false);

    el('-choice').dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'buy', depth: 20, days: 30 });
  });

  test('a new size or number of days drops the old price until the new one arrives', async () => {
    const { el, type } = await openCustom();

    el('-size').value = '23';
    el('-size').dispatch('change');
    expect(el('-label').textContent).toBe('Custom · …');
    expect(el('-choice').disabled).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(el('-label').textContent).toBe('Custom · 23/30 xDAI');

    // Priced once typing pauses, not on every keystroke.
    el('-days').value = '4';
    el('-days').dispatch('input');
    el('-days').value = '45';
    el('-days').dispatch('input');
    await jest.advanceTimersByTimeAsync(400);
    await flush();
    expect(window.publishSetup.quote).toHaveBeenLastCalledWith({
      kind: 'buy',
      depth: 23,
      days: 45,
    });
    expect(window.publishSetup.quote).not.toHaveBeenCalledWith({
      kind: 'buy',
      depth: 23,
      days: 4,
    });
    expect(el('-desc').textContent).toBe('Up to 19.9 GB for 45 days');

    await type('400');
    expect(el('-label').textContent).toBe('Custom · 23/400 xDAI');
  });

  test('a number of days out of range says so and prices nothing', async () => {
    const { el, type } = await openCustom();
    const calls = window.publishSetup.quote.mock.calls.length;

    for (const days of ['0', '3651', '1.5', 'ten']) {
      await type(days);
      expect(el('-days-error').textContent).toBe('Enter a whole number of days from 1 to 3650.');
      expect(el('-days-error').classList.contains('hidden')).toBe(false);
      expect(el('-days').classList.contains('error')).toBe(true);
      expect(el('-choice').disabled).toBe(true);
    }
    // Clearing the field is not an error yet.
    await type('');
    expect(el('-days-error').classList.contains('hidden')).toBe(true);
    expect(el('-label').textContent).toBe('Custom');
    expect(window.publishSetup.quote.mock.calls.length).toBe(calls);
  });

  test("the node's refusal shows under the choice, and a late reply is dropped", async () => {
    const { el, type } = await openCustom();
    window.publishSetup.quote.mockResolvedValueOnce({
      request: null,
      quote: null,
      error: 'Getting a price failed on Gnosis Chain: rpc error',
    });
    await type('7');
    expect(el('-error').textContent).toBe('Getting a price failed on Gnosis Chain: rpc error');
    expect(el('-error').classList.contains('hidden')).toBe(false);
    expect(el('-choice').disabled).toBe(true);

    let answer;
    window.publishSetup.quote.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await type('8');
    await type('9');
    answer({ quote: { price: { display: 'stale' } }, error: null });
    await flush();
    expect(el('-label').textContent).toBe('Custom · 20/9 xDAI');
    expect(el('-error').classList.contains('hidden')).toBe(true);
  });

  test('a failed price is asked again once it is stale, like the plan list', async () => {
    const { el, type } = await openCustom();
    window.publishSetup.quote.mockResolvedValueOnce({
      request: null,
      quote: null,
      error: 'The Swarm node is still starting.',
    });
    await type('7');
    expect(el('-error').textContent).toBe('The Swarm node is still starting.');
    const calls = window.publishSetup.quote.mock.calls.length;

    // A state push right away does not ask again; one 10 s later does.
    const push = window.publishSetup.onState.mock.calls[0][0];
    push(plansState());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(window.publishSetup.quote.mock.calls.length).toBe(calls);

    jest.setSystemTime(Date.now() + 10_000);
    push(plansState());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(window.publishSetup.quote.mock.calls.length).toBe(calls + 1);
    expect(window.publishSetup.quote).toHaveBeenLastCalledWith({ kind: 'buy', depth: 20, days: 7 });
    expect(el('-label').textContent).toBe('Custom · 20/7 xDAI');
    expect(el('-error').classList.contains('hidden')).toBe(true);
    expect(el('-choice').disabled).toBe(false);
  });

  test('opened before the sizes arrive, it prices nothing until they do', async () => {
    const ctx = await load({ state: { ...plansState(), sizes: [] } });
    window.publishSetup.quote = jest.fn(async ({ depth, days }) => ({
      quote: { price: { display: `${depth}/${days}` } },
      error: null,
    }));
    await ctx.mod.openPublishSetup();
    await flush();
    const el = (id) => ctx.elements[`publish-custom${id}`];
    el('').open = true;
    el('').dispatch('toggle');
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(window.publishSetup.quote).not.toHaveBeenCalled();
    expect(el('-error').classList.contains('hidden')).toBe(true);
    expect(el('-label').textContent).toBe('Custom');

    const push = window.publishSetup.onState.mock.calls[0][0];
    push(plansState());
    await jest.advanceTimersByTimeAsync(0);
    await flush();
    expect(window.publishSetup.quote).toHaveBeenCalledTimes(1);
    expect(window.publishSetup.quote).toHaveBeenCalledWith({ kind: 'buy', depth: 20, days: 30 });
    expect(el('-label').textContent).toBe('Custom · 20/30 xDAI');
  });

  test('reopening the screen starts the form over', async () => {
    const { mod, el, type } = await openCustom();
    el('-size').value = '23';
    await type('90');
    mod.closePublishSetup();
    await mod.openPublishSetup();
    expect(el('').open).toBe(false);
    expect(el('-days').value).toBe('30');
    expect(el('-size').value).toBe('20');
    expect(el('-label').textContent).toBe('Custom');
  });
});

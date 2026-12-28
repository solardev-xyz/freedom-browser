/**
 * The publish setup screen's own routing: which view a readiness state
 * shows, and how the pay step hands over to the Send screen and back.
 */

const NODE_WALLET = '0x2222222222222222222222222222222222222222';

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
  removeAttribute(name) {
    if (name === 'src') delete this.src;
  }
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
    // Freedom's own node, running: the only one a pay step pays (#1571).
    node: { status: 'running', registryMode: 'bundled' },
    canBuy: true,
    readiness: readiness('needs-storage'),
    plans: [],
    operation: {
      id: 30,
      // Main's word that this is a figure to pay now (its node, running, the vault's own key).
      payable: true,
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

async function load({ state, openSendResult = { opened: true }, content = null }) {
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
      arm: jest.fn(),
      cancel: jest.fn(),
      dismiss: jest.fn(),
    },
  };

  const identityView = new FakeElement();
  const walletState = { identityView };
  const openSend = jest.fn().mockResolvedValue(openSendResult);
  const takeSidebar = jest.fn(() => { identityView.classList.add('hidden'); return true; });
  jest.doMock('./wallet-state.js', () => ({ walletState, registerScreenHider: jest.fn(), takeSidebar }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false }));
  jest.doMock('./send.js', () => ({ openSend }));
  const openChequebookDeposit = jest.fn();
  jest.doMock('./chequebook-deposit.js', () => ({ openChequebookDeposit }));
  // A drawn QR, as receive.js gives one; a test may hold it.
  const generateThemedQr = jest.fn().mockResolvedValue('data:image/png;base64,QR');
  jest.doMock('./receive.js', () => ({ generateThemedQr }));
  const openStampManager = jest.fn();
  jest.doMock('./stamp-manager.js', () => ({ openStampManager }));
  jest.doMock('./funding-actions.js', () => ({
    GNOSIS_CHAIN_ID: 100,
    XDAI_TOKEN_KEY: '100:native',
  }));
  const openOrFocusInternalPage = jest.fn();
  jest.doMock('../tabs.js', () => ({ createTab: jest.fn(), openOrFocusInternalPage }));
  jest.doMock('../sidebar.js', () => ({ isVisible: () => true }));

  if (content) {
    const screen = global.document.getElementById('sidebar-publish-setup');
    screen.querySelector = (selector) => (selector === '.subscreen-content' ? content : null);
  }

  const mod = await import('./publish-setup.js');
  mod.initPublishSetup();
  const visible = (id) => !elements[id].classList.contains('hidden');
  const emit = (type, detail) => (windowListeners[type] || []).forEach((fn) => fn({ detail }));
  // Main pushes a new state, as its onState subscription delivers it.
  const emitState = (next) => window.publishSetup.onState.mock.calls[0][0](next);
  return { mod, elements, identityView, takeSidebar, openSend, openChequebookDeposit, openStampManager, openOrFocusInternalPage, generateThemedQr, visible, emit, emitState };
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
  // Round 29: the core gives one reason for no storage and too little room,
  // so that attempt's failure is said as no suitable batch, never a size.
  test('a site whose write found no suitable batch is told so, not "Ready to publish" nor a size', async () => {
    const { mod, elements, visible } = await load({
      state: { canBuy: true, readiness: readiness('ready'), plans: [] },
    });
    await mod.openPublishSetup({ origin: 'app.eth', reason: 'no-usable-stamps' });
    expect(visible('publish-setup-ready')).toBe(true);
    expect(visible('publish-setup-origin')).toBe(true);
    expect(elements['publish-setup-origin-text'].textContent).toBe(
      "app.eth couldn't publish: no suitable storage batch was available for that attempt."
    );
    expect(elements['publish-setup-ready-text'].textContent).toBe('Storage shows each batch and its room now.');
    expect(elements['publish-setup-ready-text'].textContent).not.toMatch(/too big|more than|buy more/i);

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

  // Round 28: main's readiness action decides, for a site's request too: a
  // batch that exists but can't take uploads is Storage's, with Buy More
  // Storage the explicit way to plans.
  test("a batch that exists but can't take uploads opens on its message and Manage Storage, a site's request included; Buy More Storage still reaches the plans", async () => {
    const exists = { canBuy: true, readiness: { ...readiness('needs-storage'), action: 'storage', message: "None of your storage can be used to publish now. Storage shows each batch's state." }, plans: [] };
    const { mod, elements, visible, openStampManager } = await load({ state: exists });
    await mod.openPublishSetup({ origin: 'app.eth', reason: 'no-usable-stamps' });
    expect(visible('publish-setup-plans')).toBe(false);
    expect(visible('publish-setup-ready')).toBe(true);
    expect(elements['publish-setup-ready-text'].textContent).toBe("None of your storage can be used to publish now. Storage shows each batch's state.");
    elements['publish-setup-manage'].dispatch('click');
    expect(openStampManager).toHaveBeenCalled();
    await mod.openPublishSetup({ plans: true });
    expect(visible('publish-setup-plans')).toBe(true);
    // No batches at all: what the node lists now first, and the plans as an
    // explicit choice (round 30), a site's request included.
    const NONE = 'Your node lists no storage for this wallet now. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';
    const none = await load({ state: { canBuy: true, readiness: { ...readiness('needs-storage'), action: 'none-listed', message: NONE }, plans: [] } });
    await none.mod.openPublishSetup({ origin: 'app.eth', reason: 'no-usable-stamps' });
    expect(none.visible('publish-setup-plans')).toBe(false);
    expect(none.visible('publish-setup-ready')).toBe(true);
    expect(none.elements['publish-setup-ready-text'].textContent).toBe(NONE);
    expect(none.elements['publish-setup-buy-more'].textContent).toBe('See Storage Plans');
    none.elements['publish-setup-manage'].dispatch('click');
    expect(none.openStampManager).toHaveBeenCalled();
    await none.mod.openPublishSetup();
    none.elements['publish-setup-buy-more'].dispatch('click');
    expect(none.visible('publish-setup-plans')).toBe(true);
    // No warning on them: what was said came first.
    expect(none.visible('publish-setup-plans-warning')).toBe(false);
  });

  // Round 29: the node's own 501 on the account read, said as what it can't
  // provide; and the plans intro promises no swap.
  test("a node that can't provide what buying needs is said so, and the plans intro promises no swap", async () => {
    const { mod, elements } = await load({ state: { canBuy: true, readiness: readiness('connecting'), account: { storage: 'no-chain' }, plans: [] } });
    await mod.openPublishSetup();
    expect(elements['publish-setup-node-text'].textContent).toBe("Your Swarm node reports it can't provide what buying storage needs, so Freedom can't buy storage through it.");
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
    const intro = /<div class="hidden" id="publish-setup-plans">[\s\S]*?<p class="publish-setup-intro">([\s\S]*?)<\/p>/.exec(html)[1].replace(/\s+/g, ' ').trim();
    // What is sent, and its rounding, never "once" (round 34).
    expect(intro).toBe("Pick a storage plan. Freedom reads its price for your node, counting what the node's wallet already holds; anything missing is sent in xDAI, rounded up to the cent.");
    const note = /<p class="publish-custom-note">([\s\S]*?)<\/p>/.exec(html)[1].replace(/\s+/g, ' ').trim();
    expect(note).toBe("Sizes are Swarm's estimates of what a batch holds. Each size up doubles the storage's price for the same days.");
  });

  // Round 29: a purchase that may have paid for a batch the node doesn't
  // list, or a search that couldn't finish: a check first, the plans only as
  // an explicit choice, with the warning there too.
  test.each([
    ['unresolved', { unresolvedPurchase: 'A storage purchase of this wallet may have been paid, and Freedom can\'t confirm whether it produced a batch. A restart makes the node look again for storage it owns; Storage shows what it lists.' }, 'A storage purchase of this wallet may have been paid, and Freedom can\'t confirm whether it produced a batch. A restart makes the node look again for storage it owns; Storage shows what it lists.'],
    ['check-scan', { scanStalled: true, searchStalledMessage: 'The Swarm node could not finish looking for storage this wallet already owns.' }, 'The Swarm node could not finish looking for storage this wallet already owns.'],
  ])('readiness %s opens on a check, and its plans only by choice, with the warning', async (action, facts, warning) => {
    const state = { canBuy: true, readiness: { ...readiness('needs-storage'), action, message: warning, ...facts }, plans: [] };
    const { mod, elements, visible } = await load({ state });
    await mod.openPublishSetup();
    expect(visible('publish-setup-plans')).toBe(false);
    expect(visible('publish-setup-ready')).toBe(true);
    expect(elements['publish-setup-ready-text'].textContent).toBe(warning);
    // A plain action, never "anyway" (round 35).
    expect(elements['publish-setup-buy-more'].textContent).toBe('See Storage Plans');
    elements['publish-setup-buy-more'].dispatch('click');
    expect(visible('publish-setup-plans')).toBe(true);
    expect(visible('publish-setup-plans-warning')).toBe(true);
    expect(elements['publish-setup-plans-warning-text'].textContent).toBe(warning);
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

  // Round 31, blocker 1: only a full batch listed, the search done. The
  // check view says a site's storage can still appear, the plans carry it,
  // and once a batch with room appears (a site's, found meanwhile) the plans
  // give way to the ready view rather than stay up as advice for an
  // inventory that changed. Plans chosen while room was listed stay.
  test('a full inventory: the caveat before and on the plans, which give way once room appears', async () => {
    const SITE = 'Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';
    const full = { canBuy: true, readiness: { ...readiness('needs-storage'), action: 'storage', message: `Your storage is full. ${SITE} Storage shows your batches.`, siteStorageCaveat: SITE, roomListed: false }, plans: [] };
    const { mod, elements, visible, emitState } = await load({ state: full });
    await mod.openPublishSetup();
    expect(visible('publish-setup-ready')).toBe(true);
    expect(elements['publish-setup-ready-text'].textContent).toContain(SITE);
    expect(elements['publish-setup-buy-more'].textContent).toBe('See Storage Plans');
    elements['publish-setup-buy-more'].dispatch('click');
    expect(visible('publish-setup-plans')).toBe(true);
    expect(visible('publish-setup-plans-warning')).toBe(true);
    expect(elements['publish-setup-plans-warning-text'].textContent).toBe(SITE);
    // B appears: room listed, the plans give way.
    emitState({ canBuy: true, readiness: { ...readiness('ready'), roomListed: true }, plans: [] });
    expect(visible('publish-setup-plans')).toBe(false);
    expect(visible('publish-setup-ready')).toBe(true);
    expect(elements['publish-setup-buy-more'].textContent).toBe('Buy More Storage');
    // Chosen with room listed, they stay through a later push.
    elements['publish-setup-buy-more'].dispatch('click');
    expect(visible('publish-setup-plans')).toBe(true);
    expect(visible('publish-setup-plans-warning')).toBe(false);
    emitState({ canBuy: true, readiness: { ...readiness('ready'), roomListed: true }, plans: [] });
    expect(visible('publish-setup-plans')).toBe(true);
  });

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
  // Round 33: the deposit a price includes is said as included, never as
  // something that happens once.
  test("a price's chequebook deposit is said as what it includes", async () => {
    const state = payState();
    state.operation = { ...state.operation, quote: { ...state.operation.quote, depositXbzz: '0.001' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-pay-deposit-text'].textContent).toBe("Includes 0.001 xBZZ for your node's chequebook deposit, which pays other nodes for your uploads' bandwidth. It stays yours until it is spent.");
  });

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

  test.each([
    ["Freedom's node stopped", { status: 'stopped', registryMode: 'bundled' }],
    ['its registry cleared', { status: 'stopped', registryMode: 'none' }],
    ['a start deciding', { status: 'starting', registryMode: 'none' }],
    ['a node Freedom does not run', { status: 'running', registryMode: 'external' }],
  ])('round 13, finding 4: with %s, a figure the last state still holds offers no amount, QR or way to pay', async (_label, node) => {
    const ctx = await load({ state: { ...payState(), node } });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('Getting a price…');
    expect(ctx.elements['publish-pay-wallet'].disabled).toBe(true);
    expect(ctx.elements['publish-pay-copy'].disabled).toBe(true);
    expect(ctx.elements['publish-pay-fund-link'].disabled).toBe(true);
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.openSend).not.toHaveBeenCalled();
  });

  // Round 35: main withdrew the ask (a newer read differed from the figures
  // it was built on): its notice, and no amount, QR or way to pay until the
  // fresh ask.
  test('round 35: an ask main withdrew shows that the figures changed, and no amount, QR or way to pay', async () => {
    const state = payState();
    state.operation = { ...state.operation, phase: 'quoting', payable: false, quote: null, notice: 'The figures changed — review again.' };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-pay-status'].textContent).toBe('The figures changed — review again.');
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('Getting a price…');
    // Its "Send to your Swarm node" label goes with the instructions (round 36).
    expect(ctx.visible('publish-pay-amount-label')).toBe(false);
    expect(ctx.elements['publish-pay-wallet'].disabled).toBe(true);
    expect(ctx.elements['publish-pay-fund-link'].disabled).toBe(true);
    expect(ctx.visible('publish-pay-instructions')).toBe(false);
  });

  test('awaiting funds with a shortfall: the amount and the ways to pay', async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('0.45 xDAI, rounded up to the cent');
    expect(ctx.visible('publish-pay-amount-label')).toBe(true);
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
    state.operation = { id: 9, phase: 'failed', outcome: 'may-have-gone-out', error: "Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out.", request: { kind: 'deposit', amountPlur: '1000000000000000' }, quote: null };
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

describe("a top-up's Try Again, and a payment an open one stopped (#1571)", () => {
  const failedTopUp = (overrides = {}) => {
    const state = payState();
    state.operation = {
      id: 12,
      phase: 'failed',
      outcome: 'nothing-sent',
      blocked: false,
      error: "Topping up the deposit: your Swarm node refused it (HTTP 400). Nothing was sent for this purchase.",
      request: { kind: 'deposit', amountPlur: '1000000000000000' },
      quote: null,
      ...overrides,
    };
    return state;
  };
  const STOPPING = { id: `deposit|run:1|#1|0x${'7'.repeat(64)}`, kind: 'deposit', amountPlur: '1000000000000000', amountWei: null, at: Date.now(), hash: `0x${'7'.repeat(64)}` };
  const OPEN_PAYMENTS =
    "A top-up your node started is waiting for confirmation, and the balance can't tell whether it went through. Check the chequebook deposit, which lists it: another top-up waits until Freedom confirms it, or until you say there that you checked.";

  test('Try Again, on a failure that sent nothing, repeats the operation on screen', async () => {
    const ctx = await load({ state: failedTopUp() });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Try Again');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Cancel');
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    // Bound to the failed result shown: main repeats its own request (round 24).
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ tryAgain: 12 });
  });

  test("a plain failure's Cancel leaves the failure on screen at once, also when main keeps it for another window and pushes nothing (round 20)", async () => {
    const ctx = await load({ state: failedTopUp({ error: 'The node refused it.', request: { kind: 'buy', planId: 'starter' } }) });
    window.publishSetup.dismiss.mockResolvedValue({ ok: true, state: failedTopUp({ error: 'The node refused it.', request: { kind: 'buy', planId: 'starter' } }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-setup-failed')).toBe(true);
    ctx.elements['publish-failed-cancel'].dispatch('click');
    expect(ctx.visible('publish-setup-failed')).toBe(false);
    await flush();
    expect(ctx.visible('publish-setup-failed')).toBe(false);
  });

  // Round 25: an obsolete click leaves no note of its own; the view is
  // drawn again from main's state.
  test("a Try Again main calls obsolete draws the view again from main's state, with no note of its own", async () => {
    const ctx = await load({ state: failedTopUp() });
    window.publishSetup.arm.mockResolvedValue({ ok: false, stale: true, error: 'That result changed before Try Again reached Freedom. Check the screen again.' });
    await ctx.mod.openPublishSetup();
    const reads = window.publishSetup.getState.mock.calls.length;
    // Main shows a newer purchase now.
    window.publishSetup.getState.mockResolvedValue({ ...payState(), operation: { ...payState().operation, id: 99 } });
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(window.publishSetup.getState.mock.calls.length).toBe(reads + 1);
    expect(ctx.visible('publish-setup-error')).toBe(false);
    expect(ctx.visible('publish-setup-failed')).toBe(false);
  });

  test('a plain failure\'s Cancel leaves that result by its id, never whichever purchase main has now (round 19)', async () => {
    const ctx = await load({ state: failedTopUp({ error: 'The node refused it.', request: { kind: 'buy', planId: 'starter' } }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Cancel');
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.dismiss).toHaveBeenCalledWith(12);
    expect(window.publishSetup.cancel).not.toHaveBeenCalled();
  });

  test('stopped by an open top-up: it is listed, Check Deposit first, and "I checked, continue anyway" second, which acknowledges exactly the listed ids', async () => {
    const ctx = await load({ state: failedTopUp({ id: 13, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] }) });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('I checked, continue anyway');
    expect(ctx.visible('publish-failed-uncertain')).toBe(true);
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toMatch(
      new RegExp(`^${OPEN_PAYMENTS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} A top-up of 0\\.1 xBZZ started at \\d{2}:\\d{2} \\(0x77777777…7777\\), waiting for confirmation\\.`)
    );
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ tryAgain: 13, acknowledged: [STOPPING.id] });
    expect(window.publishSetup.cancel).not.toHaveBeenCalled();
  });

  test('a retry refused on payments the screen did not list: they join the list, and the next click acknowledges all of them (round 10)', async () => {
    const OTHER = { ...STOPPING, id: `deposit|run:1|#2|0x${'8'.repeat(64)}`, hash: `0x${'8'.repeat(64)}`, at: STOPPING.at + 1 };
    const state = failedTopUp({ id: 13, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] });
    state.payments = { open: [STOPPING, OTHER], notes: [], landed: null };
    const ctx = await load({ state });
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, blocked: true, error: OPEN_PAYMENTS, open: [OTHER] });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenLastCalledWith({ tryAgain: 13, acknowledged: [STOPPING.id] });
    // Both listed now; one click covers both.
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toContain('0x88888888…8888');
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenLastCalledWith({ tryAgain: 13, acknowledged: [STOPPING.id, OTHER.id] });
  });

  test.each([
    ['the panel approves', { phase: 'done', result: { deposit: true, pending: true } }],
    ['the panel rejects', null],
  ])('a payment that may have gone out, then a new purchase refused on open payments: it enters review with the list, and "I checked" acknowledges what is drawn; %s (round 24)', async (_label, after) => {
    const state = failedTopUp({ id: 21, outcome: 'may-have-gone-out', error: "Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out." });
    state.payments = { open: [STOPPING], notes: [], landed: null };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    // No Try Again: a new purchase, a request of its own.
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Start a New Purchase');
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenLastCalledWith({ kind: 'deposit', amountPlur: '1000000000000000' });
    // In review now, though the result wasn't blocked: the list, and the button that acknowledges it.
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('I checked, continue anyway');
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toContain('0x77777777…7777');
    window.publishSetup.arm.mockResolvedValueOnce({ ok: true });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenLastCalledWith({ kind: 'deposit', amountPlur: '1000000000000000', acknowledged: [STOPPING.id] });
    // Main then asks the panel; its answer is the next state.
    const next = { ...state, operation: after ? { ...state.operation, id: 22, ...after, error: null, outcome: 'done' } : null };
    ctx.emitState(next);
    expect(window.publishSetup.arm).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['confirmed', { open: [], notes: [], landed: null }],
    ['past its day', { open: [], notes: [STOPPING], landed: null }],
  ])('a payment the refusal named that is %s before the click: the review ends, and a new purchase goes plain (round 11)', async (_label, payments) => {
    const state = failedTopUp({ id: 23, outcome: 'may-have-gone-out', error: "Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out." });
    state.payments = { open: [STOPPING], notes: [], landed: null };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('I checked, continue anyway');
    ctx.emitState({ ...state, payments });
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Start a New Purchase');
    expect(ctx.visible('publish-setup-error')).toBe(false);
    window.publishSetup.arm.mockResolvedValueOnce({ ok: true });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenLastCalledWith({ kind: 'deposit', amountPlur: '1000000000000000' });
  });

  test('round 12, finding 7: a refused start whose result changes before the next click no longer stands above it', async () => {
    const state = failedTopUp({ id: 25, outcome: 'may-have-gone-out', error: "Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out." });
    state.payments = { open: [STOPPING], notes: [], landed: null };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    // Listed on the result itself, live, with no note of main's prose.
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toContain('0x77777777…7777');
    expect(ctx.visible('publish-setup-error')).toBe(false);
    // The same operation in another phase. Another payment the refusal
    // named is still open, so only the result changed.
    ctx.emitState({ ...state, operation: { ...state.operation, phase: 'done', outcome: 'done', error: null, result: { deposit: true } } });
    expect(ctx.visible('publish-setup-done')).toBe(true);
    expect(ctx.visible('publish-setup-error')).toBe(false);
    // And a result that goes away takes the refusal with it.
    ctx.emitState(state);
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, blocked: true, error: OPEN_PAYMENTS, open: [STOPPING] });
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toContain('0x77777777…7777');
    ctx.emitState({ ...state, operation: null });
    expect(ctx.visible('publish-setup-error')).toBe(false);
  });

  // Round 25: a refusal another screen hands over carries the live ids of
  // the payments it was refused on, listed here until none applies.
  test("a start Check Deposit or Storage had refused on open payments is listed live on Setup, never as main's prose, and goes once they settle", async () => {
    const state = { ...payState(), operation: null, payments: { open: [STOPPING], notes: [], landed: null } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup({ open: [STOPPING.id] });
    expect(ctx.visible('publish-setup-error')).toBe(true);
    expect(ctx.elements['publish-setup-error'].textContent).toMatch(/^Freedom didn't start it: another payment is waiting for confirmation\. A top-up of 0\.1 xBZZ started at \d{2}:\d{2} \(0x77777777…7777\), waiting for confirmation\./);
    ctx.emitState({ ...state, payments: { open: [], notes: [], landed: null } });
    expect(ctx.visible('publish-setup-error')).toBe(false);
  });

  // Round 26: a cached list from before the refusal clears nothing; main's
  // state for this visit decides.
  test('a refusal handed over is kept until main\'s state for this visit is in, even over an older cached list without its payment', async () => {
    const state = { ...payState(), operation: null, payments: { open: [STOPPING], notes: [], landed: null } };
    const ctx = await load({ state });
    ctx.emitState({ ...state, payments: { open: [], notes: [], landed: null } });
    await ctx.mod.openPublishSetup({ open: [STOPPING.id] });
    expect(ctx.visible('publish-setup-error')).toBe(true);
    expect(ctx.elements['publish-setup-error'].textContent).toContain('0x77777777…7777');
  });

  // Round 27: a result carries its own transactions, said beside its words.
  test("a failed result shows its own transactions: amount, account, hash and verified state; a pending top-up's done view too", async () => {
    const tx = { kind: 'deposit', amount: '1000000000000000', hash: `0x${'7'.repeat(64)}`, wallet: '0x' + '22'.repeat(20), chequebook: '0x' + '33'.repeat(20), sent: true, state: 'reverted' };
    const ctx = await load({ state: failedTopUp({ outcome: 'may-have-gone-out', error: 'Your Swarm node answered the top-up as done. A payment for this purchase may have gone out.', transactions: [tx] }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toBe("Your Swarm node answered the top-up as done. A payment for this purchase may have gone out. Its transactions: A top-up of 0.1 xBZZ from 0x2222…2222 to chequebook 0x3333…3333 (0x77777777…7777): reverted, by its verified receipt, so its amount didn't move.");
    const done = await load({ state: failedTopUp({ phase: 'done', outcome: 'done', error: null, result: { deposit: true, pending: true }, transactions: [{ ...tx, state: 'waiting' }, { kind: 'swap', amount: '432000000000000000', hash: null, wallet: tx.wallet, chequebook: null, sent: false, state: 'not-sent' }] }) });
    await done.mod.openPublishSetup();
    expect(done.elements['publish-done-text'].textContent).toBe("Your node answered the top-up of 0.1 xBZZ. Freedom hasn't verified its transfer yet. Its transactions: A top-up of 0.1 xBZZ from 0x2222…2222 to chequebook 0x3333…3333 (0x77777777…7777): sent, waiting for confirmation; A swap of 0.432 xDAI for xBZZ from 0x2222…2222: handed back, never sent by this purchase.");
  });

  // Round 28: a plain refusal tied to the result main named waits for this
  // visit's state: a cached older result says nothing of it.
  test('a refusal tied to a named result survives a cached different result until main\'s state for this visit is in', async () => {
    const pricing = { ...payState(), operation: { ...payState().operation, id: 31, phase: 'quoting', payable: false } };
    const cachedOther = { ...payState(), operation: { ...payState().operation, id: 30, phase: 'failed', outcome: 'nothing-sent', error: 'Old result.' } };
    const ctx = await load({ state: cachedOther });
    ctx.emitState(cachedOther);
    let answer;
    window.publishSetup.getState.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const opening = ctx.mod.openPublishSetup({ error: 'Freedom is already buying storage. Wait for it to finish.', about: { id: 31, phase: 'quoting' } });
    expect(ctx.visible('publish-setup-error')).toBe(true);
    answer(pricing);
    await opening;
    expect(ctx.visible('publish-setup-error')).toBe(true);
    expect(ctx.elements['publish-setup-error'].textContent).toBe('Freedom is already buying storage. Wait for it to finish.');
  });

  // Round 28: a blocking payment is listed with its account.
  test('a blocked result lists each payment with its account', async () => {
    const top = { ...STOPPING, wallet: '0x' + '22'.repeat(20), chequebook: '0x' + '33'.repeat(20) };
    const ctx = await load({ state: failedTopUp({ blocked: true, open: [top], error: 'A top-up your node started is waiting for confirmation. Nothing was sent for this purchase.' }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toMatch(/A top-up of 0\.1 xBZZ into chequebook 0x3333…3333 started at \d{2}:\d{2} \(0x77777777…7777\), waiting for confirmation\./);
  });

  // Round 27: a read that failed is no state of main's for this visit; a
  // push since is.
  test("a refusal handed over isn't cleared by an older cached list when main's read fails; a push from main decides", async () => {
    const state = { ...payState(), operation: null, payments: { open: [STOPPING], notes: [], landed: null } };
    const ctx = await load({ state });
    ctx.emitState({ ...state, payments: { open: [], notes: [], landed: null } });
    window.publishSetup.getState.mockRejectedValueOnce(new Error('ipc gone'));
    await ctx.mod.openPublishSetup({ open: [STOPPING.id] });
    // Kept through the failed read, so main's push with the row lists it.
    ctx.emitState(state);
    expect(ctx.visible('publish-setup-error')).toBe(true);
    expect(ctx.elements['publish-setup-error'].textContent).toContain('0x77777777…7777');
    ctx.emitState({ ...state, payments: { open: [], notes: [], landed: null } });
    expect(ctx.visible('publish-setup-error')).toBe(false);
  });

  // Round 27: a plain refusal names the result it speaks of; one that
  // changed before this screen read main (a rejection in the panel) drops it.
  test('a plain refusal tied to a result that changed before the first read is never shown beside it', async () => {
    const pricing = { ...payState(), operation: { ...payState().operation, phase: 'quoting', payable: false } };
    const cancelled = { ...pricing, operation: { ...pricing.operation, phase: 'cancelled', outcome: 'may-have-gone-out', error: 'The purchase was cancelled. A payment for this purchase may have gone out.' } };
    const ctx = await load({ state: pricing });
    window.publishSetup.getState.mockResolvedValueOnce(cancelled);
    await ctx.mod.openPublishSetup({ error: 'The purchase on screen may have sent a payment. Cancel it first; its result then says where to check.', about: { id: pricing.operation.id, phase: 'quoting' } });
    expect(ctx.visible('publish-setup-error')).toBe(false);
    expect(ctx.visible('publish-setup-failed')).toBe(true);
  });

  // Round 26: a plain refusal another screen hands over belongs to the
  // result on screen, and goes when that result changes (a rejection in the
  // panel cancelling it).
  test('a plain refusal handed over goes once the result on screen changes phase', async () => {
    const pricing = { ...payState(), operation: { ...payState().operation, phase: 'quoting', payable: false } };
    const ctx = await load({ state: pricing });
    await ctx.mod.openPublishSetup({ error: 'The purchase on screen may have sent a payment. Cancel it first; its result then says where to check.' });
    expect(ctx.visible('publish-setup-error')).toBe(true);
    ctx.emitState({ ...pricing, operation: { ...pricing.operation, phase: 'cancelled', outcome: 'may-have-gone-out', error: 'The purchase was cancelled. A payment for this purchase may have gone out.' } });
    expect(ctx.visible('publish-setup-error')).toBe(false);
    expect(ctx.visible('publish-setup-failed')).toBe(true);
  });

  test('a request the node answered with no transfer says so on the done view, never "Added" (round 11)', async () => {
    const ctx = await load({ state: failedTopUp({ id: 24, phase: 'done', error: null, result: { deposit: true, noTransfer: true } }) });
    await ctx.mod.openPublishSetup();
    expect(ctx.visible('publish-setup-done')).toBe(true);
    // No promise that another list has any payment it made (round 27).
    expect(ctx.elements['publish-done-text'].textContent).toBe('Your node answered the top-up without a transfer through Freedom.');
    expect(ctx.elements['publish-done-text'].textContent).not.toMatch(/Added/);
  });

  test('Check Deposit there opens the deposit, which lists the open payments, and arms nothing', async () => {
    const ctx = await load({ state: failedTopUp({ id: 13, blocked: true, error: OPEN_PAYMENTS }) });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
    expect(window.publishSetup.arm).not.toHaveBeenCalled();
  });

  // Round 24: no Try Again where a payment may have gone out, and a missing
  // outcome is never "nothing sent".
  test.each([
    ['a payment that may have gone out', { outcome: 'may-have-gone-out' }],
    ['no outcome said', { outcome: undefined }],
  ])('%s: Check Deposit first, and Start a New Purchase second, a request of its own (main blocks it on open payments)', async (_label, overrides) => {
    const ctx = await load({ state: failedTopUp({ ...overrides, error: "Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out." }) });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Start a New Purchase');
    // With what the result itself knows of its payments: none recorded here
    // (round 27).
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toBe("Freedom couldn't tell whether the top-up went through. A payment for this purchase may have gone out. Freedom recorded no top-up or swap of it. Network fees and storage payments have no record here.");
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', amountPlur: '1000000000000000' });
  });
});

describe('a swap that may still land (rounds 14–15 on #1568; the open payments, #1571)', () => {
  const SWAP = { id: 'swap|run:1|at:1', kind: 'swap', amountPlur: null, at: 1, hash: null };
  const swapFailed = (open, overrides = {}) => {
    const state = payState();
    state.payments = { open, notes: [], landed: null };
    state.operation = {
      id: 11,
      phase: 'failed',
      outcome: 'may-have-gone-out',
      error: 'Topping up the deposit stopped at the "swap xDAI for xBZZ" step: your node reports its connection to Gnosis Chain dropped. A payment for this purchase may have gone out.',
      request: { kind: 'deposit', amountPlur: '1000000000000000' },
      quote: null,
      ...overrides,
    };
    return state;
  };

  // Round 24: Check Deposit is the one place that shows each payment,
  // swaps included; no separate wallet check.
  test('a swap that may still land: Check Deposit, which lists it, and asks for nothing', async () => {
    const ctx = await load({ state: swapFailed([SWAP]) });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Start a New Purchase');
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
    expect(ctx.openChequebookDeposit).toHaveBeenCalledTimes(1);
    expect(window.publishSetup.arm).not.toHaveBeenCalled();
  });

  test('a purchase stopped by the open swap, nothing of it sent: Check Deposit, and "I checked, continue anyway" with the acknowledgement', async () => {
    const ctx = await load({ state: swapFailed([SWAP], { outcome: 'nothing-sent', blocked: true, open: [SWAP], request: { kind: 'buy', planId: 'starter' } }) });
    window.publishSetup.arm.mockResolvedValue({ ok: true });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('I checked, continue anyway');
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ tryAgain: 11, acknowledged: [SWAP.id] });
  });

  test('once main settles the swap (its receipt, or a give-back) or its day ends, the label and the click agree: Check Deposit', async () => {
    const ctx = await load({ state: swapFailed([]) });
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

  test('comes back at once after Back (or Done) on Send', async () => {
    const { openSend, visible } = await openPay();
    expect(visible('sidebar-publish-setup')).toBe(false);

    // send.js's Back, Done and Close: the user's own way out.
    openSend.mock.calls[0][0].onClose({ handedOff: false, back: true });
    expect(visible('sidebar-publish-setup')).toBe(true);
  });

  test('stays away when a Safe send hands the sidebar to its signing board', async () => {
    const { openSend, visible } = await openPay();

    // send.js closes with handedOff, then the board takes the sidebar.
    openSend.mock.calls[0][0].onClose({ handedOff: true, back: false });
    await jest.advanceTimersByTimeAsync(0);
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  // Codex round 18 on #1571: switching tabs after Send opened closed it
  // with no word of how, and Setup came back over the tab the user picked.
  test('stays away when a tab the user picked (or a closed sidebar) closed Send', async () => {
    const { openSend, visible, identityView } = await openPay();

    // closeAllSubscreens' close: no Back, no handoff, and the home shows.
    openSend.mock.calls[0][0].onClose({ handedOff: false, back: false });
    await jest.advanceTimersByTimeAsync(0);
    expect(identityView.classList.contains('hidden')).toBe(false);
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  test('stays away after Back when another screen has the sidebar', async () => {
    const { openSend, visible, identityView } = await openPay();

    identityView.classList.add('hidden');
    openSend.mock.calls[0][0].onClose({ handedOff: false, back: true });
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  // Codex round 18 on #1571: a Safe's waiting transaction opens its board in
  // the approvals panel, leaving the home showing; Setup came back behind it.
  test("doesn't reopen behind a Safe board openSend opened instead, though the home still shows", async () => {
    const ctx = await load({
      state: payState(),
      openSendResult: { opened: false, board: true, reason: 'This Safe already has a transaction waiting.' },
    });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.identityView.classList.contains('hidden')).toBe(false);
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
    expect(ctx.visible('publish-pay-wallet-error')).toBe(false);
  });

  // #1599 follow-up: a Safe state read that failed outright now ends the
  // opening with `failed` rather than an exception; Setup comes back with why.
  test('a Send open that failed (its Safe state unreadable) brings Setup back, saying why', async () => {
    const reason = "Couldn't check whether this Safe has a transaction waiting for signatures. Try again.";
    const ctx = await load({ state: payState(), openSendResult: { opened: false, failed: true, reason } });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(true);
    expect(ctx.visible('publish-pay-wallet-error')).toBe(true);
    expect(ctx.elements['publish-pay-wallet-error'].textContent).toBe(reason);
  });

  // Codex round 19 on #1599: the return and the reason belong to the
  // operation this payment was for.
  test("Back on Send doesn't bring Setup back for another operation than the one paid", async () => {
    const { openSend, visible, emitState } = await openPay();
    emitState({ ...payState(), operation: { ...payState().operation, id: 31 } });
    openSend.mock.calls[0][0].onClose({ handedOff: false, back: true });
    expect(visible('sidebar-publish-setup')).toBe(false);
  });

  test("a reason for a Send that didn't open is written only on the visit, and for the operation, it was meant for", async () => {
    const reason = "Couldn't check whether this Safe has a transaction waiting for signatures. Try again.";
    const ctx = await load({ state: payState(), openSendResult: { opened: false, failed: true, reason } });
    await ctx.mod.openPublishSetup();
    // Setup's read on reopening says another operation is up now.
    window.publishSetup.getState.mockResolvedValue({ ...payState(), operation: { ...payState().operation, id: 32 } });
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(true);
    expect(ctx.visible('publish-pay-wallet-error')).toBe(false);
  });

  // Codex's fourth review of #1599: the same operation, but a later visit
  // (Setup closed and opened again while the reason was on its way).
  test("a Send that didn't open, its reason answering after Setup was closed and opened again for the same operation: said on neither", async () => {
    const reason = "Couldn't check whether this Safe has a transaction waiting for signatures. Try again.";
    const ctx = await load({ state: payState(), openSendResult: { opened: false, failed: true, reason } });
    await ctx.mod.openPublishSetup();
    let reread;
    window.publishSetup.getState.mockImplementationOnce(() => new Promise((resolve) => (reread = resolve)));
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    // Setup, reopening for the failed Send, is closed and opened again by
    // the user before its state read answers.
    ctx.mod.closePublishSetup();
    await ctx.mod.openPublishSetup();
    reread(payState());
    await flush();
    expect(ctx.visible('sidebar-publish-setup')).toBe(true);
    expect(ctx.visible('publish-pay-wallet-error')).toBe(false);
  });

  test('Setup takes the sidebar through the one handoff, which ends a Send still opening', async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    expect(ctx.takeSidebar).toHaveBeenCalledTimes(1);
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
      error: phase === 'failed' ? 'The extension failed. Nothing was sent for this purchase.' : null,
      outcome: phase === 'failed' ? 'nothing-sent' : phase === 'done' ? 'done' : null,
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
    const state = finished('failed', { outcome: 'may-have-gone-out' });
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
      operation: { ...state.operation, id: 8, phase: 'failed', outcome: 'nothing-sent' },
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

// #1585: choosing a custom plan at the bottom of the plan list opened the
// pay step scrolled as far down, with the amount to pay out of sight.
describe('scroll position', () => {
  const plansState = () => ({
    canBuy: true,
    readiness: readiness('needs-storage'),
    plans: [],
  });

  async function openWithContent(state) {
    const content = new FakeElement();
    content.scrollTop = 0;
    const ctx = await load({ state, content });
    return { ...ctx, content };
  }

  test('a new view starts at its top, and a re-render of the same view stays put', async () => {
    const { mod, content, visible } = await openWithContent(plansState());
    await mod.openPublishSetup();
    await flush();
    expect(visible('publish-setup-plans')).toBe(true);

    // The user scrolls down to the custom form and buys from there: main
    // answers with the armed operation, and the pay step shows.
    content.scrollTop = 640;
    const push = window.publishSetup.onState.mock.calls[0][0];
    push(payState());
    expect(visible('publish-setup-pay')).toBe(true);
    expect(content.scrollTop).toBe(0);

    // Later pushes for the same step (balance, status) leave the scroll alone.
    content.scrollTop = 120;
    push(payState());
    expect(content.scrollTop).toBe(120);
  });

  test('reopening the screen starts at the top', async () => {
    const { mod, content } = await openWithContent(payState());
    await mod.openPublishSetup();
    await flush();
    content.scrollTop = 300;
    mod.closePublishSetup();
    await mod.openPublishSetup();
    await flush();
    expect(content.scrollTop).toBe(0);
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

  // Round 26 on #1571: a custom price is of the node it was read from.
  test("a custom price read from another node run is neither drawn nor offered; this node's is read", async () => {
    const ctx = await openCustom();
    const { el } = ctx;
    expect(el('-label').textContent).toBe('Custom · 20/30 xDAI');
    let answer;
    window.publishSetup.quote.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    ctx.emitState({ ...plansState(), node: { status: 'running', registryMode: 'bundled', read: '2:0' } });
    await flush();
    expect(el('-label').textContent).toBe('Custom · …');
    expect(el('-choice').disabled).toBe(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(window.publishSetup.quote).toHaveBeenCalledTimes(2);
    answer({ quote: { price: { display: 'new' } }, error: null });
    await flush();
    expect(el('-label').textContent).toBe('Custom · new xDAI');
    expect(el('-choice').disabled).toBe(false);
    // Folded, so nothing is asked: the last read's price isn't drawn either.
    el('').open = false;
    ctx.emitState({ ...plansState(), node: { status: 'running', registryMode: 'bundled', read: '3:0' } });
    await flush();
    expect(el('-label').textContent).toBe('Custom');
    expect(el('-choice').disabled).toBe(true);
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

test('on a Swarm node Freedom does not run, Setup says where to buy storage, and offers no plan (#1571)', async () => {
  for (const registryMode of ['external', 'reused']) {
    const state = payState();
    state.operation = null;
    state.canBuy = false;
    state.node = { ...(state.node || {}), status: 'running', registryMode };
    // Whatever readiness says (here, storage it can publish with), the node view says where to buy.
    state.readiness = { ok: true, key: 'ready', reason: null, message: 'Ready to publish.' };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-setup-node-text'].textContent).toBe("Freedom doesn't buy storage or top up a Swarm node it doesn't run.");
    expect(ctx.visible('publish-setup-node')).toBe(true);
    expect(ctx.visible('publish-setup-plans')).toBe(false);
    // Its storage, to look at only (round 12, finding 5).
    expect(ctx.visible('publish-setup-view-storage')).toBe(true);
    ctx.elements['publish-setup-view-storage'].dispatch('click');
    expect(ctx.openStampManager).toHaveBeenCalledTimes(1);
  }
  // Not on the node Freedom runs, whose own views lead there.
  const own = await load({ state: { ...payState(), operation: null, canBuy: false, node: { status: 'running', registryMode: 'bundled' }, readiness: readiness('checking') } });
  await own.mod.openPublishSetup();
  expect(own.visible('publish-setup-node')).toBe(true);
  expect(own.visible('publish-setup-view-storage')).toBe(false);
});

// Codex round 15 on #1571: the pay step offers a payment only for a figure
// main calls payable (its own node, running, the vault's own key), as one
// group; it says where a payment already sent shows, and leaves no request
// behind.
describe('the pay step, round 15', () => {
  // Codex's fifth review of #1599: Copy confirms only its own press, on its
  // own visit.
  test('a Copy answering after Setup was closed and opened again confirms nothing on the new visit', async () => {
    const state = { ...payState(), account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    let copied;
    window.electronAPI = { copyText: jest.fn(() => new Promise((resolve) => (copied = resolve))) };
    ctx.elements['publish-pay-copy'].dispatch('click');
    await flush();
    expect(window.electronAPI.copyText).toHaveBeenCalled();
    ctx.mod.closePublishSetup();
    await ctx.mod.openPublishSetup();
    await flush();
    copied({ success: true });
    await flush();
    expect(ctx.elements['publish-pay-copy'].classList.contains('copied')).toBe(false);
  });

  // Codex's eighth review of #1599, §8: two presses, a failed Copy, and an
  // older press's timer, each on their own.
  test("two Copy presses, the second failing and the first answering last: no confirmation", async () => {
    const state = { ...payState(), account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const answers = [];
    window.electronAPI = { copyText: jest.fn(() => new Promise((resolve) => answers.push(resolve))) };
    const copy = ctx.elements['publish-pay-copy'];
    copy.dispatch('click');
    await flush();
    copy.dispatch('click');
    await flush();
    answers[1]({ success: false, error: 'no clipboard' });
    await flush();
    answers[0]({ success: true });
    await flush();
    expect(copy.classList.contains('copied')).toBe(false);
  });

  test('two confirmed Copy presses a second apart: the first one\'s timer clears nothing of the second\'s confirmation', async () => {
    const state = { ...payState(), account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    window.electronAPI = { copyText: jest.fn(async () => ({ success: true })) };
    const copy = ctx.elements['publish-pay-copy'];
    copy.dispatch('click');
    await flush();
    expect(copy.classList.contains('copied')).toBe(true);
    jest.advanceTimersByTime(1000);
    copy.dispatch('click');
    await flush();
    // The first press's 2 s are up: the second's confirmation stays.
    jest.advanceTimersByTime(1500);
    expect(copy.classList.contains('copied')).toBe(true);
    jest.advanceTimersByTime(600);
    expect(copy.classList.contains('copied')).toBe(false);
  });

  test('a failed Copy confirms nothing', async () => {
    const state = { ...payState(), account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const answer of [async () => ({ success: false, error: 'no clipboard' }), async () => { throw new Error('ipc gone'); }]) {
      window.electronAPI = { copyText: jest.fn(answer) };
      ctx.elements['publish-pay-copy'].dispatch('click');
      await flush();
      expect(ctx.elements['publish-pay-copy'].classList.contains('copied')).toBe(false);
    }
  });

  // Codex's sixth review of #1599: a push changing the address to pay in the
  // same visit takes down a Copy confirmed, or still on its way, for the
  // address before.
  test.each([
    ['answering after the change', false],
    ['confirmed before the change', true],
  ])('a Copy %s: no confirmation for the new address', async (_label, answerFirst) => {
    const state = { ...payState(), account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    let copied;
    window.electronAPI = { copyText: jest.fn(() => new Promise((resolve) => (copied = resolve))) };
    ctx.elements['publish-pay-copy'].dispatch('click');
    await flush();
    if (answerFirst) {
      copied({ success: true });
      await flush();
      expect(ctx.elements['publish-pay-copy'].classList.contains('copied')).toBe(true);
    }
    const other = '0x' + '77'.repeat(20);
    const push = window.publishSetup.onState.mock.calls[0][0];
    push({ ...state, operation: { ...state.operation, quote: { ...state.operation.quote, walletAddress: other } } });
    await flush();
    expect(ctx.elements['publish-pay-address'].textContent).toBe(other);
    if (!answerFirst) copied({ success: true });
    await flush();
    expect(ctx.elements['publish-pay-copy'].classList.contains('copied')).toBe(false);
  });

  test('the ways to pay show as one group for a payable figure, with the node wallet\'s balance and where to check a payment already sent', async () => {
    const priced = payState();
    priced.operation.quote.walletXdai = '0.12';
    const state = { ...priced, account: { walletAddress: NODE_WALLET, xdai: '0.12' } };
    const ctx = await load({ state });
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.visible('publish-pay-instructions')).toBe(true);
    expect(ctx.elements['publish-pay-balance'].textContent).toBe('Your node wallet held 0.12 xDAI when this figure was priced');
    expect(ctx.elements['publish-pay-qr'].src).toBe('data:image/png;base64,QR');
    expect(ctx.elements['publish-pay-status'].textContent).toBe("This transfers xDAI to your node wallet. Once it's funded, review the latest price and approve the purchase.");
    ctx.elements['publish-pay-history'].dispatch('click');
    expect(ctx.openOrFocusInternalPage).toHaveBeenCalledWith('payments');
  });

  test.each([
    ['main not calling it payable (another identity, or none read)', (s) => ({ ...s, operation: { ...s.operation, payable: false, notice: "Freedom is still setting up this node's wallet. The payment is asked for once it's ready." } })],
    ['waiting for a price', (s) => ({ ...s, operation: { ...s.operation, phase: 'quoting', payable: false, quote: null } })],
  ])('with %s, none of the ways to pay shows, and the status says why', async (_label, change) => {
    const ctx = await load({ state: change(payState()) });
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.visible('publish-pay-instructions')).toBe(false);
    expect(ctx.elements['publish-pay-qr'].src).toBeUndefined();
    expect(ctx.elements['publish-pay-address'].textContent).toBe('');
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.openSend).not.toHaveBeenCalled();
  });

  test("the pay step's Send goes to the payable figure's wallet and has Send check it is still the identity's own key before signing", async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    const options = ctx.openSend.mock.calls[0][0];
    expect(options).toMatchObject({ recipient: NODE_WALLET, chainId: 100, tokenKey: '100:native', tokenSymbol: 'xDAI', amount: '0.45', ownKey: true });
    expect(options).not.toHaveProperty('purpose');
    expect(options).not.toHaveProperty('guard');
  });

  test('a request withdrawn while Send is open leaves no QR, description or address when Setup comes back; a QR drawn late for it never lands', async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.elements['publish-pay-qr'].src).toBe('data:image/png;base64,QR');
    expect(ctx.elements['publish-pay-qr'].alt).toMatch(/^Payment request: 0\.45 xDAI to /);
    // Off to Send; the node stops meanwhile, and main withdraws the figure.
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    const withdrawn = { ...payState(), node: { status: 'stopping', registryMode: 'bundled' }, operation: { ...payState().operation, phase: 'quoting', payable: false, quote: null } };
    ctx.emitState(withdrawn);
    expect(ctx.elements['publish-pay-qr'].src).toBeUndefined();
    expect(ctx.elements['publish-pay-qr'].alt).toBe('Payment QR code');
    window.publishSetup.getState.mockResolvedValue(withdrawn);
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.visible('publish-setup-pay')).toBe(true);
    expect(ctx.visible('publish-pay-instructions')).toBe(false);
    expect(ctx.elements['publish-pay-qr'].src).toBeUndefined();
    expect(ctx.elements['publish-pay-address'].textContent).toBe('');
    // A QR still being drawn when the request goes: it never lands.
    let drawn;
    ctx.generateThemedQr.mockImplementationOnce(() => new Promise((resolve) => (drawn = resolve)));
    ctx.emitState(payState());
    ctx.emitState(withdrawn);
    drawn('data:image/png;base64,LATE');
    await flush();
    expect(ctx.elements['publish-pay-qr'].src).toBeUndefined();
  });
});

// Codex round 16 on #1571.
describe('the pay step, round 16', () => {
  test('the address shows beside the QR on the first payable push, and again after the amount changes', async () => {
    const pricing = { ...payState(), operation: { ...payState().operation, phase: 'quoting', payable: false, quote: { price: { display: '0.45' } } } };
    const ctx = await load({ state: pricing });
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.elements['publish-pay-address'].textContent).toBe('');
    ctx.emitState(payState());
    await flush();
    expect(ctx.elements['publish-pay-address'].textContent).toBe(NODE_WALLET);
    expect(ctx.elements['publish-pay-qr'].src).toBe('data:image/png;base64,QR');
    const more = payState();
    more.operation.quote = { ...more.operation.quote, xdaiToSendWei: '500000000000000000', send: { wei: '500000000000000000', display: '0.5' } };
    ctx.emitState(more);
    await flush();
    expect(ctx.elements['publish-pay-address'].textContent).toBe(NODE_WALLET);
    expect(ctx.elements['publish-pay-amount'].textContent).toBe('0.5 xDAI, rounded up to the cent');
    // Off the pay view (asking the panel again): nothing of the request stays behind.
    ctx.emitState({ ...payState(), operation: { ...payState().operation, phase: 'approving', payable: false } });
    expect(ctx.elements['publish-pay-address'].textContent).toBe('');
    expect(ctx.elements['publish-pay-qr'].src).toBeUndefined();
  });

  // Codex round 38: the balance the figure was priced on, said as of that
  // read; never a newer or older account read beside it (after a partial
  // payment, the account read can show a balance the figure isn't on).
  test.each([
    ['an account read newer than the figure', { walletAddress: NODE_WALLET, xdai: '0.3' }, false, '0.12', 'Your node wallet held 0.12 xDAI when this figure was priced'],
    ['an account read that failed', { walletAddress: NODE_WALLET, xdai: '0.05' }, true, '0.12', 'Your node wallet held 0.12 xDAI when this figure was priced'],
    ['no account read', null, false, '0', 'Your node wallet held 0 xDAI when this figure was priced'],
    ['a figure without its balance', { walletAddress: NODE_WALLET, xdai: '0.12' }, false, undefined, ''],
  ])('the balance beside the figure, with %s', async (_label, account, accountError, walletXdai, text) => {
    const state = payState();
    if (walletXdai !== undefined) state.operation.quote.walletXdai = walletXdai;
    const ctx = await load({ state: { ...state, account, accountError } });
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.elements['publish-pay-balance'].textContent).toBe(text);
  });

  test('held for a locked vault: an unlock right there, with the password, then a fresh read for main to ask again; Touch ID where it is set up', async () => {
    const locked = { ...payState(), operation: { ...payState().operation, phase: 'quoting', payable: false, withheld: 'locked', notice: 'Unlock your wallet so Freedom can check that this node pays into your own wallet. The payment is asked for then.', quote: { price: { display: '0.45' } } } };
    const ctx = await load({ state: locked });
    window.identity = { unlock: jest.fn().mockResolvedValue({ success: true }) };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(false), isEnabled: jest.fn().mockResolvedValue(false), unlock: jest.fn() };
    await ctx.mod.openPublishSetup();
    await flush();
    expect(ctx.visible('publish-pay-unlock')).toBe(true);
    expect(ctx.visible('publish-pay-instructions')).toBe(false);
    expect(ctx.elements['publish-pay-status'].textContent).toMatch(/^Unlock your wallet/);
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-unlock-btn'].dispatch('click');
    await flush();
    expect(window.identity.unlock).toHaveBeenCalledWith('secret');
    expect(window.quickUnlock.unlock).not.toHaveBeenCalled();
    expect(window.publishSetup.watch).toHaveBeenLastCalledWith('publish-setup', true, { fresh: true });
    // No Touch ID set up: no Touch ID choice.
    expect(ctx.visible('publish-pay-unlock-touchid')).toBe(false);
    delete window.identity;
    delete window.quickUnlock;
  });

  test('round 17, B5: the pay view offers both unlocks as Send does, ends them on Back, Cancel or another operation, and a late answer re-adds no watch', async () => {
    const lockedOp = (id) => ({ ...payState().operation, id, phase: 'quoting', payable: false, withheld: 'locked', notice: 'Unlock your wallet…', quote: { price: { display: '0.45' } } });
    const locked = { ...payState(), operation: lockedOp('op-a') };
    const ctx = await load({ state: locked });
    let answer;
    window.identity = { unlock: jest.fn(() => new Promise((resolve) => (answer = resolve))) };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(true), isEnabled: jest.fn().mockResolvedValue(true), unlock: jest.fn().mockResolvedValue({ success: true }) };
    await ctx.mod.openPublishSetup();
    await flush();
    // Both choices; the password button uses the password, not Touch ID.
    expect(ctx.visible('publish-pay-unlock-touchid')).toBe(true);
    ctx.elements['publish-pay-unlock-touchid'].dispatch('click');
    await flush();
    expect(window.quickUnlock.unlock).toHaveBeenCalledTimes(1);
    expect(window.identity.unlock).not.toHaveBeenCalled();
    const watches = () => window.publishSetup.watch.mock.calls.filter((c) => c[2]?.fresh).length;
    expect(watches()).toBe(1);
    // A password unlock still on its way when the operation changes: it
    // does nothing when it answers, and the typed password is gone.
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-unlock-btn'].dispatch('click');
    await flush();
    ctx.emitState({ ...locked, operation: lockedOp('op-b') });
    await flush();
    expect(ctx.elements['publish-pay-unlock-password'].value).toBe('');
    answer({ success: true });
    await flush();
    expect(watches()).toBe(1);
    // Back while one waits: the same.
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-unlock-btn'].dispatch('click');
    await flush();
    ctx.mod.closePublishSetup();
    expect(ctx.elements['publish-pay-unlock-password'].value).toBe('');
    answer({ success: false, error: 'Incorrect password' });
    await flush();
    expect(ctx.visible('publish-pay-unlock-error')).toBe(false);
    expect(watches()).toBe(1);
    // Cancel clears what was typed.
    await ctx.mod.openPublishSetup();
    await flush();
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-cancel'].dispatch('click');
    expect(ctx.elements['publish-pay-unlock-password'].value).toBe('');
    delete window.identity;
    delete window.quickUnlock;
  });
});

describe('round 17, A: a Send open another screen superseded', () => {
  test('ends the pay action: Setup does not reopen over that screen, and says nothing', async () => {
    const ctx = await load({ state: payState(), openSendResult: { opened: false, superseded: true, reason: 'Another screen opened meanwhile.' } });
    await ctx.mod.openPublishSetup();
    await flush();
    window.publishSetup.getState.mockClear();
    ctx.elements['publish-pay-wallet'].dispatch('click');
    await flush();
    expect(ctx.openSend).toHaveBeenCalled();
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
    expect(ctx.visible('publish-pay-wallet-error')).toBe(false);
  });
});

describe('round 18, B5: the locked pay view', () => {
  const lockedOp = (id, extra = {}) => ({ ...payState().operation, id, phase: 'quoting', payable: false, withheld: 'locked', notice: 'Unlock your wallet…', quote: { price: { display: '0.45' } }, ...extra });

  test('Touch ID is read afresh on entering the locked view, also after a close during the first read', async () => {
    const locked = { ...payState(), operation: lockedOp('op-a') };
    const ctx = await load({ state: locked });
    let available;
    window.quickUnlock = { canUseTouchId: jest.fn(() => new Promise((resolve) => (available = resolve))), isEnabled: jest.fn().mockResolvedValue(true), unlock: jest.fn() };
    await ctx.mod.openPublishSetup();
    await flush();
    ctx.mod.closePublishSetup();
    available(true);
    await flush();
    window.quickUnlock.canUseTouchId = jest.fn().mockResolvedValue(true);
    await ctx.mod.openPublishSetup();
    await flush();
    expect(window.quickUnlock.canUseTouchId).toHaveBeenCalled();
    expect(ctx.visible('publish-pay-unlock-touchid')).toBe(true);
    delete window.quickUnlock;
  });

  test.each([
    ['the pay view, payable now', (op) => ({ ...op, phase: 'awaiting-funds', payable: true, withheld: null, notice: null, quote: payState().operation.quote })],
    ['the purchase being written', (op) => ({ ...op, phase: 'executing', payable: false, withheld: null, notice: null })],
  ])('the locked view ending on the same operation (%s) ends its unlock: the password goes, and a late success adds no watch', async (_label, next) => {
    const locked = { ...payState(), operation: lockedOp('op-a') };
    const ctx = await load({ state: locked });
    let answer;
    window.identity = { unlock: jest.fn(() => new Promise((resolve) => (answer = resolve))) };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(false), isEnabled: jest.fn().mockResolvedValue(false), unlock: jest.fn() };
    await ctx.mod.openPublishSetup();
    await flush();
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-unlock-btn'].dispatch('click');
    await flush();
    // Unlocked elsewhere: the same purchase, no longer held.
    ctx.emitState({ ...payState(), operation: next(lockedOp('op-a')) });
    await flush();
    expect(ctx.elements['publish-pay-unlock-password'].value).toBe('');
    answer({ success: true });
    await flush();
    expect(window.publishSetup.watch.mock.calls.filter((c) => c[2]?.fresh)).toHaveLength(0);
    delete window.identity;
    delete window.quickUnlock;
  });

  test('a late success after Back adds no watch', async () => {
    const ctx = await load({ state: { ...payState(), operation: lockedOp('op-a') } });
    let answer;
    window.identity = { unlock: jest.fn(() => new Promise((resolve) => (answer = resolve))) };
    window.quickUnlock = { canUseTouchId: jest.fn().mockResolvedValue(false), isEnabled: jest.fn().mockResolvedValue(false), unlock: jest.fn() };
    await ctx.mod.openPublishSetup();
    await flush();
    ctx.elements['publish-pay-unlock-password'].value = 'secret';
    ctx.elements['publish-pay-unlock-btn'].dispatch('click');
    await flush();
    ctx.mod.closePublishSetup();
    answer({ success: true });
    await flush();
    expect(window.publishSetup.watch.mock.calls.filter((c) => c[2]?.fresh)).toHaveLength(0);
    delete window.identity;
    delete window.quickUnlock;
  });

  test("the pay view's Cancel cancels the purchase it drew", async () => {
    const ctx = await load({ state: payState() });
    await ctx.mod.openPublishSetup();
    await flush();
    const drawn = payState().operation.id;
    ctx.elements['publish-pay-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.cancel).toHaveBeenCalledWith(drawn);
  });
});

describe('round 20-21: prices of an earlier visit', () => {
  test("a price list still on its way when Setup closes is not the next visit's: it is asked again, and the old answer never replaces the new one on screen", async () => {
    const starter = { id: 'starter', title: 'Starter', depth: 20, days: 30 };
    const ctx = await load({ state: { canBuy: true, readiness: readiness('needs-storage'), plans: [starter] } });
    let answerOld;
    window.publishSetup.getPlans.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    await ctx.mod.openPublishSetup({ plans: true });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);
    ctx.mod.closePublishSetup();
    window.publishSetup.getPlans.mockResolvedValue({ plans: [{ id: 'starter', quote: { price: { display: '0.33' } } }] });
    await ctx.mod.openPublishSetup({ plans: true });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(2);
    const label = () => ctx.elements['publish-plan-list'].children[0]?.children?.[0]?.textContent;
    expect(label()).toBe('Starter · 0.33 xDAI');
    answerOld({ plans: [{ id: 'starter', quote: { price: { display: '9.99' } } }] });
    await flush();
    expect(label()).toBe('Starter · 0.33 xDAI');
  });
});

describe('round 21: results and refusals', () => {
  test("an earlier visit's refusal never clears the error this visit opens with", async () => {
    const starter = { id: 'starter', title: 'Starter', depth: 20, days: 30 };
    const ctx = await load({ state: { canBuy: true, readiness: readiness('needs-storage'), plans: [starter] } });
    window.publishSetup.getPlans.mockResolvedValue({ plans: [{ id: 'starter', quote: { price: { display: '0.33' } } }] });
    window.publishSetup.arm.mockResolvedValue({ ok: false, error: 'The first refusal.' });
    await ctx.mod.openPublishSetup({ plans: true });
    await flush();
    ctx.elements['publish-plan-list'].children[0].dispatch('click');
    await flush();
    expect(ctx.elements['publish-setup-error'].textContent).toBe('The first refusal.');
    ctx.mod.closePublishSetup();
    await ctx.mod.openPublishSetup({ error: 'A new error from Manage Storage.' });
    expect(ctx.elements['publish-setup-error'].textContent).toBe('A new error from Manage Storage.');
    expect(ctx.visible('publish-setup-error')).toBe(true);
  });
});

// Codex round 25, finding 5: a cancellation after a possible payment stays
// on screen with its outcome, from the pay view's Cancel too.
describe('round 25: a cancellation that may have paid', () => {
  const cancelledState = () => {
    const state = payState();
    state.operation = { ...state.operation, payable: false, phase: 'cancelled', outcome: 'may-have-gone-out', notice: null, error: 'The purchase was cancelled. A payment for this purchase may have gone out.' };
    return state;
  };

  test("the pay view's Cancel shows main's cancellation and its outcome, with Check Deposit and Close; Close leaves it", async () => {
    const ctx = await load({ state: payState() });
    window.publishSetup.cancel.mockResolvedValue({ ok: true, state: cancelledState() });
    await ctx.mod.openPublishSetup();
    ctx.elements['publish-pay-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.cancel).toHaveBeenCalledWith(30);
    expect(ctx.visible('publish-setup-failed')).toBe(true);
    expect(ctx.elements['publish-failed-uncertain-text'].textContent).toBe('The purchase was cancelled. A payment for this purchase may have gone out. Freedom recorded no top-up or swap of it. Network fees and storage payments have no record here.');
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Close');
    ctx.elements['publish-failed-cancel'].dispatch('click');
    await flush();
    expect(window.publishSetup.dismiss).toHaveBeenCalledWith(30);
    expect(window.publishSetup.arm).not.toHaveBeenCalled();
    expect(ctx.visible('sidebar-publish-setup')).toBe(false);
  });
});

describe('round 22: no Try Again main would refuse, and prices of another node', () => {
  // Round 24: a Try Again main refuses (the result changed to "may have
  // gone out" before the click) is said over the result, which then offers
  // Check Deposit and a new purchase.
  test("a Try Again main refuses is said over the result; once the result says a payment may have gone out, no Try Again is offered", async () => {
    const state = payState();
    state.operation = { id: 15, phase: 'failed', outcome: 'nothing-sent', blocked: false, error: "Topping up the deposit: your Swarm node refused it (HTTP 400). Nothing was sent for this purchase.", request: { kind: 'deposit', amountPlur: '1000000000000000' }, quote: null };
    const ctx = await load({ state });
    const refusal = "Freedom doesn't try this purchase again. A payment for this purchase may have gone out.";
    window.publishSetup.arm.mockResolvedValueOnce({ ok: false, stale: true, error: refusal });
    await ctx.mod.openPublishSetup();
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Try Again');
    // Main's state by then: the result says a payment may have gone out.
    window.publishSetup.getState.mockResolvedValue({ ...state, operation: { ...state.operation, outcome: 'may-have-gone-out', error: "Topping up the deposit: your Swarm node refused it (HTTP 400). A payment for this purchase may have gone out." } });
    ctx.elements['publish-failed-retry'].dispatch('click');
    await flush();
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ tryAgain: 15 });
    // The view is drawn again from that state: no note of the refusal.
    expect(ctx.visible('publish-setup-error')).toBe(false);
    expect(ctx.elements['publish-failed-retry'].textContent).toBe('Check Deposit');
    expect(ctx.elements['publish-failed-cancel'].textContent).toBe('Start a New Purchase');
  });

  test('prices drawn for another node (its run or URL) are read again', async () => {
    const starter = { id: 'starter', title: 'Starter', depth: 20, days: 30 };
    const base = { canBuy: true, readiness: readiness('needs-storage'), plans: [starter], node: { status: 'running', registryMode: 'bundled', read: '1:0' } };
    const ctx = await load({ state: base });
    window.publishSetup.getPlans.mockResolvedValue({ plans: [{ id: 'starter', quote: { price: { display: '0.33' } } }] });
    await ctx.mod.openPublishSetup({ plans: true });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);
    ctx.emitState({ ...base, node: { ...base.node, read: '1:0' } });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);
    // The last node's prices are neither drawn nor offered while this
    // node's are read (round 26).
    let answer;
    window.publishSetup.getPlans.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    expect(ctx.elements['publish-plan-list'].children[0].children[0].textContent).toBe('Starter · 0.33 xDAI');
    ctx.emitState({ ...base, node: { ...base.node, read: '1:1' } });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(2);
    const [button] = ctx.elements['publish-plan-list'].children;
    expect([button.children[0].textContent, button.disabled]).toEqual(['Starter · …', true]);
    answer({ plans: [{ id: 'starter', quote: { price: { display: '0.41' } } }] });
    await flush();
    const [priced] = ctx.elements['publish-plan-list'].children;
    expect([priced.children[0].textContent, priced.disabled]).toEqual(['Starter · 0.41 xDAI', false]);
  });
});

describe('round 23: a price read that fails for a node', () => {
  test('is not read again on every push: a failure is of that node too, until the retry interval', async () => {
    const starter = { id: 'starter', title: 'Starter', depth: 20, days: 30 };
    const base = { canBuy: true, readiness: readiness('needs-storage'), plans: [starter], node: { status: 'running', registryMode: 'bundled', read: '1:0' } };
    const ctx = await load({ state: base });
    window.publishSetup.getPlans.mockRejectedValue(new Error('node busy'));
    await ctx.mod.openPublishSetup({ plans: true });
    await flush();
    await flush();
    ctx.emitState({ ...base });
    await flush();
    ctx.emitState({ ...base });
    await flush();
    expect(window.publishSetup.getPlans).toHaveBeenCalledTimes(1);
  });
});

// Codex's fourth review of #1599: Setup's opening read of the state is the
// visit's, and never older than a state main pushed meanwhile.
test("the opening state read answering after main pushed a newer state: the pushed one stays on screen", async () => {
  const { mod, elements, visible, emitState } = await load({ state: { canBuy: true, readiness: readiness('ready'), plans: [] } });
  let answer;
  window.publishSetup.getState = jest.fn(() => new Promise((resolve) => (answer = resolve)));
  const opening = mod.openPublishSetup();
  // Main pushes that storage is needed now; the opening read answers with
  // the ready state it read before.
  emitState({ canBuy: true, readiness: readiness('needs-storage'), plans: [] });
  expect(visible('publish-setup-ready')).toBe(false);
  answer({ canBuy: true, readiness: readiness('ready'), plans: [] });
  await opening;
  expect(visible('publish-setup-ready')).toBe(false);
  void elements;
});

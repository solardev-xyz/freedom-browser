/**
 * The storage screen while Ant looks for storage this wallet already owns
 * (#510, /health.walletScan): the search and its progress in place of the
 * empty state, the stalled warning once publish setup gives up on it, and
 * the normal empty state as soon as the hold ends. Also the loading line and
 * the cached list a return visit shows while /stamps refreshes (#595).
 */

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
    this.dataset = {};
    this.isConnected = true;
  }
  set innerHTML(value) {
    if (value === '') this.children = [];
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  appendChild(node) {
    this.children.push(node);
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  setAttribute(name, value) {
    (this.attributes ||= {})[name] = String(value);
  }
  querySelector() {
    return null;
  }
  // Class selectors only ('.name'), which is all the module asks for.
  querySelectorAll(selector) {
    const name = selector.replace(/^\./, '');
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (
          String(child.className || '')
            .split(/\s+/)
            .includes(name)
        )
          found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const SCANNING =
  'Looking for your existing storage… 42% checked. Once it ends, Freedom says what your node lists before any plan.';
// What the Storage screen shows for SCANNING: no plans appear there.
const SCANNING_HERE =
  'Looking for your existing storage… 42% checked. Storage this wallet already owns is listed here once found.';
const SCANNING_UNREPORTED = 'Looking for your existing storage…';
const RETRYING =
  'Looking for your existing storage… 42% checked. Gnosis Chain did not answer, so the Swarm node is trying again. If this lasts, check the Gnosis RPC in Settings.';
const STALLED =
  'The Swarm node could not finish looking for storage this wallet already owns: Gnosis Chain keeps failing, so what it lists may not be all this wallet owns. The Gnosis RPC is in Settings.';

// As main gives readiness (round 29): the search's own facts ride on every
// answer (`search`, `searchHold`, `searchStalledMessage`).
const held = (message, rediscovery = 'running', progress = 42, scanMessage) => ({
  canBuy: true,
  stamps: { known: true, usable: 0, pending: 0, total: 0 },
  readiness: {
    key: 'checking',
    ok: false,
    message,
    rediscovery,
    progress,
    ...(scanMessage ? { scanMessage } : {}),
    search: 'pending',
    searchHold: { rediscovery, progress, message: scanMessage || message },
  },
});
const needsStorage = (extra = {}) => ({
  canBuy: true,
  stamps: { known: true, usable: 0, pending: 0, total: 0 },
  readiness: {
    key: 'needs-storage',
    ok: false,
    action: 'none-listed',
    message: 'Your node lists no storage for this wallet now. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.',
    search: extra.scanStalled ? 'stalled' : 'done',
    searchHold: null,
    searchStalledMessage: extra.scanStalled ? extra.message : null,
    unresolvedPurchase: null,
    roomListed: false,
    ...extra,
  },
});
const ready = () => ({
  canBuy: true,
  stamps: { known: true, usable: 1, pending: 0, total: 1 },
  readiness: { key: 'ready', ok: true, message: 'Ready to publish. 1 storage batch available.', search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null, roomListed: true },
});

const BATCH = {
  batchId: 'a'.repeat(64),
  usable: true,
  // As main's batch model carries them (stamp-service.js, round 28).
  full: false,
  publishable: true,
  takesNewStamps: true,
  sizeBytes: 1e9,
  usagePercent: 3,
  // Mid-day, so a refetch a few seconds later still reads "30 days".
  ttlSeconds: 30 * 86400 + 3600,
  depth: 22,
};

async function load({ state, stamps = [], node = {} }) {
  jest.resetModules();
  const elements = {};
  global.document = {
    getElementById: (id) => (elements[id] ||= new FakeElement(['hidden'])),
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
  };
  let push = null;
  global.window = {
    publishSetup: {
      onState: (fn) => {
        push = fn;
      },
      watch: jest.fn().mockResolvedValue(),
      getState: jest.fn().mockResolvedValue(state),
    },
    swarmNode: {
      getStamps: jest.fn().mockImplementation(async () => ({ success: true, stamps })),
      ...node,
    },
  };
  jest.doMock('./wallet-state.js', () => {
    const walletState = { identityView: new FakeElement() };
    // The sidebar's turn: one more each time a screen takes it.
    let turn = 0;
    return {
      walletState,
      registerScreenHider: jest.fn(),
      currentSidebarTurn: jest.fn(() => turn),
      takeSidebar: jest.fn(() => { turn += 1; walletState.identityView.classList.add('hidden'); return true; }),
    };
  });
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false }));
  jest.doMock('./publish-setup.js', () => ({ openPublishSetup: jest.fn() }));
  const createTab = jest.fn();
  jest.doMock('../tabs.js', () => ({ createTab }));

  const mod = await import('./stamp-manager.js');
  mod.initStampManager();
  await mod.openStampManager();
  await flush();
  const visible = (id) => !elements[id].classList.contains('hidden');
  const setStamps = (next) => {
    stamps = next;
  };
  const emit = async (next) => {
    push(next);
    await flush();
  };
  return { elements, visible, emit, setStamps, mod, createTab };
}

afterEach(() => {
  for (const name of [
    './wallet-state.js',
    './signature-flight.js',
    './publish-setup.js',
    '../tabs.js',
  ]) {
    jest.dontMock(name);
  }
  delete global.document;
  delete global.window;
});

describe('the storage screen during the wallet-history search', () => {
  test.each([
    ['scanning with a percentage', held(SCANNING), SCANNING],
    [
      'scanning, worded for this screen',
      held(SCANNING, 'running', 42, SCANNING_HERE),
      SCANNING_HERE,
    ],
    [
      'scanning with no percentage',
      held(SCANNING_UNREPORTED, 'running', null),
      SCANNING_UNREPORTED,
    ],
    ['retrying', held(RETRYING, 'retrying'), RETRYING],
  ])('%s shows the search, not "no storage yet"', async (_label, state, text) => {
    const { elements, visible } = await load({ state });
    expect(visible('stamp-scan-status')).toBe(true);
    expect(elements['stamp-scan-status'].textContent).toBe(text);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-scan-warning')).toBe(false);
  });

  test('the progress follows the pushed state', async () => {
    const { elements, emit } = await load({ state: held(SCANNING_UNREPORTED, 'running', null) });
    await emit(held(SCANNING));
    expect(elements['stamp-scan-status'].textContent).toBe(SCANNING);
  });

  // Codex round 28: a search that gave up is no proof the wallet owns
  // nothing, so no "You have no storage yet" beside its warning.
  test('a stalled search shows its warning and no claim that the wallet owns nothing', async () => {
    const { elements, visible } = await load({
      state: needsStorage({ message: STALLED, scanStalled: true }),
    });
    expect(visible('stamp-scan-warning')).toBe(true);
    expect(elements['stamp-scan-warning-text'].textContent).toBe(STALLED);
    expect(visible('stamp-scan-status')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(false);
  });

  // Round 29: a purchase of this wallet that may have paid for a batch the
  // node doesn't list: said here, and no "no storage yet" beside it.
  test('a purchase that may have paid for an unlisted batch is said, with no empty state; "I Checked, Dismiss" names that purchase', async () => {
    const warning = "A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch.";
    const { elements, visible, emit } = await load({ state: (needsStorage({ action: 'unresolved', unresolvedPurchase: warning, unresolvedPurchaseId: 'run:4', message: warning })) });
    expect(visible('stamp-scan-warning')).toBe(true);
    expect(elements['stamp-scan-warning-text'].textContent).toBe(warning);
    expect(visible('stamp-list-empty')).toBe(false);
    // The user's word that they checked (round 30): by the id drawn.
    expect(visible('stamp-unresolved-dismiss')).toBe(true);
    window.publishSetup.dismissUnresolved = jest.fn();
    elements['stamp-unresolved-dismiss'].listeners.click[0]();
    expect(window.publishSetup.dismissUnresolved).toHaveBeenCalledWith('run:4');
    // Cleared by main: no warning, no button.
    await emit(needsStorage());
    expect(visible('stamp-scan-warning')).toBe(false);
    expect(visible('stamp-unresolved-dismiss')).toBe(false);
  });

  // Round 29, case A: peers lost during the search: main still says it, so
  // Storage shows the search and never "no storage yet"; after it stalled,
  // its warning.
  test('losing peers during the search keeps the search on Storage, and after it stalled the warning, never "no storage yet"', async () => {
    const connecting = (facts) => ({ ...needsStorage(), readiness: { key: 'connecting', ok: false, message: 'The Swarm node is connecting to peers…', search: 'pending', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null, ...facts } });
    const { elements, visible, emit } = await load({ state: (connecting({ searchHold: { rediscovery: 'retrying', progress: 42, message: RETRYING } })) });
    expect(visible('stamp-scan-status')).toBe(true);
    expect(elements['stamp-scan-status'].textContent).toBe(RETRYING);
    expect(visible('stamp-list-empty')).toBe(false);
    await emit((connecting({ search: 'stalled', searchStalledMessage: STALLED })));
    expect(visible('stamp-scan-warning')).toBe(true);
    expect(elements['stamp-scan-warning-text'].textContent).toBe(STALLED);
    expect(visible('stamp-list-empty')).toBe(false);
    // Peers back, and a search that finished empty: the empty state.
    await emit((needsStorage()));
    expect(visible('stamp-list-empty')).toBe(true);
  });

  test('a search that found nothing falls back to the empty state', async () => {
    const { elements, visible, emit } = await load({ state: held(SCANNING) });
    expect(visible('stamp-list-empty')).toBe(false);

    await emit(needsStorage());
    expect(visible('stamp-scan-status')).toBe(false);
    expect(elements['stamp-scan-status'].textContent).toBe('');
    expect(visible('stamp-scan-warning')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(true);
  });

  test('a search that found storage lists it, with no status and no empty text', async () => {
    const { elements, visible, emit, setStamps } = await load({ state: held(SCANNING) });
    setStamps([BATCH]);
    await emit(ready());
    expect(visible('stamp-scan-status')).toBe(false);
    expect(visible('stamp-scan-warning')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });

  test('with storage and no search, neither line shows', async () => {
    const { elements, visible } = await load({ state: ready(), stamps: [BATCH] });
    expect(visible('stamp-scan-status')).toBe(false);
    expect(visible('stamp-scan-warning')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });

  // Round 30, case 1: the empty state says what the node lists now, that a
  // site's storage can still appear, offers Check Again, and leaves buying
  // to the explicit Buy Storage below. The batch that then appears, with no
  // purchase between, replaces it.
  test('no storage and a finished search: what the node lists now, Check Again, then the batch a site bought once it appears', async () => {
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
    const empty = html.match(/<p class="stamp-manager-intro hidden" id="stamp-list-empty">([\s\S]*?)<\/p>/)[1].replace(/\s+/g, ' ').trim();
    expect(empty).toBe('Your node lists no storage for this wallet now. If this wallet had storage before, storage a site bought for it can still appear after a restore: the node looks for that after its own search, which can take several minutes, and this list updates on its own.');
    expect(empty).not.toMatch(/You have no storage/);
    // Facts only (round 35): no word on whether to buy.
    expect(empty).not.toMatch(/\bbuy\b|Otherwise/i);
    const { elements, visible, emit, setStamps } = await load({ state: needsStorage() });
    expect(visible('stamp-scan-status')).toBe(false);
    expect(visible('stamp-scan-warning')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(true);
    expect(visible('stamp-list-recheck')).toBe(true);
    expect(elements['stamp-buy-another-btn'].textContent).toBe('Buy Storage');
    // Check Again reads main's state and the list again.
    const reads = window.swarmNode.getStamps.mock.calls.length;
    elements['stamp-list-recheck'].listeners.click[0]();
    await flush();
    expect(window.publishSetup.watch).toHaveBeenCalledWith('storage', true, { fresh: true });
    expect(window.swarmNode.getStamps.mock.calls.length).toBe(reads + 1);
    // Minutes later Ant's second search lists the batch: main counts it.
    setStamps([BATCH]);
    await emit(ready());
    await flush();
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-recheck')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });

  test("reopening forgets the last visit's batches until this visit's list lands", async () => {
    const { elements, visible, mod, setStamps } = await load({
      state: ready(),
      stamps: [BATCH],
    });
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    mod.closeStampManager();
    // Closing drops the cards along with the count.
    expect(elements['stamp-batch-list'].children).toHaveLength(0);

    // The batches are gone by the next visit, and the list is slow to come.
    setStamps([]);
    let land;
    global.window.swarmNode.getStamps.mockImplementation(
      () => new Promise((resolve) => (land = resolve))
    );
    global.window.publishSetup.getState.mockResolvedValue(needsStorage());
    await mod.openStampManager();
    await flush();
    // Not "no storage yet" before this visit knows; no previous visit's cards.
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(elements['stamp-buy-another-btn'].textContent).toBe('Buy Storage');

    land({ success: true, stamps: [] });
    await flush();
    expect(visible('stamp-list-empty')).toBe(true);
  });

  test('Buy More Storage opens the publish setup on its plan list', async () => {
    const { elements } = await load({ state: ready(), stamps: [BATCH] });
    const { openPublishSetup } = await import('./publish-setup.js');
    elements['stamp-buy-another-btn'].listeners.click[0]();
    // Not on "Ready to publish", whose Manage Storage only leads back here.
    expect(openPublishSetup).toHaveBeenCalledWith({ plans: true });
  });

  test("opening clears a previous visit's cards even if close never ran", async () => {
    // A screen switch can hide the screen without closeStampManager (the
    // screen hider runs it, but openStampManager must not depend on that).
    const { elements, visible, mod } = await load({ state: ready(), stamps: [BATCH] });
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    global.window.swarmNode.getStamps.mockImplementation(() => new Promise(() => {}));
    global.window.publishSetup.getState.mockResolvedValue(needsStorage());
    await mod.openStampManager();
    await flush();
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
  });

  test('a wallet with storage never reads "no storage yet" while the list loads', async () => {
    const { elements, visible, mod } = await load({ state: ready(), stamps: [BATCH] });
    // This visit's /stamps is slow to answer.
    let land;
    global.window.swarmNode.getStamps.mockImplementation(
      () => new Promise((resolve) => (land = resolve))
    );
    mod.closeStampManager();
    await mod.openStampManager();
    await flush();
    expect(visible('stamp-scan-status')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-buy-another-btn')).toBe(true);

    land({ success: true, stamps: [BATCH] });
    await flush();
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(elements['stamp-buy-another-btn'].textContent).toBe('Buy More Storage');
  });
});

describe('the storage screen while /stamps loads (#595)', () => {
  const WALLET = '0x' + '1'.repeat(40);
  const OTHER_WALLET = '0x' + '2'.repeat(40);
  const withWallet = (state, walletAddress = WALLET) => ({
    ...state,
    account: { walletAddress, chequebook: null },
  });
  const slowStamps = () => {
    const pending = {};
    global.window.swarmNode.getStamps.mockImplementation(
      () => new Promise((resolve) => (pending.resolve = resolve))
    );
    return pending;
  };
  const reopen = async (mod) => {
    mod.closeStampManager();
    await mod.openStampManager();
    await flush();
  };

  test('a first visit shows the spinner in place of the list, then the list', async () => {
    // The first load found nothing, so there is nothing cached to show.
    const { elements, visible, mod } = await load({ state: withWallet(needsStorage()) });
    expect(visible('stamp-list-loading')).toBe(false);
    const pending = slowStamps();
    await reopen(mod);
    expect(visible('stamp-list-loading')).toBe(true);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Loading your storage…');
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(visible('stamp-list-empty')).toBe(false);

    pending.resolve({ success: true, stamps: [BATCH] });
    await flush();
    expect(visible('stamp-list-loading')).toBe(false);
    expect(elements['stamp-list-loading-text'].textContent).toBe('');
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });

  const actionButtons = (elements) =>
    elements['stamp-batch-list'].querySelectorAll('.stamp-batch-action-btn');
  // What stamp-service's normalizeBatch adds on every call: an expiry estimate
  // from Date.now() and a ttl a few seconds lower than the last call's.
  const refetched = (batch, secondsLater) => ({
    ...batch,
    ttlSeconds: batch.ttlSeconds - secondsLater,
    expiresApprox: new Date(Date.now() + (batch.ttlSeconds - secondsLater) * 1000).toISOString(),
  });

  test('a return visit shows the cached batches at once, with a spinner', async () => {
    const { elements, visible, mod } = await load({
      state: withWallet(ready()),
      stamps: [refetched(BATCH, 0)],
    });
    expect(visible('stamp-list-loading')).toBe(false);
    const pending = slowStamps();
    await reopen(mod);

    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(elements['stamp-buy-another-btn'].textContent).toBe('Buy More Storage');
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-loading')).toBe(true);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Checking for changes…');
    const card = elements['stamp-batch-list'].children[0];

    // An extension form the user has open on the card (stands in for
    // showExtensionForm's inline form).
    const form = new FakeElement();
    card.appendChild(form);

    // Nothing the card shows changed (only the drifting expiresApprox and a
    // ttl two seconds lower): the spinner goes and the same card, with its
    // form, stays.
    pending.resolve({ success: true, stamps: [refetched(BATCH, 2)] });
    await flush();
    expect(visible('stamp-list-loading')).toBe(false);
    expect(elements['stamp-batch-list'].children[0]).toBe(card);
    expect(card.children).toContain(form);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });

  test("cached cards can't start an extension until the fresh list lands", async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    expect(actionButtons(elements).length).toBeGreaterThan(0);
    expect(actionButtons(elements).every((btn) => !btn.disabled)).toBe(true);

    const pending = slowStamps();
    await reopen(mod);
    const buttons = actionButtons(elements);
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((btn) => btn.disabled)).toBe(true);

    pending.resolve({ success: true, stamps: [refetched(BATCH, 2)] });
    await flush();
    // Same cards, now live.
    expect(actionButtons(elements)).toEqual(buttons);
    expect(buttons.every((btn) => !btn.disabled)).toBe(true);
  });

  test('a failed refresh leaves the cached cards without live actions', async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    const pending = slowStamps();
    await reopen(mod);
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(actionButtons(elements).length).toBeGreaterThan(0);
    expect(actionButtons(elements).every((btn) => btn.disabled)).toBe(true);
  });

  test('cached cards count their time remaining down from when they were fetched', async () => {
    const realNow = Date.now;
    const fetchedAt = realNow();
    try {
      Date.now = () => fetchedAt;
      const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
      Date.now = () => fetchedAt + 10 * 86400 * 1000;
      slowStamps();
      await reopen(mod);
      const card = elements['stamp-batch-list'].children[0];
      const ttlRow = card.children.find((row) => row.children[0]?.textContent === 'Time remaining');
      expect(ttlRow.children[1].textContent).toBe('20 days');
    } finally {
      Date.now = realNow;
    }
  });

  test('a reload over an empty list says it is checking, not loading', async () => {
    const { elements, visible, emit } = await load({ state: withWallet(needsStorage()) });
    expect(visible('stamp-list-empty')).toBe(true);
    slowStamps();
    // A finished purchase changes the stamps key and reloads the list.
    await emit({
      ...withWallet(needsStorage()),
      operation: { id: 'op-1', phase: 'done' },
    });
    expect(visible('stamp-list-loading')).toBe(true);
    // The list being read again may be out of date: no "no storage yet"
    // until it lands (round 29).
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Checking for changes…');
  });

  test('a refresh that brings a different list swaps it in', async () => {
    const { elements, visible, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    const pending = slowStamps();
    await reopen(mod);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);

    const second = { ...BATCH, batchId: 'b'.repeat(64) };
    pending.resolve({ success: true, stamps: [BATCH, second] });
    await flush();
    expect(visible('stamp-list-loading')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(2);
  });

  test('a failed refresh keeps the cached batches, never "no storage yet"', async () => {
    const { elements, visible, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    const pending = slowStamps();
    await reopen(mod);

    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(visible('stamp-list-loading')).toBe(false);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(elements['stamp-buy-another-btn'].textContent).toBe('Buy More Storage');
  });

  test('a refresh that finds the batches gone drops the cache', async () => {
    const { elements, visible, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    const pending = slowStamps();
    await reopen(mod);
    pending.resolve({ success: true, stamps: [] });
    await flush();
    // Main's state still counts a batch: the list and the state disagree,
    // so nothing says "no storage" (round 29) until they agree.
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(0);

    slowStamps();
    await reopen(mod);
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Loading your storage…');
  });

  test("another wallet's state drops the cache before the next visit", async () => {
    const { elements, visible, mod, emit } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    mod.closeStampManager();
    await emit(withWallet(needsStorage(), OTHER_WALLET));
    slowStamps();
    global.window.publishSetup.getState.mockResolvedValue(withWallet(needsStorage(), OTHER_WALLET));
    await mod.openStampManager();
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-loading')).toBe(true);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Loading your storage…');
  });

  test("a wallet change while open clears the previous wallet's cards and reloads", async () => {
    const { elements, visible, emit } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    const pending = slowStamps();
    await emit(withWallet(ready(), OTHER_WALLET));
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(visible('stamp-list-loading')).toBe(true);

    pending.resolve({ success: true, stamps: [] });
    await flush();
    // Main's state for that wallet still counts a batch: no claim (round 29).
    expect(visible('stamp-list-empty')).toBe(false);
    // Main's state now says none too: its list, read again, decides.
    const again = slowStamps();
    await emit(withWallet(needsStorage(), OTHER_WALLET));
    expect(visible('stamp-list-empty')).toBe(false);
    again.resolve({ success: true, stamps: [] });
    await flush();
    expect(visible('stamp-list-empty')).toBe(true);
  });

  test('a failed refresh says the cached list may be out of date', async () => {
    const { visible, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    expect(visible('stamp-list-stale')).toBe(false);
    let pending = slowStamps();
    await reopen(mod);
    // While the refresh runs, the spinner line says so; no stale line yet.
    expect(visible('stamp-list-stale')).toBe(false);
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(visible('stamp-list-stale')).toBe(true);
    expect(visible('stamp-list-loading')).toBe(false);

    // A later refresh that lands takes it away.
    pending = slowStamps();
    await reopen(mod);
    expect(visible('stamp-list-stale')).toBe(false);
    pending.resolve({ success: true, stamps: [refetched(BATCH, 2)] });
    await flush();
    expect(visible('stamp-list-stale')).toBe(false);
  });

  // Codex round 28: a read that failed with nothing cached says so, never
  // "You have no storage yet" with a buy invitation.
  test('a failed read with nothing cached says the list couldn\'t be read, never that the wallet owns nothing', async () => {
    const { elements, visible, mod } = await load({ state: withWallet(needsStorage()) });
    expect(visible('stamp-list-empty')).toBe(true);
    const pending = slowStamps();
    await reopen(mod);
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-stale')).toBe(true);
    expect(elements['stamp-list-stale'].textContent).toBe("Freedom couldn't read your storage list, so it can't say what this wallet owns. Open this screen again to retry.");
  });

  test('a cached batch whose time ran out reads "Not usable", without actions', async () => {
    const realNow = Date.now;
    const fetchedAt = realNow();
    try {
      Date.now = () => fetchedAt;
      const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
      Date.now = () => fetchedAt + 40 * 86400 * 1000;
      const pending = slowStamps();
      await reopen(mod);
      pending.resolve({ success: false, error: 'node unreachable' });
      await flush();
      const card = elements['stamp-batch-list'].children[0];
      expect(card.children[0].textContent).toBe('Not usable');
      expect(actionButtons(elements)).toHaveLength(0);
    } finally {
      Date.now = realNow;
    }
  });

  test("a failed reload also turns off an open extension form's presets", async () => {
    const { elements, emit } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    // The first list landed before getState; a reload draws it with the state.
    await emit({ ...withWallet(ready()), operation: { id: 'op-0', phase: 'done' } });
    global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({
      durations: [
        { days: 30, quote: { price: { display: '1.0' } } },
        { days: 90, error: 'no quote' },
      ],
    });
    const keepLonger = actionButtons(elements).find((btn) => btn.textContent === 'Keep Longer');
    keepLonger.listeners.click[0]();
    await flush();
    const presets = () =>
      elements['stamp-batch-list'].querySelectorAll('.stamp-extend-presets')[0].children;
    const custom = () =>
      elements['stamp-batch-list'].querySelectorAll('.stamp-extend-custom-btn')[0];
    expect(presets()).toHaveLength(2);
    expect(presets().map((btn) => btn.disabled)).toEqual([false, true]);
    expect(custom().disabled).toBe(true);

    // A purchase elsewhere reloads the list, and the reload fails.
    let pending = slowStamps();
    await emit({ ...withWallet(ready()), operation: { id: 'op-1', phase: 'done' } });
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(keepLonger.disabled).toBe(true);
    expect(presets().map((btn) => btn.disabled)).toEqual([true, true]);
    expect(custom().disabled).toBe(true);

    // The next reload lands: the quoted preset is back, the unquoted one stays off.
    pending = slowStamps();
    await emit({ ...withWallet(ready()), operation: { id: 'op-2', phase: 'done' } });
    pending.resolve({ success: true, stamps: [refetched(BATCH, 2)] });
    await flush();
    expect(keepLonger.disabled).toBe(false);
    expect(presets().map((btn) => btn.disabled)).toEqual([false, true]);
  });

  test('a form opened while the list is stale gets no live presets', async () => {
    const { elements, emit } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    // The first list landed before getState; a reload draws it with the state.
    await emit({ ...withWallet(ready()), operation: { id: 'op-0', phase: 'done' } });
    let prices;
    global.window.publishSetup.getExtendOptions = jest.fn(
      () => new Promise((resolve) => (prices = resolve))
    );
    const keepLonger = actionButtons(elements).find((btn) => btn.textContent === 'Keep Longer');
    keepLonger.listeners.click[0]();
    // The reload fails before the form's prices arrive.
    const pending = slowStamps();
    await emit({ ...withWallet(ready()), operation: { id: 'op-1', phase: 'done' } });
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    prices({ durations: [{ days: 30, quote: { price: { display: '1.0' } } }] });
    await flush();
    const presets =
      elements['stamp-batch-list'].querySelectorAll('.stamp-extend-presets')[0].children;
    expect(presets).toHaveLength(1);
    expect(presets[0].disabled).toBe(true);
  });

  test('Keep Longer prices and starts any number of days (#1257)', async () => {
    jest.useFakeTimers();
    try {
      const { elements, emit } = await load({ state: withWallet(ready()), stamps: [BATCH] });
      await emit({ ...withWallet(ready()), operation: { id: 'op-0', phase: 'done' } });
      global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({ durations: [] });
      global.window.publishSetup.quote = jest
        .fn()
        .mockResolvedValue({ quote: { price: { display: '2.5' } }, error: null });
      global.window.publishSetup.arm = jest.fn().mockResolvedValue({ ok: true });
      const keepLonger = actionButtons(elements).find((btn) => btn.textContent === 'Keep Longer');
      keepLonger.listeners.click[0]();
      await flush();

      const list = elements['stamp-batch-list'];
      const input = list.querySelectorAll('.stamp-extend-days-input')[0];
      const button = list.querySelectorAll('.stamp-extend-custom-btn')[0];
      const error = list.querySelectorAll('.stamp-extend-custom-error')[0];
      const type = async (value) => {
        input.value = value;
        input.listeners.input[0]();
        jest.advanceTimersByTime(400);
        await flush();
      };

      await type('0');
      expect(error.textContent).toBe('Enter a whole number of days from 1 to 3650.');
      expect(error.classList.contains('hidden')).toBe(false);
      expect(global.window.publishSetup.quote).not.toHaveBeenCalled();
      expect(button.disabled).toBe(true);

      await type('400');
      expect(global.window.publishSetup.quote).toHaveBeenCalledWith({
        kind: 'extend',
        batchId: BATCH.batchId,
        days: 400,
      });
      expect(error.classList.contains('hidden')).toBe(true);
      expect(button.textContent).toBe('+400 days · 2.5 xDAI');
      expect(button.disabled).toBe(false);

      button.listeners.click[0]();
      await flush();
      expect(global.window.publishSetup.arm).toHaveBeenCalledWith({
        kind: 'extend',
        batchId: BATCH.batchId,
        days: 400,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  // Codex round 26 on #1571: an open form's prices are of the node read
  // they came from; another read prices it again, nothing offered meanwhile.
  test("an open Keep Longer form drops another node read's prices, presets and typed days alike, and reads this node's", async () => {
    jest.useFakeTimers();
    try {
      const { elements, emit } = await load({ state: withWallet(ready()), stamps: [BATCH] });
      const shown = { ...withWallet(ready()), operation: { id: 'op-0', phase: 'done' } };
      await emit(shown);
      global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({ durations: [{ days: 30, quote: { price: { display: '1.0' } } }] });
      global.window.publishSetup.quote = jest.fn().mockResolvedValue({ quote: { price: { display: '2.5' } }, error: null });
      actionButtons(elements).find((btn) => btn.textContent === 'Keep Longer').listeners.click[0]();
      await flush();
      const list = elements['stamp-batch-list'];
      const presets = () => list.querySelectorAll('.stamp-extend-presets')[0].children;
      const input = list.querySelectorAll('.stamp-extend-days-input')[0];
      const custom = list.querySelectorAll('.stamp-extend-custom-btn')[0];
      input.value = '400';
      input.listeners.input[0]();
      jest.advanceTimersByTime(400);
      await flush();
      expect([presets()[0].textContent, custom.textContent, custom.disabled]).toEqual(['+1 month · 1.0 xDAI', '+400 days · 2.5 xDAI', false]);

      let answerPresets;
      global.window.publishSetup.getExtendOptions = jest.fn(() => new Promise((resolve) => (answerPresets = resolve)));
      global.window.publishSetup.quote = jest.fn().mockResolvedValue({ quote: { price: { display: '3.1' } }, error: null });
      await emit({ ...shown, node: { status: 'running', registryMode: 'bundled', read: '2:0' } });
      expect(presets()).toHaveLength(0);
      expect(list.querySelectorAll('.stamp-extend-cost')[0].textContent).toBe('Getting prices…');
      expect([custom.textContent, custom.disabled]).toEqual(['+400 days · …', true]);
      answerPresets({ durations: [{ days: 30, quote: { price: { display: '1.2' } } }] });
      jest.advanceTimersByTime(400);
      await flush();
      expect([presets()[0].textContent, custom.textContent, custom.disabled]).toEqual(['+1 month · 1.2 xDAI', '+400 days · 3.1 xDAI', false]);
      // Two reads in a row: the earlier one's late answer draws nothing.
      const answers = [];
      global.window.publishSetup.getExtendOptions = jest.fn(() => new Promise((resolve) => answers.push(resolve)));
      await emit({ ...shown, node: { status: 'running', registryMode: 'bundled', read: '3:0' } });
      await emit({ ...shown, node: { status: 'running', registryMode: 'bundled', read: '4:0' } });
      answers[1]({ durations: [{ days: 30, quote: { price: { display: '1.4' } } }] });
      await flush();
      answers[0]({ durations: [{ days: 30, quote: { price: { display: '9.9' } } }] });
      await flush();
      expect(presets().map((btn) => btn.textContent)).toEqual(['+1 month · 1.4 xDAI']);
    } finally {
      jest.useRealTimers();
    }
  });

  test('Make Bigger offers every larger size, past the plans (#1257)', async () => {
    const sized = () => ({
      ...withWallet(ready()),
      sizes: [
        { depth: 22, usableBytes: 7_730_000_000 },
        { depth: 23, usableBytes: 19_940_000_000 },
        { depth: 28, usableBytes: 993_650_000_000 },
      ],
    });
    const { elements, emit } = await load({ state: sized(), stamps: [BATCH] });
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({
      sizes: [
        { depth: 23, usableBytes: 19_940_000_000, quote: { price: { display: '1.0' } } },
        { depth: 28, usableBytes: 993_650_000_000, quote: { price: { display: '32.0' } } },
      ],
    });
    const grow = actionButtons(elements).find((btn) => btn.textContent === 'Make Bigger');
    expect(grow).toBeDefined();
    grow.listeners.click[0]();
    await flush();
    const presets =
      elements['stamp-batch-list'].querySelectorAll('.stamp-extend-presets')[0].children;
    expect(presets.map((btn) => btn.textContent)).toEqual([
      'Up to 19.9 GB · 1.0 xDAI',
      'Up to 994 GB · 32.0 xDAI',
    ]);
    expect(elements['stamp-batch-list'].querySelectorAll('.stamp-extend-days-input')).toHaveLength(
      0
    );
  });

  test('cached cards wait for getState to confirm the wallet', async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    // The node wallet changed while the screen was closed; no state was pushed.
    let answer;
    global.window.publishSetup.getState.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    slowStamps();
    const opening = mod.openStampManager();
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Loading your storage…');
    answer(withWallet(ready(), OTHER_WALLET));
    await opening;
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
  });

  test('cached cards show once getState names the same wallet', async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    let answer;
    global.window.publishSetup.getState.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = slowStamps();
    const opening = mod.openStampManager();
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    answer(withWallet(ready()));
    await opening;
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Checking for changes…');
    expect(actionButtons(elements).every((btn) => btn.disabled)).toBe(true);
    pending.resolve({ success: true, stamps: [refetched(BATCH, 2)] });
    await flush();
    expect(actionButtons(elements).every((btn) => !btn.disabled)).toBe(true);
  });

  test("a list that fails before getState answers never shows the last wallet's cache", async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    let answer;
    global.window.publishSetup.getState.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = slowStamps();
    const opening = mod.openStampManager();
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    answer(withWallet(ready(), OTHER_WALLET));
    await opening;
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
  });

  test('a list that failed before getState answered gives way to the cache', async () => {
    const { elements, visible, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    let answer;
    global.window.publishSetup.getState.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = slowStamps();
    const opening = mod.openStampManager();
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    answer(withWallet(ready()));
    await opening;
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-stale')).toBe(true);
  });

  test('a list that fails before getState answers never reads "no storage yet"', async () => {
    const { elements, visible, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    let answer;
    global.window.publishSetup.getState.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = slowStamps();
    const opening = mod.openStampManager();
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    // The cache may be this wallet's: still loading, never "no storage".
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-loading')).toBe(true);
    expect(elements['stamp-list-loading-text'].textContent).toBe('Loading your storage…');
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    answer(withWallet(ready()));
    await opening;
    await flush();
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-loading')).toBe(false);
  });

  test('a list that failed while getState failed shows the cache once a state is pushed', async () => {
    const { elements, visible, emit, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    mod.closeStampManager();
    global.window.publishSetup.getState.mockRejectedValue(new Error('ipc gone'));
    global.window.swarmNode.getStamps.mockResolvedValue({ success: false, error: 'down' });
    await mod.openStampManager();
    await flush();
    // Nothing knows the wallet: no cards, no "no storage yet", and a line
    // saying the list couldn't be checked rather than an endless spinner.
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-loading')).toBe(false);
    expect(visible('stamp-list-stale')).toBe(true);

    // The same wallet's state arrives with an unchanged stamps key, so no
    // reload runs: the cache is drawn from the push alone.
    await emit(withWallet(ready()));
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-stale')).toBe(true);
    expect(actionButtons(elements).every((btn) => btn.disabled)).toBe(true);
  });

  for (const [label, settle] of [
    ['rejects', (getState) => getState.mockRejectedValue(new Error('ipc gone'))],
    ['answers nothing', (getState) => getState.mockResolvedValue(null)],
  ]) {
    test(`a list that fails after getState ${label} says it couldn't be checked`, async () => {
      const { elements, visible, emit, mod } = await load({
        state: withWallet(ready()),
        stamps: [BATCH],
      });
      mod.closeStampManager();
      settle(global.window.publishSetup.getState);
      const pending = slowStamps();
      await mod.openStampManager();
      await flush();
      // getState is done, /stamps still loading: the spinner is right.
      expect(visible('stamp-list-loading')).toBe(true);
      pending.resolve({ success: false, error: 'node unreachable' });
      await flush();
      // No hand-off is left to run, so no endless "Loading your storage…".
      expect(elements['stamp-batch-list'].children).toHaveLength(0);
      expect(visible('stamp-list-empty')).toBe(false);
      expect(visible('stamp-list-loading')).toBe(false);
      expect(visible('stamp-list-stale')).toBe(true);

      await emit(withWallet(ready()));
      expect(elements['stamp-batch-list'].children).toHaveLength(1);
      expect(visible('stamp-list-stale')).toBe(true);
      expect(actionButtons(elements).every((btn) => btn.disabled)).toBe(true);
    });
  }

  test("a getState from an earlier visit doesn't settle this one", async () => {
    const { visible, mod } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    mod.closeStampManager();
    let reject;
    global.window.publishSetup.getState.mockImplementationOnce(
      () => new Promise((_, rej) => (reject = rej))
    );
    slowStamps();
    const first = mod.openStampManager();
    mod.closeStampManager();
    let answer;
    global.window.publishSetup.getState.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = slowStamps();
    const second = mod.openStampManager();
    reject(new Error('ipc gone'));
    await first;
    pending.resolve({ success: false, error: 'node unreachable' });
    await flush();
    // This visit's getState is still out: keep waiting for it.
    expect(visible('stamp-list-loading')).toBe(true);
    expect(visible('stamp-list-stale')).toBe(false);
    answer(withWallet(ready()));
    await second;
    await flush();
    expect(visible('stamp-list-loading')).toBe(false);
  });

  test('a pushed state with no cache for its wallet settles a held failure as unread', async () => {
    const { elements, visible, emit, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    mod.closeStampManager();
    global.window.publishSetup.getState.mockRejectedValue(new Error('ipc gone'));
    global.window.swarmNode.getStamps.mockResolvedValue({ success: false, error: 'down' });
    await mod.openStampManager();
    await flush();
    expect(visible('stamp-list-empty')).toBe(false);
    // Another wallet: its own list loads (and fails again); no old cards.
    await emit(withWallet(needsStorage(), OTHER_WALLET));
    expect(elements['stamp-batch-list'].children).toHaveLength(0);
    // Its list failed: said as unread, never "no storage" (round 28).
    expect(visible('stamp-list-empty')).toBe(false);
    expect(visible('stamp-list-stale')).toBe(true);
    expect(elements['stamp-list-stale'].textContent).toMatch(/^Freedom couldn't read your storage list/);
  });

  test('cached batches show beside the wallet-history search', async () => {
    const { elements, visible, mod } = await load({
      state: withWallet(ready()),
      stamps: [BATCH],
    });
    slowStamps();
    global.window.publishSetup.getState.mockResolvedValue(withWallet(held(SCANNING)));
    await reopen(mod);
    expect(visible('stamp-scan-status')).toBe(true);
    expect(visible('stamp-list-empty')).toBe(false);
    expect(elements['stamp-batch-list'].children).toHaveLength(1);
  });
});

describe('who pays for a batch, and its warnings (#1406)', () => {
  const WALLET = '0x' + '1'.repeat(40);
  const withWallet = (state) => ({
    ...state,
    account: { walletAddress: WALLET, chequebook: null },
  });
  const SITE = 'https://storage.example';
  const SITE_BATCH = {
    ...BATCH,
    batchId: 'b'.repeat(64),
    fundedBy: SITE,
    // As main gives it: the relay's checked host only (round 21, #1571).
    relay: 'relay.storage.example',
    stampedChunks: 28,
    fullness: 0.0625,
  };
  const cards = (elements) => elements['stamp-batch-list'].children;
  const rowValue = (card, label) =>
    card.children.find((row) => row.children[0]?.textContent === label)?.children[1].textContent;
  const buttons = (card, cls) => card.querySelectorAll(cls);
  const warnings = (card) =>
    card.querySelectorAll('.ui-callout__body').map((body) => body.textContent);

  test.each(['https://relay.storage.example/x', 'send 0.45 xDAI to 0x9999'])("a relay in any other form than main's checked host shows no relay row, and a malformed batch ID no tooltip (round 22): %s", async (relay) => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const { elements, emit } = await load({ state: sized(), stamps: [{ ...SITE_BATCH, relay, batchId: 'not-a-batch' }] });
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    const [card] = cards(elements);
    expect(rowValue(card, 'Relay')).toBeUndefined();
    const idRow = card.children.find((row) => row.className === 'stamp-batch-id');
    expect(idRow?.title ?? '').toBe('');
  });

  test("a site's batch names the site, links back to it, and offers no Make Bigger", async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const { elements, emit, createTab } = await load({ state: sized(), stamps: [SITE_BATCH] });
    // Drawn with the sizes, so a Make Bigger would have somewhere to go.
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    const [card] = cards(elements);
    expect(rowValue(card, 'Added by')).toBe('storage.example');
    expect(rowValue(card, 'Stored')).toBe('115 kB');
    expect(rowValue(card, 'Used')).toBeUndefined();
    expect(rowValue(card, 'Relay')).toBe('relay.storage.example');
    const actions = buttons(card, '.stamp-batch-action-btn');
    expect(actions.map((btn) => btn.textContent)).toEqual(['Open storage.example']);
    actions[0].listeners.click[0]();
    expect(createTab).toHaveBeenCalledWith(SITE);
    // Keeping it longer is there for a user who asks, not as an action.
    expect(buttons(card, '.stamp-batch-self-extend').map((btn) => btn.textContent)).toEqual([
      'Pay to Keep Longer',
    ]);
    expect(warnings(card)).toEqual([]);
  });

  test('a sub-megabyte batch spells kB the same way in its Size and Stored rows', async () => {
    // Depth 17, the smallest batch a site can add: 44,700 usable bytes.
    const { elements } = await load({
      state: withWallet(ready()),
      stamps: [{ ...SITE_BATCH, depth: 17, sizeBytes: 44_700, stampedChunks: 3 }],
    });
    const [card] = cards(elements);
    expect(rowValue(card, 'Size')).toBe('45 kB');
    expect(rowValue(card, 'Stored')).toBe('12 kB');
  });

  test("the node's own batch says so and keeps its actions", async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const { elements, emit } = await load({
      state: sized(),
      stamps: [{ ...BATCH, fundedBy: null, stampedChunks: 0, fullness: 0 }],
    });
    // The first list landed before getState; a reload draws it with the sizes.
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    const [card] = cards(elements);
    // No site recorded is no proof the node wallet paid (round 31).
    expect(rowValue(card, 'Added by')).toBe('No site recorded on this device');
    expect(rowValue(card, 'Stored')).toBe('Nothing this node stamped');
    expect(rowValue(card, 'Relay')).toBeUndefined();
    expect(buttons(card, '.stamp-batch-action-btn').map((btn) => btn.textContent)).toEqual([
      'Keep Longer',
      'Make Bigger',
    ]);
    expect(buttons(card, '.stamp-batch-self-extend')).toHaveLength(0);
  });

  test('a node that does not count stamps still shows the fullest bucket as Used', async () => {
    const { elements } = await load({ state: withWallet(ready()), stamps: [BATCH] });
    const [card] = cards(elements);
    expect(rowValue(card, 'Used')).toBe('3%');
    expect(rowValue(card, 'Stored')).toBeUndefined();
  });

  test('Pay to Keep Longer names who pays this time, never who paid before', async () => {
    const { elements } = await load({ state: withWallet(ready()), stamps: [SITE_BATCH] });
    global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({
      durations: [{ days: 30, quote: { price: { display: '0.5' } } }],
    });
    const [card] = cards(elements);
    buttons(card, '.stamp-batch-self-extend')[0].listeners.click[0]();
    await flush();
    expect(card.querySelectorAll('.stamp-extend-cost')[0].textContent).toBe(
      // Round 33: no claim that the site pays.
      'Your node wallet pays to extend the batch storage.example added: with xBZZ it holds, and xDAI swapped for any it lacks.'
    );
    // The node's own batch: the same units (round 34).
    const own = await load({ state: withWallet(ready()), stamps: [{ ...BATCH, fundedBy: null }] });
    global.window.publishSetup.getExtendOptions = jest.fn().mockResolvedValue({ durations: [{ days: 30, quote: { price: { display: '0.5' } } }] });
    const [ownCard] = cards(own.elements);
    buttons(ownCard, '.stamp-batch-action-btn').find((btn) => btn.textContent === 'Keep Longer').listeners.click[0]();
    await flush();
    expect(ownCard.querySelectorAll('.stamp-extend-cost')[0].textContent).toBe('Your node wallet pays, as for a new plan: with xBZZ it holds, and xDAI swapped for any it lacks.');
  });

  test('a stale list leaves the link to the site on, and paying off', async () => {
    const { elements, mod } = await load({ state: withWallet(ready()), stamps: [SITE_BATCH] });
    global.window.swarmNode.getStamps.mockResolvedValue({ success: false, error: 'down' });
    mod.closeStampManager();
    await mod.openStampManager();
    await flush();
    const [card] = cards(elements);
    expect(buttons(card, '.stamp-batch-action-btn')[0].disabled).not.toBe(true);
    expect(buttons(card, '.stamp-batch-self-extend')[0].disabled).toBe(true);
  });

  test.each([
    [
      "the node's batch",
      null,
      // When its coverage ends, a fact; Keep Longer stays its action, never
      // advised (round 35).
      "This batch's coverage ends in 3 days 1 hour. Uploads no other storage pays for stop being kept on Swarm then.",
    ],
    [
      "a site's batch",
      SITE,
      // Who added it, never that the site renews it (round 35).
      "This batch's coverage ends in 3 days 1 hour. Uploads no other storage pays for stop being kept on Swarm then. storage.example added it.",
    ],
  ])('%s says when its coverage ends, within a week of it', async (_label, fundedBy, text) => {
    const { elements } = await load({
      state: withWallet(ready()),
      stamps: [{ ...BATCH, fundedBy, ttlSeconds: 3 * 86400 + 3600 }],
    });
    expect(warnings(cards(elements)[0])).toEqual([text]);
  });

  // #1609: a 2-day batch bought a minute ago read "1 day" everywhere.
  test('a fresh 2-day batch reads 1 day 23 hours, never more than is left', async () => {
    const { elements } = await load({
      state: withWallet(ready()),
      stamps: [{ ...BATCH, ttlSeconds: 2 * 86400 - 60 }],
    });
    const [card] = cards(elements);
    expect(rowValue(card, 'Time remaining')).toBe('1 day 23 hours');
    expect(warnings(card)).toEqual([
      "This batch's coverage ends in 1 day 23 hours. Uploads no other storage pays for stop being kept on Swarm then.",
    ]);
  });

  test('an expired batch says so, and that its content is no longer kept', async () => {
    const { elements } = await load({
      state: withWallet(ready()),
      stamps: [{ ...SITE_BATCH, usable: false, expired: true, ttlSeconds: 0 }],
    });
    const [card] = cards(elements);
    expect(card.children[0].textContent).toBe('Expired');
    expect(warnings(card)).toEqual([
      'Expired, so what only this batch paid for is no longer kept on Swarm. storage.example added it.',
    ]);
    // The way back to the site stays; paying for it here doesn't.
    expect(buttons(card, '.stamp-batch-action-btn').map((btn) => btn.textContent)).toEqual([
      'Open storage.example',
    ]);
    expect(buttons(card, '.stamp-batch-self-extend')).toHaveLength(0);
    // The node's own: what only it paid for is gone, never "what you stored"
    // (an upload may be kept by another batch, round 31).
    const own = await load({ state: withWallet(ready()), stamps: [{ ...BATCH, fundedBy: null, usable: false, expired: true, ttlSeconds: 0 }] });
    expect(warnings(cards(own.elements)[0])).toEqual(['Expired, so what only this batch paid for is no longer kept on Swarm.']);
  });

  // Round 31: the full card's advice follows main's word on room, also when
  // that word arrives after the list was drawn (the list read first, then
  // main's state).
  test("a full batch's facts are redrawn when main's word on room arrives after the list", async () => {
    const A = { ...BATCH, fundedBy: null, isMutable: false, fullness: 1, full: true, publishable: false, takesNewStamps: false };
    const B = { ...BATCH, batchId: 'b'.repeat(64), fundedBy: null };
    const { elements, emit } = await load({ state: withWallet(ready()), stamps: [A, B] });
    await flush();
    expect(warnings(cards(elements)[0])).toEqual(['Full: Freedom stores nothing more with this batch. Your other storage still has room.']);
    // Main's word turns to no room listed while this list still shows B
    // with room (its read raced main's): the two disagree, so neutral words,
    // no purchase advised and no room claimed (round 34).
    await emit(withWallet(needsStorage({ action: 'storage', siteStorageCaveat: 'x', stamps: undefined })));
    await flush();
    expect(warnings(cards(elements)[0])).toEqual(['Full: Freedom stores nothing more with this batch. What your node lists is changing; this screen updates with it.']);
    // Both reads agree there's no room (B gone from the list too): the
    // caveat, a fact, and no purchase advised (round 35).
    const lone = await load({ state: withWallet(needsStorage({ action: 'storage', siteStorageCaveat: 'x' })), stamps: [A] });
    await flush();
    expect(warnings(cards(lone.elements)[0])).toEqual(['Full: Freedom stores nothing more with this batch. Storage a site bought for this wallet can still appear after a restore.']);
  });

  test('a nearly full batch warns, saying who added a site batch, never to buy (round 35)', async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const { elements, emit } = await load({
      state: sized(),
      stamps: [
        { ...BATCH, fundedBy: null, fullness: 0.8 },
        { ...SITE_BATCH, fullness: 0.75 },
      ],
    });
    // Drawn with the sizes, so the node's card offers Make Bigger.
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    const [own, site] = cards(elements);
    // Beside another batch that can take uploads: no purchase suggested
    // (round 32).
    expect(warnings(own)).toEqual([
      'Nearly full: once it is, Freedom stores nothing more with it. Your other storage still has room.',
    ]);
    // Nor does the site's batch point at its site over the room beside it
    // (round 33).
    expect(warnings(site)).toEqual([
      'Nearly full: once it is, Freedom stores nothing more with it. Your other storage still has room. storage.example added it.',
    ]);
    // A full site batch beside room main lists: the same.
    const fullSite = await load({ state: sized(), stamps: [{ ...SITE_BATCH, fullness: 1, full: true, publishable: false, takesNewStamps: false }, { ...BATCH, fundedBy: null }] });
    await fullSite.emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(warnings(cards(fullSite.elements)[0])).toEqual(['Full: Freedom stores nothing more with this batch. Your other storage still has room. storage.example added it.']);
    // A site batch alone: who added it, never that the site may offer more.
    const siteAlone = await load({ state: sized(), stamps: [{ ...SITE_BATCH, fullness: 0.75 }] });
    await siteAlone.emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(warnings(cards(siteAlone.elements)[0])).toEqual(['Nearly full: once it is, Freedom stores nothing more with it. storage.example added it.']);
    // Beside a just-bought, empty B still propagating (the core's second
    // pass uploads with it, no move goes to it yet): B's status, no purchase
    // advised (round 34).
    const besidePropagating = await load({ state: sized(), stamps: [{ ...BATCH, fundedBy: null, fullness: 0.8 }, { ...BATCH, batchId: 'b'.repeat(64), fundedBy: null, usable: false, pending: true, propagating: true, fullness: 0, full: false, takesNewStamps: false, publishable: false }] });
    await besidePropagating.emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(warnings(cards(besidePropagating.elements)[0])).toEqual([
      'Nearly full: once it is, Freedom stores nothing more with it. Another batch your node lists is propagating, and takes uploads now.',
    ]);
    // Alone: its state, and Make Bigger as its action, never advised.
    const alone = await load({ state: sized(), stamps: [{ ...BATCH, fundedBy: null, fullness: 0.8 }] });
    await alone.emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(warnings(cards(alone.elements)[0])).toEqual([
      'Nearly full: once it is, Freedom stores nothing more with it.',
    ]);
    expect(buttons(cards(alone.elements)[0], '.stamp-batch-action-btn').map((btn) => btn.textContent)).toEqual(['Keep Longer', 'Make Bigger']);
  });

  // Round 26 on #1571: a full immutable batch is no batch to publish with,
  // as readiness and the move picker count it; a full mutable one takes
  // uploads over its oldest.
  test('a full batch of either kind reads "Full", not "Usable", and says Freedom publishes nothing more with it', async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const { elements, emit } = await load({
      state: sized(),
      stamps: [
        { ...BATCH, fundedBy: null, isMutable: false, fullness: 1, full: true, publishable: false, takesNewStamps: false },
        { ...BATCH, batchId: 'b'.repeat(64), fundedBy: null, isMutable: true, fullness: 1, full: true, publishable: false, takesNewStamps: false },
      ],
    });
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    const [immutable, mutable] = cards(elements);
    expect(immutable.children[0].textContent).toBe('Full');
    // Nearly full, a mutable batch says the same as once it is full (round 27).
    const nearly = await load({ state: sized(), stamps: [{ ...BATCH, fundedBy: null, isMutable: true, fullness: 0.9 }] });
    await nearly.emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(warnings(cards(nearly.elements)[0])[0]).toMatch(/^Nearly full: once it is, Freedom publishes nothing more with it\./);
    // Scoped to this batch (round 31).
    expect(warnings(immutable)[0]).toMatch(/^Full: Freedom stores nothing more with this batch\./);
    expect(mutable.children[0].textContent).toBe('Full');
    expect(warnings(mutable)[0]).toMatch(/^Full: Freedom publishes nothing more with this batch, as new uploads could overwrite earlier ones stored with it\./);
  });

  // Round 28: "Confirming" only on the node's word that it propagates.
  test('a pending batch reads "Confirming" only when the node says it is propagating; without the flag, "Not usable yet"', async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const waiting = { ...BATCH, fundedBy: null, usable: false, pending: true, takesNewStamps: false };
    const { elements, emit } = await load({ state: sized(), stamps: [{ ...waiting, propagating: true }, { ...waiting, batchId: 'b'.repeat(64), propagating: false }] });
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(cards(elements).map((card) => card.children[0].textContent)).toEqual(['Confirming', 'Not usable yet']);
  });

  // Codex round 27: a batch that fills between refreshes, its size and
  // percentage unchanged, is drawn again from main's one reading.
  test('a batch that fills between refreshes, size and percentage unchanged, is drawn again as Full', async () => {
    const sized = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const nearly = { ...BATCH, fundedBy: null, isMutable: false, fullness: 0.996, full: false, takesNewStamps: true, usagePercent: 100 };
    const { elements, emit } = await load({ state: sized(), stamps: [nearly] });
    await emit({ ...sized(), operation: { id: 'op-0', phase: 'done' } });
    expect(cards(elements)[0].children[0].textContent).toBe('Usable');
    global.window.swarmNode.getStamps = jest.fn().mockResolvedValue({ success: true, stamps: [{ ...nearly, fullness: 1, full: true, publishable: false, takesNewStamps: false }] });
    await emit({ ...sized(), operation: { id: 'op-1', phase: 'done' } });
    await flush();
    expect(cards(elements)[0].children[0].textContent).toBe('Full');
    expect(warnings(cards(elements)[0])[0]).toMatch(/^Full: Freedom stores nothing more with this batch\./);
  });

  test('a content-hash origin is named by the ends of its hash, and links to the whole', async () => {
    const hash = 'a1'.repeat(16) + 'c3'.repeat(16);
    const origin = `bzz://${hash}`;
    const { elements, createTab } = await load({
      state: withWallet(ready()),
      stamps: [{ ...SITE_BATCH, fundedBy: origin, fullness: 0.8 }],
    });
    const [card] = cards(elements);
    const short = `bzz://${hash.slice(0, 8)}…${hash.slice(-8)}`;
    expect(rowValue(card, 'Added by')).toBe(short);
    const [manage] = buttons(card, '.stamp-batch-action-btn');
    expect(manage.textContent).toBe(`Open ${short}`);
    expect(manage.title).toBe(origin);
    expect(warnings(card)).toEqual([
      `Nearly full: once it is, Freedom stores nothing more with it. ${short} added it.`,
    ]);
    manage.listeners.click[0]();
    expect(createTab).toHaveBeenCalledWith(origin);
  });

  test('a dweb origin with a name keeps it whole', async () => {
    const { elements } = await load({
      state: withWallet(ready()),
      stamps: [{ ...SITE_BATCH, fundedBy: 'bzz://my-long-application-name.eth' }],
    });
    expect(rowValue(cards(elements)[0], 'Added by')).toBe('bzz://my-long-application-name.eth');
  });

  test("the node's warnings state facts, the same whatever actions its card offers (round 35)", async () => {
    // At the largest size: Keep Longer is there, Make Bigger is not.
    const top = () => ({ ...withWallet(ready()), sizes: [{ depth: 23, usableBytes: 2e10 }] });
    const nearlyDue = {
      ...BATCH,
      fundedBy: null,
      depth: 23,
      fullness: 0.8,
      ttlSeconds: 3 * 86400 + 3600,
    };
    const loaded = await load({ state: top(), stamps: [nearlyDue] });
    await loaded.emit({ ...top(), operation: { id: 'op-0', phase: 'done' } });
    let [card] = cards(loaded.elements);
    expect(buttons(card, '.stamp-batch-action-btn').map((btn) => btn.textContent)).toEqual([
      'Keep Longer',
    ]);
    expect(warnings(card)).toEqual([
      "This batch's coverage ends in 3 days 1 hour. Uploads no other storage pays for stop being kept on Swarm then.",
      'Nearly full: once it is, Freedom stores nothing more with it.',
    ]);

    // Nothing can be bought: no actions, and no warning asks for one.
    const noBuy = () => ({ ...top(), canBuy: false });
    await loaded.emit({ ...noBuy(), operation: { id: 'op-1', phase: 'done' } });
    [card] = cards(loaded.elements);
    expect(buttons(card, '.stamp-batch-action-btn')).toHaveLength(0);
    expect(warnings(card)).toEqual([
      "This batch's coverage ends in 3 days 1 hour. Uploads no other storage pays for stop being kept on Swarm then.",
      'Nearly full: once it is, Freedom stores nothing more with it.',
    ]);
  });

  test('round 12: whether Freedom can buy through the node redraws the cards when only that changes, both ways (#1571)', async () => {
    const own = () => ({ ...withWallet(ready()), sizes: [{ depth: 21, usableBytes: 4e9 }, { depth: 23, usableBytes: 2e10 }] });
    const batch = { ...BATCH, fundedBy: null, depth: 21, ttlSeconds: 30 * 86400 };
    const loaded = await load({ state: own(), stamps: [batch] });
    await loaded.emit({ ...own(), operation: { id: 'op-0', phase: 'done' } });
    const actions = () => buttons(cards(loaded.elements)[0], '.stamp-batch-action-btn').map((btn) => btn.textContent);
    expect(actions()).toEqual(['Keep Longer', 'Make Bigger']);
    // The node becomes one Freedom doesn't run: nothing else changes.
    const outside = () => ({ ...own(), canBuy: false, node: { status: 'running', registryMode: 'external' }, operation: { id: 'op-0', phase: 'done' } });
    await loaded.emit(outside());
    expect(actions()).toEqual([]);
    // And back to the node Freedom runs.
    await loaded.emit({ ...own(), operation: { id: 'op-0', phase: 'done' } });
    expect(actions()).toEqual(['Keep Longer', 'Make Bigger']);
  });

  test('an origin that is no web URL is named as it is', async () => {
    const { elements, createTab } = await load({
      state: withWallet(ready()),
      stamps: [{ ...SITE_BATCH, fundedBy: 'myapp.eth' }],
    });
    const [card] = cards(elements);
    expect(rowValue(card, 'Added by')).toBe('myapp.eth');
    buttons(card, '.stamp-batch-action-btn')[0].listeners.click[0]();
    expect(createTab).toHaveBeenCalledWith('myapp.eth');
  });
});

describe('moving uploads to another batch (#1406)', () => {
  const WALLET = '0x' + '1'.repeat(40);
  const state = () => ({ ...ready(), account: { walletAddress: WALLET, chequebook: null } });
  const DAY = 86400;
  const EXPIRING = {
    ...BATCH,
    batchId: 'e'.repeat(64),
    ttlSeconds: 3 * DAY + 3600,
    fundedBy: null,
  };
  const LONGER = { ...BATCH, batchId: 'f'.repeat(64), ttlSeconds: 90 * DAY + 3600, fundedBy: null };
  // An issuer still listed, expired: what Ant lists beside a pin it stamped
  // (it answers 503 for the stamp walk with no issuer at all).
  const EXPIRED_ISSUER = { ...BATCH, batchId: 'd'.repeat(64), usable: false, expired: true, ttlSeconds: 0, takesNewStamps: false, publishable: false, fundedBy: null };
  const SITE_LONGER = {
    ...BATCH,
    batchId: 'c'.repeat(64),
    ttlSeconds: 30 * DAY + 3600,
    fundedBy: 'https://storage.example',
  };
  const upload = (ref, batches, extra = {}) => ({
    reference: ref.repeat(64),
    name: null,
    publishedWith: null,
    publishedAt: null,
    chunks: 9,
    unstamped: batches.length > 0 ? 0 : 9,
    batches: batches.map((b) => ({ batchId: b.batchId, chunks: 9 })),
    ...extra,
  });
  const node = (uploads, extra = {}) => ({
    getPinnedUploads: jest.fn().mockResolvedValue({ success: true, supported: true, uploads }),
    getMoveStatus: jest.fn().mockResolvedValue({ success: true, status: null }),
    moveUploads: jest.fn(),
    ...extra,
  });
  const cards = (elements) => elements['stamp-batch-list'].children;
  const texts = (root, cls) => root.querySelectorAll(cls).map((el) => el.textContent);
  // Every text under a node, its own included (the fake DOM keeps each
  // element's text apart).
  const deepText = (root) => [root.textContent, ...root.children.map(deepText)].join(' ');
  // Words that tell the user to pay, or that they needn't (round 35).
  const PAY_ADVICE = /\bbuy\b|buying|bigger|keep it longer|before buying|only way|unless/i;
  // The progress line's text is its second child, after the spinner.
  const progress = (elements) =>
    elements['stamp-move-status'].children[0]?.children[1]?.textContent;
  let screen = null;
  const open = async (options) => {
    screen = await load(options);
    return screen;
  };
  // A move leaves a poll behind while the screen is open.
  afterEach(() => {
    screen?.mod.closeStampManager();
    screen = null;
  });
  const button = (root, text) =>
    root.querySelectorAll('.stamp-batch-action-btn').find((btn) => btn.textContent === text);

  test('an upload list that failed says so, and keeps the batch cards (#1520)', async () => {
    const swarmNode = node([], {
      getPinnedUploads: jest.fn().mockResolvedValue({
        success: false,
        error: "The Swarm node's list of your uploads could not be read. Try again.",
      }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const notice = elements['stamp-uploads-error'];
    expect(notice.classList.contains('hidden')).toBe(false);
    expect(notice.textContent).toBe(
      "Couldn't check which of your uploads need moving. The Swarm node's list of your uploads could not be read. Try again."
    );
    expect(cards(elements)).toHaveLength(2);
  });

  test("another wallet's late upload list never shows for this one (#1520)", async () => {
    const OTHER = '0x' + '2'.repeat(40);
    for (const late of [
      {
        success: false,
        error: "The Swarm node's list of your uploads could not be read. Try again.",
      },
      {
        success: true,
        supported: true,
        uploads: [upload('1', [], { name: 'from-the-other-wallet' })],
      },
    ]) {
      let answerFirst;
      let answerStamps;
      const swarmNode = node([], {
        getPinnedUploads: jest
          .fn()
          .mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)))
          .mockImplementation(() => new Promise(() => {})),
        getStamps: jest
          .fn()
          .mockResolvedValueOnce({ success: true, stamps: [LONGER] })
          .mockImplementationOnce(() => new Promise((resolve) => (answerStamps = resolve))),
      });
      const { elements, emit, visible } = await open({
        state: state(),
        stamps: [LONGER],
        node: swarmNode,
      });
      // Another wallet; its batches are still loading when the first
      // wallet's upload list answers.
      await emit({ ...state(), account: { walletAddress: OTHER, chequebook: null } });
      answerFirst(late);
      await flush();
      expect(visible('stamp-uploads-error')).toBe(false);
      answerStamps({ success: true, stamps: [LONGER] });
      await flush();
      expect(visible('stamp-uploads-error')).toBe(false);
      expect(elements['stamp-unpaid-uploads'].children).toHaveLength(0);
      screen.mod.closeStampManager();
    }
  });

  test('an empty upload list, or a node without the stamp counts, is quiet (#1520)', async () => {
    for (const answer of [
      { success: true, supported: true, uploads: [] },
      { success: true, supported: false, uploads: [] },
    ]) {
      const swarmNode = node([], { getPinnedUploads: jest.fn().mockResolvedValue(answer) });
      const { elements } = await open({
        state: state(),
        stamps: [EXPIRING, LONGER],
        node: swarmNode,
      });
      expect(elements['stamp-uploads-error'].classList.contains('hidden')).toBe(true);
      screen.mod.closeStampManager();
    }
  });

  // Codex rounds 27 and 28: an open picker against the batches shown now,
  // on the unpaid card, which stays open while the batch cards are drawn
  // again. The controls are read again after each refresh.
  test('the unpaid card\'s open picker follows the batches shown now: a filled batch leaves it, a new one joins it, a changed pick asks again, and with none left Move goes off', async () => {
    const uploads = [upload('1', [], { name: 'old-site', publishedWith: 'd'.repeat(64) })];
    const swarmNode = node(uploads, { moveUploads: jest.fn() });
    const { elements, emit } = await open({ state: state(), stamps: [SITE_LONGER, LONGER], node: swarmNode });
    const unpaid = () => elements['stamp-unpaid-uploads'].children[0];
    const picker = () => unpaid().querySelectorAll('ui-field__control')[0];
    button(unpaid(), 'Move to a Batch').listeners.click[0]();
    expect(picker().value).toBe(LONGER.batchId);
    // A refresh: the picked batch filled, and a new batch can take uploads.
    const NEW = { ...BATCH, batchId: '9'.repeat(64), ttlSeconds: 60 * DAY + 3600, fundedBy: null };
    global.window.swarmNode.getStamps = jest.fn().mockResolvedValue({ success: true, stamps: [SITE_LONGER, { ...LONGER, full: true, takesNewStamps: false }, NEW] });
    await emit({ ...state(), operation: { id: 'op-9', phase: 'done' } });
    await flush();
    expect(picker().children.map((option) => option.value)).toEqual(['', NEW.batchId, SITE_LONGER.batchId]);
    expect(picker().value).toBe('');
    expect(texts(unpaid(), '.stamp-extend-custom-error')).toEqual(['The batch you picked can no longer take new uploads. Pick one.']);
    expect(button(unpaid(), 'Move').disabled).toBe(true);
    await button(unpaid(), 'Move').listeners.click[0]();
    expect(swarmNode.moveUploads).not.toHaveBeenCalled();
    // Picked again from what is offered now: Move is back.
    picker().value = NEW.batchId;
    picker().listeners.change[0]();
    expect(button(unpaid(), 'Move').disabled).toBe(false);
    // Then nothing can take them: no Move.
    global.window.swarmNode.getStamps = jest.fn().mockResolvedValue({ success: true, stamps: [{ ...SITE_LONGER, full: true, takesNewStamps: false }, { ...LONGER, full: true, takesNewStamps: false }, { ...NEW, full: true, takesNewStamps: false }] });
    await emit({ ...state(), operation: { id: 'op-10', phase: 'done' } });
    await flush();
    expect(picker().children.map((option) => option.value)).toEqual(['']);
    expect(button(unpaid(), 'Move').disabled).toBe(true);
    // Room again, on the same form (round 29): offered, and a pick asks again.
    global.window.swarmNode.getStamps = jest.fn().mockResolvedValue({ success: true, stamps: [SITE_LONGER, LONGER, NEW] });
    await emit({ ...state(), operation: { id: 'op-11', phase: 'done' } });
    await flush();
    expect(picker().children.map((option) => option.value)).toEqual(['', LONGER.batchId, NEW.batchId, SITE_LONGER.batchId]);
    expect(texts(unpaid(), '.stamp-extend-custom-error')).toEqual(['Batches can take these uploads again. Pick one.']);
    expect(button(unpaid(), 'Move').disabled).toBe(true);
    picker().value = LONGER.batchId;
    picker().listeners.change[0]();
    expect(button(unpaid(), 'Move').disabled).toBe(false);
  });

  // Round 28: main's refusal on its fresh read reads the list again.
  test('a move main refuses because the batch filled reads the batch list again', async () => {
    const uploads = [upload('1', [], { name: 'old-site', publishedWith: 'd'.repeat(64) })];
    const swarmNode = node(uploads, { moveUploads: jest.fn().mockResolvedValue({ ok: false, error: 'That batch has no room left. Pick another one.', batchesChanged: true }) });
    const { elements } = await open({ state: state(), stamps: [LONGER], node: swarmNode });
    const unpaid = elements['stamp-unpaid-uploads'].children[0];
    button(unpaid, 'Move to a Batch').listeners.click[0]();
    const reads = global.window.swarmNode.getStamps.mock.calls.length;
    await button(unpaid, 'Move').listeners.click[0]();
    await flush();
    expect(global.window.swarmNode.getStamps.mock.calls.length).toBe(reads + 1);
    // The refused pick is no pick: Move stays off until one is made (round 29).
    expect(button(unpaid, 'Move').disabled).toBe(true);
  });

  test('an expiring batch offers to move what only it keeps to a batch that lasts longer', async () => {
    const uploads = [
      upload('1', [EXPIRING], { name: 'my-site' }),
      // Already kept in full by a batch that outlives it.
      upload('2', [EXPIRING, LONGER]),
      upload('3', [LONGER]),
    ];
    const swarmNode = node(uploads, {
      moveUploads: jest.fn().mockResolvedValue({
        ok: true,
        status: {
          id: 1,
          batchId: LONGER.batchId,
          finishedAt: null,
          items: [{ reference: '1'.repeat(64), name: 'my-site', state: 'moving', error: null }],
          progress: { split: 9, sent: 4 },
        },
      }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, SITE_LONGER, LONGER],
      node: swarmNode,
    });
    const [card, siteCard, longCard] = cards(elements);
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      'Freedom can move one upload this batch stamped to a batch that lasts longer.',
    ]);
    // Neither batch that lasts longer offers a move.
    expect(button(siteCard, 'Move Uploads')).toBeUndefined();
    expect(button(longCard, 'Move Uploads')).toBeUndefined();

    button(card, 'Move Uploads').listeners.click[0]();
    expect(texts(card, '.stamp-extend-heading')).toEqual(['Move 1 upload to another batch']);
    expect(texts(card, '.stamp-move-upload')).toEqual(['my-site']);
    const [select] = card.querySelectorAll('ui-field__control');
    // The longest-lasting first, a site's batch named by its site.
    expect(select.children.map((o) => o.textContent)).toEqual([
      'ffffffff…ffffffff · 90 days left',
      'cccccccc…cccccccc · 30 days left · storage.example',
    ]);
    expect(select.value).toBe(LONGER.batchId);

    await button(card, 'Move').listeners.click[0]();
    await flush();
    // With the last move main had started when the uploads were read: none.
    expect(swarmNode.moveUploads).toHaveBeenCalledWith(['1'.repeat(64)], LONGER.batchId, 0, EXPIRING.batchId);
    expect(elements['stamp-move-status'].classList.contains('hidden')).toBe(false);
    expect(progress(elements)).toBe(
      'Moving 1 upload to ffffffff…ffffffff: 4 of 9 chunks stored again…'
    );
    // The form closed, and the offer waits for the move to finish.
    expect(texts(card, '.stamp-extend-heading')).toEqual([]);
    expect(button(card, 'Move Uploads').disabled).toBe(true);
  });

  test('more uploads than one move takes move in groups, the rest offered again (#1522)', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({
      ...upload('0', [EXPIRING]),
      reference: i.toString(16).padStart(64, '0'),
    }));
    const swarmNode = node(many, {
      moveUploads: jest.fn().mockResolvedValue({ ok: false, error: 'stop here' }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const [card] = cards(elements);
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      'Freedom can move 1001 uploads this batch stamped to a batch that lasts longer.',
    ]);
    button(card, 'Move Uploads').listeners.click[0]();
    expect(texts(card, '.stamp-extend-heading')).toEqual([
      'Move 1000 of 1001 uploads to another batch',
    ]);
    expect(texts(card, '.stamp-move-upload').at(-1)).toBe('and 995 more');
    expect(texts(card, '.stamp-extend-cost').at(-1)).toContain(
      'A move takes up to 1000 at a time; the other one is offered again once this one is done.'
    );
    await button(card, 'Move').listeners.click[0]();
    await flush();
    const [references, batchId] = swarmNode.moveUploads.mock.calls[0];
    expect(batchId).toBe(LONGER.batchId);
    expect(references).toEqual(many.slice(0, 1000).map((u) => u.reference));
  });

  test('past the limit, a form takes the uploads tried least first (#1522)', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({
      ...upload('0', [EXPIRING]),
      reference: i.toString(16).padStart(64, '0'),
    }));
    // Each move starts, and every upload in it fails and stays on offer.
    const swarmNode = node(many, {
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const move = async () => {
      const [card] = cards(elements);
      button(card, 'Move Uploads').listeners.click[0]();
      await button(card, 'Move').listeners.click[0]();
      await flush();
      return swarmNode.moveUploads.mock.calls.at(-1)[0];
    };
    const first = await move();
    expect(first).toEqual(many.slice(0, 1000).map((u) => u.reference));
    // The one the first group left out goes first in the next, then those
    // tried once, in the list's order.
    const second = await move();
    expect(second).toHaveLength(1000);
    expect(second[0]).toBe(many[1000].reference);
    expect(second.slice(1)).toEqual(many.slice(0, 999).map((u) => u.reference));
  });

  test("another wallet's tries don't order this one's groups (#1522)", async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({
      ...upload('0', [EXPIRING]),
      reference: i.toString(16).padStart(64, '0'),
    }));
    const swarmNode = node(many, {
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements, emit } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const move = async () => {
      const [card] = cards(elements);
      button(card, 'Move Uploads').listeners.click[0]();
      await button(card, 'Move').listeners.click[0]();
      await flush();
      return swarmNode.moveUploads.mock.calls.at(-1)[0];
    };
    await move();
    await emit({ ...state(), account: { walletAddress: '0x' + '2'.repeat(40), chequebook: null } });
    expect(await move()).toEqual(many.slice(0, 1000).map((u) => u.reference));
  });

  test('an out-of-date form offers nothing until the uploads are read again, then sends the new number (#1522)', async () => {
    let answerUploads;
    const swarmNode = node([], {
      getPinnedUploads: jest
        .fn()
        .mockResolvedValueOnce({
          success: true,
          supported: true,
          uploads: [upload('1', [EXPIRING]), upload('2', [EXPIRING])],
        })
        .mockImplementationOnce(() => new Promise((resolve) => (answerUploads = resolve))),
      getMoveStatus: jest
        .fn()
        .mockResolvedValueOnce({ success: true, status: null })
        .mockResolvedValueOnce({ success: true, status: null })
        // Another window's move 1 has ended by the time the list is read again.
        .mockResolvedValue({
          success: true,
          status: {
            id: 1,
            batchId: LONGER.batchId,
            finishedAt: Date.now(),
            items: [],
            progress: null,
          },
        }),
      moveUploads: jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          stale: true,
          error: 'This list is out of date. Cancel to see which uploads still need moving.',
        })
        .mockResolvedValue({ ok: true, status: null }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    let [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(swarmNode.moveUploads.mock.calls[0][2]).toBe(0);
    // Cancel before the list comes back: nothing to open.
    card.querySelectorAll('.stamp-extend-cancel-btn')[0].listeners.click[0]();
    expect(button(card, 'Move Uploads')).toBeUndefined();
    // The list comes back, read after move 1: only what still needs moving,
    // sent with that number.
    answerUploads({
      success: true,
      supported: true,
      uploads: [upload('1', [EXPIRING, LONGER]), upload('2', [EXPIRING])],
    });
    await flush();
    [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(swarmNode.moveUploads).toHaveBeenLastCalledWith(['2'.repeat(64)], LONGER.batchId, 1, EXPIRING.batchId);
  });

  test('an open form keeps the number its uploads were read with, though the list is read again (#1522)', async () => {
    const swarmNode = node([upload('1', [EXPIRING])], {
      getMoveStatus: jest
        .fn()
        .mockResolvedValueOnce({ success: true, status: null })
        .mockResolvedValueOnce({ success: true, status: null })
        .mockResolvedValue({
          success: true,
          status: {
            id: 3,
            batchId: LONGER.batchId,
            finishedAt: Date.now(),
            items: [],
            progress: null,
          },
        }),
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements, emit } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    // The same wallet's state again: the list is read again, after move 3.
    await emit(state());
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(swarmNode.moveUploads).toHaveBeenLastCalledWith(['1'.repeat(64)], LONGER.batchId, 0, EXPIRING.batchId);
  });

  test('a move status older than the one this window knows changes nothing (#1522)', async () => {
    const finished = {
      id: 2,
      batchId: LONGER.batchId,
      finishedAt: Date.now(),
      items: [],
      progress: null,
    };
    const swarmNode = node([upload('1', [EXPIRING])], {
      getMoveStatus: jest
        .fn()
        .mockResolvedValueOnce({ success: true, status: finished })
        // A slow answer from before move 2 ended: move 1, still running.
        .mockResolvedValueOnce({
          success: true,
          status: { id: 1, batchId: LONGER.batchId, finishedAt: null, items: [], progress: null },
        })
        .mockResolvedValue({ success: true, status: finished }),
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    // Not followed as a running move.
    expect(progress(elements) || '').not.toContain('Moving');
    const [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(swarmNode.moveUploads).toHaveBeenLastCalledWith(['1'.repeat(64)], LONGER.batchId, 2, EXPIRING.batchId);
  });

  test("opening another card's form keeps the tries (#1522)", async () => {
    const hex = (prefix, i) => prefix + i.toString(16).padStart(63, '0');
    const expiring = Array.from({ length: 1001 }, (_, i) => ({
      ...upload('0', [EXPIRING]),
      reference: hex('a', i),
    }));
    const unpaid = Array.from({ length: 1001 }, (_, i) => ({
      ...upload('0', []),
      reference: hex('b', i),
    }));
    const swarmNode = node([...expiring, ...unpaid], {
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const moveExpiring = async () => {
      const [card] = cards(elements);
      button(card, 'Move Uploads').listeners.click[0]();
      await button(card, 'Move').listeners.click[0]();
      await flush();
      return swarmNode.moveUploads.mock.calls.at(-1)[0];
    };
    await moveExpiring();
    // Open the unpaid uploads' form, and cancel it.
    const [unpaidCard] = elements['stamp-unpaid-uploads'].children;
    button(unpaidCard, 'Move to a Batch').listeners.click[0]();
    unpaidCard.querySelectorAll('.stamp-extend-cancel-btn')[0].listeners.click[0]();
    const second = await moveExpiring();
    expect(second[0]).toBe(expiring[1000].reference);
  });

  test('a move status that cannot be read sends -1, which main refuses (#1522)', async () => {
    const swarmNode = node([upload('1', [EXPIRING])], {
      getMoveStatus: jest.fn().mockResolvedValue({ success: false, error: 'no' }),
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(swarmNode.moveUploads).toHaveBeenLastCalledWith(['1'.repeat(64)], LONGER.batchId, -1, EXPIRING.batchId);
  });

  test('a form from a list read before another move is refused, and the list read again (#1522)', async () => {
    const swarmNode = node([upload('1', [EXPIRING])], {
      moveUploads: jest.fn().mockResolvedValue({
        ok: false,
        stale: true,
        error: 'This list is out of date. Cancel to see which uploads still need moving.',
      }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const reads = swarmNode.getPinnedUploads.mock.calls.length;
    const [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    await flush();
    expect(texts(card, '.stamp-extend-custom-error')).toEqual([
      'This list is out of date. Cancel to see which uploads still need moving.',
    ]);
    // That form never sends again; the uploads are read again.
    expect(button(card, 'Move').disabled).toBe(true);
    expect(swarmNode.getPinnedUploads.mock.calls.length).toBe(reads + 1);
  });

  test("a list read while another window's move runs follows it, and counts as out of date (#1522)", async () => {
    const running = {
      id: 7,
      batchId: LONGER.batchId,
      finishedAt: null,
      items: [{ reference: '9'.repeat(64), name: null, state: 'moving', error: null }],
      progress: null,
    };
    const swarmNode = node([upload('1', [EXPIRING])], {
      // Nothing running when the screen opens; then another window's move.
      getMoveStatus: jest
        .fn()
        .mockResolvedValueOnce({ success: true, status: null })
        .mockResolvedValue({ success: true, status: running }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    expect(progress(elements)).toBe('Moving 1 upload to ffffffff…ffffffff…');
    expect(button(cards(elements)[0], 'Move Uploads').disabled).toBe(true);
  });

  test('a finished move offers nothing until the uploads are read again (#1522)', async () => {
    jest.useFakeTimers();
    try {
      const running = {
        id: 5,
        batchId: LONGER.batchId,
        finishedAt: null,
        items: [{ reference: '1'.repeat(64), name: null, state: 'moving', error: null }],
        progress: null,
      };
      let answerUploads;
      const swarmNode = node([], {
        getPinnedUploads: jest
          .fn()
          .mockResolvedValueOnce({
            success: true,
            supported: true,
            uploads: [upload('1', [EXPIRING]), upload('2', [EXPIRING])],
          })
          .mockImplementationOnce(() => new Promise((resolve) => (answerUploads = resolve))),
        getMoveStatus: jest
          .fn()
          .mockResolvedValueOnce({ success: true, status: running })
          .mockResolvedValue({
            success: true,
            status: {
              ...running,
              finishedAt: Date.now(),
              items: [{ ...running.items[0], state: 'done' }],
            },
          }),
        moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
      });
      const { elements } = await open({
        state: state(),
        stamps: [EXPIRING, LONGER],
        node: swarmNode,
      });
      expect(button(cards(elements)[0], 'Move Uploads').disabled).toBe(true);

      // The move finishes; the uploads read before it are dropped, so there
      // is no offer to open until they are read again.
      jest.advanceTimersByTime(1500);
      await flush();
      await flush();
      expect(button(cards(elements)[0], 'Move Uploads')).toBeUndefined();

      // Read again: only what still needs moving is offered.
      answerUploads({
        success: true,
        supported: true,
        uploads: [upload('1', [EXPIRING, LONGER]), upload('2', [EXPIRING])],
      });
      await flush();
      const [card] = cards(elements);
      button(card, 'Move Uploads').listeners.click[0]();
      expect(texts(card, '.stamp-extend-heading')).toEqual(['Move 1 upload to another batch']);
      await button(card, 'Move').listeners.click[0]();
      await flush();
      // Read after move 5 ended.
      expect(swarmNode.moveUploads).toHaveBeenCalledWith(['2'.repeat(64)], LONGER.batchId, 5, EXPIRING.batchId);
    } finally {
      jest.useRealTimers();
    }
  });
  test('a refused move says why in the form', async () => {
    const swarmNode = node([upload('1', [EXPIRING])], {
      moveUploads: jest
        .fn()
        .mockResolvedValue({ ok: false, error: 'Another move is still running.' }),
    });
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const [card] = cards(elements);
    button(card, 'Move Uploads').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    expect(texts(card, '.stamp-extend-custom-error')).toEqual(['Another move is still running.']);
    expect(button(card, 'Move').disabled).toBe(false);
  });

  // Round 33, blocker 1: the expiring card states what is observed (when
  // its coverage ends, and that uploads no other storage pays for stop being
  // kept then), never which uploads rely on it alone, either way: not after
  // a move to a batch whose countdown isn't confirmed, not after a move that
  // left undelivered stamps, not when a pin's stamp walk failed. Keep
  // Longer stays a choice; the move offer stays as conservative as before.
  test.each([
    ['a move that succeeded to a batch with no confirmed countdown', () => [{ ...LONGER, ttlSeconds: 0, ttlKnown: false }], () => [upload('1', [EXPIRING, LONGER], { undelivered: [] })]],
    ['a move that failed, leaving undelivered stamps', () => [LONGER], () => [upload('1', [EXPIRING, LONGER], { undelivered: [LONGER.batchId] })]],
    ["a pin whose stamp walk failed", () => [LONGER], () => [upload('1', [], { chunks: null, unstamped: null, publishedWith: EXPIRING.batchId })]],
  ])('round 33: the expiring card says only when its coverage ends: %s', async (_label, others, uploads) => {
    await open({ state: state(), stamps: [EXPIRING, ...others()], node: node(uploads()) });
    const card = cards(screen.elements)[0];
    const advice = card.querySelectorAll('.ui-callout__body').map((body) => body.textContent).filter((text) => text.includes('coverage ends'));
    expect(advice).toEqual(["This batch's coverage ends in 3 days 1 hour. Uploads no other storage pays for stop being kept on Swarm then."]);
    expect(card.textContent ?? '').not.toMatch(/only it keeps|relies on it alone/);
    expect(button(card, 'Keep Longer')).toBeDefined();
  });

  test('no offer without a batch that outlives it', async () => {
    const { elements } = await open({
      state: state(),
      stamps: [EXPIRING],
      node: node([upload('1', [EXPIRING])]),
    });
    expect(button(cards(elements)[0], 'Move Uploads')).toBeUndefined();
  });

  test('uploads no batch is seen to pay for in full get their own card, each row saying what the node records, with a way to move them (round 35)', async () => {
    const uploads = [
      upload('1', [], { name: 'old-site', publishedWith: 'd'.repeat(64) }),
      upload('2', []),
      // Published with a batch still listed: its stamps are most likely
      // paid, the node just has no record of them.
      upload('3', [], { publishedWith: LONGER.batchId }),
      upload('4', [LONGER]),
      // No count for this one.
      upload('5', [], { chunks: null, unstamped: null }),
    ];
    const swarmNode = node(uploads, {
      moveUploads: jest.fn().mockResolvedValue({ ok: true, status: null }),
    });
    const { elements, visible } = await open({ state: state(), stamps: [LONGER], node: swarmNode });
    expect(visible('stamp-unpaid-uploads')).toBe(true);
    const [card] = elements['stamp-unpaid-uploads'].children;
    // Neither has a stamp on record: what the node records, never a verdict
    // (round 35); the move offered as a choice.
    expect(card.children[0].textContent).toBe('Coverage not known');
    expect(texts(card, '.stamp-move-upload')).toEqual(['old-site · published with dddddddd…dddddddd, not listed now; no stamp on record', '22222222…22222222 · no stamp on record']);
    expect(texts(card, '.ui-callout__body')).toEqual([
      "Your node's records can't show whether storage pays for these in full. You can move them to a batch.",
    ]);
    // Upload 2 has no record anywhere: an older node may have stamped it.
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      '1 of 2 is not in your publish history, so if an older Swarm node stored it, a batch may still pay for it.',
    ]);
    button(card, 'Move to a Batch').listeners.click[0]();
    await button(card, 'Move').listeners.click[0]();
    expect(swarmNode.moveUploads).toHaveBeenCalledWith(
      ['1'.repeat(64), '2'.repeat(64)],
      LONGER.batchId,
      0
    );
  });

  test('with no batch to move them to, an upload with no record says there is no destination yet, never to buy', async () => {
    const { elements, visible } = await open({
      state: needsStorage(),
      stamps: [EXPIRED_ISSUER],
      node: node([upload('1', [])]),
    });
    expect(visible('stamp-unpaid-uploads')).toBe(true);
    const [card] = elements['stamp-unpaid-uploads'].children;
    // Nothing on record for it, so the card can't be sure: an older node's
    // stamps may still pay, so no purchase is suggested (round 30).
    expect(card.children[0].textContent).toBe('Coverage not known');
    expect(texts(card, '.ui-callout__body')).toEqual([
      "Your node's records can't show whether storage pays for this in full. No batch your node lists can take it now. Storage a site bought for this wallet can still appear after a restore.",
    ]);
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      'It is not in your publish history, so if an older Swarm node stored it, a batch may still pay for it.',
    ]);
    expect(button(card, 'Move to a Batch')).toBeUndefined();
  });

  // Round 31, as facts (round 35): one upload stamped only by an expired
  // batch beside one with no record, nowhere to move them: each row says
  // which, and no purchase is suggested for either.
  test('mixed coverage with no destination: each row says what the node records, and nothing says to buy', async () => {
    const { elements } = await open({
      state: needsStorage(),
      stamps: [EXPIRED_ISSUER],
      node: node([upload('1', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId }), upload('2', [])]),
    });
    const [card] = elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Some not paid for');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · stamped only by batches your node lists as expired', '22222222…22222222 · no stamp on record']);
    expect(texts(card, '.ui-callout__body')).toEqual([
      "For 1 of these, every stamp your node records is from a batch it lists as expired. For 1 of these, your node's records can't show whether storage pays for it in full. No batch your node lists can take them now. Storage a site bought for this wallet can still appear after a restore.",
    ]);
    expect(deepText(card)).not.toMatch(PAY_ADVICE);
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      '1 of 2 is not in your publish history, so if an older Swarm node stored it, a batch may still pay for it.',
    ]);
  });

  // Round 32: the uploads card with no destination while the search is
  // still running, or after it stalled, each on its own.
  test.each([
    ['still running', { search: 'pending', searchHold: { rediscovery: 'running', progress: 40, message: 'Looking for your existing storage… 40% checked.' } }, 'Your node is still looking for storage this wallet owns: once it lists some that can take it, you can move it there.'],
    ['stalled', { search: 'stalled', searchStalledMessage: 'The Swarm node could not finish looking for storage this wallet already owns.' }, "Your node couldn't finish looking for storage this wallet owns: the warning above says more."],
  ])('the uploads card while the search is %s says what comes next, never to buy', async (_label, facts, next) => {
    const { elements } = await open({ state: needsStorage(facts), stamps: [EXPIRED_ISSUER], node: node([upload('1', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId })]) });
    const [card] = elements['stamp-unpaid-uploads'].children;
    expect(texts(card, '.ui-callout__body')).toEqual([`Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. No batch your node lists can take it now. ${next}`]);
  });

  test('uploads every recorded stamp of which is from a batch listed as expired read as not paid for: the one verdict (round 35)', async () => {
    const { elements } = await open({
      state: needsStorage(),
      stamps: [EXPIRED_ISSUER],
      node: node([
        upload('1', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId }),
        upload('2', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId }),
      ]),
    });
    const [card] = elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Not paid for');
    // Nothing listed has room, the search done: the caveat, a fact, and no
    // purchase (round 35).
    expect(texts(card, '.ui-callout__body')).toEqual([
      "Every stamp your node records for these is from a batch it lists as expired, so no storage it lists pays for them, and Swarm may drop them. No batch your node lists can take them now. Storage a site bought for this wallet can still appear after a restore.",
    ]);
    expect(texts(card, '.stamp-extend-cost')).toEqual([]);
  });

  // Round 30, case 2: an old pinned upload whose only batch expired, while
  // its replacement propagates, then the same pin while a purchase may have
  // paid, then a usable destination. The card says there is no destination
  // yet, follows the screen's search and purchase facts as they change, and
  // offers the move once there is one.
  test('round 30: the uploads card follows a propagating replacement, a purchase that may have paid, then a usable destination', async () => {
    const OLD = { ...BATCH, batchId: 'e'.repeat(64), usable: false, expired: true, ttlSeconds: 0, takesNewStamps: false, publishable: false };
    const NEW = { ...BATCH, batchId: 'f'.repeat(64), usable: false, pending: true, propagating: true, ttlSeconds: 30 * DAY, takesNewStamps: false, publishable: false };
    const pinned = node([upload('1', [OLD], { publishedWith: OLD.batchId })]);
    const callout = () => texts(screen.elements['stamp-unpaid-uploads'].children[0], '.ui-callout__body');
    const propagatingState = { ...state(), stamps: { known: true, usable: 0, pending: 1, propagating: 1, total: 2 }, readiness: { key: 'storage-pending', ok: true, message: 'Your node reports a batch still propagating.', search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null } };
    await open({ state: propagatingState, stamps: [OLD, NEW], node: pinned });
    expect(callout()).toEqual([
      "Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. No batch your node lists can take it now. A batch your node lists isn't usable yet: once it can take it, you can move it there.",
    ]);
    expect(callout()[0]).not.toMatch(/buy/i);
    // Its replacement failed to register after paying (round 29 case B):
    // the expired batch alone is listed. Before main says a purchase may
    // have paid, the empty list's guidance.
    const warning = "A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch. A restart makes the node look again for storage it owns; Storage shows what it lists.";
    const onlyOld = { known: true, usable: 0, pending: 0, total: 1 };
    screen.setStamps([OLD]);
    await screen.emit({ ...state(), stamps: onlyOld, readiness: { key: 'needs-storage', ok: false, action: 'storage', message: 'x', search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null } });
    await flush();
    // Main hasn't said whether any batch has room: no caveat either way.
    expect(callout()).toEqual([
      "Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. No batch your node lists can take it now.",
    ]);
    // Main then says it, the list unchanged (no list read): the card follows,
    // and the warning stands above.
    const reads = window.swarmNode.getStamps.mock.calls.length;
    await screen.emit({ ...state(), stamps: onlyOld, readiness: { key: 'needs-storage', ok: false, action: 'unresolved', message: warning, search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: warning, unresolvedPurchaseId: 'run:4' } });
    await flush();
    expect(window.swarmNode.getStamps.mock.calls.length).toBe(reads);
    expect(screen.visible('stamp-scan-warning')).toBe(true);
    expect(callout()).toEqual([
      "Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. No batch your node lists can take it now. A storage purchase may have been paid: the warning above says more.",
    ]);
    // A usable destination: the move is offered.
    screen.setStamps([OLD, LONGER]);
    await screen.emit(state());
    await flush();
    expect(callout()).toEqual(["Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. You can move it to a batch."]);
    expect(button(screen.elements['stamp-unpaid-uploads'].children[0], 'Move to a Batch')).toBeDefined();
  });

  // Round 31, blocker 1: a resumed node lists only a full batch A, the
  // search done, while Ant still looks for the roomy batch B a site bought
  // for this wallet. Every advice to get more says first that B can still
  // appear (A's card, the uploads card, the no-room line with Check Again),
  // and Buy goes through the setup's check. B then appears with nothing
  // written: no purchase advice, the move offered, and Buy straight to plans.
  test('round 31: a full A at done says a site\'s storage can still appear before any purchase; B then appears without a write', async () => {
    const SITE = 'Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';
    const A = { ...BATCH, batchId: 'a'.repeat(64), depth: 20, ttlSeconds: 60 * DAY, fundedBy: null, isMutable: false, fullness: 1, full: true, publishable: false, takesNewStamps: false };
    const B = { ...LONGER, batchId: 'b'.repeat(64), fundedBy: null };
    const fullState = {
      ...state(),
      sizes: [{ depth: 20, usableBytes: 6.8e8 }, { depth: 21, usableBytes: 1.4e9 }],
      stamps: { known: true, usable: 0, full: 1, pending: 0, propagating: 0, total: 1 },
      readiness: { key: 'needs-storage', ok: false, action: 'storage', message: `Your storage is full. ${SITE} Storage shows your batches.`, search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null, siteStorageCaveat: SITE, roomListed: false },
    };
    const pinned = node([upload('1', [], { publishedWith: 'd'.repeat(64) })]);
    await open({ state: fullState, stamps: [A], node: pinned });
    // Main's state pushed after the first read (with the sizes A can grow to).
    await screen.emit({ ...fullState, operation: { id: 'op-0', phase: 'done' } });
    await flush();
    const cardA = () => cards(screen.elements).find((card) => card.querySelectorAll('.stamp-batch-id')[0]?.title === A.batchId);
    const adviceA = () => cardA().querySelectorAll('.ui-callout__body').map((body) => body.textContent);
    expect(cardA().children[0].textContent).toBe('Full');
    expect(adviceA()).toEqual(['Full: Freedom stores nothing more with this batch. Storage a site bought for this wallet can still appear after a restore.']);
    // The inventory's caveat, dated by the list's read (round 35), and
    // Check Again, beside a list that isn't empty.
    expect(screen.visible('stamp-list-no-room')).toBe(true);
    expect(screen.elements['stamp-list-no-room'].textContent).toMatch(/^When Freedom read your node's list at \d\d:\d\d, none of the storage in it had room for new uploads\. Storage a site bought for this wallet can still appear after a restore/);
    expect(screen.visible('stamp-list-recheck')).toBe(true);
    expect(screen.visible('stamp-list-empty')).toBe(false);
    // The uploads card: no destination, the caveat before any purchase.
    const callout = () => texts(screen.elements['stamp-unpaid-uploads'].children[0], '.ui-callout__body');
    expect(callout()).toEqual([
      "Your node's records can't show whether storage pays for this in full. No batch your node lists can take it now. Storage a site bought for this wallet can still appear after a restore.",
    ]);
    // Buy goes through the setup's check, never straight to plans.
    const { openPublishSetup } = await import('./publish-setup.js');
    screen.elements['stamp-buy-another-btn'].listeners.click[0]();
    expect(openPublishSetup).toHaveBeenLastCalledWith({});

    // B appears: nothing written, main lists room.
    await screen.mod.openStampManager();
    screen.setStamps([A, B]);
    await screen.emit({ ...state(), sizes: fullState.sizes, stamps: { known: true, usable: 1, full: 1, pending: 0, propagating: 0, total: 2 } });
    await flush();
    expect(adviceA()).toEqual(['Full: Freedom stores nothing more with this batch. Your other storage still has room.']);
    expect(screen.visible('stamp-list-no-room')).toBe(false);
    expect(screen.visible('stamp-list-recheck')).toBe(false);
    expect(callout()).toEqual(["Your node's records can't show whether storage pays for this in full. You can move it to a batch."]);
    screen.elements['stamp-buy-another-btn'].listeners.click[0]();
    expect(openPublishSetup).toHaveBeenLastCalledWith({ plans: true });
  });

  // Round 31: Ant's answer after a failed price read, through main's own
  // normalization: a present, usable batch with a positive balance, raw TTL
  // -1 and the core's duration clamped to 1. No "Expires in 0 minutes", no
  // expiry advice, and no destination; Keep Longer is the card's ordinary
  // action, with no urgency.
  test("round 31: a failed price read's batch shows no countdown and no expiry advice, through main's normalization", async () => {
    jest.resetModules();
    jest.doMock('electron', () => ({ ipcMain: { handle() {}, removeHandler() {} } }));
    jest.doMock('electron-log', () => ({ info() {}, warn() {}, error() {} }));
    const { normalizeCoreBatch } = require('../../../main/swarm/stamp-service');
    const failed = normalizeCoreBatch({ batchID: 'b'.repeat(64), usable: true, label: '', depth: 20, amount: '100000000000', bucketDepth: 16, blockNumber: 1, immutableFlag: true, utilization: 0, usage: 0, size: 1e9, remainingSize: 1e9, duration: 1, exists: true, batchTTL: -1 });
    expect(failed).toMatchObject({ usable: true, expired: false, ttlSeconds: 0, ttlKnown: false, expiresApprox: null });
    await open({ state: state(), stamps: [EXPIRING, failed], node: node([upload('1', [EXPIRING])]) });
    const card = cards(screen.elements).find((c) => c.querySelectorAll('.stamp-batch-id')[0]?.title === failed.batchId);
    const rowValue = (c, label) => c.children.find((row) => row.children[0]?.textContent === label)?.children[1].textContent;
    expect(rowValue(card, 'Time remaining')).toBe('Not known yet');
    const advice = card.querySelectorAll('.ui-callout__body').map((body) => body.textContent).join(' ');
    expect(advice).not.toMatch(/Expires in|Expired/);
    // Not a place to move the expiring batch's uploads to.
    expect(button(cards(screen.elements).find((c) => c !== card), 'Move Uploads')).toBeUndefined();
  });

  // Round 32 hardening: a price read that recovers changes no count main
  // keys a reload on; a list showing "Not known yet" is read again on its
  // own, and the confirmed time replaces it.
  test('a batch whose countdown is unconfirmed is read again until it is', async () => {
    jest.useFakeTimers();
    try {
      const UNKNOWN = { ...LONGER, ttlSeconds: 0, ttlKnown: false };
      await open({ state: state(), stamps: [UNKNOWN], node: node([]) });
      const rowValue = (c, label) => c.children.find((row) => row.children[0]?.textContent === label)?.children[1].textContent;
      expect(rowValue(cards(screen.elements)[0], 'Time remaining')).toBe('Not known yet');
      screen.setStamps([{ ...LONGER }]);
      jest.advanceTimersByTime(30_000);
      await flush();
      await flush();
      expect(rowValue(cards(screen.elements)[0], 'Time remaining')).toBe('90 days');
      // Confirmed: no more reads of its own.
      const reads = window.swarmNode.getStamps.mock.calls.length;
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(window.swarmNode.getStamps.mock.calls.length).toBe(reads);
    } finally {
      jest.useRealTimers();
    }
  });

  // Round 34 hardening: state pushes more often than the recheck never push
  // its deadline back, and a recheck that fails arms the next one.
  test('the unconfirmed-countdown recheck keeps its deadline through other pushes, and retries after a failed read', async () => {
    jest.useFakeTimers();
    try {
      const UNKNOWN = { ...LONGER, ttlSeconds: 0, ttlKnown: false };
      await open({ state: state(), stamps: [UNKNOWN], node: node([]) });
      // Main's state pushed once (its counts read the list, as any change does).
      await screen.emit({ ...state(), operation: null });
      const reads = () => window.swarmNode.getStamps.mock.calls.length;
      const before = reads();
      // Pushes every 10 seconds, nothing in them changing the list.
      for (let i = 0; i < 2; i += 1) {
        jest.advanceTimersByTime(9_000);
        await screen.emit({ ...state(), operation: null });
      }
      expect(reads()).toBe(before);
      jest.advanceTimersByTime(12_000);
      await flush();
      expect(reads()).toBe(before + 1);
      // That read fails: the next one is armed.
      window.swarmNode.getStamps.mockResolvedValueOnce({ success: false, error: 'node unreachable' });
      jest.advanceTimersByTime(30_000);
      await flush();
      await flush();
      expect(reads()).toBe(before + 2);
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(reads()).toBe(before + 3);
    } finally {
      jest.useRealTimers();
    }
  });

  // Round 30: a lifetime that is Ant's placeholder is shown as unknown and
  // is no destination.
  test("round 30: a batch whose time remaining is Ant's placeholder says it isn't known, and takes no move", async () => {
    const UNKNOWN = { ...LONGER, ttlSeconds: 0, ttlKnown: false };
    await open({ state: state(), stamps: [EXPIRING, UNKNOWN], node: node([upload('1', [EXPIRING])]) });
    const unknownCard = cards(screen.elements).find((card) => card.querySelectorAll('.stamp-batch-id')[0]?.title === UNKNOWN.batchId);
    const rowValue = (card, label) => card.children.find((row) => row.children[0]?.textContent === label)?.children[1].textContent;
    expect(rowValue(unknownCard, 'Time remaining')).toBe('Not known yet');
    expect(button(cards(screen.elements).find((card) => card !== unknownCard), 'Move Uploads')).toBeUndefined();
    screen.mod.closeStampManager();
    // Uploads no batch pays for, beside only that batch: not yet a place to
    // move them, and why.
    await open({ state: state(), stamps: [UNKNOWN], node: node([upload('1', [])]) });
    expect(texts(screen.elements['stamp-unpaid-uploads'].children[0], '.ui-callout__body')).toEqual([
      "Your node's records can't show whether storage pays for this in full. No batch your node lists can take it now. Your node hasn't confirmed how long a batch it lists lasts: once it has, that batch may take it.",
    ]);
  });

  // A move that failed part way leaves the chunks it stamped counted on its
  // batch (Ant counts issued stamps, not delivered chunks), so the counts
  // read as covered in full. Main reports that batch as undelivered until a
  // move to it succeeds, and both offers keep the upload.
  test('a failed move to a batch whose count is full stays on offer from the batch it left', async () => {
    const swarmNode = node([
      upload('1', [EXPIRING, LONGER], { undelivered: [LONGER.batchId] }),
      // Delivered: kept by LONGER, not offered.
      upload('2', [EXPIRING, LONGER], { undelivered: [] }),
    ]);
    const { elements, visible } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: swarmNode,
    });
    const [card] = cards(elements);
    expect(texts(card, '.stamp-extend-cost')).toEqual([
      'Freedom can move one upload this batch stamped to a batch that lasts longer.',
    ]);
    button(card, 'Move Uploads').listeners.click[0]();
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111']);
    // The same batch can be tried again.
    expect(card.querySelectorAll('ui-field__control')[0].value).toBe(LONGER.batchId);
    // Still paid for by the expiring batch: not on the Not paid for card.
    expect(visible('stamp-unpaid-uploads')).toBe(false);
  });

  // Round 34: a failed move stays visible once the batch it left is gone,
  // said as what was stamped and which delivery Freedom couldn't confirm,
  // never as not paid for.
  test('a failed move stays visible once the batch it left is gone, its delivery unconfirmed, never "not paid for"', async () => {
    const { elements, visible } = await open({
      state: state(),
      stamps: [LONGER],
      node: node([
        upload('1', [LONGER], { undelivered: [LONGER.batchId], publishedWith: 'd'.repeat(64) }),
        upload('2', [LONGER]),
      ]),
    });
    expect(visible('stamp-unpaid-uploads')).toBe(true);
    const [card] = elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Delivery not confirmed');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · stamped in full by ffffffff…ffffffff, delivery not confirmed']);
    expect(texts(card, '.ui-callout__body')).toEqual(["Batch ffffffff…ffffffff stamped all of it, but Freedom couldn't confirm its delivery. You can move it to a batch."]);
    expect(button(card, 'Move to a Batch')).toBeDefined();
  });

  // Round 34, blocker C: published on A, moved to B; B stamped all nine
  // chunks and the push failed after stamping (B marked undelivered). A has
  // expired, still listed; B is usable and full; the search is done. The
  // card says what was stamped and that Freedom has nothing to offer, never
  // "Not paid for" or a purchase. Beside an upload the records show unpaid,
  // each row says which it is, and only that one gets the purchase.
  test('round 34: a nine-of-nine failed move to a full B, A expired: delivery unconfirmed, no purchase; mixed, each row says which, and no purchase (round 35)', async () => {
    const A = { ...EXPIRING, batchId: 'a'.repeat(64), usable: false, expired: true, ttlSeconds: 0, takesNewStamps: false, publishable: false };
    const B = { ...LONGER, batchId: 'b'.repeat(64), full: true, fullness: 1, takesNewStamps: false, publishable: false };
    const SITE = 'Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';
    const fullState = { ...state(), stamps: { known: true, usable: 0, full: 1, pending: 0, propagating: 0, total: 2 }, readiness: { key: 'needs-storage', ok: false, action: 'storage', message: 'x', search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null, siteStorageCaveat: SITE, roomListed: false } };
    const moved = upload('1', [A, B], { publishedWith: A.batchId, undelivered: [B.batchId] });
    await open({ state: fullState, stamps: [A, B], node: node([moved]) });
    let [card] = screen.elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Delivery not confirmed');
    expect(texts(card, '.ui-callout__body')).toEqual(["Batch bbbbbbbb…bbbbbbbb stamped all of it, but Freedom couldn't confirm its delivery. No batch your node lists can take it now. Storage a site bought for this wallet can still appear after a restore."]);
    expect(button(card, 'Move to a Batch')).toBeUndefined();
    screen.mod.closeStampManager();
    // Mixed: one the records show unpaid (A's alone) beside it.
    await open({ state: fullState, stamps: [A, B], node: node([moved, upload('2', [A], { publishedWith: A.batchId })]) });
    [card] = screen.elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Some not paid for');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · stamped in full by bbbbbbbb…bbbbbbbb, delivery not confirmed', '22222222…22222222 · stamped only by batches your node lists as expired']);
    expect(texts(card, '.ui-callout__body')).toEqual([
      "For 1 of these, every stamp your node records is from a batch it lists as expired. 1 of these was stamped in full by a batch your node lists, but Freedom couldn't confirm its delivery. No batch your node lists can take them now. Storage a site bought for this wallet can still appear after a restore.",
    ]);
    screen.mod.closeStampManager();
    // The control: the move delivered, nothing to show.
    await open({ state: fullState, stamps: [A, B], node: node([upload('1', [A, B], { publishedWith: A.batchId, undelivered: [] })]) });
    expect(screen.visible('stamp-unpaid-uploads')).toBe(false);
  });

  test('two live batches that stamped the same half do not hide what an expired one kept', async () => {
    // Ant counts a chunk stamped by both batches in both.
    const EXPIRED = { ...EXPIRING, usable: false, expired: true, ttlSeconds: 0 };
    const half = (b, chunks) => ({ batchId: b.batchId, chunks });
    const { elements, visible } = await open({
      state: state(),
      stamps: [EXPIRED, LONGER, SITE_LONGER],
      node: node([
        upload('1', [], {
          unstamped: 0,
          batches: [half(LONGER, 5), half(SITE_LONGER, 5), half(EXPIRED, 4)],
        }),
        // Two live batches that stamped different halves, nothing else: paid.
        upload('2', [], {
          unstamped: 0,
          batches: [half(LONGER, 5), half(SITE_LONGER, 4)],
        }),
      ]),
    });
    expect(visible('stamp-unpaid-uploads')).toBe(true);
    const [card] = elements['stamp-unpaid-uploads'].children;
    // Counts can't show the overlap: kept visible as uncertain, never as
    // missing coverage (round 35), each batch's share said.
    expect(card.children[0].textContent).toBe('Coverage not known');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · ffffffff…ffffffff: 5 of 9 chunks; cccccccc…cccccccc: 5 of 9 chunks; eeeeeeee…eeeeeeee, expired: 4 of 9 chunks']);
  });

  test('uploads only an expired batch stamped count as not paid for, while the node still lists it', async () => {
    // Ant keeps an expired batch, and its stamp counts, until it restarts.
    const EXPIRED = { ...EXPIRING, usable: false, expired: true, ttlSeconds: 0 };
    const { elements, visible } = await open({
      state: state(),
      stamps: [EXPIRED, LONGER],
      node: node([upload('1', [EXPIRED]), upload('2', [EXPIRED, LONGER])]),
    });
    expect(visible('stamp-unpaid-uploads')).toBe(true);
    const [card] = elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Not paid for');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · stamped only by batches your node lists as expired']);
    expect(button(card, 'Move to a Batch')).toBeDefined();
  });

  // Round 35, finding 7: the no-record pin, after a move to B failed before
  // stamping anything (the mark set, every chunk still unstamped). A failed
  // attempt says nothing of the old coverage: still unknown, with a
  // destination and once B is full; never "not paid for", never a purchase.
  test('round 35, finding 7: a failed move leaves an upload with no record unknown, with and without a destination', async () => {
    const B = { ...LONGER, batchId: 'b'.repeat(64) };
    const tried = upload('1', [], { undelivered: [B.batchId] });
    await open({ state: state(), stamps: [EXPIRED_ISSUER, B], node: node([tried]) });
    let [card] = screen.elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Coverage not known');
    expect(texts(card, '.stamp-move-upload')).toEqual(['11111111…11111111 · no stamp on record; a move to bbbbbbbb…bbbbbbbb not confirmed']);
    expect(texts(card, '.ui-callout__body')).toEqual(["Your node's records can't show whether storage pays for this in full. You can move it to a batch."]);
    expect(texts(card, '.stamp-extend-cost')).toEqual(['It is not in your publish history, so if an older Swarm node stored it, a batch may still pay for it.']);
    screen.mod.closeStampManager();
    const fullB = { ...B, full: true, fullness: 1, takesNewStamps: false, publishable: false };
    await open({ state: { ...state(), readiness: { ...needsStorage().readiness, action: 'storage', siteStorageCaveat: 'x' } }, stamps: [EXPIRED_ISSUER, fullB], node: node([tried]) });
    [card] = screen.elements['stamp-unpaid-uploads'].children;
    expect(card.children[0].textContent).toBe('Coverage not known');
    expect(texts(card, '.ui-callout__body')).toEqual(["Your node's records can't show whether storage pays for this in full. No batch your node lists can take it now. Storage a site bought for this wallet can still appear after a restore."]);
    expect(deepText(card)).not.toMatch(/not paid for/i);
    expect(deepText(card)).not.toMatch(PAY_ADVICE);
  });

  // Round 35, finding 6: crossed reads. Main and this list disagree on room:
  // nothing categorical either way, and no purchase advice anywhere.
  test('round 35, finding 6: a nearly full cached A while main counts room, and a fresh list with a propagating B while main says none: no purchase advice, no no-room line', async () => {
    const A = { ...BATCH, batchId: 'a'.repeat(64), fundedBy: null, fullness: 0.8, ttlSeconds: 60 * DAY };
    // Cached A alone, the fresh read failing; main counts two batches with room.
    const counted = { ...state(), stamps: { known: true, usable: 2, pending: 0, total: 2 } };
    await open({ state: counted, stamps: [A], node: node([]) });
    global.window.swarmNode.getStamps.mockResolvedValue({ success: false, error: 'down' });
    screen.mod.closeStampManager();
    await screen.mod.openStampManager();
    await flush();
    let cardA = cards(screen.elements)[0];
    expect(deepText(cardA)).toMatch(/Nearly full: once it is, Freedom stores nothing more with it\./);
    expect(deepText(cardA)).not.toMatch(PAY_ADVICE);
    screen.mod.closeStampManager();
    // Main sees full A alone; this list, fresh, has A and B propagating with
    // room (Ant and the core's second pass upload with it).
    const fullA = { ...A, fullness: 1, full: true, takesNewStamps: false, publishable: false };
    const B = { ...BATCH, batchId: 'b'.repeat(64), fundedBy: null, usable: false, pending: true, propagating: true, fullness: 0, full: false, takesNewStamps: false, publishable: false };
    const noneByMain = { ...state(), stamps: { known: true, usable: 0, full: 1, pending: 0, total: 1 }, readiness: { key: 'needs-storage', ok: false, action: 'storage', message: 'x', search: 'done', searchHold: null, searchStalledMessage: null, unresolvedPurchase: null, siteStorageCaveat: 'x', roomListed: false } };
    await open({ state: noneByMain, stamps: [fullA, B], node: node([upload('1', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId })]) });
    expect(screen.visible('stamp-list-no-room')).toBe(false);
    cardA = cards(screen.elements).find((card) => card.querySelectorAll('.stamp-batch-id')[0]?.title === fullA.batchId);
    expect(texts(cardA, '.ui-callout__body')).toEqual(['Full: Freedom stores nothing more with this batch. What your node lists is changing; this screen updates with it.']);
    screen.mod.closeStampManager();
    // Full A alone on this list while main has found usable B (the reload
    // still on its way): the uploads card claims no "no batch", and says
    // nothing of buying.
    const roomByMain = { ...state(), stamps: { known: true, usable: 1, full: 1, pending: 0, total: 2 } };
    await open({ state: roomByMain, stamps: [fullA, EXPIRED_ISSUER], node: node([upload('1', [EXPIRED_ISSUER], { publishedWith: EXPIRED_ISSUER.batchId })]) });
    const [card] = screen.elements['stamp-unpaid-uploads'].children;
    expect(texts(card, '.ui-callout__body')).toEqual(['Every stamp your node records for this is from a batch it lists as expired, so no storage it lists pays for it, and Swarm may drop it. What your node lists is changing; this screen updates with it.']);
    expect(deepText(card)).not.toMatch(PAY_ADVICE);
    expect(screen.visible('stamp-list-no-room')).toBe(false);
  });

  test('a node that cannot count stamps shows no offers', async () => {
    const { elements, visible } = await open({
      state: state(),
      stamps: [EXPIRING, LONGER],
      node: node([], {
        getPinnedUploads: jest
          .fn()
          .mockResolvedValue({ success: true, supported: false, uploads: [] }),
      }),
    });
    expect(visible('stamp-unpaid-uploads')).toBe(false);
    expect(button(cards(elements)[0], 'Move Uploads')).toBeUndefined();
  });

  test('a move that finished shows its result, and one that failed says what', async () => {
    const finished = (items) => ({
      success: true,
      status: { id: 3, batchId: LONGER.batchId, finishedAt: Date.now(), items, progress: null },
    });
    const ok = await open({
      state: state(),
      stamps: [LONGER],
      node: node([], {
        getMoveStatus: jest.fn().mockResolvedValue(
          finished([
            { reference: '1'.repeat(64), name: 'a', state: 'done', error: null },
            { reference: '2'.repeat(64), name: 'b', state: 'done', error: null },
          ])
        ),
      }),
    });
    expect(texts(ok.elements['stamp-move-status'], '.ui-callout__body')).toEqual([
      'Moved 2 uploads to ffffffff…ffffffff. Swarm keeps them as long as that batch lasts.',
    ]);

    const failed = await open({
      state: state(),
      stamps: [LONGER],
      node: node([], {
        getMoveStatus: jest.fn().mockResolvedValue(
          finished([
            { reference: '1'.repeat(64), name: 'a', state: 'done', error: null },
            {
              reference: '2'.repeat(64),
              name: null,
              state: 'failed',
              error: 'The batch is full, or its relay takes no more uploads.',
            },
          ])
        ),
      }),
    });
    expect(texts(failed.elements['stamp-move-status'], '.ui-callout__body')).toEqual([
      'Moved 1 of 2 uploads to ffffffff…ffffffff. Not moved: 22222222…22222222. The batch is full, or its relay takes no more uploads.',
    ]);
  });

  test('a move with many reasons names the first and the stop, and counts the rest (#1521)', async () => {
    const item = (n, name, error) => ({
      reference: String(n).repeat(64),
      name,
      state: 'failed',
      error,
    });
    const stop =
      "Freedom couldn't save a record of this move on this device, so it didn't start it. Make sure the disk has free space, then try again.";
    const { elements } = await open({
      state: state(),
      stamps: [LONGER],
      node: node([], {
        getMoveStatus: jest.fn().mockResolvedValue({
          success: true,
          status: {
            id: 5,
            batchId: LONGER.batchId,
            finishedAt: Date.now(),
            progress: null,
            items: [
              item(1, 'a', 'Error one.'),
              item(2, 'b', 'Error two.'),
              item(3, 'c', 'Error three.'),
              item(4, 'd', 'Error four.'),
              item(5, 'e', stop),
              item(6, 'f', stop),
            ],
          },
        }),
      }),
    });
    expect(texts(elements['stamp-move-status'], '.ui-callout__body')).toEqual([
      `Not moved: a. Error one. 3 more not moved, for other reasons. Not moved: e, f. ${stop}`,
    ]);
  });

  test('a move stopped for another reason after a failed upload says both (#1521)', async () => {
    const notPushed =
      'Some of it was not stored again: re-upload failed: 1 of 9 chunks not pushed. Try again.';
    const notSaved =
      "Freedom couldn't save a record of this move on this device, so it didn't start it. Make sure the disk has free space, then try again.";
    const { elements } = await open({
      state: state(),
      stamps: [LONGER],
      node: node([], {
        getMoveStatus: jest.fn().mockResolvedValue({
          success: true,
          status: {
            id: 4,
            batchId: LONGER.batchId,
            finishedAt: Date.now(),
            progress: null,
            items: [
              { reference: '1'.repeat(64), name: 'a', state: 'failed', error: notPushed },
              { reference: '2'.repeat(64), name: 'b', state: 'failed', error: notSaved },
              { reference: '3'.repeat(64), name: 'c', state: 'failed', error: notSaved },
            ],
          },
        }),
      }),
    });
    expect(texts(elements['stamp-move-status'], '.ui-callout__body')).toEqual([
      `Not moved: a. ${notPushed} Not moved: b, c. ${notSaved}`,
    ]);
  });

  test('when a running move finishes, the list and the uploads are read again', async () => {
    jest.useFakeTimers();
    try {
      const running = {
        id: 4,
        batchId: LONGER.batchId,
        finishedAt: null,
        items: [{ reference: '1'.repeat(64), name: null, state: 'moving', error: null }],
        progress: null,
      };
      const swarmNode = node([upload('1', [EXPIRING])], {
        getMoveStatus: jest
          .fn()
          .mockResolvedValueOnce({ success: true, status: running })
          .mockResolvedValue({
            success: true,
            status: {
              ...running,
              finishedAt: Date.now(),
              items: [{ ...running.items[0], state: 'done' }],
            },
          }),
      });
      const { elements } = await open({
        state: state(),
        stamps: [EXPIRING, LONGER],
        node: swarmNode,
      });
      expect(progress(elements)).toBe('Moving 1 upload to ffffffff…ffffffff…');
      expect(button(cards(elements)[0], 'Move Uploads').disabled).toBe(true);
      const reads = global.window.swarmNode.getStamps.mock.calls.length;
      const uploadReads = swarmNode.getPinnedUploads.mock.calls.length;

      jest.advanceTimersByTime(1500);
      await flush();
      await flush();
      expect(texts(elements['stamp-move-status'], '.ui-callout__body')).toEqual([
        'Moved 1 upload to ffffffff…ffffffff. Swarm keeps it as long as that batch lasts.',
      ]);
      expect(global.window.swarmNode.getStamps.mock.calls.length).toBe(reads + 1);
      expect(swarmNode.getPinnedUploads.mock.calls.length).toBe(uploadReads + 1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("the storage screen's empty-deposit warning (round 13 on #1568; the open payments, #1571)", () => {
  const TODAY = new Date();
  const SENT_AT = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate(), 14, 2).getTime();
  const HASH = `0x${'7'.repeat(64)}`;
  const openTopUp = { id: `deposit|run:1|${HASH}`, kind: 'deposit', amountPlur: '1000000000000000', at: SENT_AT, hash: HASH };
  const payments = (overrides = {}) => ({ open: [], notes: [], landed: null, ...overrides });
  const dry = (extra = {}) => ({
    ...ready(),
    accountError: false,
    payments: payments(),
    account: {
      walletAddress: '0x' + '22'.repeat(20),
      stale: false,
      chequebook: { address: '0x' + 'ab'.repeat(20), deposit: '0', needsTopUp: true, managed: true },
    },
    ...extra,
  });

  // Round 26 on #1571: a refusal on open payments goes to Setup as their
  // ids, never main's prose; any other as it is.
  test("a top-up refused on open payments hands Setup their ids, never main's prose", async () => {
    const { elements, mod } = await load({ state: dry(), stamps: [BATCH] });
    window.publishSetup.arm = jest.fn().mockResolvedValue({ ok: false, blocked: true, error: 'A top-up your node started is waiting for confirmation.', open: [{ id: 'deposit|run:1|#3' }] });
    elements['stamp-deposit-topup'].listeners.click[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { openPublishSetup } = await import('./publish-setup.js');
    expect(openPublishSetup).toHaveBeenLastCalledWith({ error: null, open: ['deposit|run:1|#3'], about: null });
    // The storage screen again (the refusal took the user to Setup), as a
    // refusal is handed over only by the screen that still has the
    // sidebar (#1599).
    await mod.openStampManager();
    // With the result it speaks of (round 27).
    window.publishSetup.arm = jest.fn().mockResolvedValue({ ok: false, error: 'Freedom is already extending storage. Wait for it to finish.', operation: { id: 3, phase: 'executing' } });
    elements['stamp-deposit-topup'].listeners.click[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(openPublishSetup).toHaveBeenLastCalledWith({ error: 'Freedom is already extending storage. Wait for it to finish.', open: null, about: { id: 3, phase: 'executing' } });
  });

  // Codex round 26 on #1571: the static warning says what the node reports,
  // predicting no stall, tier or payment.
  test("the deposit warning's own words are the node's report and what the deposit is for", () => {
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
    const warning = /id="stamp-deposit-warning"[\s\S]*?<span\s*>([\s\S]*?)<\/span/.exec(html)[1].replace(/\s+/g, ' ').trim();
    expect(warning).toBe('Your node reports its chequebook deposit below its target. It can pay other nodes for bandwidth from that deposit.');
  });

  test('an empty deposit read now offers a top-up', async () => {
    const { visible, elements } = await load({ state: dry(), stamps: [BATCH] });
    expect(visible('stamp-deposit-warning')).toBe(true);
    expect(visible('stamp-deposit-topup')).toBe(true);
    expect(visible('stamp-open-payments')).toBe(false);
    expect(elements['stamp-deposit-topup'].textContent).toBe('Top Up Deposit');
  });

  test('a top-up that may still land: never "used up"; it is listed, and the top-up is "I checked, top up anyway", armed with the acknowledgement', async () => {
    const { visible, elements, emit } = await load({ state: dry({ payments: payments({ open: [openTopUp] }) }), stamps: [BATCH] });
    expect(visible('stamp-deposit-warning')).toBe(false);
    expect(visible('stamp-open-payments')).toBe(true);
    expect(elements['stamp-open-payments'].textContent).toBe(
      "A top-up of 0.1 xBZZ started at 14:02 (0x77777777…7777), waiting for confirmation. The balance can't tell whether it went through: check it before you pay again."
    );
    expect(visible('stamp-deposit-topup')).toBe(true);
    expect(elements['stamp-deposit-topup'].textContent).toBe('I checked, top up anyway');
    // Past its day it is a note, with Dismiss: the plain warning and top-up are back.
    await emit(dry({ payments: payments({ notes: [openTopUp] }) }));
    expect(visible('stamp-deposit-warning')).toBe(true);
    expect(visible('stamp-open-payments')).toBe(false);
    expect(elements['stamp-deposit-topup'].textContent).toBe('Top Up Deposit');
    expect(visible('stamp-payment-notes')).toBe(true);
    expect(elements['stamp-payment-notes'].textContent).toMatch(/^Never confirmed: A top-up of 0\.1 xBZZ started at 14:02/);
    window.publishSetup.dismissPaymentNote = jest.fn();
    for (const fn of elements['stamp-dismiss-notes'].listeners.click) fn({ type: 'click' });
    expect(window.publishSetup.dismissPaymentNote).toHaveBeenCalledWith(openTopUp.id);
    // A note a shown result keeps: no Dismiss for it, and a click clears only
    // the others (round 27).
    const keptNote = { ...openTopUp, id: 'deposit|kept', kept: true };
    await emit(dry({ payments: payments({ notes: [keptNote] }) }));
    expect(visible('stamp-dismiss-notes')).toBe(false);
    expect(elements['stamp-payment-notes'].textContent).toContain('(kept while its purchase is among the recent results)');
    await emit(dry({ payments: payments({ notes: [keptNote, openTopUp] }) }));
    expect(visible('stamp-dismiss-notes')).toBe(true);
    window.publishSetup.dismissPaymentNote = jest.fn();
    for (const fn of elements['stamp-dismiss-notes'].listeners.click) fn({ type: 'click' });
    expect(window.publishSetup.dismissPaymentNote.mock.calls).toEqual([[openTopUp.id]]);
    // Open again: the click is the acknowledgement.
    await emit(dry({ payments: payments({ open: [openTopUp] }) }));
    window.publishSetup.arm = jest.fn().mockResolvedValue({ ok: true });
    for (const fn of elements['stamp-deposit-topup'].listeners.click) fn({ type: 'click' });
    await flush();
    expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', acknowledged: [openTopUp.id] });
  });

  // Codex's second review of #1599: the operation's start answers after a
  // wait; a screen that took the sidebar meanwhile (a Send) keeps it.
  test.each([
    ['with the screen still up: Setup opens to follow it', false, 1],
    ['after another screen took the sidebar: nothing closes or opens', true, 0],
  ])('a top-up started and answered %s', async (_label, takenMeanwhile, setupOpens) => {
    const { elements, emit } = await load({ state: dry({ payments: payments({ open: [openTopUp] }) }), stamps: [BATCH] });
    await emit(dry({ payments: payments({ open: [openTopUp] }) }));
    let armed;
    window.publishSetup.arm = jest.fn(() => new Promise((resolve) => (armed = resolve)));
    for (const fn of elements['stamp-deposit-topup'].listeners.click) fn({ type: 'click' });
    await flush();
    const walletState = await import('./wallet-state.js');
    if (takenMeanwhile) walletState.takeSidebar();
    armed({ ok: true });
    await flush();
    const { openPublishSetup } = await import('./publish-setup.js');
    expect(openPublishSetup).toHaveBeenCalledTimes(setupOpens);
    expect(elements['sidebar-stamp-manager'].classList.contains('hidden')).toBe(!takenMeanwhile);
  });

  test('a swap that may still land: listed too, the same acknowledgement', async () => {
    const swap = { id: 'swap|run:2|at:1', kind: 'swap', amountPlur: null, at: SENT_AT, hash: null };
    const { visible, elements } = await load({ state: dry({ payments: payments({ open: [swap] }) }), stamps: [BATCH] });
    expect(visible('stamp-deposit-warning')).toBe(false);
    expect(elements['stamp-open-payments'].textContent).toMatch(/^A swap of xDAI for xBZZ started at 14:02, waiting for confirmation\./);
    expect(elements['stamp-deposit-topup'].textContent).toBe('I checked, top up anyway');
  });

  test.each([
    ['the last read failed', { accountError: true }],
    ['the snapshot is stale', { account: { stale: true } }],
  ])('when %s: no "used up" claim and no top-up', async (_label, extra) => {
    for (const open of [[], [openTopUp]]) {
      const state = dry({ payments: payments({ open }) });
      if (extra.accountError) state.accountError = true;
      if (extra.account) state.account = { ...state.account, ...extra.account };
      const { visible } = await load({ state, stamps: [BATCH] });
      expect(visible('stamp-deposit-warning')).toBe(false);
      expect(visible('stamp-deposit-topup')).toBe(false);
    }
  });

  test('on a Swarm node Freedom does not run: no buying or top-up, and where to buy said in their place (#1571)', async () => {
    for (const registryMode of ['external', 'reused']) {
      const { visible, elements } = await load({ state: dry({ canBuy: false, node: { status: 'running', registryMode } }), stamps: [BATCH] });
      expect(visible('stamp-managed-outside')).toBe(true);
      expect(elements['stamp-managed-outside'].textContent).toBe("Freedom doesn't buy storage or top up a Swarm node it doesn't run.");
      expect(visible('stamp-deposit-topup')).toBe(false);
      expect(visible('stamp-buy-another-btn')).toBe(false);
    }
    // The node Freedom runs: no such note.
    const { visible } = await load({ state: dry(), stamps: [BATCH] });
    expect(visible('stamp-managed-outside')).toBe(false);
  });

  test('round 13, finding 5: a book its node tops up by itself still lists the open payments and notes, with no top-up', async () => {
    for (const registryMode of ['bundled', 'external']) {
      const base = dry({ canBuy: registryMode === 'bundled', node: { status: 'running', registryMode } });
      const selfManaged = { ...base, account: { ...base.account, chequebook: { ...base.account.chequebook, managed: false } } };
      const note = { ...openTopUp, id: 'deposit|old:1|at:1', hash: null, at: SENT_AT - 2 * 86400_000 };
      const { visible, elements } = await load({ state: { ...selfManaged, payments: payments({ open: [openTopUp], notes: [note] }) }, stamps: [BATCH] });
      expect(visible('stamp-open-payments')).toBe(true);
      expect(elements['stamp-open-payments'].textContent).toMatch(/^A top-up of 0\.1 xBZZ started at/);
      expect(visible('stamp-payment-notes')).toBe(true);
      expect(visible('stamp-deposit-topup')).toBe(false);
      expect(visible('stamp-deposit-warning')).toBe(false);
    }
  });

  test('a landing no balance read since shows: no "used up", no top-up; a read since then decides (the freshness rule)', async () => {
    const landed = { amountPlur: '1000000000000000', at: SENT_AT, fresh: false };
    const { visible, elements, emit } = await load({
      state: dry({ account: { ...dry().account, stale: true }, payments: payments({ landed }) }),
      stamps: [BATCH],
    });
    expect(visible('stamp-deposit-warning')).toBe(false);
    expect(visible('stamp-deposit-topup')).toBe(false);
    expect(elements['stamp-open-payments'].textContent).toBe('Freedom verified a top-up; it is reading the balance again.');
    await emit(dry({ payments: payments({ landed: { ...landed, fresh: true } }) }));
    expect(visible('stamp-deposit-warning')).toBe(true);
    expect(visible('stamp-deposit-topup')).toBe(true);
  });
});

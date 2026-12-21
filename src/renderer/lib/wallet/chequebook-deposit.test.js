/**
 * The chequebook deposit screen never presents an old balance as current
 * (Codex, rounds 12 and 13 on #1565 and #1568). It waits for its own fresh
 * read; a balance whose later read failed is shown as last known, and a
 * top-up whose transfer may still land holds back another, all with no
 * Top Up offered.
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
    this.dataset = {};
    this.textContent = '';
    this.disabled = false;
    this.value = '';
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
  setAttribute() {}
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const BOOK = '0x' + 'ab'.repeat(20);
const READ_AT = new Date(2026, 11, 20, 14, 5).getTime();
const book = (deposit, needsTopUp) => ({
  address: BOOK,
  deposit,
  target: '0.001',
  needsTopUp,
  managed: true,
});
const account = (overrides = {}) => ({
  storage: 'available',
  walletAddress: '0x' + '22'.repeat(20),
  xdai: '0.5',
  xdaiWei: '500000000000000000',
  chequebook: book('0', true),
  readAt: READ_AT,
  stale: false,
  ...overrides,
});
const state = (overrides = {}) => ({
  canBuy: true,
  accountError: false,
  pendingDeposit: null,
  account: account(),
  ...overrides,
});

/**
 * The screen with its main-process side faked: every fresh watch waits for
 * the test (`answers`), and the credit lookup answers `depositAmount`.
 */
async function load({ depositAmount = false, credit } = {}) {
  jest.resetModules();
  const elements = {};
  global.document = {
    getElementById: (id) =>
      (elements[id] ||= new FakeElement(id === 'sidebar-chequebook-deposit' ? ['hidden'] : [])),
    createElement: () => new FakeElement(),
  };
  const answers = [];
  global.window = {
    publishSetup: {
      onState: jest.fn(),
      watch: jest.fn((surface, on, opts) =>
        opts?.fresh ? new Promise((resolve) => answers.push(resolve)) : Promise.resolve()
      ),
      getState: jest.fn().mockResolvedValue(null),
      arm: jest.fn(),
    },
    browsingCredit: {
      getState: jest.fn(() => credit ?? Promise.resolve({ depositAmount })),
    },
  };
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView: new FakeElement() },
    registerScreenHider: jest.fn(),
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false }));
  jest.doMock('./publish-setup.js', () => ({ openPublishSetup: jest.fn() }));
  const mod = await import('./chequebook-deposit.js');
  mod.initChequebookDeposit();
  const push = window.publishSetup.onState.mock.calls[0][0];
  const text = () => elements['chequebook-deposit-text'].textContent;
  const balance = () => elements['chequebook-current-bzz'].textContent;
  const topUpOffered = () => !elements['chequebook-deposit-btn'].classList.contains('hidden');
  return { mod, elements, push, answers, text, balance, topUpOffered };
}

test('the balance waits for the fresh read: an old snapshot is never shown as current', async () => {
  const screen = await load();
  // The push subscription delivered an old snapshot before the screen opened.
  screen.push(state());
  const opening = screen.mod.openChequebookDeposit();
  expect(screen.balance()).toBe('--');
  expect(screen.text()).toBe('Checking the deposit…');
  expect(screen.topUpOffered()).toBe(false);
  screen.answers[0](state({ account: account({ chequebook: book('0.1', false) }) }));
  await opening;
  expect(screen.balance()).toBe('0.1 xBZZ');
  expect(screen.topUpOffered()).toBe(false);
});

test('a fresh read that never answered leaves the pushed balance as last known, until a good read arrives', async () => {
  const screen = await load();
  screen.push(state());
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](null);
  await opening;
  expect(screen.text()).toMatch(
    /^Freedom couldn't read the deposit just now\. The balance shown is from 14:05/
  );
  expect(screen.topUpOffered()).toBe(false);
  // The watch's next poll reads the node: the screen shows it as current.
  screen.push(
    state({ account: account({ readAt: Date.now() + 1000, chequebook: book('0.1', false) }) })
  );
  expect(screen.balance()).toBe('0.1 xBZZ');
  expect(screen.text()).not.toMatch(/couldn't read/);
});

test('a refresh that failed shows the balance as last known, with its time, and offers no top-up', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ accountError: true, account: account({ stale: true }) }));
  await opening;
  expect(screen.balance()).toBe('0 xBZZ');
  expect(screen.text()).toMatch(
    /couldn't read the deposit just now\. The balance shown is from 14:05 and may be out of date/
  );
  expect(screen.topUpOffered()).toBe(false);
});

test('a first read that failed, with nothing read before, says so instead of "checking" forever', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ accountError: true, account: null }));
  await opening;
  expect(screen.text()).toMatch(/^Freedom couldn't read the deposit just now\./);
  expect(screen.topUpOffered()).toBe(false);
});

test('a top-up that may still land holds back another, even after a fresh zero, until the balance shows it (round 13)', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  // A successful read at the latest block can still show zero.
  screen.answers[0](
    state({ pendingDeposit: { amountPlur: '1000000000000000', since: READ_AT, expired: false } })
  );
  await opening;
  expect(screen.balance()).toBe('0 xBZZ');
  expect(screen.text()).toBe(
    'Your last top-up of 0.1 xBZZ may still be on its way, so the balance shown (read at 14:05) may not include it yet. Top Up comes back once Freedom confirms it, or after 15 minutes if it never arrives.'
  );
  expect(screen.topUpOffered()).toBe(false);
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
  // It landed: main settles it on a read of the same chequebook.
  screen.push(state({ account: account({ chequebook: book('0.1', false) }) }));
  expect(screen.balance()).toBe('0.1 xBZZ');
  expect(screen.text()).not.toMatch(/on its way/);
  expect(screen.topUpOffered()).toBe(true);
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('Top Up 0.1 xBZZ');
});

test("an earlier opening's answer never paints a later one", async () => {
  const screen = await load();
  const first = screen.mod.openChequebookDeposit();
  screen.mod.closeChequebookDeposit();
  const second = screen.mod.openChequebookDeposit();
  // The first opening's answer arrives while the second still waits.
  screen.answers[0](state());
  await first;
  expect(screen.balance()).toBe('--');
  expect(screen.text()).toBe('Checking the deposit…');
  screen.answers[1](state({ account: account({ chequebook: book('0.1', false) }) }));
  await second;
  expect(screen.balance()).toBe('0.1 xBZZ');
});

test('a slow credit lookup lets no fresh answer overwrite a newer push', async () => {
  let answerCredit;
  const screen = await load({ credit: new Promise((resolve) => (answerCredit = resolve)) });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ account: account({ chequebook: book('0.1', false) }) }));
  await flush();
  expect(screen.balance()).toBe('0.1 xBZZ');
  screen.push(state({ account: account({ chequebook: book('0.2', false) }) }));
  answerCredit({ depositAmount: false });
  await opening;
  expect(screen.balance()).toBe('0.2 xBZZ');
});

test('a custom amount shows in full, not cut to four decimals', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](
    state({ pendingDeposit: { amountPlur: '1234567890123456', since: READ_AT, expired: false } })
  );
  await opening;
  expect(screen.text()).toMatch(
    /^Your last top-up of 0\.1234567890123456 xBZZ may still be on its way/
  );
});

test("past the cutoff, after an uncertain send and a funded read, it says Freedom couldn't confirm the top-up, not that it never came (round 14)", async () => {
  // In amount mode: a funded book, the earlier top-up's record expired.
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](
    state({
      account: account({ chequebook: book('0.1', false) }),
      pendingDeposit: {
        amountPlur: '1000000000000000',
        since: READ_AT - 20 * 60_000,
        expired: true,
      },
    })
  );
  await opening;
  expect(screen.balance()).toBe('0.1 xBZZ');
  expect(screen.text()).toMatch(
    /^Freedom couldn't confirm whether your top-up of 0\.1 xBZZ from 13:45 arrived\. Check the balance \(read at 14:05\) before you top up again: if it still lands, a new top-up adds to it\./
  );
  expect(screen.text()).not.toMatch(/hasn't shown up|never/);
  expect(screen.topUpOffered()).toBe(true);
});

test('a swap that may still land, as main keeps it for the wallet, holds back a top-up on an empty book (rounds 14–15)', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  // No failed operation on screen (a restart, or a replaced request): main's record alone.
  screen.answers[0](
    state({ operation: null, pendingSwap: { since: READ_AT, until: Date.now() + 15 * 60_000 } })
  );
  await opening;
  expect(screen.text()).toMatch(
    /swap of xDAI for xBZZ your node started may still be on its way, and unchanged balances can still mean it is pending/
  );
  expect(screen.topUpOffered()).toBe(false);
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
});

describe('an open screen on a quiet node, through a hold end (rounds 15–16)', () => {
  beforeEach(() =>
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
  );
  afterEach(() => jest.useRealTimers());

  test('a swap hold: Top Up comes back when it ends, with no new state', async () => {
    const screen = await load();
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](state({ pendingSwap: { since: READ_AT, until: Date.now() + 1000 } }));
    await opening;
    expect(screen.topUpOffered()).toBe(false);
    jest.advanceTimersByTime(900);
    expect(screen.topUpOffered()).toBe(false);
    jest.advanceTimersByTime(200);
    expect(screen.topUpOffered()).toBe(true);
    expect(screen.text()).toMatch(/^The deposit is used up/);
  });

  test("a top-up hold: Top Up comes back when it ends, with the caution that Freedom couldn't confirm the first", async () => {
    const screen = await load();
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](
      state({
        pendingDeposit: {
          amountPlur: '1000000000000000',
          since: READ_AT,
          until: Date.now() + 1000,
          expired: false,
        },
      })
    );
    await opening;
    expect(screen.text()).toMatch(/may still be on its way/);
    expect(screen.topUpOffered()).toBe(false);
    jest.advanceTimersByTime(1100);
    expect(screen.topUpOffered()).toBe(true);
    expect(screen.text()).toMatch(/^Freedom couldn't confirm whether your top-up of 0\.1 xBZZ/);
  });
});

test("no top-up is offered until this opening's credit lookup answers", async () => {
  let answerCredit;
  const screen = await load({ credit: new Promise((resolve) => (answerCredit = resolve)) });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state());
  await flush();
  expect(screen.text()).toMatch(/^The deposit is used up/);
  expect(screen.topUpOffered()).toBe(false);
  answerCredit({ depositAmount: false });
  await opening;
  expect(screen.topUpOffered()).toBe(true);
});

test("reopening after amount support was known still waits for this opening's answer", async () => {
  let answerCredit;
  const screen = await load({ depositAmount: true });
  let opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state());
  await opening;
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(false);
  screen.mod.closeChequebookDeposit();
  window.browsingCredit.getState.mockImplementation(
    () => new Promise((resolve) => (answerCredit = resolve))
  );
  opening = screen.mod.openChequebookDeposit();
  screen.answers[1](state());
  await flush();
  // The last opening's support isn't this one's: no picker, no button yet.
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
  expect(screen.topUpOffered()).toBe(false);
  answerCredit({ depositAmount: true });
  await opening;
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(false);
});

test('a top-up whose verified receipt says it landed: no Top Up while the balance is read again (round 19)', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](
    state({
      pendingDeposit: {
        amountPlur: '1000000000000000',
        since: READ_AT,
        until: Date.now() + 60_000,
        expired: false,
        landed: true,
      },
    })
  );
  await opening;
  expect(screen.balance()).toBe('0 xBZZ');
  expect(screen.text()).toBe(
    'Your top-up of 0.1 xBZZ landed. Freedom is reading the balance again before it offers another.'
  );
  expect(screen.topUpOffered()).toBe(false);
  // The read that shows it: the record goes, the balance is current.
  screen.push(state({ account: account({ chequebook: book('0.1', false) }) }));
  expect(screen.balance()).toBe('0.1 xBZZ');
  expect(screen.text()).not.toMatch(/landed/);
});

describe('a confirmed top-up across the end of its hold (round 21)', () => {
  beforeEach(() =>
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
  );
  afterEach(() => jest.useRealTimers());
  const landed = (overrides) => ({
    amountPlur: '1000000000000000',
    since: READ_AT,
    confirmedAt: READ_AT,
    readAt: READ_AT,
    landed: true,
    ...overrides,
  });

  test('the balance can\'t be read since the confirmation: within the hour "landed", no Top Up; past it, a deliberate top-up with what is known, never "used up" (round 22)', async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    const held = state({
      accountError: true,
      account: account({ stale: true }),
      pendingDeposit: landed({ until: Date.now() + 1000, expired: false, awaitingRead: true }),
    });
    screen.answers[0](held);
    await opening;
    // Within the hour, the read failed: said so, and when Top Up comes back.
    expect(screen.text()).toMatch(
      /^Your top-up of 0\.1 xBZZ landed at 14:05\. Freedom can't read the balance right now; Top Up comes back once a balance read shows it, or at \d\d:\d\d\.$/
    );
    expect(screen.topUpOffered()).toBe(false);
    // Past the hour, before main's state says so: the screen's own timer.
    jest.advanceTimersByTime(1100);
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 14:05. Freedom can't read the balance since then, so the one shown is older. A new top-up adds to it."
    );
    expect(screen.topUpOffered()).toBe(true);
    // And once main marks it expired (reads still failing).
    screen.push({ ...held, pendingDeposit: { ...held.pendingDeposit, expired: true } });
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 14:05. Freedom can't read the balance since then, so the one shown is older. A new top-up adds to it."
    );
    expect(screen.topUpOffered()).toBe(true);
    expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(false);
  });

  test('a read since the confirmation still lacks it, past the end: the caution that it landed and a new top-up adds to it', async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](
      state({
        pendingDeposit: landed({ until: Date.now() - 1, expired: true, awaitingRead: false }),
      })
    );
    await opening;
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 14:05, but the balance read at 14:05 doesn't show it yet. A new top-up adds to it."
    );
    expect(screen.topUpOffered()).toBe(true);
  });

  test('past both holds, a newer top-up Freedom couldn\'t confirm beside one it confirmed landed: both facts, no "used up", a deliberate top-up, also after a failed read (round 14 on #1568)', async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    const confirmedAt = new Date(2026, 11, 20, 13, 0).getTime();
    const since = new Date(2026, 11, 20, 12, 59).getTime();
    const both = state({
      pendingDeposit: {
        amountPlur: '1000000000000000',
        since,
        until: since + 15 * 60_000,
        expired: true,
        landed: false,
        confirmedAt: null,
        awaitingRead: false,
        readAt: READ_AT,
        holdUntil: null,
        confirmed: {
          amountPlur: '1000000000000000',
          since: since - 16 * 60_000,
          confirmedAt,
          awaitingRead: false,
        },
      },
    });
    screen.answers[0](both);
    await opening;
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 13:00, but the balance read at 14:05 doesn't show it yet. Freedom also couldn't confirm whether your other top-up of 0.1 xBZZ from 12:59 arrived. A new top-up adds to both."
    );
    expect(screen.text()).not.toMatch(/used up|Top it up/);
    expect(screen.topUpOffered()).toBe(true);
    // The read after that zero fails: both facts still, and still a deliberate top-up.
    screen.push({ ...both, accountError: true, account: account({ stale: true }) });
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 13:00, but the balance read at 14:05 doesn't show it yet, and Freedom can't read it again right now. Freedom also couldn't confirm whether your other top-up of 0.1 xBZZ from 12:59 arrived. A new top-up adds to both."
    );
    expect(screen.topUpOffered()).toBe(true);
  });

  test('past both holds with every read since the confirmation failing: both facts, the confirmation awaiting a read, and a deliberate top-up (round 15 on #1568)', async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    const confirmedAt = new Date(2026, 11, 20, 13, 0).getTime();
    const since = new Date(2026, 11, 20, 12, 59).getTime();
    // The last good read is from before the confirmation, as main has it.
    const lastRead = new Date(2026, 11, 20, 12, 58).getTime();
    screen.answers[0](
      state({
        accountError: true,
        account: account({ stale: true, readAt: lastRead }),
        pendingDeposit: {
          amountPlur: '1000000000000000',
          since,
          until: since + 15 * 60_000,
          expired: true,
          landed: false,
          confirmedAt: null,
          awaitingRead: false,
          readAt: lastRead,
          holdUntil: null,
          confirmed: {
            amountPlur: '1000000000000000',
            since: since - 16 * 60_000,
            confirmedAt,
            awaitingRead: true,
          },
        },
      })
    );
    await opening;
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 13:00. Freedom can't read the balance since then, so the one shown is older. Freedom also couldn't confirm whether your other top-up of 0.1 xBZZ from 12:59 arrived. A new top-up adds to both."
    );
    expect(screen.topUpOffered()).toBe(true);
  });

  test("within the newer top-up's hold, beside a confirmation no read shows: both said, and Top Up comes back at the last hold's end, not after 15 minutes (round 14 on #1568)", async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](
      state({
        pendingDeposit: {
          amountPlur: '1000000000000000',
          since: Date.now() - 60_000,
          until: Date.now() + 14 * 60_000,
          expired: false,
          landed: false,
          confirmedAt: null,
          awaitingRead: false,
          readAt: READ_AT,
          holdUntil: Date.now() + 45 * 60_000,
          confirmed: {
            amountPlur: '1000000000000000',
            since: Date.now() - 17 * 60_000,
            confirmedAt: Date.now() - 30_000,
            awaitingRead: false,
          },
        },
      })
    );
    await opening;
    expect(screen.text()).toMatch(
      /^Your top-up of 0\.1 xBZZ landed at \d\d:\d\d, but the balance read at 14:05 doesn't show it yet\. Your last top-up of 0\.1 xBZZ may still be on its way, so the balance shown \(read at 14:05\) may not include it yet\. Top Up comes back once the balance shows both, or at \d\d:\d\d\.$/
    );
    expect(screen.topUpOffered()).toBe(false);
  });

  test("a read since the confirmation still lacks it, and the read after that fails: when it was read, and that it can't be read again now (round 13 on #1568)", async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](
      state({
        accountError: true,
        account: account({ stale: true }),
        pendingDeposit: landed({
          until: Date.now() - 1,
          expired: true,
          awaitingRead: false,
          holdUntil: null,
        }),
      })
    );
    await opening;
    expect(screen.text()).toBe(
      "Your top-up of 0.1 xBZZ landed at 14:05, but the balance read at 14:05 doesn't show it yet, and Freedom can't read it again right now. A new top-up adds to it."
    );
    expect(screen.topUpOffered()).toBe(true);
  });

  test("an unresolved attempt that speaks past its own end, while a confirmation still holds: no Top Up until main's last hold ends (round 13 on #1568)", async () => {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](
      state({
        pendingDeposit: {
          amountPlur: '1000000000000000',
          since: READ_AT,
          until: Date.now() + 1000,
          expired: false,
          landed: false,
          confirmedAt: null,
          awaitingRead: false,
          readAt: READ_AT,
          holdUntil: Date.now() + 5000,
        },
      })
    );
    await opening;
    expect(screen.topUpOffered()).toBe(false);
    // Past the speaking attempt's end, before main's next state: still held.
    jest.advanceTimersByTime(1100);
    expect(screen.topUpOffered()).toBe(false);
    // Past the last hold.
    jest.advanceTimersByTime(4000);
    expect(screen.topUpOffered()).toBe(true);
  });
});

/**
 * The chequebook deposit screen never presents an old balance as current
 * (Codex, rounds 12 and 13 on #1565 and #1568). It waits for its own fresh
 * read; a balance whose later read failed is shown as last known. Payments
 * that may still land are listed instead of "used up" (#1571), and a top-up
 * beside them goes only with the user's "I checked".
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
  // Main's one reading (chequebookState): 'absent' only on the node's word.
  chequebookState: overrides.chequebook === null ? 'absent' : 'present',
  readAt: READ_AT,
  stale: false,
  ...overrides,
});
const state = (overrides = {}) => ({
  canBuy: true,
  accountError: false,
  payments: { open: [], notes: [], landed: null },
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

test("no top-up is offered until this opening's credit lookup answers", async () => {
  let answerCredit;
  const screen = await load({ credit: new Promise((resolve) => (answerCredit = resolve)) });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state());
  await flush();
  expect(screen.text()).toMatch(/^Your node reports the deposit below its target/);
  // Below target says nothing of the tier (round 26 on #1571).
  expect(screen.text()).not.toMatch(/free tier/);
  expect(screen.topUpOffered()).toBe(false);
  answerCredit({ depositAmount: false });
  await opening;
  expect(screen.topUpOffered()).toBe(true);
});

// Round 29: the lists are of the account read now, said beside them.
test('the lists say which account they are for: the one read now, or unknown', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state());
  await opening;
  expect(screen.elements['chequebook-account'].textContent).toBe('Listed for the account read now: wallet 0x2222…2222, chequebook 0xabab…abab.');
  // Another account read since (a switch while a result pointed here).
  screen.push(state({ account: account({ walletAddress: '0x' + '44'.repeat(20), chequebook: { ...book('0', true), address: '0x' + '55'.repeat(20) } }) }));
  expect(screen.elements['chequebook-account'].textContent).toBe('Listed for the account read now: wallet 0x4444…4444, chequebook 0x5555…5555.');
  screen.push(state({ account: account({ chequebook: null, chequebookState: 'unknown' }) }));
  expect(screen.elements['chequebook-account'].textContent).toBe("Listed for the account read now: wallet 0x2222…2222, a chequebook Freedom couldn't read.");
  screen.push(state({ account: null }));
  expect(screen.elements['chequebook-account'].textContent).toBe('The account these payments are listed for is unknown just now.');
});

// Round 30: from a swap result's Check Deposit (Setup closes, then this
// opens and reads fresh). The result names its own wallet; the screen names
// the account it lists for, read now or last known, so the two can be told
// apart, whichever account the node has since.
test("from a swap result's Check Deposit, the result's wallet and the account listed here are each said", async () => {
  const { describeTransactions } = await import('./swap-check.js');
  const result = {
    phase: 'failed',
    outcome: 'may-have-gone-out',
    transactions: [{ kind: 'swap', amount: '432000000000000000', hash: '0x' + '77'.repeat(32), wallet: '0x' + '12'.repeat(20), chequebook: null, sent: true, state: 'waiting', elsewhere: null }],
  };
  expect(describeTransactions(result)).toMatch(/^Its transactions: A swap of 0\.432 xDAI for xBZZ from 0x1212…1212 /);
  // The click: a fresh read that fails, main keeping the account it had.
  const screen = await load();
  screen.push(state({ account: account({ walletAddress: '0x' + '44'.repeat(20) }) }));
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ accountError: true, account: account({ walletAddress: '0x' + '44'.repeat(20), stale: true }) }));
  await opening;
  expect(screen.elements['chequebook-account'].textContent).toBe("Listed for the last known account: wallet 0x4444…4444, chequebook 0xabab…abab. Freedom couldn't read it again just now.");
  expect(screen.topUpOffered()).toBe(false);
});

// Round 30: a refresh that failed keeps the previous account (main, after a
// timeout or 5xx): the label says last known, as the balance does.
test('after a refresh that failed, the lists say they are for the last known account', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ accountError: true, account: account({ stale: true }) }));
  await opening;
  expect(screen.elements['chequebook-account'].textContent).toBe("Listed for the last known account: wallet 0x2222…2222, chequebook 0xabab…abab. Freedom couldn't read it again just now.");
  // A fresh answer: the account read now again.
  screen.push(state({ account: account({ readAt: Date.now() + 1000 }) }));
  expect(screen.elements['chequebook-account'].textContent).toBe('Listed for the account read now: wallet 0x2222…2222, chequebook 0xabab…abab.');
  // Read fine, only before a top-up Freedom has since confirmed (main's
  // stale, no error): the account is the one read now (round 31).
  screen.push(state({ accountError: false, account: account({ readAt: Date.now() + 2000, stale: true }) }));
  expect(screen.elements['chequebook-account'].textContent).toBe('Listed for the account read now: wallet 0x2222…2222, chequebook 0xabab…abab.');
  // A fresh read that never answered: the pushed account is last known.
  const again = await load();
  again.push(state());
  const reopening = again.mod.openChequebookDeposit();
  again.answers[0](null);
  await reopening;
  expect(again.elements['chequebook-account'].textContent).toMatch(/^Listed for the last known account: wallet 0x2222…2222/);
});

// Round 28: what the price counts, never a promise of which funds go first.
test("with a chosen amount, the wallet line says the price counts what the node's wallet holds", async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state());
  await opening;
  expect(screen.elements['chequebook-amount-spend'].textContent).toBe("The price Freedom reads for this counts the 0.5 xDAI and any xBZZ in your node's wallet; you're asked for xDAI only for what is missing.");
  expect(screen.elements['chequebook-amount-spend'].textContent).not.toMatch(/first/);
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

// Main's payments that may still land (#1571), as getState() carries them.
const HASH = `0x${'7'.repeat(64)}`;
// Sent today at 14:02: a payment of today shows its time alone.
const TODAY = new Date();
const SENT_AT = new Date(TODAY.getFullYear(), TODAY.getMonth(), TODAY.getDate(), 14, 2).getTime();
const openTopUp = (overrides = {}) => ({ id: `deposit|run:1|${HASH}`, kind: 'deposit', amountPlur: '1000000000000000', at: SENT_AT, hash: HASH, ...overrides });
const payments = (overrides = {}) => ({ open: [], notes: [], landed: null, ...overrides });
const OPEN_TEXT =
  "A top-up of 0.1 xBZZ started at 14:02 (0x77777777…7777), waiting for confirmation. The balance can't tell whether it went through: check it before you pay again.";

test('an open top-up: never "used up", even on a fresh zero; it is listed, and the top-up offered is "I checked, top up anyway"', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ payments: payments({ open: [openTopUp()] }) }));
  await opening;
  expect(screen.balance()).toBe('0 xBZZ');
  expect(screen.text()).toBe(OPEN_TEXT);
  expect(screen.text()).not.toMatch(/used up/);
  expect(screen.topUpOffered()).toBe(true);
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('I checked, top up anyway');
  // The click is the acknowledgement: main lets it go ahead, and its approval follows.
  window.publishSetup.arm.mockResolvedValue({ ok: true });
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await flush();
  // The ids of the payments it listed: main lets exactly those by.
  expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', acknowledged: [openTopUp().id] });
});

// Codex's second review of #1599: the top-up's start answers after a wait;
// a screen that took the sidebar meanwhile (a Send) keeps it.
test.each([
  ['answered with the screen still up: Setup opens to follow it', false, 1],
  ['answered after another screen took the sidebar: nothing closes or opens', true, 0],
])('a top-up %s', async (_label, takenMeanwhile, setupOpens) => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ payments: payments({ open: [openTopUp()] }) }));
  await opening;
  let armed;
  window.publishSetup.arm.mockImplementation(() => new Promise((resolve) => (armed = resolve)));
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await flush();
  const walletState = await import('./wallet-state.js');
  if (takenMeanwhile) walletState.takeSidebar();
  armed({ ok: true });
  await flush();
  const { openPublishSetup } = await import('./publish-setup.js');
  expect(openPublishSetup).toHaveBeenCalledTimes(setupOpens);
});

test("a top-up answered after the screen was closed and opened again leaves the new visit's button as that visit set it", async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ payments: payments({ open: [openTopUp()] }) }));
  await opening;
  let armed;
  window.publishSetup.arm.mockImplementation(() => new Promise((resolve) => (armed = resolve)));
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await flush();
  expect(screen.elements['chequebook-deposit-btn'].disabled).toBe(true);
  screen.mod.closeChequebookDeposit();
  void screen.mod.openChequebookDeposit();
  await flush();
  // The new visit still checking: its button as it set it.
  screen.elements['chequebook-deposit-btn'].disabled = true;
  armed({ ok: true });
  await flush();
  expect(screen.elements['chequebook-deposit-btn'].disabled).toBe(true);
});

test('the same on a full book and on a node that takes an amount: the list, and the picked amount goes with the acknowledgement', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ payments: payments({ open: [openTopUp()] }), account: account({ chequebook: book('0.1', false) }) }));
  await opening;
  expect(screen.text()).toBe(OPEN_TEXT);
  expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(false);
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('I checked, top up anyway');
  window.publishSetup.arm.mockResolvedValue({ ok: true });
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await flush();
  expect(window.publishSetup.arm).toHaveBeenCalledWith({ kind: 'deposit', amountPlur: '1000000000000000', acknowledged: [openTopUp().id] });
});

test('a custom amount shows in full, not cut to four decimals', async () => {
  const screen = await load({ depositAmount: true });
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ payments: payments({ open: [openTopUp({ amountPlur: '1234567890123456' })] }) }));
  await opening;
  expect(screen.text()).toMatch(/^A top-up of 0\.1234567890123456 xBZZ started at 14:02/);
});

test('a swap that may still land, and a hashless top-up: each listed, and the top-up waits for the acknowledgement', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const swap = { id: 'swap|run:2|at:1', kind: 'swap', amountPlur: null, at: SENT_AT, hash: null };
  screen.answers[0](state({ payments: payments({ open: [openTopUp({ hash: null }), swap] }) }));
  await opening;
  expect(screen.text()).toBe(
    "A top-up of 0.1 xBZZ started at 14:02, waiting for confirmation. A swap of xDAI for xBZZ started at 14:02, waiting for confirmation. The balance can't tell whether they went through: check it before you pay again."
  );
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('I checked, top up anyway');
});

test('an open top-up while the balance can\'t be read: both said, and no top-up at all', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ accountError: true, account: account({ stale: true }), payments: payments({ open: [openTopUp()] }) }));
  await opening;
  expect(screen.text()).toBe(`Freedom couldn't read the deposit just now. ${OPEN_TEXT} The balance shown is from 14:05 and may be out of date. This screen updates when the node answers again.`);
  expect(screen.topUpOffered()).toBe(false);
});

test('a landing no balance read since shows: it landed, never "used up", no top-up; a read since then decides (the freshness rule)', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const landedAt = new Date(2026, 11, 20, 14, 20).getTime();
  // Main marks the snapshot read before the landing stale.
  screen.answers[0](state({ account: account({ stale: true }), payments: payments({ landed: { amountPlur: '1000000000000000', at: landedAt, fresh: false } }) }));
  await opening;
  expect(screen.text()).toBe(
    'Freedom verified a top-up of 0.1 xBZZ at 14:20. It is reading the balance again; the one shown was read before that. The balance shown is from 14:05 and may be out of date. This screen updates when the node answers again.'
  );
  expect(screen.text()).not.toMatch(/used up|couldn't read/);
  expect(screen.topUpOffered()).toBe(false);
  // A read since the receipt that still shows zero is believed: the usual advice.
  screen.push(state({ payments: payments({ landed: { amountPlur: '1000000000000000', at: landedAt, fresh: true } }) }));
  expect(screen.text()).toMatch(/^Your node reports the deposit below its target/);
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('Top Up Deposit');
});

test('a payment open past its day is a note: listed with Dismiss, holding nothing back', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const note = openTopUp({ at: new Date(2026, 11, 19, 9, 30).getTime() });
  screen.answers[0](state({ payments: payments({ notes: [note] }) }));
  await opening;
  expect(screen.text()).toMatch(/^Your node reports the deposit below its target/);
  expect(screen.elements['chequebook-deposit-btn'].textContent).toBe('Top Up Deposit');
  expect(screen.elements['chequebook-payment-notes'].textContent).toBe(
    'Never confirmed: A top-up of 0.1 xBZZ started at Dec 19, 09:30 (0x77777777…7777). It no longer holds back a top-up.'
  );
  expect(screen.elements['chequebook-payment-notes'].classList.contains('hidden')).toBe(false);
  expect(screen.elements['chequebook-dismiss-notes'].classList.contains('hidden')).toBe(false);
  window.publishSetup.dismissPaymentNote = jest.fn();
  screen.elements['chequebook-dismiss-notes'].dispatch('click');
  expect(window.publishSetup.dismissPaymentNote).toHaveBeenCalledWith(note.id);
  screen.push(state({ payments: payments() }));
  expect(screen.elements['chequebook-payment-notes'].classList.contains('hidden')).toBe(true);
  expect(screen.elements['chequebook-dismiss-notes'].classList.contains('hidden')).toBe(true);
});

// Round 27: a note a shown result keeps says so on its line; Dismiss is
// offered only for notes it can clear, and clears only those.
test('a note its purchase\'s result keeps is marked, never offered a Dismiss that does nothing; in a mixed list Dismiss clears only the others', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const kept = { ...openTopUp({ id: 'deposit|run:1|#1', at: new Date(2026, 11, 19, 9, 30).getTime() }), kept: true };
  screen.answers[0](state({ payments: payments({ notes: [kept] }) }));
  await opening;
  expect(screen.elements['chequebook-payment-notes'].textContent).toBe(
    'Never confirmed: A top-up of 0.1 xBZZ started at Dec 19, 09:30 (0x77777777…7777) (kept while its purchase is among the recent results). It no longer holds back a top-up.'
  );
  expect(screen.elements['chequebook-dismiss-notes'].classList.contains('hidden')).toBe(true);
  const other = { ...openTopUp({ id: 'deposit|run:1|#2', hash: '0x' + '8'.repeat(64), at: new Date(2026, 11, 19, 9, 40).getTime() }), kept: false };
  screen.push(state({ payments: payments({ notes: [kept, other] }) }));
  expect(screen.elements['chequebook-dismiss-notes'].classList.contains('hidden')).toBe(false);
  window.publishSetup.dismissPaymentNote = jest.fn();
  screen.elements['chequebook-dismiss-notes'].dispatch('click');
  expect(window.publishSetup.dismissPaymentNote.mock.calls).toEqual([[other.id]]);
});

// Round 27: the introduction says what a chequebook is for, not that this
// node has one.
test("the screen's introduction doesn't say this node has a chequebook", () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'index.html'), 'utf8');
  const start = html.indexOf('data-title="Chequebook Deposit"');
  const intro = /<p class="stamp-manager-intro">([\s\S]*?)<\/p>/.exec(html.slice(start))[1].replace(/\s+/g, ' ').trim();
  // And what Freedom's lists cover (round 32).
  expect(intro).toBe("A node with a chequebook can pay other nodes for bandwidth from an xBZZ deposit in it: for uploads, and for downloads faster than the free tier. The deposit stays yours until it is spent. Freedom lists the top-ups and swaps it starts; your node's automatic refills and a storage purchase's own deposit aren't among them.");
});

test('the payments the chain settled are listed, each with whether it landed (round 24)', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const landed = { ...openTopUp(), outcome: 'landed' };
  screen.answers[0](state({ payments: payments({ settled: [landed] }) }));
  await opening;
  expect(screen.elements['chequebook-payment-settled'].textContent).toBe(
    'Confirmed on Gnosis Chain: A top-up of 0.1 xBZZ started at 14:02 and sent (0x77777777…7777): landed.'
  );
  expect(screen.elements['chequebook-payment-settled'].classList.contains('hidden')).toBe(false);
  screen.push(state({ payments: payments() }));
  expect(screen.elements['chequebook-payment-settled'].classList.contains('hidden')).toBe(true);
});

test('on a Swarm node Freedom does not run, the deposit is shown and where to top it up is said in place of the top-up (#1571)', async () => {
  for (const registryMode of ['external', 'reused']) {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    screen.answers[0](state({ canBuy: false, node: { status: 'running', registryMode } }));
    await opening;
    expect(screen.balance()).toBe('0 xBZZ');
    expect(screen.text()).toBe("Freedom doesn't buy storage or top up a Swarm node it doesn't run.");
    expect(screen.topUpOffered()).toBe(false);
    expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
  }
});

test('round 12, finding 5: on a node Freedom does not run, its open payments and a landing its balance doesn\'t show yet are said beside where to top up, with no form', async () => {
  const OUTSIDE = "Freedom doesn't buy storage or top up a Swarm node it doesn't run.";
  const swap = { id: 'swap|run:2|at:1', kind: 'swap', amountPlur: null, at: SENT_AT, hash: null };
  for (const registryMode of ['external', 'reused']) {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    const outside = { canBuy: false, node: { status: 'running', registryMode } };
    screen.answers[0](state({ ...outside, payments: payments({ open: [openTopUp()] }) }));
    await opening;
    expect(screen.text()).toBe(`${OUTSIDE} ${OPEN_TEXT}`);
    expect(screen.topUpOffered()).toBe(false);
    expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
    // A swap too.
    screen.push(state({ ...outside, payments: payments({ open: [openTopUp(), swap] }) }));
    expect(screen.text()).toMatch(new RegExp(`^${OUTSIDE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} A top-up of 0\\.1 xBZZ .* A swap of xDAI for xBZZ started at 14:02, waiting for confirmation\\.`));
    expect(screen.topUpOffered()).toBe(false);
    // Verified landed, the balance read since still on its way.
    screen.push(state({ ...outside, payments: payments({ landed: { amountPlur: '1000000000000000', at: SENT_AT, fresh: false } }) }));
    expect(screen.text()).toBe(`${OUTSIDE} Freedom verified a top-up of 0.1 xBZZ at 14:02. It is reading the balance again; the one shown was read before that.`);
    expect(screen.topUpOffered()).toBe(false);
  }
});

test('round 13, finding 5: a book its node tops up by itself still lists what of Freedom\'s may still land, with no form', async () => {
  const SELF = 'This node manages its chequebook deposit through its own configuration.';
  for (const registryMode of ['bundled', 'external']) {
    const screen = await load({ depositAmount: true });
    const opening = screen.mod.openChequebookDeposit();
    const own = { canBuy: registryMode === 'bundled', node: { status: 'running', registryMode }, account: account({ chequebook: { ...book('0.1', false), managed: false } }) };
    screen.answers[0](state({ ...own, payments: payments({ open: [openTopUp()] }) }));
    await opening;
    expect(screen.text()).toBe(`${SELF} ${OPEN_TEXT}`);
    expect(screen.topUpOffered()).toBe(false);
    expect(screen.elements['chequebook-amount'].classList.contains('hidden')).toBe(true);
    // A landing the balance shown was read before.
    screen.push(state({ ...own, payments: payments({ landed: { amountPlur: '1000000000000000', at: SENT_AT, fresh: false } }) }));
    expect(screen.text()).toBe(`${SELF} Freedom verified a top-up of 0.1 xBZZ at 14:02. It is reading the balance again; the one shown was read before that.`);
  }
});

// Codex round 25: Check Deposit lists Freedom's open payments whatever the
// account says, and says "at its target" only on figures that agree.
// Round 26: an unreadable chequebook is said as such, never as "no chequebook yet".
test("a chequebook the node's answer didn't let Freedom read is said as unread, not as missing", async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ account: account({ chequebook: null, chequebookState: 'unknown' }) }));
  await opening;
  expect(screen.text()).toMatch(/^Freedom couldn't read your node's chequebook just now\./);
  expect(screen.text()).not.toMatch(/no chequebook yet/);
});

test('an open swap on a node with no chequebook yet is listed beside the account message (round 25)', async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  const swap = { id: 'swap|run:1|#1', kind: 'swap', amountPlur: null, amountWei: '432000000000000000', at: SENT_AT, hash: HASH };
  screen.answers[0](state({ account: account({ chequebook: null }), payments: payments({ open: [swap] }) }));
  await opening;
  expect(screen.text()).toBe(
    "Your node reports no chequebook yet. Buying storage normally sets one up. A swap of 0.432 xDAI for xBZZ started at 14:02 (0x77777777…7777), waiting for confirmation. The balance can't tell whether it went through: check it before you pay again."
  );
});

test("the deposit is said to be at its target only on agreeing figures; figures that don't say leave it unsaid, and a top-up on offer (round 25)", async () => {
  const atTarget = await load();
  let opening = atTarget.mod.openChequebookDeposit();
  atTarget.answers[0](state({ account: account({ chequebook: book('0.001', false) }) }));
  await opening;
  // No prediction of how it is kept topped up (round 27).
  expect(atTarget.text()).toBe('Your node reports the deposit at its target.');
  expect(atTarget.topUpOffered()).toBe(false);
  const unsaid = await load();
  opening = unsaid.mod.openChequebookDeposit();
  unsaid.answers[0](state({ account: account({ chequebook: book('0', null) }) }));
  await opening;
  // Round 27: a top-up to the target is priced only on figures that agree,
  // so none is offered on figures that don't say.
  expect(unsaid.text()).toBe("Your node's figures don't say whether the deposit needs a top-up, so no top-up to its target is offered now.");
  expect(unsaid.text()).not.toMatch(/funded|full|used up/);
  expect(unsaid.topUpOffered()).toBe(false);
});

test("a top-up refused on open payments hands Setup their ids, never main's prose (round 25)", async () => {
  const screen = await load();
  const opening = screen.mod.openChequebookDeposit();
  screen.answers[0](state({ account: account({ chequebook: book('0', true) }) }));
  await opening;
  const other = openTopUp({ id: 'deposit|run:1|#9' });
  window.publishSetup.arm.mockResolvedValue({ ok: false, blocked: true, error: 'A top-up your node started is waiting for confirmation.', open: [other] });
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const { openPublishSetup } = await import('./publish-setup.js');
  expect(openPublishSetup).toHaveBeenCalledWith({ error: null, open: [other.id], about: null });
  // Any other refusal goes over as it is, with the result it speaks of
  // (round 27).
  window.publishSetup.arm.mockResolvedValue({ ok: false, error: 'Freedom is already buying storage. Wait for it to finish.', operation: { id: 4, phase: 'executing' } });
  screen.mod.openChequebookDeposit();
  screen.answers[1](state({ account: account({ chequebook: book('0', true) }) }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  screen.elements['chequebook-deposit-btn'].dispatch('click');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(openPublishSetup).toHaveBeenLastCalledWith({ error: 'Freedom is already buying storage. Wait for it to finish.', open: null, about: { id: 4, phase: 'executing' } });
});

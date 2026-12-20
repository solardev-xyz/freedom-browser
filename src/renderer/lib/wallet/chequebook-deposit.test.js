/**
 * The chequebook deposit screen: it never presents an old balance as current
 * (Codex, round 12 on #1565). It waits for its own fresh read, and a balance
 * whose later read failed is shown as last known, with no top-up offered.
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

const BOOK = '0x' + 'ab'.repeat(20);
const account = (overrides = {}) => ({
  storage: 'available',
  walletAddress: '0x' + '22'.repeat(20),
  xdai: '0.5',
  xdaiWei: '500000000000000000',
  chequebook: { address: BOOK, deposit: '0', target: '0.001', needsTopUp: true, managed: true },
  readAt: new Date(2026, 11, 20, 14, 5).getTime(),
  stale: false,
  ...overrides,
});

async function load({ snapshot, fresh }) {
  jest.resetModules();
  const elements = {};
  global.document = {
    getElementById: (id) =>
      (elements[id] ||= new FakeElement(id === 'sidebar-chequebook-deposit' ? ['hidden'] : [])),
    createElement: () => new FakeElement(),
  };
  let answerState;
  global.window = {
    publishSetup: {
      onState: jest.fn(),
      watch: jest.fn((surface, on, opts) =>
        opts?.fresh ? new Promise((resolve) => (answerState = resolve)) : Promise.resolve()
      ),
      getState: jest.fn().mockResolvedValue(null),
      arm: jest.fn(),
    },
    browsingCredit: { getState: jest.fn().mockResolvedValue({ depositAmount: false }) },
  };
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView: new FakeElement() },
    registerScreenHider: jest.fn(),
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false }));
  jest.doMock('./publish-setup.js', () => ({ openPublishSetup: jest.fn() }));
  const mod = await import('./chequebook-deposit.js');
  mod.initChequebookDeposit();
  // The push subscription delivered an old snapshot before the screen opened.
  const push = window.publishSetup.onState.mock.calls[0][0];
  push({ canBuy: true, account: snapshot });
  const opening = mod.openChequebookDeposit();
  return {
    elements,
    push,
    answer: async () => {
      answerState(fresh === undefined ? null : { canBuy: true, account: fresh });
      await opening;
    },
  };
}

test('the balance waits for the fresh read: an old snapshot is never shown as current', async () => {
  const { elements, answer } = await load({
    snapshot: account(),
    fresh: account({
      chequebook: {
        address: BOOK,
        deposit: '0.1',
        target: '0.001',
        needsTopUp: false,
        managed: true,
      },
    }),
  });
  // Before the fresh read answers: no balance, no top-up.
  expect(elements['chequebook-current-bzz'].textContent).toBe('--');
  expect(elements['chequebook-deposit-text'].textContent).toBe('Checking the deposit…');
  await answer();
  expect(elements['chequebook-current-bzz'].textContent).toBe('0.1 xBZZ');
  expect(elements['chequebook-deposit-btn'].classList.contains('hidden')).toBe(true);
});

test('a fresh read that never answered leaves the pushed balance as last known, until a good read arrives', async () => {
  const { elements, answer, push } = await load({ snapshot: account(), fresh: undefined });
  await answer();
  expect(elements['chequebook-deposit-text'].textContent).toMatch(
    /couldn't read the deposit just now/
  );
  expect(elements['chequebook-deposit-btn'].classList.contains('hidden')).toBe(true);
  // The watch's next poll reads the node: the screen shows it as current.
  push({
    canBuy: true,
    account: account({
      readAt: Date.now() + 1000,
      chequebook: {
        address: BOOK,
        deposit: '0.1',
        target: '0.001',
        needsTopUp: false,
        managed: true,
      },
    }),
  });
  expect(elements['chequebook-current-bzz'].textContent).toBe('0.1 xBZZ');
  expect(elements['chequebook-deposit-text'].textContent).not.toMatch(/couldn't read/);
});

test('a refresh that failed shows the balance as last known, with its time, and offers no top-up', async () => {
  const { elements, answer } = await load({ snapshot: account(), fresh: account({ stale: true }) });
  await answer();
  expect(elements['chequebook-current-bzz'].textContent).toBe('0 xBZZ');
  expect(elements['chequebook-deposit-text'].textContent).toMatch(
    /couldn't read the deposit just now, so the balance shown is from 14:05 and may be out of date/
  );
  expect(elements['chequebook-deposit-btn'].classList.contains('hidden')).toBe(true);
});

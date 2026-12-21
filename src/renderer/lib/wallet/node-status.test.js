/**
 * The Swarm card while a swap from the node wallet may still land (#1568):
 * Check Node Wallet opens the card to the wallet, which keeps its note, and
 * marks balances the node gave none for.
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
    this.dataset = {};
    this.textContent = '';
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.scrolled = 0;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  setAttribute() {}
  append() {}
  appendChild() {}
  scrollIntoView() {
    this.scrolled += 1;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function load(initialState) {
  jest.resetModules();
  const elements = {};
  // A collapsed card: its content hidden, the wallet group hidden until drawn.
  const startHidden = new Set(['swarm-card-content', 'swarm-wallet-group', 'swarm-swap-pending']);
  global.document = {
    getElementById: (id) =>
      (elements[id] ||= new FakeElement(startHidden.has(id) ? ['hidden'] : [])),
    querySelectorAll: () => [],
    createElement: () => new FakeElement(),
  };
  let push;
  global.window = {
    publishSetup: {
      onState: (fn) => {
        push = fn;
      },
      getState: jest.fn().mockResolvedValue(initialState),
      watch: jest.fn().mockResolvedValue(),
    },
    browsingCredit: { getState: jest.fn().mockResolvedValue(null), onState: jest.fn() },
  };
  jest.doMock('../state.js', () => ({ state: {} }));
  jest.doMock('./wallet-utils.js', () => ({ truncateAddress: (value) => value }));
  jest.doMock('./swarm-readiness.js', () => ({
    describePublishCta: () => ({ visible: false, label: '', hint: '', action: null }),
    formatSwarmMode: () => '',
  }));
  jest.doMock('./publish-setup.js', () => ({ openPublishSetup: jest.fn() }));
  jest.doMock('./stamp-manager.js', () => ({ openStampManager: jest.fn() }));
  jest.doMock('./funding-actions.js', () => ({ topUpXdai: jest.fn() }));
  jest.doMock('./chequebook-deposit.js', () => ({ openChequebookDeposit: jest.fn() }));
  jest.doMock('./publisher-identities.js', () => ({ openPublisherIdentities: jest.fn() }));
  const mod = await import('./node-status.js');
  mod.initNodeStatus();
  await flush();
  const visible = (id) => !elements[id].classList.contains('hidden');
  return { mod, elements, visible, push: (next) => push(next) };
}

afterEach(() => {
  for (const name of [
    '../state.js',
    './wallet-utils.js',
    './swarm-readiness.js',
    './publish-setup.js',
    './stamp-manager.js',
    './funding-actions.js',
    './chequebook-deposit.js',
    './publisher-identities.js',
  ]) {
    jest.dontMock(name);
  }
  delete global.document;
  delete global.window;
});

const WALLET = '0x' + '12'.repeat(20);
const held = (account) => ({
  canBuy: true,
  accountError: false,
  account,
  payments: { open: [{ id: 'swap|run:1|at:1', kind: 'swap', amountPlur: null, at: Date.now(), hash: null }], notes: [], landed: null },
});

test('Check Node Wallet opens a collapsed card to the wallet, which says the swap may still be on its way', async () => {
  const { mod, elements, visible } = await load(
    held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebook: null })
  );
  expect(visible('swarm-card-content')).toBe(false);
  mod.revealSwarmWallet();
  expect(elements['node-card-swarm'].classList.contains('expanded')).toBe(true);
  expect(visible('swarm-card-content')).toBe(true);
  expect(elements['swarm-wallet-group'].scrolled).toBe(1);
  expect(visible('swarm-wallet-group')).toBe(true);
  expect(visible('swarm-swap-pending')).toBe(true);
  expect(elements['swarm-swap-pending'].textContent).toMatch(
    /may still be on its way, so these balances may not show it yet\. Unchanged balances can still mean it is pending\./
  );
  expect(elements['swarm-balance-xdai'].textContent).toBe('0.9');
});

test('with no balances from the node, the wallet group and its note stay, the balances marked unavailable', async () => {
  const { visible, elements } = await load(
    held({ walletAddress: WALLET, xdai: null, bzz: null, stale: false, chequebook: null })
  );
  expect(visible('swarm-wallet-group')).toBe(true);
  expect(elements['swarm-balance-xdai'].textContent).toBe('unavailable');
  expect(elements['swarm-balance-xbzz'].textContent).toBe('unavailable');
  expect(visible('swarm-swap-pending')).toBe(true);
  expect(elements['swarm-swap-pending'].textContent).toMatch(/and the node gave none just now/);
});

test('with no swap open, no balances hide the group, and no note shows', async () => {
  const { visible, push } = await load({
    canBuy: true,
    accountError: false,
    payments: { open: [], notes: [], landed: null },
    account: { walletAddress: WALLET, xdai: null, bzz: null, chequebook: null },
  });
  expect(visible('swarm-wallet-group')).toBe(false);
  push(held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: true, chequebook: null }));
  expect(visible('swarm-swap-pending')).toBe(true);
});

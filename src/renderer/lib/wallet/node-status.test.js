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
    this.attributes = {};
    this.textContent = '';
    this.title = '';
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.scrolled = 0;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  click() {
    for (const fn of this.listeners.click || []) fn();
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  append() {}
  appendChild() {}
  scrollIntoView() {
    this.scrolled += 1;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// The Freedom wallet, with xDAI to send, and Freedom's own node key.
const OWN_KEY = '0x' + '34'.repeat(20);
let openSend;
let openReceive;

async function load(initialState, { fresh = initialState } = {}) {
  jest.resetModules();
  openSend = jest.fn();
  openReceive = jest.fn();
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
      getState: jest.fn().mockResolvedValueOnce(initialState).mockImplementation(async () => (typeof fresh === 'function' ? fresh() : fresh)),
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
  // The real top-up (funding-actions.js), with the screens it opens stubbed.
  jest.doMock('./send.js', () => ({ openSend }));
  jest.doMock('./receive.js', () => ({ openReceive }));
  // The wallet's balances are read (funding-actions.js checks before Receive).
  jest.doMock('./balance-display.js', () => ({ balancesKnown: () => true }));
  const walletState = { fullAddresses: { swarm: OWN_KEY }, currentBalances: { '100:native': { formatted: '0.5' } } };
  jest.doMock('./wallet-state.js', () => ({ walletState }));
  jest.doMock('./chequebook-deposit.js', () => ({ openChequebookDeposit: jest.fn() }));
  jest.doMock('./publisher-identities.js', () => ({ openPublisherIdentities: jest.fn() }));
  const mod = await import('./node-status.js');
  mod.initNodeStatus();
  await flush();
  const visible = (id) => !elements[id].classList.contains('hidden');
  return { mod, elements, visible, walletState, push: (next) => push(next) };
}

afterEach(() => {
  for (const name of [
    '../state.js',
    './wallet-utils.js',
    './swarm-readiness.js',
    './publish-setup.js',
    './stamp-manager.js',
    './send.js',
    './receive.js',
    './balance-display.js',
    './wallet-state.js',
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

// Round 26 on #1571: with no chequebook yet, Check Deposit stays one click
// away while it lists a payment of Freedom's (a first purchase's swap).
test('with no chequebook, the chequebook row still opens Check Deposit while a payment is listed, and hides with none', async () => {
  const { elements, visible, push } = await load(
    held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebookState: 'absent', chequebook: null })
  );
  expect(visible('swarm-chequebook-group')).toBe(true);
  expect(elements['swarm-chequebook-address'].textContent).toBe('None yet');
  // No address, no Copy (round 27).
  expect(visible('swarm-chequebook-copy')).toBe(false);
  // Unread, missing or malformed is unknown, never "None yet" (round 27).
  push(held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebookState: 'unknown', chequebook: null }));
  expect(elements['swarm-chequebook-address'].textContent).toBe('Unknown');
  push({ ...held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebookState: 'absent', chequebook: null }), account: null });
  expect(elements['swarm-chequebook-address'].textContent).toBe('Unknown');
  push(held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebookState: 'absent', chequebook: null }));
  elements['swarm-topup-chequebook'].click();
  const { openChequebookDeposit } = await import('./chequebook-deposit.js');
  expect(openChequebookDeposit).toHaveBeenCalledTimes(1);
  // A note alone keeps it too (round 28).
  push({ ...held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebookState: 'absent', chequebook: null }), payments: { open: [], notes: [{ id: 'deposit|n', kind: 'deposit', at: 1, hash: null }], settled: [], landed: null } });
  expect(visible('swarm-chequebook-group')).toBe(true);
  // A settled one keeps it too; nothing listed, no chequebook: hidden.
  push({ ...held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebook: null }), payments: { open: [], notes: [], settled: [{ id: 'swap|x', kind: 'swap', at: 1, hash: null, outcome: 'landed' }], landed: null } });
  expect(visible('swarm-chequebook-group')).toBe(true);
  push({ ...held({ walletAddress: WALLET, xdai: '0.9', bzz: '0', stale: false, chequebook: null }), payments: { open: [], notes: [], settled: [], landed: null } });
  expect(visible('swarm-chequebook-group')).toBe(false);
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

// Codex round 12, finding 1: the xDAI row tops up only the wallet of the node
// Freedom runs; another node's balances are there to read (#1571).
describe('the xDAI row', () => {
  const OTHER = '0x' + '56'.repeat(20);
  const stateOf = (registryMode, account = { walletAddress: OTHER, xdai: '0.9', bzz: '0', stale: false, chequebook: null }) => ({
    node: { status: 'running', registryMode },
    canBuy: registryMode === 'bundled',
    accountError: false,
    account,
    payments: { open: [], notes: [], landed: null },
  });

  test.each([['external'], ['reused']])('on a node Freedom does not run (%s), a funded node wallet reads but opens nothing', async (registryMode) => {
    const { elements, visible } = await load(stateOf(registryMode));
    const row = elements['swarm-topup-xdai'];
    expect(visible('swarm-wallet-group')).toBe(true);
    expect(elements['swarm-balance-xdai'].textContent).toBe('0.9');
    expect(row.classList.contains('node-balance-clickable')).toBe(false);
    expect(row.title).toBe('');
    expect(row.attributes['aria-disabled']).toBe('true');
    row.click();
    await flush();
    expect(openSend).not.toHaveBeenCalled();
    expect(openReceive).not.toHaveBeenCalled();
  });

  test('on a node Freedom does not run, a missing node address does not fall back to Freedom\'s own key', async () => {
    const { elements } = await load(stateOf('external', { walletAddress: null, xdai: '0.9', bzz: '0', stale: false, chequebook: null }));
    elements['swarm-topup-xdai'].click();
    await flush();
    expect(openSend).not.toHaveBeenCalled();
  });

  test("on the node Freedom runs, the row opens Send to its wallet when that is the vault's own key, which Send checks again before signing", async () => {
    const { elements } = await load({ ...stateOf('bundled'), ownWallet: OTHER });
    const row = elements['swarm-topup-xdai'];
    expect(row.classList.contains('node-balance-clickable')).toBe(true);
    expect(row.title).toBe('Click to top up');
    row.click();
    // (The chain id comes from wallet-utils.js, stubbed here.)
    expect(openSend).toHaveBeenCalledWith(expect.objectContaining({ recipient: OTHER, tokenKey: '100:native', tokenSymbol: 'xDAI', ownKey: true }));
  });

  // Codex round 19 on #1599, finding 3: a Send that didn't open says why
  // under the node wallet, rather than the click doing nothing.
  test("a top-up whose Send didn't open says why under the node wallet; the next click clears it", async () => {
    const { elements } = await load({ ...stateOf('bundled'), ownWallet: OTHER });
    const reason = "Couldn't check whether this Safe has a transaction waiting for signatures. Try again.";
    openSend.mockResolvedValueOnce({ opened: false, failed: true, reason }).mockResolvedValueOnce({ opened: true });
    elements['swarm-topup-xdai'].click();
    await flush();
    expect(elements['swarm-topup-error'].classList.contains('hidden')).toBe(false);
    expect(elements['swarm-topup-error'].textContent).toBe(reason);
    elements['swarm-topup-xdai'].click();
    await flush();
    expect(elements['swarm-topup-error'].classList.contains('hidden')).toBe(true);
  });

  test.each([
    ['a wallet that is not the vault\'s own (a temporary identity)', { ownWallet: OWN_KEY }],
    ['no vault key read (locked)', { ownWallet: null }],
    ['no wallet read from the node', { ownWallet: OTHER, account: { walletAddress: null, xdai: '0.9', bzz: '0', stale: false, chequebook: null } }],
    ['the node stopping', { ownWallet: OTHER, node: { status: 'stopping', registryMode: 'bundled' } }],
  ])("on the node Freedom runs, with %s, the row reads but opens nothing (Freedom is still setting up this node's wallet)", async (_label, extra) => {
    const { elements } = await load({ ...stateOf('bundled'), ...extra });
    const row = elements['swarm-topup-xdai'];
    expect(row.classList.contains('node-balance-clickable')).toBe(false);
    row.click();
    await flush();
    expect(openSend).not.toHaveBeenCalled();
    expect(openReceive).not.toHaveBeenCalled();
  });

  test('a change to a temporary identity turns the row off at once', async () => {
    const { elements, push } = await load({ ...stateOf('bundled'), ownWallet: OTHER });
    const row = elements['swarm-topup-xdai'];
    expect(row.classList.contains('node-balance-clickable')).toBe(true);
    push({ ...stateOf('bundled'), ownWallet: OTHER, account: { walletAddress: OWN_KEY, xdai: '0', bzz: '0', stale: false, chequebook: null } });
    expect(row.classList.contains('node-balance-clickable')).toBe(false);
  });

  test("round 16: the Node Wallet header's address and Copy go, and the balances say whose they are, while the node reports another wallet than the identity's", async () => {
    const { elements, visible, push } = await load({ ...stateOf('bundled'), ownWallet: OWN_KEY });
    // The node reports OTHER; the identity's key is OWN_KEY.
    expect(visible('sidebar-swarm-id')).toBe(false);
    expect(visible('swarm-wallet-copy')).toBe(false);
    expect(visible('swarm-wallet-other')).toBe(true);
    expect(elements['swarm-wallet-other'].textContent).toContain(OTHER);
    expect(elements['swarm-topup-xdai'].classList.contains('node-balance-clickable')).toBe(false);
    // The same wallet: the header's address and Copy, and the row's top-up.
    push({ ...stateOf('bundled'), ownWallet: OTHER });
    expect(visible('sidebar-swarm-id')).toBe(true);
    expect(visible('swarm-wallet-copy')).toBe(true);
    expect(visible('swarm-wallet-other')).toBe(false);
    expect(elements['swarm-topup-xdai'].classList.contains('node-balance-clickable')).toBe(true);
  });

  test.each([
    ['locked', { ownWallet: null, ownWalletReason: 'locked' }, 'Unlock your wallet to check it.'],
    ['unavailable', { ownWallet: null, ownWalletReason: 'unavailable' }, "Freedom couldn't read your wallet's address."],
    ['setting up', { ownWallet: OWN_KEY, ownWalletReason: null }, "Freedom is still setting up this node's wallet."],
    ['an outside node', { ownWallet: null, ownWalletReason: 'setting-up', node: { status: 'running', registryMode: 'external' } }, "Freedom doesn't run this node."],
  ])('round 17, B9: another wallet\'s balances give the actual reason (%s)', async (_label, extra, reason) => {
    const { elements } = await load({ ...stateOf('bundled'), ...extra });
    expect(elements['swarm-wallet-other'].textContent).toContain(OTHER);
    expect(elements['swarm-wallet-other'].textContent).toContain(reason);
    if (!reason.includes('setting up')) expect(elements['swarm-wallet-other'].textContent).not.toContain('setting up');
  });

  test("round 18, B9: with the identity's address unknown, the balances say whose they are without calling them another's; with no address at all, the header and Copy stay hidden", async () => {
    const { elements, visible, walletState, push } = await load({ ...stateOf('bundled'), ownWallet: null, ownWalletReason: 'locked' });
    expect(elements['swarm-wallet-other'].textContent).toContain("whether it's your identity's isn't known yet");
    expect(elements['swarm-wallet-other'].textContent).not.toContain("not your identity's");
    // Known and different: said so.
    push({ ...stateOf('bundled'), ownWallet: OWN_KEY, ownWalletReason: null });
    expect(elements['swarm-wallet-other'].textContent).toContain("not your identity's");
    // No address read anywhere: nothing to show or copy.
    walletState.fullAddresses.swarm = '';
    push({ ...stateOf('bundled', { walletAddress: null, xdai: '0.9', bzz: '0', stale: false, chequebook: null }), ownWallet: null, ownWalletReason: 'setting-up' });
    expect(visible('sidebar-swarm-id')).toBe(false);
    expect(visible('swarm-wallet-copy')).toBe(false);
  });

  test('round 19: the header and Copy show only while main reads the identity\'s address now, not on a value cached from before', async () => {
    const { visible, walletState, push } = await load({ ...stateOf('bundled', { walletAddress: OTHER, xdai: '0.9', bzz: '0', stale: false, chequebook: null }), ownWallet: OTHER, ownWalletReason: null });
    expect(visible('sidebar-swarm-id')).toBe(true);
    expect(walletState.fullAddresses.swarm).toBe(OTHER);
    // Both addresses go (a lock, a read that failed), the balances still drawn.
    push({ ...stateOf('bundled', { walletAddress: null, xdai: '0.9', bzz: '0', stale: false, chequebook: null }), ownWallet: null, ownWalletReason: 'locked' });
    expect(walletState.fullAddresses.swarm).toBe(OTHER);
    expect(visible('sidebar-swarm-id')).toBe(false);
    expect(visible('swarm-wallet-copy')).toBe(false);
  });

  test('round 17, B9: after an unlock, the header shows and Copy copies the same verified address', async () => {
    const { elements, visible, walletState, push } = await load({ ...stateOf('bundled'), ownWallet: null, ownWalletReason: 'locked' });
    // Before: the identity load knew no Bee address (a legacy profile).
    walletState.fullAddresses.swarm = '';
    expect(visible('swarm-wallet-copy')).toBe(false);
    // The unlock: main reads the profile's key, which is the node's.
    push({ ...stateOf('bundled'), ownWallet: OTHER, ownWalletReason: null });
    expect(visible('sidebar-swarm-id')).toBe(true);
    expect(visible('swarm-wallet-copy')).toBe(true);
    expect(elements['sidebar-swarm-id'].title).toBe(OTHER);
    // Copy (wallet-ui's handler for data-copy="swarm") copies this.
    expect(walletState.fullAddresses.swarm).toBe(OTHER);
  });
});

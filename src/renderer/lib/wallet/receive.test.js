/**
 * The Receive screen's QR and address (Codex round 18 on #1571): a code
 * drawn for one visit, or one account, goes on no other, the image starts
 * empty on each visit, and Copy copies the address on screen. Receive
 * takes the sidebar through the one handoff (wallet-state.js takeSidebar).
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const A = '0x' + 'a'.repeat(40);
const B = '0x' + 'b'.repeat(40);

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function loadReceive() {
  jest.resetModules();
  const ids = ['sidebar-receive', 'receive-back', 'receive-qr-image', 'receive-address', 'receive-copy-btn', 'wallet-receive-btn'];
  const elements = Object.fromEntries(
    ids.map((id) => [id, createElement('div', id === 'sidebar-receive' ? { classes: ['hidden'] } : {})])
  );
  global.document = createDocument({ elementsById: elements });
  global.document.documentElement = { getAttribute: () => 'dark' };
  global.getComputedStyle = () => ({ getPropertyValue: () => '#3c3c3c' });
  // Each draw waits for its test to answer it.
  const draws = [];
  const windowListeners = {};
  global.window = {
    wallet: {
      generateQR: jest.fn(
        (text) =>
          new Promise((resolve) => draws.push({ text, answer: () => resolve({ success: true, dataUrl: `data:qr,${text}` }) }))
      ),
    },
    electronAPI: { copyText: jest.fn().mockResolvedValue() },
    addEventListener: jest.fn((type, fn) => (windowListeners[type] = fn)),
  };
  const state = await import('./wallet-state.js');
  state.walletState.identityView = createElement('div');
  state.walletState.fullAddresses.wallet = A;
  const mod = await import('./receive.js');
  mod.initReceive();
  return { mod, state, elements, draws, windowListeners };
}

afterEach(() => {
  delete global.document;
  delete global.window;
  delete global.getComputedStyle;
});

test("a code still being drawn for account A when Receive is reopened on B goes on neither: B's own is the one shown", async () => {
  const { mod, state, elements, draws } = await loadReceive();
  const openingA = mod.openReceive();
  mod.closeReceive();
  state.walletState.fullAddresses.wallet = B;
  const openingB = mod.openReceive();
  expect(draws.map((draw) => draw.text)).toEqual([A, B]);
  draws[1].answer();
  await openingB;
  draws[0].answer();
  await openingA;
  expect(elements['receive-qr-image'].src).toBe(`data:qr,${B}`);
  expect(elements['receive-qr-image'].alt).toBe(`QR Code for ${B}`);
  expect(elements['receive-address'].textContent).toBe(B);
});

test('a code drawn for an address the account has left since is not shown', async () => {
  const { mod, state, elements, draws } = await loadReceive();
  const opening = mod.openReceive();
  state.walletState.fullAddresses.wallet = B;
  draws[0].answer();
  await opening;
  expect(elements['receive-qr-image'].src).toBeFalsy();
});

test("an earlier visit's code is gone the moment Receive opens again, before the new one is drawn", async () => {
  const { mod, elements, draws } = await loadReceive();
  const first = mod.openReceive();
  draws[0].answer();
  await first;
  expect(elements['receive-qr-image'].src).toBe(`data:qr,${A}`);
  mod.closeReceive();
  void mod.openReceive();
  await flush();
  expect(elements['receive-qr-image'].src).toBeFalsy();
  expect(elements['receive-qr-image'].alt).toBe('');
});

test('Copy copies the address on screen, not one the account switched to since', async () => {
  const { mod, state, elements, draws } = await loadReceive();
  const opening = mod.openReceive();
  draws[0].answer();
  await opening;
  state.walletState.fullAddresses.wallet = B;
  elements['receive-copy-btn'].dispatch('click');
  await flush();
  expect(window.electronAPI.copyText).toHaveBeenCalledWith(A);
});

test('Receive takes the sidebar through the one handoff: the home goes and the sidebar turn moves on', async () => {
  const { mod, state, elements } = await loadReceive();
  const turn = state.currentSidebarTurn();
  void mod.openReceive();
  expect(state.currentSidebarTurn()).toBe(turn + 1);
  expect(state.walletState.identityView.classList.contains('hidden')).toBe(true);
  expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(false);
});

// Codex round 19 on #1599, finding 7: Copy's confirmation belongs to its
// visit and press, a failed copy confirms nothing, and a change of account
// closes the screen.
describe('Copy, and a change of account', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }));
  afterEach(() => jest.useRealTimers());

  const label = (elements) => elements['receive-copy-btn'].children[0]?.textContent;
  async function withLabel() {
    const ctx = await loadReceive();
    const span = createElement('span', { textContent: 'Copy Address' });
    ctx.elements['receive-copy-btn'].appendChild(span);
    ctx.elements['receive-copy-btn'].querySelector = () => span;
    return ctx;
  }

  test("a copy that answers after Receive was left and reopened confirms nothing on the new visit", async () => {
    const { mod, elements } = await withLabel();
    let answer;
    window.electronAPI.copyText = jest.fn(() => new Promise((resolve) => (answer = resolve)));
    void mod.openReceive();
    elements['receive-copy-btn'].dispatch('click');
    mod.closeReceive();
    void mod.openReceive();
    answer({ success: true });
    await flush();
    expect(label(elements)).toBe('Copy Address');
    expect(elements['receive-copy-btn'].classList.contains('copied')).toBe(false);
  });

  test("main's own failure answer confirms nothing", async () => {
    const { mod, elements } = await withLabel();
    window.electronAPI.copyText = jest.fn().mockResolvedValue({ success: false, error: 'No text provided' });
    void mod.openReceive();
    elements['receive-copy-btn'].dispatch('click');
    await flush();
    expect(label(elements)).toBe('Copy Address');
  });

  test("an earlier press's timer doesn't clear a later confirmation", async () => {
    const { mod, elements } = await withLabel();
    window.electronAPI.copyText = jest.fn().mockResolvedValue({ success: true });
    void mod.openReceive();
    elements['receive-copy-btn'].dispatch('click');
    await flush();
    await jest.advanceTimersByTimeAsync(1500);
    elements['receive-copy-btn'].dispatch('click');
    await flush();
    await jest.advanceTimersByTimeAsync(600);
    expect(label(elements)).toBe('Copied!');
    await jest.advanceTimersByTimeAsync(1500);
    expect(label(elements)).toBe('Copy Address');
  });

  // Codex's second review of #1599: a new press clears the confirmation of
  // the one before, so its failure leaves no "Copied!" standing.
  test('a press that fails after one that succeeded leaves no "Copied!"', async () => {
    const { mod, elements } = await withLabel();
    window.electronAPI.copyText = jest.fn().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'Clipboard busy' });
    void mod.openReceive();
    elements['receive-copy-btn'].dispatch('click');
    await flush();
    expect(label(elements)).toBe('Copied!');
    elements['receive-copy-btn'].dispatch('click');
    await flush();
    expect(label(elements)).toBe('Copy Address');
    expect(elements['receive-copy-btn'].classList.contains('copied')).toBe(false);
    await jest.advanceTimersByTimeAsync(5000);
    expect(label(elements)).toBe('Copy Address');
  });

  test('another account active while Receive is up closes it: no address of the account before stays on offer', async () => {
    const { mod, state, elements } = await withLabel();
    void mod.openReceive();
    expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(false);
    state.walletState.fullAddresses.wallet = B;
    state.noteAccountChange();
    expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(true);
    expect(state.walletState.identityView.classList.contains('hidden')).toBe(false);
  });
});

// Codex's fifth review of #1599, §5: a removed account, main's account not
// read back yet: Receive offers no address or QR of it, and reads again.
test("the account shown removed, main's not read back yet: no address, no QR, and the account is read again", async () => {
  const { mod, state, elements, draws } = await loadReceive();
  state.walletState.derivedWallets = [{ index: 0, address: '0x' + '0a'.repeat(20) }];
  state.walletState.activeWalletIndex = 4; // the deleted account, still shown
  global.CustomEvent = class { constructor(type) { this.type = type; } };
  window.dispatchEvent = jest.fn();
  try {
    await mod.openReceive();
    expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(false);
    expect(elements['receive-address'].textContent).toMatch(/This account was removed/);
    expect(draws).toHaveLength(0);
    expect(window.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'wallet:records-changed' }));
    elements['receive-copy-btn'].dispatch('click');
    expect(window.electronAPI.copyText).not.toHaveBeenCalled();
  } finally {
    delete global.CustomEvent;
  }
});

// Codex's sixth review of #1599, §5: the account shown removed while Receive
// is up: its address and QR go at once, before main's account is read back.
test('the account shown removed while Receive is up: the screen and its code go at once', async () => {
  const { mod, state, elements, draws, windowListeners } = await loadReceive();
  const opening = mod.openReceive();
  draws[0].answer();
  await opening;
  expect(elements['receive-qr-image'].src).toBe(`data:qr,${A}`);
  windowListeners['wallet:active-record-removed']();
  expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(true);
  // Its code goes with it, and Copy copies nothing of it.
  expect(elements['receive-qr-image'].src).toBeFalsy();
  elements['receive-copy-btn'].dispatch('click');
  expect(window.electronAPI.copyText).not.toHaveBeenCalled();
  expect(state.walletState.identityView.classList.contains('hidden')).toBe(false);
});

// Codex's eighth review of #1599, §7: nothing of the account is left on the
// hidden screen, whether it closed or another screen hid it.
test.each([
  ['closed', (mod) => mod.closeReceive()],
  ['hidden by another screen', (_mod, state) => state.hideAllSubscreens()],
])('Receive %s: its address text and code go with it', async (_label, leave) => {
  const { mod, elements, draws, state } = await loadReceive();
  const opening = mod.openReceive();
  draws[0].answer();
  await opening;
  expect(elements['receive-address'].textContent).toBe(A);
  expect(elements['receive-qr-image'].src).toBe(`data:qr,${A}`);
  leave(mod, state);
  expect(elements['sidebar-receive'].classList.contains('hidden')).toBe(true);
  expect(elements['receive-address'].textContent).toBe('');
  expect(elements['receive-qr-image'].src).toBeFalsy();
});

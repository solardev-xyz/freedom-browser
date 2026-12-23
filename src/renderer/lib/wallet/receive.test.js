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
  global.window = {
    wallet: {
      generateQR: jest.fn(
        (text) =>
          new Promise((resolve) => draws.push({ text, answer: () => resolve({ success: true, dataUrl: `data:qr,${text}` }) }))
      ),
    },
    electronAPI: { copyText: jest.fn().mockResolvedValue() },
  };
  const state = await import('./wallet-state.js');
  state.walletState.identityView = createElement('div');
  state.walletState.fullAddresses.wallet = A;
  const mod = await import('./receive.js');
  mod.initReceive();
  return { mod, state, elements, draws };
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

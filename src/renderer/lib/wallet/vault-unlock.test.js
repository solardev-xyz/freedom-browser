/**
 * The sidebar's vault unlock: a second request supersedes the first, and
 * only the first (Codex's third review of #1599).
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  for (const spec of ['./wallet-state.js', './signature-flight.js', '../sidebar.js']) jest.dontMock(spec);
});

async function load() {
  jest.resetModules();
  const elements = Object.fromEntries(
    [
      'sidebar-vault-unlock',
      'vault-unlock-site',
      'vault-unlock-back',
      'vault-unlock-cancel',
      'vault-unlock-touchid-btn',
      'vault-unlock-password-link',
      'vault-unlock-password-section',
      'vault-unlock-password-input',
      'vault-unlock-password-submit',
      'vault-unlock-error',
    ].map((id) => [id, createElement(id.endsWith('input') ? 'input' : 'div', id === 'sidebar-vault-unlock' ? { classes: ['hidden'] } : {})])
  );
  global.document = createDocument({ elementsById: elements });
  global.window = {
    quickUnlock: { canUseTouchId: jest.fn(async () => false), isEnabled: jest.fn(async () => false) },
    identity: { getVaultMeta: jest.fn(async () => ({ userKnowsPassword: true })) },
  };
  const hiders = [];
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView: createElement('div') },
    registerScreenHider: (fn) => hiders.push(fn),
    hideAllSubscreens: jest.fn(() => hiders.forEach((fn) => fn())),
    takeSidebar: jest.fn(() => true),
  }));
  jest.doMock('./signature-flight.js', () => ({ isSignatureInFlight: () => false, signatureInFlightError: () => new Error('in flight') }));
  jest.doMock('../sidebar.js', () => ({ open: jest.fn() }));
  const mod = await import('./vault-unlock.js');
  mod.initVaultUnlock();
  return { mod, elements };
}

test('a second unlock while the first is on screen: the first is superseded, the second stays up and pending', async () => {
  const { mod, elements } = await load();
  const first = mod.showVaultUnlock('https://a.example');
  expect(elements['sidebar-vault-unlock'].classList.contains('hidden')).toBe(false);
  const second = mod.showVaultUnlock('https://b.example');
  let outcome = 'pending';
  second.then(() => (outcome = 'resolved'), (err) => (outcome = err.message));
  await expect(first).rejects.toMatchObject({ message: 'Superseded by new unlock request' });
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(outcome).toBe('pending');
  expect(elements['sidebar-vault-unlock'].classList.contains('hidden')).toBe(false);
  expect(elements['vault-unlock-site'].textContent).toBe('https://b.example');
});

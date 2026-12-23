/**
 * Publisher Identities: a site's detail shows that site's identities only,
 * whatever answers late (Codex's second review of #1599).
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const A = 'https://a.example';
const B = 'https://b.example';

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  for (const spec of ['./wallet-state.js', './signature-flight.js', './vault-unlock.js', './publisher-identity-create.js', './publisher-identity-selector.js']) {
    jest.dontMock(spec);
  }
});

async function load() {
  jest.resetModules();
  const elements = Object.fromEntries(
    [
      'sidebar-publisher-identities',
      'publisher-identities-back',
      'publisher-identity-filter',
      'publisher-identity-list',
      'publisher-identity-empty',
      'publisher-identity-list-view',
      'publisher-identity-detail',
      'publisher-identity-detail-origin',
      'publisher-identity-selector',
      'publisher-identity-detail-note',
    ].map((id) => [id, createElement(id === 'publisher-identity-filter' ? 'input' : 'div')])
  );
  global.document = createDocument({ elementsById: elements });
  const reads = {};
  global.window = {
    identity: { getStatus: jest.fn(async () => ({ isUnlocked: true })) },
    swarmFeedStore: {
      getAllOrigins: jest.fn(async () => [
        { origin: A, identityMode: 'app-scoped', feedCount: 0 },
        { origin: B, identityMode: 'app-scoped', feedCount: 0 },
      ]),
      getOriginIdentities: jest.fn((origin) => new Promise((resolve) => (reads[origin] = resolve))),
    },
  };
  let turn = 0;
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView: createElement('div') },
    registerScreenHider: jest.fn(),
    takeSidebar: jest.fn(() => ++turn > 0),
    currentSidebarTurn: jest.fn(() => turn),
    startNavigation: jest.fn(() => ++turn),
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false, isSignatureInFlight: () => false }));
  jest.doMock('./vault-unlock.js', () => ({ showVaultUnlock: jest.fn() }));
  jest.doMock('./publisher-identity-create.js', () => ({ showPublisherIdentityCreate: jest.fn() }));
  const renderPublisherIdentitySelector = jest.fn();
  jest.doMock('./publisher-identity-selector.js', () => ({
    BEE_WALLET_IDENTITY_ID: 'bee',
    getActivePublisherIdentity: jest.fn(),
    identityLabel: jest.fn(() => 'Identity'),
    renderPublisherIdentitySelector,
  }));
  const mod = await import('./publisher-identities.js');
  mod.initPublisherIdentities();
  await mod.openPublisherIdentities();
  const row = (origin) => elements['publisher-identity-list'].children.find((item) => item.title === origin);
  return { mod, elements, reads, row, renderPublisherIdentitySelector };
}

test("A's identities answering after the user went back and opened B's detail are never shown under B", async () => {
  const { elements, reads, row, renderPublisherIdentitySelector } = await load();
  row(A).dispatch('click');
  await flush();
  expect(reads[A]).toEqual(expect.any(Function));
  elements['publisher-identities-back'].dispatch('click');
  row(B).dispatch('click');
  await flush();
  reads[B]({ activeIdentityId: 'b1', origin: B });
  await flush();
  expect(renderPublisherIdentitySelector).toHaveBeenLastCalledWith(
    elements['publisher-identity-selector'],
    { activeIdentityId: 'b1', origin: B },
    expect.any(Object)
  );
  reads[A]({ activeIdentityId: 'a1', origin: A });
  await flush();
  expect(renderPublisherIdentitySelector).toHaveBeenCalledTimes(1);
  expect(elements['publisher-identity-detail-origin'].textContent).toBe(B);
});

test("Back pressed while a site's detail reads its vault state: no detail, no unlock, the list stays closed", async () => {
  const { elements, row } = await load();
  let status;
  window.identity.getStatus = jest.fn(() => new Promise((resolve) => (status = resolve)));
  const { showVaultUnlock } = await import('./vault-unlock.js');
  row(A).dispatch('click');
  await flush();
  elements['publisher-identities-back'].dispatch('click');
  expect(elements['sidebar-publisher-identities'].classList.contains('hidden')).toBe(true);
  status({ isUnlocked: false });
  await flush();
  expect(showVaultUnlock).not.toHaveBeenCalled();
  expect(elements['sidebar-publisher-identities'].classList.contains('hidden')).toBe(true);
  expect(window.swarmFeedStore.getOriginIdentities).not.toHaveBeenCalled();
});

/**
 * The Publisher Identities screen (publisher-identities.js): each site's
 * detail is its own opening, and a change begun for one site that answers
 * after the user moved to another shows nothing there. Main takes the
 * site's feed auto-approve off, confirmed, before any switch of its signer
 * (feed-store.js `switchingSigner`): the note says what main answered.
 */

// `var` (not let) avoids the TDZ under jest.mock hoisting.
var mockSelector = { renders: [] };
// The sidebar's turns, as wallet-state keeps them (#1599): one more each
// time a screen takes the sidebar or a navigation starts.
var mockTurn = { value: 0 };
jest.mock('./wallet-state.js', () => ({
  walletState: { identityView: null },
  registerScreenHider: jest.fn(),
  takeSidebar: jest.fn(() => {
    mockTurn.value += 1;
    return true;
  }),
  currentSidebarTurn: jest.fn(() => mockTurn.value),
  startNavigation: jest.fn(() => ++mockTurn.value),
  showHomeIfUnowned: jest.fn(),
  holdSidebar: jest.fn(() => () => {}),
}));
jest.mock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false, isSignatureInFlight: () => false }));
jest.mock('./wallet-utils.js', () => ({ escapeHtml: (value) => String(value) }));
jest.mock('./vault-unlock.js', () => ({ showVaultUnlock: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./publisher-identity-create.js', () => ({ showPublisherIdentityCreate: jest.fn() }));
jest.mock('./publisher-identity-selector.js', () => ({
  ...jest.requireActual('./publisher-identity-selector.js'),
  renderPublisherIdentitySelector: (_container, state, handlers) => mockSelector.renders.push({ state, handlers }),
}));

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const A = 'a.eth';
const B = 'b.eth';
const IDS = [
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
];
const identitiesOf = (site) => [
  { id: `${site}:1`, label: `${site} one`, mode: 'app-scoped', stored: true },
  { id: `${site}:2`, label: `${site} two`, mode: 'app-scoped', stored: true },
];
const tick = () => new Promise((resolve) => setImmediate(resolve));

let originalWindow;
let originalDocument;

beforeEach(() => {
  originalWindow = global.window;
  originalDocument = global.document;
  mockSelector.renders = [];
});

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  jest.resetModules();
});

async function load() {
  const elementsById = Object.fromEntries(IDS.map((id) => [id, createElement('div')]));
  global.document = createDocument({ elementsById });
  global.window = {
    identity: { getStatus: jest.fn().mockResolvedValue({ isUnlocked: true }) },
    swarmFeedStore: {
      getAllOrigins: jest.fn().mockResolvedValue([
        { origin: A, identityMode: 'app-scoped', feedCount: 0, identityCount: 2 },
        { origin: B, identityMode: 'app-scoped', feedCount: 0, identityCount: 2 },
      ]),
      getOriginIdentities: jest.fn(async (origin) => ({ activeIdentityId: `${origin}:1`, identities: identitiesOf(origin) })),
      activateFeedIdentity: jest.fn(),
      createAppScopedIdentity: jest.fn(),
    },
  };
  const mod = await import('./publisher-identities.js');
  mod.initPublisherIdentities();
  await mod.openPublisherIdentities();
  const item = (site) =>
    elementsById['publisher-identity-list'].children.find((child) => child.title === site);
  return { mod, elementsById, item };
}

describe('publisher identities: a change begun for one site never shows on another', () => {
  test("A's activation answering after the user went Back and opened B: B's selector and note stay B's", async () => {
    const { elementsById, item } = await load();
    item(A).dispatch('click');
    await tick();
    const onA = mockSelector.renders.at(-1).handlers;
    let answerA;
    global.window.swarmFeedStore.activateFeedIdentity.mockReturnValue(new Promise((resolve) => (answerA = resolve)));
    const activating = onA.onSelect({ id: `${A}:2` });
    await tick();
    // Back to the list, then B.
    elementsById['publisher-identities-back'].dispatch('click');
    item(B).dispatch('click');
    await tick();
    answerA({ activeIdentityId: `${A}:2`, identities: identitiesOf(A), feedAutoApprove: 'off' });
    await activating;
    await tick();
    expect({
      site: elementsById['publisher-identity-detail-origin'].textContent,
      selector: mockSelector.renders.at(-1).state.activeIdentityId,
      note: elementsById['publisher-identity-detail-note'].textContent,
    }).toEqual({ site: B, selector: `${B}:1`, note: '' });
  });

  // A's selector, held after the user went Back and opened B: a pick in it
  // is no pick, so nothing is sent for A.
  test("a pick in A's selector after the user went Back and opened B: nothing sent", async () => {
    const { elementsById, item } = await load();
    item(A).dispatch('click');
    await tick();
    const onA = mockSelector.renders.at(-1).handlers;
    elementsById['publisher-identities-back'].dispatch('click');
    item(B).dispatch('click');
    await tick();
    await onA.onSelect({ id: `${A}:2` });
    expect(global.window.swarmFeedStore.activateFeedIdentity).not.toHaveBeenCalled();
  });

  test("a switch main refused says why, and shows the identities as main has them", async () => {
    const { elementsById, item } = await load();
    item(A).dispatch('click');
    await tick();
    global.window.swarmFeedStore.activateFeedIdentity.mockRejectedValue(
      new Error(
        "Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable)"
      )
    );
    await mockSelector.renders.at(-1).handlers.onSelect({ id: `${A}:2` });
    expect({
      note: elementsById['publisher-identity-detail-note'].textContent,
      selector: mockSelector.renders.at(-1).state.activeIdentityId,
    }).toEqual({
      note: `The identity was not changed: feed auto-approve couldn't be confirmed off first (the store is unreadable) ${A} one is active.`,
      selector: `${A}:1`,
    });
  });

  test('a refusal whose re-read fails still says why, the identities as they were', async () => {
    const { elementsById, item } = await load();
    item(A).dispatch('click');
    await tick();
    global.window.swarmFeedStore.activateFeedIdentity.mockRejectedValue(
      new Error("Error invoking remote method 'swarm:activate-feed-identity': Error: The identity was not changed: the vault is locked")
    );
    global.window.swarmFeedStore.getOriginIdentities.mockRejectedValue(new Error('Vault must be unlocked to derive publisher keys'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await mockSelector.renders.at(-1).handlers.onSelect({ id: `${A}:2` });
    expect({
      note: elementsById['publisher-identity-detail-note'].textContent,
      selector: mockSelector.renders.at(-1).state.activeIdentityId,
    }).toEqual({ note: 'The identity was not changed: the vault is locked', selector: `${A}:1` });
  });

  test('a site with no identity: the screen asks main for one only if it still has none', async () => {
    const { item } = await load();
    global.window.swarmFeedStore.getOriginIdentities.mockResolvedValueOnce({ activeIdentityId: null, identities: [] });
    global.window.swarmFeedStore.createAppScopedIdentity.mockResolvedValue({ activeIdentityId: `${A}:1`, identities: identitiesOf(A) });
    item(A).dispatch('click');
    await tick();
    expect(global.window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledWith(A, { ifNoIdentity: true });
  });

  test("a site with no identity, left before its lookup answered: none is made for it", async () => {
    const { elementsById, item } = await load();
    let answerLookup;
    global.window.swarmFeedStore.getOriginIdentities.mockImplementationOnce(
      () => new Promise((resolve) => (answerLookup = resolve))
    );
    item(A).dispatch('click');
    await tick();
    elementsById['publisher-identities-back'].dispatch('click');
    answerLookup({ activeIdentityId: null, identities: [] });
    await tick();
    expect(global.window.swarmFeedStore.createAppScopedIdentity).not.toHaveBeenCalled();
  });
});

// #1599 on top of #1629: of two reads of the sites' list after changes,
// only the latest writes it, so Back never shows an older list.
test("an activation's list read answering after a creation's: Back shows the creation's list", async () => {
  const { elementsById, item } = await load();
  item(A).dispatch('click');
  await tick();
  const handlers = () => mockSelector.renders.at(-1).handlers;
  const lists = [];
  global.window.swarmFeedStore.getAllOrigins = jest.fn(() => new Promise((resolve) => lists.push(resolve)));
  global.window.swarmFeedStore.activateFeedIdentity.mockResolvedValue({ activeIdentityId: `${A}:2`, identities: identitiesOf(A), feedAutoApprove: 'off' });
  const { showPublisherIdentityCreate } = await import('./publisher-identity-create.js');
  showPublisherIdentityCreate.mockResolvedValue({ activeIdentityId: `${A}:2`, identities: identitiesOf(A) });
  const activating = handlers().onSelect({ id: `${A}:2` });
  await tick();
  const creating = handlers().onCreateAppScoped();
  await tick();
  expect(lists).toHaveLength(2);
  lists[1]([{ origin: A, identityMode: 'app-scoped', feedCount: 0, identityCount: 3 }]);
  await creating;
  lists[0]([{ origin: A, identityMode: 'app-scoped', feedCount: 0, identityCount: 2 }]);
  await activating;
  await tick();
  elementsById['publisher-identities-back'].dispatch('click');
  await tick();
  expect(item(A).innerHTML).toContain('3 identities');
});

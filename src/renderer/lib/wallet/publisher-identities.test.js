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

// The sidebar holds taken (wallet-state's holdSidebar), as the mock records them.
const holds = [];
const held = () => holds.filter((hold) => !hold.released).length;

async function load({ createModule = () => ({ showPublisherIdentityCreate: jest.fn() }) } = {}) {
  jest.resetModules();
  holds.length = 0;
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
    holdSidebar: jest.fn(() => {
      const hold = { released: false };
      holds.push(hold);
      return () => { hold.released = true; };
    }),
  }));
  jest.doMock('./signature-flight.js', () => ({ refuseSubscreenWhileInFlight: () => false, isSignatureInFlight: () => false }));
  jest.doMock('./vault-unlock.js', () => ({ showVaultUnlock: jest.fn() }));
  jest.doMock('./publisher-identity-create.js', createModule);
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

// Codex's sixth review of #1599, §7: the Publisher screen says the site's
// feed rule as the creation, or an activation, read it back: off only when
// a read showed it off; still on, or unknown, pointing to where it is
// turned off.
describe("the Publisher screen's feed rule note", () => {
  async function onDetail(createWith) {
    const ctx = await load({
      createModule: () => ({
        ...jest.requireActual('./publisher-identity-create.js'),
        showPublisherIdentityCreate: jest.fn(async (origin) => createWith(origin)),
      }),
    });
    ctx.row(A).dispatch('click');
    await flush();
    ctx.reads[A]({ activeIdentityId: 'a1', origin: A });
    await flush();
    return { ...ctx, options: () => ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[2] };
  }

  test.each([
    ['off', /was created and selected\. Feed auto-approve was turned off\./],
    ['on', /Feed auto-approve could not be turned off: turn it off in this site's Swarm permissions\./],
    ['unknown', /Feed auto-approve couldn't be checked, so it may still be on: turn it off in this site's Swarm permissions\./],
  ])('a creation reading the rule back %s says so', async (rule, note) => {
    const ctx = await onDetail((origin) => ({ origin, activeIdentityId: 'a2', feedAutoApprove: rule }));
    await ctx.options().onCreateAppScoped();
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(note);
  });

  // Codex's seventh review of #1599, §3 follow-up: two activations on one
  // visit, the older finishing last: the newer note stays.
  // Codex's ninth review of #1599: a cancelled creation moves no number,
  // and its read of the identities writes nothing over a newer selection.
  test("a creation cancelled, its identities read answering after a newer selection: the newer one stays", async () => {
    const ctx = await onDetail(() => null);
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => true),
      readPermission: jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } })),
    };
    const { identityLabel, getActivePublisherIdentity } = await import('./publisher-identity-selector.js');
    getActivePublisherIdentity.mockImplementation((state) => ({ id: state?.activeIdentityId }));
    identityLabel.mockImplementation((identity) => identity?.id ?? 'Identity');
    window.swarmFeedStore.activateFeedIdentity = jest.fn(async (origin, id) => ({ origin, activeIdentityId: id }));
    let snapshot;
    window.swarmFeedStore.getOriginIdentities = jest.fn(() => new Promise((resolve) => (snapshot = resolve)));
    const creating = ctx.options().onCreateAppScoped();
    await flush();
    await ctx.options().onSelect({ id: 'z' });
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: 'z' });
    snapshot({ activeIdentityId: 'a1', origin: A });
    await creating;
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: 'z' });
  });

  // Codex's tenth review of #1599: Cancel reads nothing new of the feed rule,
  // so Y's warning stays while Y is still the active identity.
  test.each([
    ['Y still active', 'y', /^y is now active\. Feed auto-approve couldn't be checked, so it may still be on/],
    ['another identity active since', 'q', /^$/],
  ])("Y selected, its feed rule unknown, then a creation cancelled (%s): the warning stays only with Y", async (_label, activeAfter, note) => {
    const ctx = await onDetail(() => null);
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => false),
      readPermission: jest.fn(async () => ({ read: false })),
    };
    const { identityLabel, getActivePublisherIdentity } = await import('./publisher-identity-selector.js');
    getActivePublisherIdentity.mockImplementation((state) => ({ id: state?.activeIdentityId }));
    identityLabel.mockImplementation((identity) => identity?.id ?? 'Identity');
    window.swarmFeedStore.activateFeedIdentity = jest.fn(async (origin, id) => ({ origin, activeIdentityId: id }));
    await ctx.options().onSelect({ id: 'y' });
    await flush();
    const noteEl = ctx.elements['publisher-identity-detail-note'];
    expect(noteEl.textContent).toMatch(/^y is now active\. Feed auto-approve couldn't be checked/);
    window.swarmFeedStore.getOriginIdentities = jest.fn(async () => ({ activeIdentityId: activeAfter, origin: A }));
    await ctx.options().onCreateAppScoped();
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: activeAfter });
    expect(noteEl.textContent).toMatch(note);
    expect(noteEl.classList.contains('hidden')).toBe(activeAfter !== 'y');
  });

  // Codex's eighth review of #1599: an activation of X still reading its list
  // when Y is created and selected on the same detail writes nothing of X's.
  test("an activation's list read answering after a creation on the same detail: the creation's note and list stay", async () => {
    const ctx = await onDetail((origin) => ({ origin, activeIdentityId: 'y', feedAutoApprove: 'off' }));
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => true),
      readPermission: jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } })),
    };
    const { identityLabel, getActivePublisherIdentity } = await import('./publisher-identity-selector.js');
    getActivePublisherIdentity.mockImplementation((state) => ({ id: state?.activeIdentityId }));
    identityLabel.mockImplementation((identity) => identity?.id ?? 'Identity');
    window.swarmFeedStore.activateFeedIdentity = jest.fn(async (origin, id) => ({ origin, activeIdentityId: id }));
    let listForX;
    const lists = window.swarmFeedStore.getAllOrigins;
    window.swarmFeedStore.getAllOrigins = jest
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => (listForX = resolve)))
      .mockImplementation(lists);
    const activating = ctx.options().onSelect({ id: 'x' });
    await flush();
    expect(listForX).toEqual(expect.any(Function));
    await ctx.options().onCreateAppScoped();
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(/^y was created and selected/);
    const rendersBefore = ctx.renderPublisherIdentitySelector.mock.calls.length;
    listForX([{ origin: A, identityMode: 'app-scoped', feedCount: 9 }]);
    await activating;
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(/^y was created and selected/);
    expect(ctx.renderPublisherIdentitySelector.mock.calls.length).toBe(rendersBefore);
  });

  test('two activations on one visit, the older finishing last: the newer note stays', async () => {
    const ctx = await onDetail(() => null);
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => true),
      readPermission: jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } })),
    };
    const done = {};
    window.swarmFeedStore.activateFeedIdentity = jest.fn((origin, id) => new Promise((resolve) => (done[id] = () => resolve({ origin, activeIdentityId: id }))));
    const { identityLabel } = await import('./publisher-identity-selector.js');
    const { getActivePublisherIdentity } = await import('./publisher-identity-selector.js');
    getActivePublisherIdentity.mockImplementation((state) => ({ id: state?.activeIdentityId }));
    identityLabel.mockImplementation((identity) => identity?.id ?? 'Identity');
    const older = ctx.options().onSelect({ id: 'a3' });
    const newer = ctx.options().onSelect({ id: 'a4' });
    done.a4();
    await newer;
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(/^a4 is now active/);
    done.a3();
    await older;
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(/^a4 is now active/);
  });

  test.each([
    ['read back off', { read: true, permission: { autoApprove: { feeds: false } } }, /is now active\. Feed auto-approve was turned off\./],
    ['unreadable (the core away)', { read: false }, /is now active\. Feed auto-approve couldn't be checked/],
    ['still on', { read: true, permission: { autoApprove: { feeds: true } } }, /is now active\. Feed auto-approve could not be turned off/],
  ])('an activation, the rule %s: the note says so', async (_label, readBack, note) => {
    const ctx = await onDetail(() => null);
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => readBack.read === true),
      readPermission: jest.fn(async () => readBack),
    };
    window.swarmFeedStore.activateFeedIdentity = jest.fn(async (origin, id) => ({ origin, activeIdentityId: id }));
    await ctx.options().onSelect({ id: 'a3' });
    await flush();
    expect(window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith(A, 'feeds', false);
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toMatch(note);
  });
});

// Codex's twelfth review of #1599: the list holds the sidebar while it is
// read, before anything shows, so a site payment held back waits for it.
test('the list holds the sidebar while it is read, and lets go after', async () => {
  const ctx = await load();
  let answer;
  window.swarmFeedStore.getAllOrigins = jest.fn(() => new Promise((resolve) => (answer = resolve)));
  const opening = ctx.mod.openPublisherIdentities();
  await Promise.resolve();
  expect(held()).toBe(1);
  answer([]);
  await opening;
  expect(held()).toBe(0);
});

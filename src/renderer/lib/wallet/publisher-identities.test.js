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
    showHomeIfUnowned: jest.fn(),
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
    // A refusal of main's, said as the selector says it (#1629).
    identityChangeFailedNote: jest.requireActual('./publisher-identity-selector.js').identityChangeFailedNote,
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

// Codex's sixth review of #1599, §7: the Publisher screen said the site's
// feed rule as the creation, or an activation, read it back: off only when
// a read showed it off; still on, or unknown, pointing to where it is
// turned off. Since #1629 main takes the rule off, confirmed, before it
// switches the signer, or refuses the switch (feed-store.js
// `switchingSigner`): the screen writes and reads no rule, and its note says
// what main did and, from a fresh read of the site's identities, which one
// is active.
describe("the Publisher screen's note after an identity change", () => {
  async function onDetail(createWith) {
    // The site's identities as main has them: its active one, each change
    // applied in the order it was sent. Every change ends on a fresh read
    // of them (#1629).
    const main = { active: 'a1' };
    const ctx = await load({
      createModule: () => ({
        showPublisherIdentityCreate: jest.fn(async (origin) => createWith(origin, main)),
      }),
    });
    ctx.row(A).dispatch('click');
    await flush();
    ctx.reads[A]({ activeIdentityId: 'a1', origin: A });
    await flush();
    window.swarmFeedStore.getOriginIdentities = jest.fn(async (origin) => ({ activeIdentityId: main.active, origin }));
    // Main's answer for a switch it made: `feedAutoApprove: 'off'` (#1629).
    window.swarmFeedStore.activateFeedIdentity = jest.fn(async (origin, id) => {
      main.active = id;
      return { origin, activeIdentityId: id, feedAutoApprove: 'off' };
    });
    // Spies only: the screen writes and reads no feed rule (#1629).
    window.swarmPermissions = {
      setAutoApprove: jest.fn(async () => true),
      readPermission: jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } })),
    };
    const { identityLabel, getActivePublisherIdentity } = await import('./publisher-identity-selector.js');
    getActivePublisherIdentity.mockImplementation((state) => (state?.activeIdentityId ? { id: state.activeIdentityId } : null));
    identityLabel.mockImplementation((identity) => identity?.id ?? 'Identity');
    return { ...ctx, main, options: () => ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[2] };
  }

  // The dialog's answer for a creation main made, `id` the site's active
  // identity since, and main's state as main sent it.
  const createdAs = (id, feedAutoApprove = 'off') => (origin, main) => {
    main.active = id;
    return { origin, activeIdentityId: id, feedAutoApprove };
  };

  // #1629: the dialog answers main's state as main sent it. Whatever that
  // says of the rule, the note says what was created and, from the final
  // read, what is active; the screen writes and reads no rule.
  test.each([['off'], ['on'], ['unknown']])(
    'a creation the dialog answers with the rule %s: the note says what was created and is active, nothing of the rule',
    async (rule) => {
      const ctx = await onDetail(createdAs('a2', rule));
      await ctx.options().onCreateAppScoped();
      await flush();
      expect(ctx.elements['publisher-identity-detail-note'].textContent).toBe('a2 was created. a2 is now active.');
      expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: 'a2' });
      expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
      expect(window.swarmPermissions.readPermission).not.toHaveBeenCalled();
    }
  );

  // Codex's seventh review of #1599, §3 follow-up: two activations on one
  // visit, the older finishing last: the newer note stays.
  // Codex's ninth review of #1599: a cancelled creation moves no number,
  // and its read of the identities writes nothing over a newer selection.
  test("a creation cancelled, its identities read answering after a newer selection: the newer one stays", async () => {
    const ctx = await onDetail(() => null);
    // Each read of the identities answered by hand, in the order sent: the
    // selection ends on a read of its own too (#1629).
    const answers = [];
    window.swarmFeedStore.getOriginIdentities = jest.fn(() => new Promise((resolve) => answers.push(resolve)));
    const creating = ctx.options().onCreateAppScoped();
    await flush();
    expect(answers).toHaveLength(1);
    const selecting = ctx.options().onSelect({ id: 'z' });
    await flush();
    expect(answers).toHaveLength(2);
    answers[1]({ activeIdentityId: 'z', origin: A });
    await selecting;
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: 'z' });
    answers[0]({ activeIdentityId: 'a1', origin: A });
    await creating;
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: 'z' });
  });

  // Codex's tenth review of #1599: Cancel reads nothing new of the feed rule,
  // so Y's warning stays while Y is still the active identity. Since #1629
  // main confirms the rule off before it switches to Y, or refuses the
  // switch: no selection leaves a warning to keep, and the cancel's read
  // shows the identities as main has them, with no note.
  test.each([
    ['Y still active', 'y', /^$/],
    ['another identity active since', 'q', /^$/],
  ])("Y selected (main confirming its feed rule off first), then a creation cancelled (%s): no warning to keep, the identities as main has them", async (_label, activeAfter, note) => {
    const ctx = await onDetail(() => null);
    await ctx.options().onSelect({ id: 'y' });
    await flush();
    const noteEl = ctx.elements['publisher-identity-detail-note'];
    expect(noteEl.textContent).toBe('y is now active.');
    window.swarmFeedStore.getOriginIdentities = jest.fn(async () => ({ activeIdentityId: activeAfter, origin: A }));
    await ctx.options().onCreateAppScoped();
    await flush();
    expect(ctx.renderPublisherIdentitySelector.mock.calls.at(-1)[1]).toMatchObject({ activeIdentityId: activeAfter });
    expect(noteEl.textContent).toMatch(note);
    expect(noteEl.classList.contains('hidden')).toBe(true);
  });

  // Codex's eighth review of #1599: an activation of X still reading its list
  // when Y is created and selected on the same detail writes nothing of X's.
  // Since #1629 every change ends on a fresh read of the site's identities:
  // X's activation, ending last, shows Y as main has it, never X, and its
  // note names the identity that read shows active.
  test("an activation's list read answering after a creation on the same detail: the detail stays Y's as main has it, never X's", async () => {
    const ctx = await onDetail(createdAs('y'));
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
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toBe('y was created. y is now active.');
    const rendersBefore = ctx.renderPublisherIdentitySelector.mock.calls.length;
    listForX([{ origin: A, identityMode: 'app-scoped', feedCount: 9 }]);
    await activating;
    await flush();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toBe('y is now active.');
    expect(ctx.renderPublisherIdentitySelector.mock.calls.slice(rendersBefore).map((call) => call[1].activeIdentityId)).toEqual(['y']);
  });

  test('two activations on one visit, the older finishing last: the newer note stays', async () => {
    const ctx = await onDetail(() => null);
    // Main applies the picks in the order sent; the older one's answer
    // comes last (#1629).
    const done = {};
    window.swarmFeedStore.activateFeedIdentity = jest.fn((origin, id) => {
      ctx.main.active = id;
      return new Promise((resolve) => (done[id] = () => resolve({ origin, activeIdentityId: id, feedAutoApprove: 'off' })));
    });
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

  // #1629: main takes the rule off, confirmed, before the switch, and a
  // rule it can't confirm off refuses the switch, unsent, saying why
  // (feed-store.js `switchingSigner`, swarm-permissions.js
  // `feedRuleOffFirst`): the note says that, and the identity still active.
  const NOT_OFF = "The identity was not changed: feed auto-approve couldn't be confirmed off first";
  test.each([
    ['read back off', null, 'a3 is now active.'],
    [
      'unreadable (the core away)',
      `${NOT_OFF} (Couldn't read this site's Swarm permission from the identity core).`,
      `${NOT_OFF} (Couldn't read this site's Swarm permission from the identity core). a1 is active.`,
    ],
    [
      'still on',
      `${NOT_OFF} (The core still holds feed auto-approve on). Feed auto-approve may already be off.`,
      `${NOT_OFF} (The core still holds feed auto-approve on). Feed auto-approve may already be off. a1 is active.`,
    ],
  ])('an activation, the rule %s as main turns it off first: the note says what main did', async (_label, refusal, note) => {
    const ctx = await onDetail(() => null);
    if (refusal) {
      window.swarmFeedStore.activateFeedIdentity = jest.fn(async () => {
        throw new Error(`Error invoking remote method 'swarm:activate-feed-identity': Error: ${refusal}`);
      });
    }
    await ctx.options().onSelect({ id: 'a3' });
    await flush();
    expect(window.swarmFeedStore.activateFeedIdentity).toHaveBeenCalledWith(A, 'a3');
    expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
    expect(window.swarmPermissions.readPermission).not.toHaveBeenCalled();
    expect(ctx.elements['publisher-identity-detail-note'].textContent).toBe(note);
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

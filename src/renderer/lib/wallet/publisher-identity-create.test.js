/**
 * Creating a publisher identity for a site: Save answers the request it was
 * pressed for, never a later one (Codex's second review of #1599).
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
  jest.dontMock('./wallet-state.js');
  jest.useRealTimers();
});

async function load() {
  jest.resetModules();
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  const elements = {
    'sidebar-publisher-identity-create': createElement('div', { classes: ['hidden'] }),
    'publisher-identity-create-back': createElement('button'),
    'publisher-identity-create-cancel': createElement('button'),
    'publisher-identity-create-save': createElement('button'),
    'publisher-identity-create-origin': createElement('span'),
    'publisher-identity-create-label': createElement('input'),
    'publisher-identity-create-error': createElement('div', { classes: ['hidden'] }),
  };
  global.document = createDocument({ elementsById: elements });
  const created = [];
  global.window = {
    swarmPermissions: { setAutoApprove: jest.fn(async () => true) },
    swarmFeedStore: {
      createAppScopedIdentity: jest.fn(
        (origin, options) => new Promise((resolve) => created.push(() => resolve({ origin, label: options.label })))
      ),
    },
  };
  jest.doMock('./wallet-state.js', () => ({
    registerScreenHider: jest.fn(),
    takeSidebar: jest.fn(() => true),
  }));
  const mod = await import('./publisher-identity-create.js');
  mod.initPublisherIdentityCreate();
  const save = async (label) => {
    elements['publisher-identity-create-label'].value = label;
    elements['publisher-identity-create-save'].dispatch('click');
    await flush();
  };
  return { mod, elements, created, save };
}

test("A saved, cancelled, then B opened: A's creation answering late leaves B's screen up and B unanswered", async () => {
  const { mod, elements, created, save } = await load();
  const a = mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  elements['publisher-identity-create-cancel'].dispatch('click');
  await expect(a).resolves.toBeNull();
  let bAnswer = 'unanswered';
  mod.showPublisherIdentityCreate('https://b.example').then((value) => (bAnswer = value));
  expect(elements['publisher-identity-create-origin'].textContent).toBe('https://b.example');
  created[0]();
  await flush();
  expect(bAnswer).toBe('unanswered');
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(false);
  expect(elements['publisher-identity-create-save'].disabled).toBe(false);
  // B's own Save answers B, for B's site.
  await save('B');
  created[1]();
  await flush();
  expect(bAnswer).toEqual({ origin: 'https://b.example', label: 'B', feedAutoApproveOff: true });
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(true);
});

test('a Save answering on its own screen closes it and answers its request', async () => {
  const { mod, elements, created, save } = await load();
  const a = mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  created[0]();
  await expect(a).resolves.toEqual({ origin: 'https://a.example', label: 'A', feedAutoApproveOff: true });
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(true);
});

test("Save pressed twice (Enter and the button): one identity; and a newer request's Save is never left disabled by the older press", async () => {
  const { mod, elements, created } = await load();
  void mod.showPublisherIdentityCreate('https://a.example');
  elements['publisher-identity-create-label'].value = 'A';
  elements['publisher-identity-create-save'].dispatch('click');
  elements['publisher-identity-create-save'].dispatch('click');
  await flush();
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(1);
  expect(elements['publisher-identity-create-save'].disabled).toBe(true);
  // Cancelled, then B opened while A's creation still runs.
  elements['publisher-identity-create-cancel'].dispatch('click');
  void mod.showPublisherIdentityCreate('https://b.example');
  expect(elements['publisher-identity-create-save'].disabled).toBe(false);
  elements['publisher-identity-create-label'].value = 'B';
  elements['publisher-identity-create-save'].dispatch('click');
  await flush();
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(2);
  // A finishing doesn't free B's Save while B's own save runs.
  created[0]();
  await flush();
  expect(elements['publisher-identity-create-save'].disabled).toBe(true);
});

// Codex's fourth review of #1599, §7: a creation activated on site A turns
// off A's feed auto-approve itself, whatever happened to the screens: a
// Save cancelled while it ran, and B's screen up by then, included.
test("a Save cancelled while it ran, B's creation screen up by its end: A's feed rule is turned off, B's left", async () => {
  const { mod, elements, created, save } = await load();
  void mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  elements['publisher-identity-create-cancel'].dispatch('click');
  void mod.showPublisherIdentityCreate('https://b.example');
  created[0]();
  await flush();
  expect(window.swarmPermissions.setAutoApprove).toHaveBeenCalledWith('https://a.example', 'feeds', false);
  expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalledWith('https://b.example', expect.anything(), expect.anything());
});

// Codex's fifth review of #1599, §7: the creation says whether the site's
// feed auto-approve is known to be off, as read back after the revoke.
test.each([
  ['the revoke failed, the rule still on', () => { throw new Error('main busy'); }, { autoApprove: { feeds: true } }, false],
  ['the revoke went through', async () => true, { autoApprove: { feeds: false } }, true],
])('%s: the answer says so', async (_label, revoke, readBack, off) => {
  const { mod, created, save } = await load();
  window.swarmPermissions.setAutoApprove = jest.fn(revoke);
  window.swarmPermissions.getPermission = jest.fn(async () => readBack);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const a = mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  created[0]();
  await expect(a).resolves.toMatchObject({ feedAutoApproveOff: off });
});

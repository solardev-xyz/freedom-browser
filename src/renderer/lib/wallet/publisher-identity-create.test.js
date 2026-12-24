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
    // Spies only: the dialog writes and reads no feed rule. Main turns the
    // site's feed auto-approve off, confirmed, before it switches the
    // signer (#1629).
    swarmPermissions: {
      setAutoApprove: jest.fn(async () => true),
      readPermission: jest.fn(async () => ({ read: true, permission: { autoApprove: { feeds: false } } })),
    },
    swarmFeedStore: {
      // Main's answer for a switch it made: the core's state with
      // `feedAutoApprove: 'off'` (#1629).
      createAppScopedIdentity: jest.fn(
        (origin, options) =>
          new Promise((resolve) => created.push(() => resolve({ origin, label: options.label, feedAutoApprove: 'off' })))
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
  expect(bAnswer).toEqual({ origin: 'https://b.example', label: 'B', feedAutoApprove: 'off' });
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(true);
});

test('a Save answering on its own screen closes it and answers its request', async () => {
  const { mod, elements, created, save } = await load();
  const a = mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  created[0]();
  await expect(a).resolves.toEqual({ origin: 'https://a.example', label: 'A', feedAutoApprove: 'off' });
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
// off A's feed auto-approve, whatever happened to the screens: a Save
// cancelled while it ran, and B's screen up by then, included. Since #1629
// main does that itself, in the creation it was sent for A: the dialog
// writes no feed rule, for A or for B.
test("a Save cancelled while it ran, B's creation screen up by its end: A's creation stays main's to finish, the dialog writes no feed rule for A or B", async () => {
  const { mod, elements, created, save } = await load();
  void mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  elements['publisher-identity-create-cancel'].dispatch('click');
  let bAnswer = 'unanswered';
  mod.showPublisherIdentityCreate('https://b.example').then((value) => (bAnswer = value));
  created[0]();
  await flush();
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(1);
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledWith('https://a.example', { label: 'A', activate: true });
  expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
  expect(window.swarmPermissions.readPermission).not.toHaveBeenCalled();
  expect(bAnswer).toBe('unanswered');
  expect(elements['publisher-identity-create-origin'].textContent).toBe('https://b.example');
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(false);
});

// Codex's fifth and sixth reviews of #1599, §7: the creation says what the
// site's feed auto-approve is, as it was read back from the core after the
// revoke. Since #1629 main turns the rule off, confirmed, before it switches
// the signer, and says so in its answer (`feedAutoApprove: 'off'`), or
// refuses the creation: the dialog answers main's state as main sent it,
// and writes and reads no rule. Codex's review of the #1629 merge: one
// forwarding case, the revoke and read-back scenarios being main's now
// (feed-store-core.test.js).
test("a creation main made: the dialog answers main's state as sent, and writes and reads no rule", async () => {
  const { mod, created, save } = await load();
  window.swarmPermissions.getPermission = jest.fn(async () => null);
  // Main's answer, the rule in it as main put it (#1629).
  const sent = { origin: 'https://a.example', label: 'A', feedAutoApprove: 'off' };
  window.swarmFeedStore.createAppScopedIdentity = jest.fn(() => new Promise((resolve) => created.push(() => resolve(sent))));
  const a = mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  created[0]();
  await expect(a).resolves.toBe(sent);
  expect(window.swarmPermissions.setAutoApprove).not.toHaveBeenCalled();
  expect(window.swarmPermissions.readPermission).not.toHaveBeenCalled();
  expect(window.swarmPermissions.getPermission).not.toHaveBeenCalled();
});

// Codex's review of the #1629 merge into #1599: a creation main refused
// leaves the dialog up with main's own words and Save usable, and a second
// Save goes to main again and answers the request with main's state.
test("a creation main refuses, then Save again: the retry goes to main and answers main's state as sent", async () => {
  const { mod, elements, created, save } = await load();
  const sent = { origin: 'https://a.example', label: 'A again', feedAutoApprove: 'off' };
  window.swarmFeedStore.createAppScopedIdentity = jest
    .fn()
    .mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'swarm:create-app-scoped-identity': Error: The identity was not changed: feed auto-approve couldn't be confirmed off first (the rule unreadable)."
      )
    )
    .mockImplementationOnce(() => new Promise((resolve) => created.push(() => resolve(sent))));
  let answer = 'unanswered';
  mod.showPublisherIdentityCreate('https://a.example').then((value) => (answer = value));
  await save('A');
  const error = elements['publisher-identity-create-error'];
  const screen = elements['sidebar-publisher-identity-create'];
  expect(error.textContent).toBe("The identity was not changed: feed auto-approve couldn't be confirmed off first (the rule unreadable).");
  expect(error.classList.contains('hidden')).toBe(false);
  expect(screen.classList.contains('hidden')).toBe(false);
  expect(elements['publisher-identity-create-save'].disabled).toBe(false);
  expect(answer).toBe('unanswered');
  await save('A again');
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(2);
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenLastCalledWith('https://a.example', {
    label: 'A again',
    activate: true,
  });
  expect(elements['publisher-identity-create-save'].disabled).toBe(true);
  created[0]();
  await flush();
  expect(answer).toBe(sent);
  expect(screen.classList.contains('hidden')).toBe(true);
  expect(error.classList.contains('hidden')).toBe(true);
  expect(elements['publisher-identity-create-save'].disabled).toBe(false);
});

// Codex's seventh review of #1599, §3: Enter in the label field saves, once,
// for the request it was pressed in, with the button pressed too.
test('Enter in the label field saves; Enter and the button together create one identity', async () => {
  const { mod, elements, created } = await load();
  const a = mod.showPublisherIdentityCreate('https://a.example');
  elements['publisher-identity-create-label'].value = 'A';
  elements['publisher-identity-create-label'].dispatch('keydown', { key: 'Enter' });
  await flush();
  // Enter alone saves.
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(1);
  elements['publisher-identity-create-save'].dispatch('click');
  await flush();
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledTimes(1);
  expect(window.swarmFeedStore.createAppScopedIdentity).toHaveBeenCalledWith('https://a.example', { label: 'A', activate: true });
  created[0]();
  await expect(a).resolves.toMatchObject({ origin: 'https://a.example', label: 'A' });
});

// #1599 on #1629: a creation main refuses shows main's own words, not
// Electron's IPC wrapper around them.
test("a creation main refuses: the dialog shows main's reason, without the IPC wrapper", async () => {
  const { mod, elements, save } = await load();
  window.swarmFeedStore.createAppScopedIdentity = jest.fn(async () => {
    throw new Error(
      "Error invoking remote method 'swarm:create-app-scoped-identity': Error: The identity was not changed: feed auto-approve couldn't be confirmed off first (core away)."
    );
  });
  void mod.showPublisherIdentityCreate('https://a.example');
  await save('A');
  await flush();
  const error = elements['publisher-identity-create-error'];
  expect(error.classList.contains('hidden')).toBe(false);
  expect(error.textContent).toBe("The identity was not changed: feed auto-approve couldn't be confirmed off first (core away).");
  expect(elements['sidebar-publisher-identity-create'].classList.contains('hidden')).toBe(false);
});

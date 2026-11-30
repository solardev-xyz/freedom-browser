// tabs.js reads `window` at module scope; mock it with a controllable active
// webview, as site-permissions-ui.test.js does. `var` avoids the TDZ under
// jest.mock hoisting.
var mockActiveWebview = null;
jest.mock('./tabs.js', () => ({
  getActiveWebview: jest.fn(() => mockActiveWebview),
}));

import { accountLabels, initPasskeyChooserUi, _resetForTests } from './passkey-chooser-ui.js';

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

describe('accountLabels', () => {
  test('display name as the title, account name under it', () => {
    expect(accountLabels({ displayName: 'Alice', name: 'alice@example.test' })).toEqual({
      title: 'Alice',
      subtitle: 'alice@example.test',
    });
  });

  test('either one alone is the title', () => {
    expect(accountLabels({ displayName: 'Alice', name: null })).toEqual({
      title: 'Alice',
      subtitle: null,
    });
    expect(accountLabels({ name: 'alice@example.test' })).toEqual({
      title: 'alice@example.test',
      subtitle: null,
    });
  });

  test('the same name twice is shown once', () => {
    expect(accountLabels({ displayName: 'alice', name: 'alice' })).toEqual({
      title: 'alice',
      subtitle: null,
    });
  });

  test('a passkey with no names still gets a row title', () => {
    expect(accountLabels({})).toEqual({ title: 'Unnamed passkey', subtitle: null });
  });
});

describe('passkey chooser', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;

  let els;
  let doc;
  let api;

  const ACCOUNTS = [
    { credentialId: 'cred-alice', name: 'alice@example.test', displayName: 'Alice' },
    { credentialId: 'cred-bob', name: 'bob@example.test', displayName: 'Bob' },
  ];
  const request = (overrides = {}) =>
    api.handlers.request({
      id: 7,
      relyingPartyId: 'webauthn.example.test',
      accounts: ACCOUNTS,
      guestId: 1,
      ...overrides,
    });

  const setActiveGuest = (id) => {
    mockActiveWebview = id == null ? null : { getWebContentsId: () => id };
  };
  const switchTab = (guestId) => {
    setActiveGuest(guestId);
    doc.handlers['active-tab-changed']();
    jest.runOnlyPendingTimers();
  };
  const visible = () => els['passkey-chooser'].hidden === false;
  const rows = () => els['passkey-chooser-list'].children;
  const keydown = (key) => {
    const event = { key, preventDefault: jest.fn() };
    doc.handlers.keydown(event);
    return event;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    _resetForTests();
    els = {
      'passkey-chooser': createElement('div'),
      'passkey-chooser-site': createElement('span'),
      'passkey-chooser-list': createElement('div'),
      'passkey-chooser-cancel': createElement('button'),
    };
    els['passkey-chooser'].hidden = true;
    doc = createDocument({ elementsById: els });
    global.document = doc;
    api = { handlers: {} };
    api.onChooserRequest = jest.fn((cb) => (api.handlers.request = cb));
    api.onChooserCancel = jest.fn((cb) => (api.handlers.cancel = cb));
    api.respondToChooser = jest.fn(() => Promise.resolve(true));
    global.window = { passkeys: api, innerHeight: 800 };
    setActiveGuest(1);
    initPasskeyChooserUi();
  });

  afterEach(() => {
    global.document = originalDocument;
    global.window = originalWindow;
    mockActiveWebview = null;
    jest.useRealTimers();
  });

  test('shows the site and one row per passkey', () => {
    request();
    expect(visible()).toBe(true);
    expect(els['passkey-chooser-site'].textContent).toBe('webauthn.example.test');
    expect(rows()).toHaveLength(2);
    const [main] = rows()[0].children;
    expect(rows()[0].className).toBe('ui-list-row ui-list-row--interactive');
    expect(main.children.map((el) => [el.tagName, el.className, el.textContent])).toEqual([
      ['STRONG', 'ui-list-row__title', 'Alice'],
      ['SPAN', 'ui-list-row__subtitle', 'alice@example.test'],
    ]);
    expect(rows()[0].getAttribute('tabindex')).toBe('0');
    expect(rows()[1].getAttribute('tabindex')).toBe('-1');
    expect(rows()[0].getAttribute('role')).toBe('option');
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    expect(rows()[1].getAttribute('aria-selected')).toBe('false');
  });

  test('clicking a row answers with that passkey', () => {
    request();
    rows()[1].dispatch('click');
    expect(api.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: 'cred-bob' });
    expect(visible()).toBe(false);
  });

  test.each(['Enter', ' '])('%j on a row answers with it', (key) => {
    request();
    rows()[0].dispatch('keydown', { key, preventDefault: jest.fn() });
    expect(api.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: 'cred-alice' });
  });

  test('arrow keys move between rows, wrapping', () => {
    request();
    const [first, second] = rows();
    first.dispatch('keydown', { key: 'ArrowDown', preventDefault: jest.fn() });
    expect(second.getAttribute('tabindex')).toBe('0');
    expect(first.getAttribute('tabindex')).toBe('-1');
    // The focused row is the selected option, for screen readers.
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(first.getAttribute('aria-selected')).toBe('false');
    second.dispatch('keydown', { key: 'ArrowDown', preventDefault: jest.fn() });
    expect(first.getAttribute('tabindex')).toBe('0');
    first.dispatch('keydown', { key: 'ArrowUp', preventDefault: jest.fn() });
    expect(second.getAttribute('tabindex')).toBe('0');
    expect(api.respondToChooser).not.toHaveBeenCalled();
  });

  test('Cancel answers with no passkey', () => {
    request();
    els['passkey-chooser-cancel'].dispatch('click');
    expect(api.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
    expect(visible()).toBe(false);
  });

  test('Escape cancels and is consumed; with nothing open it is left alone', () => {
    expect(keydown('Escape').preventDefault).not.toHaveBeenCalled();
    request();
    expect(keydown('Escape').preventDefault).toHaveBeenCalled();
    expect(api.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
  });

  test("a background tab's request waits for its tab", () => {
    request({ guestId: 2 });
    expect(visible()).toBe(false);
    switchTab(2);
    expect(visible()).toBe(true);
    // Switching away holds it unanswered, switching back shows it again.
    switchTab(1);
    expect(visible()).toBe(false);
    switchTab(2);
    expect(visible()).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(api.respondToChooser).not.toHaveBeenCalled();
  });

  test('main withdrawing it hides it without answering', () => {
    request();
    api.handlers.cancel({ id: 7 });
    expect(visible()).toBe(false);
    expect(api.respondToChooser).not.toHaveBeenCalled();
    // A held one is dropped too.
    request({ id: 8, guestId: 2 });
    api.handlers.cancel({ id: 8 });
    switchTab(2);
    expect(visible()).toBe(false);
  });

  test('the next held request shows once one is answered', () => {
    request();
    request({ id: 9, relyingPartyId: 'second.example.test' });
    rows()[0].dispatch('click');
    expect(visible()).toBe(true);
    expect(els['passkey-chooser-site'].textContent).toBe('second.example.test');
  });

  test.each([
    ['no id', { id: undefined }],
    ['no accounts', { accounts: [] }],
    ['an account without an id', { accounts: [{ name: 'x' }] }],
    ['no tab', { guestId: undefined }],
  ])('a malformed request (%s) is ignored', (_label, overrides) => {
    request(overrides);
    expect(visible()).toBe(false);
  });
});

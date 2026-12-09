// The passkey chooser and the site-permission prompt share one anchor under
// the address bar, and each has its own document-level click and Escape
// handling. These tests run both modules together, the way index.js
// initialises them, to pin that a gesture answering the chooser never also
// answers a permission prompt hidden beneath it. The pop-up-blocked and
// gateway-offer popovers, whose Escape handlers register after the
// chooser's, run alongside for the same reason.

// `var` avoids the TDZ under jest.mock hoisting.
var mockActiveWebview = null;
var mockActiveTab = null;
jest.mock('./tabs.js', () => ({
  getActiveWebview: jest.fn(() => mockActiveWebview),
  getDisplayUrlForWebview: jest.fn(() => ''),
  getActiveTab: jest.fn(() => mockActiveTab),
  getTabByGuestId: jest.fn((id) => (mockActiveTab?.guestId === id ? mockActiveTab : null)),
  openInNewTabWithTarget: jest.fn(() => null),
  onWebviewCreated: jest.fn(),
}));
jest.mock('./history-traversal.js', () => ({ historyTraversalRequestCount: jest.fn(() => 0) }));

import {
  initSitePermissionsUi,
  showPermissionNotice,
  _resetForTests as resetPermissions,
} from './site-permissions-ui.js';
import { initPasskeyChooserUi, _resetForTests as resetChooser } from './passkey-chooser-ui.js';
import {
  initPopupBlockerUi,
  handlePopupBlocked,
  _resetForTests as resetPopups,
} from './popup-blocker-ui.js';
import { initGatewayOfferUi, _resetForTests as resetGatewayOffer } from './gateway-offer-ui.js';

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

describe('passkey chooser and permission prompt on the same tab', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;

  let els;
  let doc;
  let listeners;
  let permissions;
  let passkeys;

  const setActiveGuest = (id) => {
    mockActiveWebview =
      id == null ? null : { getWebContentsId: () => id, addEventListener: jest.fn() };
    mockActiveTab =
      id == null ? null : { id: `tab-${id}`, guestId: id, webview: mockActiveWebview };
  };

  // Every document listener, in registration order (the shared fake keeps
  // only the last one per event).
  const fire = (type, event) => {
    for (const handler of listeners[type] || []) handler(event);
  };
  const switchTab = (guestId) => {
    setActiveGuest(guestId);
    fire('active-tab-changed', {});
    // The chooser releases the anchor from its own deferred step, which then
    // defers the prompt once more.
    jest.runAllTimers();
  };

  const promptVisible = () => els['permission-prompt'].hidden === false;
  const chooserVisible = () => els['passkey-chooser'].hidden === false;
  const rows = () => els['passkey-chooser-list'].children;

  const requestPermission = (overrides = {}) =>
    permissions.handlers.request({
      id: 10,
      origin: 'https://webauthn.example.test',
      keys: ['notifications'],
      guestId: 1,
      ...overrides,
    });
  const requestPasskey = (overrides = {}) =>
    passkeys.handlers.request({
      id: 7,
      relyingPartyId: 'webauthn.example.test',
      accounts: [
        { credentialId: 'cred-a', name: 'a@example.test', displayName: 'A' },
        { credentialId: 'cred-b', name: 'b@example.test', displayName: 'B' },
      ],
      guestId: 1,
      ...overrides,
    });

  // A real click: the target's own listener, then the bubble to document.
  const click = (target) => {
    target.dispatch('click');
    fire('click', { target });
  };
  const pressEscape = () => {
    const event = {
      key: 'Escape',
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    fire('keydown', event);
    return event;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    resetPermissions();
    resetChooser();
    resetPopups();
    resetGatewayOffer();
    els = {};
    for (const id of [
      'permission-prompt',
      'permission-prompt-origin',
      'permission-prompt-action',
      'permission-prompt-note',
      'permission-prompt-remember-label',
      'permission-prompt-remember',
      'permission-prompt-allow',
      'permission-prompt-block',
      'permission-indicator',
      'permission-popover',
      'permission-popover-title',
      'permission-popover-list',
      'passkey-chooser',
      'passkey-chooser-site',
      'passkey-chooser-list',
      'passkey-chooser-cancel',
      'popup-blocked-indicator',
      'popup-blocked-popover',
      'popup-blocked-origin',
      'popup-blocked-list',
      'popup-blocked-more',
      'popup-blocked-allow',
      'popup-blocked-allowed',
      'gateway-offer-pill',
      'gateway-offer-popover',
    ]) {
      els[id] = createElement('div');
    }
    els['permission-prompt'].hidden = true;
    els['permission-popover'].hidden = true;
    els['passkey-chooser'].hidden = true;
    els['popup-blocked-popover'].hidden = true;
    els['gateway-offer-popover'].hidden = true;
    doc = createDocument({ elementsById: els });
    listeners = {};
    doc.addEventListener = jest.fn((type, handler) => {
      (listeners[type] ||= []).push(handler);
    });
    global.document = doc;

    permissions = { handlers: {} };
    permissions.onPromptRequest = (cb) => (permissions.handlers.request = cb);
    permissions.onPromptCancel = (cb) => (permissions.handlers.cancel = cb);
    permissions.onOsDenied = (cb) => (permissions.handlers.osDenied = cb);
    permissions.onChanged = (cb) => (permissions.handlers.changed = cb);
    permissions.respondToPrompt = jest.fn(() => Promise.resolve(true));
    permissions.getForOrigin = jest.fn(() => Promise.resolve({}));
    permissions.revoke = jest.fn(() => Promise.resolve(true));

    passkeys = { handlers: {} };
    passkeys.onChooserRequest = (cb) => (passkeys.handlers.request = cb);
    passkeys.onChooserCancel = (cb) => (passkeys.handlers.cancel = cb);
    passkeys.respondToChooser = jest.fn(() => Promise.resolve(true));

    global.window = {
      sitePermissions: permissions,
      passkeys,
      innerHeight: 800,
      addEventListener: jest.fn(),
      electronAPI: { onPopupBlocked: jest.fn() },
    };
    setActiveGuest(1);
    // index.js order.
    initSitePermissionsUi();
    initPasskeyChooserUi();
    initPopupBlockerUi();
    initGatewayOfferUi({ navigate: jest.fn() });
  });

  afterEach(() => {
    global.document = originalDocument;
    global.window = originalWindow;
    mockActiveWebview = null;
    jest.useRealTimers();
  });

  test('the chooser holds a prompt already on screen, and never both show', () => {
    requestPermission();
    expect(promptVisible()).toBe(true);
    requestPasskey();
    expect(chooserVisible()).toBe(true);
    expect(promptVisible()).toBe(false);
  });

  test('picking a passkey leaves the held prompt unanswered, then shows it', () => {
    requestPermission();
    requestPasskey();
    click(rows()[1]);
    expect(passkeys.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: 'cred-b' });
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
    expect(chooserVisible()).toBe(false);
    // Back on the next task, after the click has finished dispatching.
    jest.runOnlyPendingTimers();
    expect(promptVisible()).toBe(true);
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
  });

  // The screen-share picker's notice (#951) takes the prompt's place too: held
  // under the chooser, back once it is answered, still ahead of a notice or a
  // request that arrived meanwhile.
  test('a screen-share notice on screen is held and comes back first', () => {
    showPermissionNotice({ origin: 'https://share.example.test', text: 'was stopped' });
    expect(promptVisible()).toBe(true);
    requestPasskey();
    expect(promptVisible()).toBe(false);
    requestPermission({ guestId: 1 });
    showPermissionNotice({ origin: 'https://later.example.test', text: 'was stopped' });
    expect(promptVisible()).toBe(false);
    click(els['passkey-chooser-cancel']);
    jest.runOnlyPendingTimers();
    expect(promptVisible()).toBe(true);
    expect(els['permission-prompt-origin'].textContent).toBe('https://share.example.test');
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
  });

  test('Cancel leaves the held prompt unanswered too', () => {
    requestPermission();
    requestPasskey();
    click(els['passkey-chooser-cancel']);
    jest.runOnlyPendingTimers();
    expect(passkeys.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
    expect(promptVisible()).toBe(true);
  });

  test('one Escape cancels the sign-in only; the next dismisses the prompt', () => {
    requestPermission();
    requestPasskey();
    expect(pressEscape().defaultPrevented).toBe(true);
    expect(passkeys.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
    jest.runOnlyPendingTimers();
    expect(promptVisible()).toBe(true);
    pressEscape();
    expect(permissions.respondToPrompt).toHaveBeenCalledWith({
      id: 10,
      decision: 'dismiss',
      remember: false,
    });
  });

  const popoverVisible = () => els['permission-popover'].hidden === false;

  test('the chooser closes an open indicator popover, which stays shut until release', () => {
    click(els['permission-indicator']);
    expect(popoverVisible()).toBe(true);
    requestPasskey();
    expect(chooserVisible()).toBe(true);
    expect(popoverVisible()).toBe(false);
    // The indicator cannot reopen it under the chooser.
    click(els['permission-indicator']);
    expect(popoverVisible()).toBe(false);
    // So one Escape cancels the sign-in, and nothing else.
    expect(pressEscape().defaultPrevented).toBe(true);
    expect(passkeys.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
    jest.runOnlyPendingTimers();
    click(els['permission-indicator']);
    expect(popoverVisible()).toBe(true);
  });

  test('an Escape another surface already consumed leaves the chooser open', () => {
    requestPasskey();
    const event = {
      key: 'Escape',
      defaultPrevented: true,
      preventDefault() {},
    };
    fire('keydown', event);
    expect(chooserVisible()).toBe(true);
    expect(passkeys.respondToChooser).not.toHaveBeenCalled();
  });

  // R3-M1: these two close on Escape from listeners that run after the
  // chooser's, so `defaultPrevented` is still false when the chooser sees it.
  test.each([
    [
      'pop-up-blocked',
      'popup-blocked-popover',
      () => {
        handlePopupBlocked({
          guestId: 1,
          url: 'https://webauthn.example.test/popup',
          targetName: null,
          reuseOnly: false,
          origin: 'https://webauthn.example.test',
        });
        click(els['popup-blocked-indicator']);
      },
    ],
    ['gateway-offer', 'gateway-offer-popover', () => click(els['gateway-offer-pill'])],
  ])('Escape closes an open %s popover over the chooser first', (_name, id, open) => {
    requestPasskey();
    open();
    expect(els[id].hidden).toBe(false);
    expect(chooserVisible()).toBe(true);
    // The first Escape is the popover's: the sign-in carries on.
    expect(pressEscape().defaultPrevented).toBe(true);
    expect(els[id].hidden).toBe(true);
    expect(chooserVisible()).toBe(true);
    expect(passkeys.respondToChooser).not.toHaveBeenCalled();
    // The next one cancels it.
    pressEscape();
    expect(passkeys.respondToChooser).toHaveBeenCalledWith({ id: 7, credentialId: null });
  });

  test('a prompt arriving while the chooser is up waits for it', () => {
    requestPasskey();
    requestPermission();
    expect(promptVisible()).toBe(false);
    click(rows()[0]);
    jest.runOnlyPendingTimers();
    expect(promptVisible()).toBe(true);
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
  });

  test('a stray click while the chooser is up answers neither', () => {
    requestPermission();
    requestPasskey();
    const elsewhere = createElement('div');
    doc.body.appendChild(elsewhere);
    click(elsewhere);
    jest.runOnlyPendingTimers();
    expect(chooserVisible()).toBe(true);
    expect(promptVisible()).toBe(false);
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
    expect(passkeys.respondToChooser).not.toHaveBeenCalled();
  });

  test('main withdrawing the chooser gives the anchor back', () => {
    requestPermission();
    requestPasskey();
    passkeys.handlers.cancel({ id: 7 });
    jest.runOnlyPendingTimers();
    expect(promptVisible()).toBe(true);
  });

  test("switching tabs: each tab's own surface shows, the other is held", () => {
    requestPermission({ guestId: 2 });
    requestPasskey({ guestId: 1 });
    expect(chooserVisible()).toBe(true);
    // Tab 2 has only a prompt: the chooser is held, the prompt shows.
    switchTab(2);
    expect(chooserVisible()).toBe(false);
    expect(promptVisible()).toBe(true);
    // Back to tab 1: its chooser again, tab 2's prompt held.
    switchTab(1);
    expect(chooserVisible()).toBe(true);
    expect(promptVisible()).toBe(false);
    expect(permissions.respondToPrompt).not.toHaveBeenCalled();
    expect(passkeys.respondToChooser).not.toHaveBeenCalled();
  });

  test('switching to a tab with both shows the chooser over a held prompt', () => {
    requestPermission({ guestId: 2 });
    requestPasskey({ guestId: 2 });
    switchTab(2);
    expect(chooserVisible()).toBe(true);
    expect(promptVisible()).toBe(false);
  });
});

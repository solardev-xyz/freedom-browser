// The picker's hold/show/cancel state machine (#951), on a fake DOM. The
// fake <dialog> mirrors Chromium's timing: showModal()/close() flip `open` at
// once, but the `close` event is only queued, and fires a frame later
// (`flushCloseEvents()`), after any setTimeout(0) the picker has armed.

// `var` (not let) avoids the TDZ under jest.mock hoisting.
var mockActiveWebview = null;
var mockTabs = [];
jest.mock('./tabs.js', () => ({
  getActiveWebview: jest.fn(() => mockActiveWebview),
  getTabs: jest.fn(() => mockTabs),
  switchTab: jest.fn(),
}));
jest.mock('./debug.js', () => ({ pushDebug: jest.fn() }));
jest.mock('./site-permissions-ui.js', () => ({ showPermissionNotice: jest.fn() }));

import { initScreenSharePicker, _resetForTests } from './screen-share-picker.js';

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

describe('screen-share picker', () => {
  const originalDocument = global.document;
  const originalWindow = global.window;

  let els;
  let doc;
  let api;
  let queuedCloseEvents;

  const setActiveGuest = (id) => {
    mockActiveWebview = id == null ? null : { getWebContentsId: () => id };
  };

  const makeDialog = () => {
    const dialog = createElement('dialog');
    dialog.open = false;
    dialog.showModal = jest.fn(() => {
      if (dialog.open) throw new Error('InvalidStateError: already open');
      dialog.open = true;
    });
    dialog.close = jest.fn(() => {
      if (!dialog.open) return;
      dialog.open = false;
      queuedCloseEvents.push(dialog);
    });
    return dialog;
  };

  // A pane whose `textContent = ''` empties it, as a real element's does.
  const makePane = () => {
    const pane = createElement('div');
    Object.defineProperty(pane, 'textContent', {
      get: () => '',
      set: () => {
        pane.replaceChildren();
      },
    });
    return pane;
  };

  const buildDom = () => {
    const dialog = makeDialog();
    const kindButtons = ['tab', 'window', 'screen'].map((kind) => {
      const button = createElement('button', { dataset: { kind } });
      button.id = `screen-share-kind-${kind}`;
      return button;
    });
    // The module finds its pane switches with `[role="tab"][data-kind]`.
    dialog.querySelectorAll = (selector) =>
      selector === '[role="tab"][data-kind]' ? kindButtons : [];
    const byId = {
      'screen-share-picker': dialog,
      'screen-share-origin': createElement('span'),
      'screen-share-pane': makePane(),
      'screen-share-audio-label': createElement('label'),
      'screen-share-audio': createElement('input'),
      'screen-share-audio-text': createElement('span'),
      'screen-share-cancel': createElement('button'),
      'screen-share-submit': createElement('button'),
    };
    return { byId, kindButtons };
  };

  const makeApi = () => {
    const fake = { handlers: {} };
    for (const name of [
      'onPickerOpen',
      'onPickerClose',
      'onTabShared',
      'onTabUnshared',
      'onBlocked',
    ]) {
      fake[name] = jest.fn((cb) => {
        fake.handlers[name] = cb;
      });
    }
    fake.listSources = jest.fn((id, kind) =>
      Promise.resolve({ sources: [{ id: `${kind}:${id}:1`, name: `A ${kind}` }] })
    );
    fake.respond = jest.fn(() => Promise.resolve(true));
    fake.openSystemSettings = jest.fn(() => Promise.resolve(true));
    return fake;
  };

  const dialog = () => els['screen-share-picker'];
  const shownOrigin = () => els['screen-share-origin'].textContent;
  const flushCloseEvents = () => {
    const events = queuedCloseEvents;
    queuedCloseEvents = [];
    for (const target of events) target.dispatch('close', { target });
  };
  const open = (payload) => api.handlers.onPickerOpen(payload);

  // A tab switch as the chrome does it: active-tab-changed synchronously,
  // then the picker's setTimeout(showNext, 0), then — a frame later — the
  // close event of whatever close() ran during the switch.
  const switchTab = (guestId) => {
    setActiveGuest(guestId);
    doc.handlers['active-tab-changed']();
    jest.runOnlyPendingTimers();
    flushCloseEvents();
    jest.runOnlyPendingTimers();
  };

  beforeEach(() => {
    jest.useFakeTimers();
    _resetForTests();
    queuedCloseEvents = [];
    const dom = buildDom();
    els = dom.byId;
    doc = createDocument({ elementsById: els });
    doc.createElementNS = jest.fn((ns, tag) => createElement(tag));
    global.document = doc;
    api = makeApi();
    global.window = { screenShare: api };
    mockTabs = [];
    setActiveGuest(1);
    initScreenSharePicker();
  });

  afterEach(() => {
    global.document = originalDocument;
    global.window = originalWindow;
    mockActiveWebview = null;
    jest.useRealTimers();
  });

  test("the active tab's picker shows at once, listing tabs", () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    expect(dialog().open).toBe(true);
    expect(shownOrigin()).toBe('https://a.example');
    expect(api.listSources).toHaveBeenCalledWith(1, 'tab');
  });

  test("a background tab's picker is held until its tab is active", () => {
    open({ id: 2, guestId: 2, origin: 'https://b.example' });
    expect(dialog().open).toBe(false);

    switchTab(2);
    expect(dialog().open).toBe(true);
    expect(shownOrigin()).toBe('https://b.example');
    expect(api.respond).not.toHaveBeenCalled();
  });

  test('switching away holds the picker unanswered; switching back shows it again', () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    switchTab(2);
    expect(dialog().open).toBe(false);
    // The close event of holding it must not answer the request.
    expect(api.respond).not.toHaveBeenCalled();

    switchTab(1);
    expect(dialog().open).toBe(true);
    expect(shownOrigin()).toBe('https://a.example');
    expect(api.respond).not.toHaveBeenCalled();
  });

  // R1-F1: two tabs each hold a picker. Switching from one to the other closes
  // the dialog and shows the incoming tab's picker in it before Chromium's
  // close event for the hold arrives; that late event must not refuse the
  // picker now on screen.
  test("the hold's late close event does not refuse the incoming tab's picker", () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    open({ id: 2, guestId: 2, origin: 'https://b.example' });
    expect(shownOrigin()).toBe('https://a.example');

    for (let round = 0; round < 10; round += 1) {
      switchTab(2);
      expect(dialog().open).toBe(true);
      expect(shownOrigin()).toBe('https://b.example');
      switchTab(1);
      expect(dialog().open).toBe(true);
      expect(shownOrigin()).toBe('https://a.example');
    }
    expect(api.respond).not.toHaveBeenCalled();

    // Both requests are still live and answer normally.
    els['screen-share-cancel'].dispatch('click');
    expect(api.respond).toHaveBeenCalledWith(1, null, false);
    jest.runOnlyPendingTimers();
    switchTab(2);
    expect(shownOrigin()).toBe('https://b.example');
    expect(api.respond).toHaveBeenCalledTimes(1);
  });

  test('Escape answers "no share" and the next held picker for this tab shows', () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    open({ id: 3, guestId: 1, origin: 'https://c.example' });
    const preventDefault = jest.fn();
    dialog().dispatch('cancel', { preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(api.respond).toHaveBeenCalledWith(1, null, false);
    expect(dialog().open).toBe(false);

    jest.runOnlyPendingTimers();
    flushCloseEvents();
    expect(dialog().open).toBe(true);
    expect(shownOrigin()).toBe('https://c.example');
    expect(api.respond).toHaveBeenCalledTimes(1);
  });

  test('another surface closing the dialog answers "no share" once', () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    // Not through the picker: `current` stays set until the close event.
    dialog().open = false;
    dialog().dispatch('close', { target: dialog() });
    expect(api.respond).toHaveBeenCalledWith(1, null, false);
    expect(api.respond).toHaveBeenCalledTimes(1);
  });

  test('Share answers with the picked source', async () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    await Promise.resolve();
    await Promise.resolve();
    const option = els['screen-share-pane'].querySelector('.ui-list-row');
    expect(option).not.toBeNull();
    option.dispatch('click');
    expect(els['screen-share-submit'].disabled).toBe(false);
    els['screen-share-submit'].dispatch('click');
    expect(api.respond).toHaveBeenCalledWith(1, 'tab:1:1', expect.any(Boolean));
    expect(dialog().open).toBe(false);

    flushCloseEvents();
    expect(api.respond).toHaveBeenCalledTimes(1);
  });

  // Main's favicon cache has no icon for an internal page (#1494): the row
  // shows the icon this window's tab strip does, a `data:` image only.
  test("a tab row without a cached icon shows its tab's own icon from this window", async () => {
    const GEAR = 'data:image/svg+xml;base64,PHN2Zy8+';
    mockTabs = [
      { webview: { getWebContentsId: () => 7 }, favicon: GEAR },
      { webview: { getWebContentsId: () => 8 }, favicon: 'https://site.example/favicon.ico' },
    ];
    api.listSources.mockImplementation(() =>
      Promise.resolve({
        sources: [
          {
            kind: 'tab',
            id: 'tab:7',
            name: 'Settings',
            detail: 'freedom://settings',
            favicon: null,
          },
          { kind: 'tab', id: 'tab:8', name: 'Site', detail: 'site.example', favicon: null },
          { kind: 'tab', id: 'tab:9', name: 'Elsewhere', detail: 'other.example', favicon: null },
        ],
      })
    );
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    await Promise.resolve();
    await Promise.resolve();

    const rows = els['screen-share-pane'].querySelectorAll('.ui-list-row');
    expect(rows).toHaveLength(3);
    const icons = rows.map(
      (row) => row.querySelector('.screen-share-picker__favicon')?.src ?? null
    );
    // A remote URL is never shown, and a tab of another window keeps the globe.
    expect(icons).toEqual([GEAR, null, null]);
  });

  // #1585: cancelling GNOME's own screen picker showed a red "Freedom could
  // not list your screens". A dismissed system picker is no failure.
  const showPane = async (kind, result) => {
    api.listSources.mockImplementation((_id, k) =>
      Promise.resolve(k === kind ? result : { sources: [] })
    );
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    await Promise.resolve();
    dialog()
      .querySelectorAll('[role="tab"][data-kind]')
      .find((button) => button.dataset.kind === kind)
      .dispatch('click');
    for (let i = 0; i < 4; i++) await Promise.resolve();
    return els['screen-share-pane'];
  };

  test('a dismissed system picker says nothing was chosen, not that listing failed', async () => {
    const pane = await showPane('screen', { kind: 'screen', sources: [], dismissed: true });
    expect(pane.querySelector('.ui-callout--danger')).toBeNull();
    expect(pane.querySelector('.ui-empty-state__title').textContent).toBe('No screen chosen');
    expect(pane.querySelectorAll('.ui-empty-state__text').map((p) => p.textContent)).toEqual([
      'Switch panes and back to choose again, or share a tab.',
      'If no system dialog appeared, this desktop cannot share screens with Freedom.',
    ]);
  });

  // A slow portal failure also arrives as dismissed; the pane says what to
  // suspect when no dialog showed.
  test('a dismissed window pane names windows in both lines', async () => {
    const pane = await showPane('window', { kind: 'window', sources: [], dismissed: true });
    expect(pane.querySelector('.ui-empty-state__title').textContent).toBe('No window chosen');
    expect(pane.querySelectorAll('.ui-empty-state__text').map((p) => p.textContent)).toEqual([
      'Switch panes and back to choose again, or share a tab.',
      'If no system dialog appeared, this desktop cannot share windows with Freedom.',
    ]);
  });

  test('a real listing failure still shows the error', async () => {
    // The fake DOM has appendChild only; the callout appends its text.
    const proto = Object.getPrototypeOf(createElement('div'));
    const hadAppend = Object.prototype.hasOwnProperty.call(proto, 'append');
    if (!hadAppend) {
      proto.append = function append(...nodes) {
        for (const node of nodes) {
          this.appendChild(
            typeof node === 'string' ? createElement('span', { textContent: node }) : node
          );
        }
      };
    }
    try {
      const pane = await showPane('window', { kind: 'window', sources: [], error: true });
      expect(pane.querySelector('.ui-empty-state')).toBeNull();
      expect(pane.querySelector('.ui-callout__title').textContent).toBe(
        'Freedom could not list your windows'
      );
    } finally {
      if (!hadAppend) delete proto.append;
    }
  });

  test('a picker main withdraws is dropped, held or shown, unanswered', () => {
    open({ id: 1, guestId: 1, origin: 'https://a.example' });
    open({ id: 2, guestId: 2, origin: 'https://b.example' });

    api.handlers.onPickerClose({ id: 2 });
    api.handlers.onPickerClose({ id: 1 });
    expect(dialog().open).toBe(false);
    flushCloseEvents();
    jest.runOnlyPendingTimers();

    switchTab(2);
    expect(dialog().open).toBe(false);
    expect(api.respond).not.toHaveBeenCalled();
  });
});

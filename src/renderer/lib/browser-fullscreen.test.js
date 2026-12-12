/**
 * Browser full screen hides the chrome (#78): the renderer half. The main
 * process reports the window's state; this module flips the body class the
 * stylesheet hides the chrome on, hides an open sidebar and shows the exit
 * hint. Escape is left alone: it stays the page's and the chrome's.
 */

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

async function load({
  platform = 'linux',
  overrides = {},
  early = [],
  earlyToolbarsHidden = [],
  focused = null,
} = {}) {
  jest.resetModules();
  jest.useFakeTimers();

  const hint = createElement('div');
  hint.hidden = true;
  const dragSensor = createElement('div');
  const dragBar = createElement('div');
  const barToggle = createElement('button');
  const barTitle = createElement('span');
  const document = createDocument({
    elementsById: {
      'fullscreen-exit-hint': hint,
      'edge-sensor': dragSensor,
      'edge-bar': dragBar,
      'edge-bar-toggle': barToggle,
      'edge-bar-title': barTitle,
    },
  });
  global.document = document;
  // A toolbar holding one control, and where the keyboard is.
  const toolbar = createElement('header');
  const addressInput = createElement('input');
  addressInput.blur = jest.fn();
  toolbar.appendChild(addressInput);
  const pageControl = createElement('div');
  pageControl.blur = jest.fn();
  document.querySelector = jest.fn((selector) => (selector === '.toolbar' ? toolbar : null));
  document.activeElement =
    focused === 'address' ? addressInput : focused === 'other' ? pageControl : document.body;

  let onChange = null;
  let onToolbarsHidden = null;
  let onBar = null;
  const keydown = [];
  const electronAPI = {
    onFullscreenChanged: jest.fn((cb) => {
      onChange = cb;
    }),
    onToolbarsHiddenChanged: jest.fn((cb) => {
      onToolbarsHidden = cb;
    }),
    onEdgeBarChanged: jest.fn((cb) => {
      onBar = cb;
    }),
    revealEdgeBar: jest.fn(),
    foldEdgeBar: jest.fn(),
    dragEdgeBar: jest.fn(),
    maximizeWindow: jest.fn(),
    toggleToolbarsHidden: jest.fn(),
    toggleFullscreen: jest.fn(),
  };
  global.window = {
    electronAPI,
    addEventListener: jest.fn((type, handler) => {
      if (type === 'keydown') keydown.push(handler);
    }),
  };
  global.navigator = { platform: '', userAgent: '' };

  const shortcuts = await import('./shortcuts.js');
  shortcuts.configureShortcuts({ platform, overrides });
  const mod = await import('./browser-fullscreen.js');
  // index.js listens as soon as its script runs, before start-up's awaits.
  mod.listenForFullscreenChanges();
  early.forEach((state) => onChange(state));
  earlyToolbarsHidden.forEach((state) => onToolbarsHidden(state));
  const setSidebarConcealed = jest.fn();
  const closeMenus = jest.fn();
  let onTabs = null;
  const subscribeTabs = (listener) => {
    onTabs = listener;
  };
  mod.initBrowserFullscreen({ setSidebarConcealed, closeMenus, platform, subscribeTabs });

  const press = (init = {}) => {
    const event = {
      key: 'Escape',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      defaultPrevented: false,
      preventDefault: jest.fn(),
      ...init,
    };
    keydown.forEach((handler) => handler(event));
    return event;
  };

  return {
    mod,
    hint,
    dragSensor,
    dragBar,
    barToggle,
    barTitle,
    tabs: (list) => onTabs(list),
    bar: (state) => onBar(state),
    // The document's own pointer events (the fake keeps one handler a type).
    pointer: (type, event) => document.handlers[type]?.(event),
    body: document.body,
    electronAPI,
    setSidebarConcealed,
    closeMenus,
    addressInput,
    pageControl,
    change: (state) => onChange(state),
    toolbarsHidden: (state, nativeDrag) => onToolbarsHidden(state, nativeDrag),
    press,
  };
}

afterEach(() => {
  jest.useRealTimers();
  delete global.document;
  delete global.window;
  delete global.navigator;
});

describe('following the window into and out of full screen', () => {
  test('entering hides the chrome, the sidebar and any open menu; leaving restores', async () => {
    const t = await load();
    t.change(true);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(true);
    expect(t.mod.isBrowserFullscreen()).toBe(true);
    expect(t.setSidebarConcealed).toHaveBeenLastCalledWith(true);
    expect(t.closeMenus).toHaveBeenCalledTimes(1);

    t.change(false);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(false);
    expect(t.mod.isBrowserFullscreen()).toBe(false);
    expect(t.setSidebarConcealed).toHaveBeenLastCalledWith(false);
  });

  test('a repeated report of the same state changes nothing', async () => {
    const t = await load();
    t.change(false);
    expect(t.setSidebarConcealed).not.toHaveBeenCalled();
    t.change(true);
    t.change(true);
    expect(t.setSidebarConcealed).toHaveBeenCalledTimes(1);
    expect(t.closeMenus).toHaveBeenCalledTimes(1);
  });

  test('the exit hint names the live binding and goes away on its own', async () => {
    const t = await load();
    t.change(true);
    expect(t.hint.hidden).toBe(false);
    expect(t.hint.textContent).toBe('Press F11 to exit full screen');
    jest.advanceTimersByTime(t.mod.EXIT_HINT_MS);
    expect(t.hint.hidden).toBe(true);
  });

  test('the hint follows a remap and the platform format', async () => {
    const t = await load({ platform: 'darwin', overrides: { 'view.fullscreen': 'Cmd+Ctrl+F' } });
    t.change(true);
    expect(t.hint.textContent).toBe('Press ⌃⌘F to exit full screen');
  });

  test('leaving takes the hint down at once', async () => {
    const t = await load();
    t.change(true);
    t.change(false);
    expect(t.hint.hidden).toBe(true);
  });
});

// R2-M1: the toolbar folds away but stays focusable, and comes back while it
// holds focus (fullscreen.css), so Ctrl+L / a new tab's address bar can be
// typed into. Entering from inside it must not keep it on screen.
describe('focus on entering', () => {
  test('leaves the toolbar', async () => {
    const t = await load({ focused: 'address' });
    t.change(true);
    expect(t.addressInput.blur).toHaveBeenCalledTimes(1);
  });

  test('is left where it is when it is not in the toolbar', async () => {
    const t = await load({ focused: 'other' });
    t.change(true);
    expect(t.pageControl.blur).not.toHaveBeenCalled();
  });

  test('is left alone on leaving', async () => {
    const t = await load();
    t.change(true);
    document.activeElement = t.addressInput;
    t.change(false);
    expect(t.addressInput.blur).not.toHaveBeenCalled();
  });
});

describe('a report that arrives before start-up reaches init', () => {
  test('is held and applied on init, not lost', async () => {
    const t = await load({ early: [true] });
    expect(t.electronAPI.onFullscreenChanged).toHaveBeenCalledTimes(1);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(true);
    expect(t.setSidebarConcealed).toHaveBeenLastCalledWith(true);
    expect(t.hint.hidden).toBe(false);
  });

  test('only the latest one counts', async () => {
    const t = await load({ early: [true, false] });
    expect(t.body.classList.contains('browser-fullscreen')).toBe(false);
    expect(t.setSidebarConcealed).not.toHaveBeenCalled();
  });
});

describe('Escape', () => {
  test("is not claimed: it stays the page's and the chrome's (#78 review)", async () => {
    const t = await load();
    t.change(true);
    const event = t.press();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(t.electronAPI.toggleFullscreen).not.toHaveBeenCalled();
    expect(t.mod.isBrowserFullscreen()).toBe(true);
  });
});

describe('Hide toolbars', () => {
  test('hides the chrome as full screen does, with no hint in the shot', async () => {
    const t = await load({ platform: 'darwin' });
    t.toolbarsHidden(true);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(true);
    expect(t.body.classList.contains('browser-toolbars-hidden')).toBe(true);
    expect(t.mod.isToolbarsHidden()).toBe(true);
    expect(t.mod.isBrowserFullscreen()).toBe(false);
    expect(t.setSidebarConcealed).toHaveBeenLastCalledWith(true);
    expect(t.hint.hidden).toBe(true);

    t.toolbarsHidden(false);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(false);
    expect(t.body.classList.contains('browser-toolbars-hidden')).toBe(false);
    expect(t.setSidebarConcealed).toHaveBeenLastCalledWith(false);
  });

  test('full screen on top keeps the chrome hidden on the way back out', async () => {
    const t = await load();
    t.toolbarsHidden(true);
    t.change(true);
    expect(t.body.classList.contains('browser-toolbars-hidden')).toBe(false);
    expect(t.hint.textContent).toBe('Press F11 to exit full screen');
    t.change(false);
    expect(t.body.classList.contains('browser-fullscreen')).toBe(true);
    expect(t.body.classList.contains('browser-toolbars-hidden')).toBe(true);
    expect(t.setSidebarConcealed).toHaveBeenCalledTimes(1);
  });

  test('a report before init is held', async () => {
    const t = await load({ earlyToolbarsHidden: [true] });
    expect(t.body.classList.contains('browser-toolbars-hidden')).toBe(true);
  });

  test('pointing at the top edge asks main for the bar, only with the toolbars hidden', async () => {
    const t = await load();
    t.dragSensor.dispatch('mouseenter');
    expect(t.electronAPI.revealEdgeBar).not.toHaveBeenCalled();
    t.toolbarsHidden(true);
    t.dragSensor.dispatch('mouseenter');
    expect(t.electronAPI.revealEdgeBar).toHaveBeenCalledTimes(1);
  });

  // A frameless Linux window's resize border covers the sensor's top rows:
  // the chrome sees only the pointer leaving the document there (R2-M1).
  test('the pointer leaving the document at the very top asks for the bar too', async () => {
    const t = await load();
    t.pointer('mouseout', { relatedTarget: null, clientY: 0 });
    expect(t.electronAPI.revealEdgeBar).not.toHaveBeenCalled();
    t.toolbarsHidden(true);
    t.pointer('mouseout', { relatedTarget: null, clientY: 2 });
    expect(t.electronAPI.revealEdgeBar).toHaveBeenCalledTimes(1);
  });

  test('leaving lower down, or for another element, does not', async () => {
    const t = await load();
    t.toolbarsHidden(true);
    t.pointer('mouseout', { relatedTarget: null, clientY: 6 });
    t.pointer('mouseout', { relatedTarget: null, clientY: -3 });
    t.pointer('mouseout', { relatedTarget: t.dragSensor, clientY: 2 });
    expect(t.electronAPI.revealEdgeBar).not.toHaveBeenCalled();
  });

  test('the bar follows main: shown on reveal, folded the moment main says', async () => {
    const t = await load();
    t.toolbarsHidden(true);
    t.bar(true);
    expect(t.dragBar.classList.contains('revealed')).toBe(true);
    t.bar(false);
    expect(t.dragBar.classList.contains('revealed')).toBe(false);
  });

  test('a late reveal after showing the toolbars shows nothing', async () => {
    const t = await load();
    t.bar(true);
    expect(t.dragBar.classList.contains('revealed')).toBe(false);
  });

  test('showing the toolbars again takes the bar down at once', async () => {
    const t = await load();
    t.toolbarsHidden(true);
    t.bar(true);
    t.toolbarsHidden(false);
    expect(t.dragBar.classList.contains('revealed')).toBe(false);
  });

  test("the bar carries the active tab's title, live, its host while it has none", async () => {
    const t = await load();
    t.tabs([
      { title: 'Docs', url: 'https://docs.example.test/', isActive: false },
      { title: 'Swarm', url: 'https://swarm.example.test/', isActive: true },
    ]);
    expect(t.barTitle.textContent).toBe('Swarm');
    t.tabs([{ title: '', url: 'https://example.test/path?q=1', isActive: true }]);
    expect(t.barTitle.textContent).toBe('example.test');
    t.tabs([]);
    expect(t.barTitle.textContent).toBe('');
  });

  test('the bar title is never a file path, and carries no app suffix', async () => {
    const { mod } = await load();
    expect(mod.edgeBarTitle({ title: '', url: 'file:///Users/someone/page.html' })).toBe('');
    expect(mod.edgeBarTitle({ title: '  Inbox  ', url: 'https://mail.example.test/' })).toBe('Inbox');
    expect(mod.edgeBarTitle({ title: '', url: 'not a url' })).toBe('');
  });

  test("the bar's toggle shows the toolbars again", async () => {
    const t = await load();
    t.barToggle.dispatch('click');
    expect(t.electronAPI.toggleToolbarsHidden).toHaveBeenCalledTimes(1);
  });

  describe('dragging the bar', () => {
    const page = { closest: () => null };
    const toggleTarget = { closest: () => ({}) };

    test('reports start, moves and end; the pointer is captured', async () => {
      const t = await load();
      t.toolbarsHidden(true);
      t.bar(true);
      t.dragBar.setPointerCapture = jest.fn();
      t.dragBar.dispatch('pointermove', { target: page });
      t.dragBar.dispatch('pointerdown', { button: 0, pointerId: 7, target: page });
      t.dragBar.dispatch('pointermove', { target: page });
      t.dragBar.dispatch('pointermove', { target: page });
      t.dragBar.dispatch('pointerup', { target: page });
      t.dragBar.dispatch('lostpointercapture', { target: page });
      expect(t.dragBar.setPointerCapture).toHaveBeenCalledWith(7);
      expect(t.electronAPI.dragEdgeBar.mock.calls).toEqual([
        ['start'],
        ['move'],
        ['move'],
        ['end'],
      ]);
    });

    test('not from the toggle or another button', async () => {
      const t = await load();
      t.toolbarsHidden(true);
      t.dragBar.dispatch('pointerdown', { button: 0, target: toggleTarget });
      t.dragBar.dispatch('pointerdown', { button: 2, target: page });
      expect(t.electronAPI.dragEdgeBar).not.toHaveBeenCalled();
    });

    test('ends when the bar folds', async () => {
      const t = await load();
      t.toolbarsHidden(true);
      t.bar(true);
      t.dragBar.dispatch('pointerdown', { button: 0, target: page });
      t.toolbarsHidden(false);
      t.bar(false);
      expect(t.electronAPI.dragEdgeBar).toHaveBeenLastCalledWith('end');
    });

    test('a double click zooms the window, as on a title bar', async () => {
      const t = await load();
      t.dragBar.dispatch('dblclick', { target: page });
      t.dragBar.dispatch('dblclick', { target: toggleTarget });
      expect(t.electronAPI.maximizeWindow).toHaveBeenCalledTimes(1);
    });
  });

  // Wayland: main can neither read the cursor nor place the window, so the
  // bar is a native drag region and the chrome says when the pointer left.
  describe('on a Wayland session (a native drag region)', () => {
    const page = { closest: () => null };

    test('the bar is marked as a drag region, and only while main says so', async () => {
      const t = await load();
      t.toolbarsHidden(true, true);
      expect(t.dragBar.classList.contains('native-drag')).toBe(true);
      t.toolbarsHidden(true, false);
      expect(t.dragBar.classList.contains('native-drag')).toBe(false);
    });

    test('a press is left to the compositor: no drag through main, no extra zoom', async () => {
      const t = await load();
      t.toolbarsHidden(true, true);
      t.bar(true);
      t.dragBar.dispatch('pointerdown', { button: 0, pointerId: 1, target: page });
      t.dragBar.dispatch('pointermove', { target: page });
      t.dragBar.dispatch('dblclick', { target: page });
      expect(t.electronAPI.dragEdgeBar).not.toHaveBeenCalled();
      expect(t.electronAPI.maximizeWindow).not.toHaveBeenCalled();
    });

    // The bar is a drag region there: the chrome sees no pointer over it, so
    // its own mouseleave fires on reaching it from the toggle, and nothing
    // fires on leaving it for the page (R2-F2, measured with a real pointer).
    test('the bar folds when the pointer arrives anywhere outside it', async () => {
      const t = await load();
      t.toolbarsHidden(true, true);
      const webview = createElement('webview');
      t.pointer('mouseover', { target: webview });
      expect(t.electronAPI.foldEdgeBar).not.toHaveBeenCalled();
      t.bar(true);
      t.pointer('mouseover', { target: webview });
      expect(t.electronAPI.foldEdgeBar).toHaveBeenCalledTimes(1);
    });

    test('not when the pointer reaches the drag region, or the toggle on it', async () => {
      const t = await load();
      t.toolbarsHidden(true, true);
      t.bar(true);
      t.dragBar.appendChild(t.barToggle);
      t.dragBar.dispatch('mouseleave', { relatedTarget: null });
      t.pointer('mouseout', { target: t.barToggle, relatedTarget: null, clientY: 14 });
      t.pointer('mouseover', { target: t.barToggle });
      t.pointer('mouseover', { target: t.dragBar });
      expect(t.electronAPI.foldEdgeBar).not.toHaveBeenCalled();
    });

    test('elsewhere the chrome never folds it: main watches the cursor', async () => {
      const t = await load();
      t.toolbarsHidden(true);
      t.bar(true);
      t.dragBar.dispatch('mouseleave');
      t.pointer('mouseover', { target: createElement('webview') });
      expect(t.electronAPI.foldEdgeBar).not.toHaveBeenCalled();
    });
  });
});


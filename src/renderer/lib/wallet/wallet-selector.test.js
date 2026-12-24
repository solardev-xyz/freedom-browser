/**
 * Tests for the wallet selector's reload on main's "records changed"
 * broadcast (#1065): a Ledger sign that turns an old unchecked Safe owner
 * `matched` must drop the Safe owner warning without a manual reload.
 */

const { createDocument } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

afterEach(() => {
  global.window = originalWindow;
  global.document = originalDocument;
});

test('a wallet:records-changed broadcast reloads the stored wallet list (#1065)', async () => {
  jest.resetModules();
  const listeners = {};
  const SAFE = { index: 2000001, type: 'safe', name: 'Safe 1', address: '0x111' };
  const walletState = { derivedWallets: [], activeWalletIndex: SAFE.index, fullAddresses: {} };
  const refreshSafeStatusCard = jest.fn();
  global.document = createDocument();
  global.window = {
    addEventListener: jest.fn((event, handler) => {
      listeners[event] = handler;
    }),
    wallet: {
      getDerivedWallets: jest.fn(async () => ({
        success: true,
        wallets: [SAFE, { index: 1000001, type: 'ledger', addressCheck: 'matched' }],
      })),
      getActiveIndex: jest.fn(async () => ({ success: true, index: SAFE.index })),
    },
  };
  jest.doMock('./wallet-state.js', () => ({ walletState }));
  jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
  jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard }));

  const mod = await import('./wallet-selector.js');
  mod.initWalletSelector(jest.fn(), jest.fn(), jest.fn(), jest.fn());
  expect(window.wallet.getDerivedWallets).not.toHaveBeenCalled();

  listeners['wallet:records-changed']();
  await flushMicrotasks();

  expect(window.wallet.getDerivedWallets).toHaveBeenCalledTimes(1);
  expect(walletState.derivedWallets[1].addressCheck).toBe('matched');
  // The Safe card re-reads its owners from the reloaded list.
  expect(refreshSafeStatusCard).toHaveBeenCalled();
});

describe('the account menu closes like the chrome menus (#1624)', () => {
  async function openMenu({ modalOpen = false } = {}) {
    jest.resetModules();
    const { createElement } = require('../../../../test/helpers/fake-dom.js');
    const windowListeners = {};
    const selector = createElement('div', { id: 'wallet-selector' });
    const button = createElement('button', { id: 'wallet-selector-btn' });
    button.focus = jest.fn();
    const dropdown = createElement('div', { id: 'wallet-selector-dropdown' });
    // Laid out (on screen) unless a test takes its box away.
    dropdown.getClientRects = () => [{}];
    dropdown.classList.add('hidden');
    selector.appendChild(button);
    selector.appendChild(dropdown);
    // The panel the menu lives in: <aside id="sidebar"> > #sidebar-identity.
    const sidebar = createElement('aside', { classes: ['sidebar'] });
    sidebar.id = 'sidebar';
    const identity = createElement('div');
    identity.id = 'sidebar-identity';
    sidebar.appendChild(identity);
    identity.appendChild(selector);
    const list = createElement('div', { id: 'wallet-selector-list' });
    global.document = createDocument({
      elementsById: {
        'wallet-selector': selector,
        'wallet-selector-btn': button,
        'wallet-selector-dropdown': dropdown,
        'wallet-selector-list': list,
      },
    });
    global.document.querySelector = jest.fn((query) =>
      query === 'dialog[open]' && modalOpen ? {} : null
    );
    global.window = {
      addEventListener: jest.fn((event, handler) => {
        windowListeners[event] = handler;
      }),
    };
    jest.doMock('./wallet-state.js', () => ({
      walletState: { derivedWallets: [], activeWalletIndex: 0, fullAddresses: {} },
    }));
    jest.doMock('./wallet-utils.js', () => ({ escapeHtml: (text) => String(text) }));
    jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
    jest.doMock('./safe-status.js', () => ({ refreshSafeStatusCard: jest.fn() }));

    const mod = await import('./wallet-selector.js');
    mod.initWalletSelector(jest.fn(), jest.fn(), jest.fn(), jest.fn());
    button.dispatch('click');
    expect(dropdown.classList.contains('hidden')).toBe(false);
    const escape = () => {
      const event = { key: 'Escape', defaultPrevented: false };
      event.preventDefault = () => (event.defaultPrevented = true);
      document.handlers.keydown(event);
      return event;
    };
    return { dropdown, selector, button, escape, windowListeners, sidebar, identity };
  }

  test('Escape closes it, is consumed and hands the keyboard back to its button', async () => {
    const { dropdown, selector, button, escape } = await openMenu();
    expect(escape().defaultPrevented).toBe(true);
    expect(dropdown.classList.contains('hidden')).toBe(true);
    expect(selector.classList.contains('open')).toBe(false);
    expect(button.focus).toHaveBeenCalled();

    // Closed, the next Escape is not this menu's to consume.
    expect(escape().defaultPrevented).toBe(false);
  });

  test("Escape under a modal dialog is the dialog's, not the menu's", async () => {
    const { dropdown, escape } = await openMenu({ modalOpen: true });
    expect(escape().defaultPrevented).toBe(false);
    expect(dropdown.classList.contains('hidden')).toBe(false);
  });

  test.each([
    [
      'the sidebar is collapsed (view.toggleSidebar)',
      ({ sidebar }) => sidebar.classList.add('collapsed'),
    ],
    [
      'full screen conceals the sidebar',
      ({ sidebar }) => sidebar.classList.add('fullscreen-concealed'),
    ],
    ['a screen has taken the panel', ({ identity }) => identity.classList.add('hidden')],
    [
      // body.agent-first-mode sets the sidebar display:none (agent.css); no
      // class on the menu's ancestors changes, only its layout box goes away.
      'Agent-first mode hides the sidebar (no layout box)',
      ({ dropdown }) => (dropdown.getClientRects = () => []),
    ],
  ])('Escape is not consumed by a menu out of view: %s', async (_label, hide) => {
    const menu = await openMenu();
    hide(menu);
    const event = menu.escape();
    // navigation.js still gets the press (stops a loading page)...
    expect(event.defaultPrevented).toBe(false);
    // ...no focus goes to a hidden button, and the stale menu is closed.
    expect(menu.button.focus).not.toHaveBeenCalled();
    expect(menu.dropdown.classList.contains('hidden')).toBe(true);
    expect(menu.selector.classList.contains('open')).toBe(false);
  });

  test('closing the sidebar closes the menu with it', async () => {
    const { dropdown, selector } = await openMenu();
    document.handlers['sidebar-closed']();
    expect(dropdown.classList.contains('hidden')).toBe(true);
    expect(selector.classList.contains('open')).toBe(false);
  });

  test('a click into the page (the window blurs) closes it', async () => {
    const { dropdown, windowListeners } = await openMenu();
    windowListeners.blur();
    expect(dropdown.classList.contains('hidden')).toBe(true);
  });
});

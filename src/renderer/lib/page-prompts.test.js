/**
 * The chrome's side of main's page prompts (freedom-core design 0011, "The
 * prompt protocol"; PRQ-4, APS-1 to APS-3): main shows and decides every
 * prompt in the window's approvals panel; the chrome keeps the badges and
 * the count on main's open handles, refreshes its connection banners once a
 * prompt closes, and reports where its content area starts.
 */

const { createDocument, createElement } = require('../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;

async function load({ appBody = null } = {}) {
  jest.resetModules();
  const elements = { 'wallet-prompt-count': createElement('span') };
  elements['wallet-prompt-count'].classList.add('hidden');
  global.document = createDocument({ elementsById: elements });
  if (appBody) global.document.querySelector = (selector) => (selector === '.app-body' ? appBody : null);
  const windowListeners = {};
  const listeners = {};
  global.window = {
    pagePrompts: {
      onPending: (fn) => (listeners.pending = fn),
      onClosed: (fn) => (listeners.closed = fn),
      onPanelVisible: (fn) => (listeners.panelVisible = fn),
      anchor: jest.fn(),
    },
    addEventListener: (type, fn) => (windowListeners[type] = fn),
  };
  const banners = { dapp: jest.fn(async () => {}), swarm: jest.fn(async () => {}), radicle: jest.fn(async () => {}) };
  jest.doMock('./wallet/dapp-connect.js', () => ({ updateConnectionBanner: banners.dapp }));
  jest.doMock('./wallet/swarm-connect.js', () => ({ updateSwarmConnectionBanner: banners.swarm }));
  jest.doMock('./wallet/radicle-connection.js', () => ({ refreshRadicleConnection: banners.radicle }));
  const tabs = { setWalletPromptCounts: jest.fn(), setPanelVisible: jest.fn() };
  jest.doMock('./tabs.js', () => tabs);

  const prompts = await import('./page-prompts.js');
  prompts.initPagePrompts();
  return { windowListeners, elements, listeners, tabs, banners };
}

describe('page prompts in the chrome (0011 PRQ-4, APS)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('the badges and the count follow open handles until page:prompt-closed', async () => {
    const env = await load();
    const count = env.elements['wallet-prompt-count'];
    env.listeners.pending({ handle: 'h1', guest: 3 });
    env.listeners.pending({ handle: 'h2', guest: 4 });
    env.listeners.pending({ handle: 'h3', guest: 4 });
    expect([...env.tabs.setWalletPromptCounts.mock.calls.at(-1)[0]]).toEqual([
      [3, 1],
      [4, 2],
    ]);
    expect(count.textContent).toBe('3');
    expect(count.classList.contains('hidden')).toBe(false);
    env.listeners.closed({ handle: 'h2', reason: 'expired' });
    env.listeners.closed({ handle: 'h1', reason: 'navigated' });
    expect([...env.tabs.setWalletPromptCounts.mock.calls.at(-1)[0]]).toEqual([[4, 1]]);
    expect(count.textContent).toBe('1');
    env.listeners.closed({ handle: 'h3', reason: 'decided' });
    expect(count.classList.contains('hidden')).toBe(true);
    // A malformed message changes nothing.
    env.listeners.pending({ handle: 5, guest: 'x' });
    expect(count.classList.contains('hidden')).toBe(true);
  });

  test('a closed prompt refreshes the connection banners: its decision may have connected a site', async () => {
    const env = await load();
    env.listeners.closed({ handle: 'h1', reason: 'decided' });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(env.banners.dapp).toHaveBeenCalled();
    expect(env.banners.swarm).toHaveBeenCalled();
    expect(env.banners.radicle).toHaveBeenCalled();
  });

  test("main's panels at the panel's place go to the layout, and nothing malformed does", async () => {
    const env = await load();
    env.listeners.panelVisible({ panel: 'approvals', visible: true });
    env.listeners.panelVisible({ panel: 'phone', visible: 'yes' });
    expect(env.tabs.setPanelVisible.mock.calls).toEqual([['approvals', true]]);
  });
});

describe('the content area\'s top, for the approvals panel', () => {
  test('reported at init and whenever it moves, once per change', async () => {
    let top = 85.4;
    const appBody = { getBoundingClientRect: () => ({ top }) };
    const env = await load({ appBody });
    const { anchor } = global.window.pagePrompts;
    expect(anchor.mock.calls).toEqual([[85]]);
    env.windowListeners.resize();
    expect(anchor).toHaveBeenCalledTimes(1);
    top = 113;
    env.windowListeners.resize();
    expect(anchor.mock.calls).toEqual([[85], [113]]);
  });
});

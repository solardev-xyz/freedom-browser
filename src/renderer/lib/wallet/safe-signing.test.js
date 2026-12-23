/**
 * Tests for the Safe signing board: main's prompts for a page's Safe message
 * and Safe send, the executor's fee, and the fencing of a board's in-flight
 * continuations once main has taken its prompt down.
 */

const { createDocument, createElement } = require('../../../../test/helpers/fake-dom.js');

const originalWindow = global.window;
const originalDocument = global.document;
const originalCustomEvent = global.CustomEvent;

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
};

/** A promise whose settlement the test controls (a held IPC reply). */
const deferred = () => {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const loadBoard = async () => {
  jest.resetModules();

  const walletMocks = {};

  const identityView = createElement('div');
  global.window = {
    wallet: walletMocks,
    ledger: { getAccounts: jest.fn(async () => ({ success: false })) },
    dispatchEvent: jest.fn(),
  };
  global.CustomEvent = class CustomEvent {
    constructor(type, options) {
      this.type = type;
      this.detail = options?.detail;
    }
  };

  const screen = createElement('div', { classes: ['hidden'] });
  const elementsById = {
    'sidebar-safe-signing': screen,
    'safe-signing-back': createElement('button'),
    'safe-signing-title': createElement('h3'),
    'safe-signing-content': createElement('div'),
  };
  global.document = createDocument({ elementsById });

  // The sidebar's turn: one more each time a screen takes it.
  const sidebar = { turn: 0 };
  const hideAllSubscreens = jest.fn();
  const hiders = [];
  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView },
    registerScreenHider: jest.fn((fn) => hiders.push(fn)),
    hideAllSubscreens,
    currentSidebarTurn: jest.fn(() => sidebar.turn),
    takeSidebar: jest.fn(() => { sidebar.turn += 1; identityView.classList.add('hidden'); return true; }),
  }));
  jest.doMock('./wallet-utils.js', () => ({
    escapeHtml: (text) => String(text ?? ''),
    truncateAddress: (address) => String(address ?? ''),
    formatRawTokenBalance: () => '0',
    walletRecord: jest.fn((index) => ({ name: `Account ${index}`, type: 'mnemonic' })),
    timeAgo: () => 'Just now',
  }));
  jest.doMock('./balance-display.js', () => ({ refreshBalances: jest.fn() }));
  jest.doMock('./vault-unlock.js', () => ({ showVaultUnlock: jest.fn() }));

  const mod = await import('./safe-signing.js');
  mod.initSafeSigning();

  const flight = await import('./signature-flight.js');
  return { mod, screen, identityView, walletMocks, sidebar, hideAllSubscreens, hiders, flight, ledger: global.window.ledger };
};

// Design 0005, A, and design 0016 (SAFE-3, the plan's point 8): the core
// judges the executor's fee. One that needs the user stops before signing;
// the board shows the core's verdict and confirms the ask main holds for it
// by its ID, nothing minted.
describe('safe signing board — main runs it in the approvals panel (0011 APS-3b)', () => {
  afterEach(() => {
    global.window = originalWindow;
    global.document = originalDocument;
    global.CustomEvent = originalCustomEvent;
    jest.restoreAllMocks();
  });

  async function loadPanelBoard(answer) {
    const env = await loadBoard();
    // Main answers once the board is open; its end comes by its id.
    const reply = deferred();
    Object.assign(env.walletMocks, {
      safeBoard: jest.fn(async () => ({ success: true, opened: true, boardId: 'board-1' })),
      safeBoardEnd: jest.fn(() => reply.promise),
      safeState: jest.fn(),
    });
    return { ...env, reply, answer };
  }

  const events = () => global.window.dispatchEvent.mock.calls.map(([event]) => [event.type, event.detail]);

  // The chrome has no route to sign, execute or discard (preload.test.js):
  // it only opens main's board, and reads nothing first.
  test('the opener asks main, and goes on once main says the board opened', async () => {
    const env = await loadPanelBoard();
    await expect(env.mod.openSafeSigningBoard(5)).resolves.toEqual({ opened: true, error: null });
    expect(env.walletMocks.safeBoard).toHaveBeenCalledWith(5);
    expect(env.walletMocks.safeBoardEnd).toHaveBeenCalledWith('board-1');
    expect(env.walletMocks.safeState).not.toHaveBeenCalled();
    expect(env.screen.classList.contains('hidden')).toBe(true);
    // Left in the panel: the listeners hear the board is closed.
    env.reply.resolve({ success: true, outcome: { outcome: 'parked' } });
    await flushMicrotasks();
    expect(events()).toEqual([['wallet:safe-signing-closed', undefined]]);
    expect(env.screen.classList.contains('hidden')).toBe(true);
  });

  test('executed in the panel: the summary with the explorer link, and the event the listeners wait on', async () => {
    const env = await loadPanelBoard();
    await env.mod.openSafeSigningBoard(5);
    env.reply.resolve({
      success: true,
      outcome: {
        outcome: 'executed',
        safeTxHash: '0xsafetx',
        display: { toAddress: '0xabc', formattedAmount: '1', symbol: 'xDAI' },
        executed: { hash: '0xexec', explorerUrl: 'https://gnosisscan.io/tx/0xexec' },
      },
    });
    await flushMicrotasks();
    expect(env.screen.classList.contains('hidden')).toBe(false);
    expect(global.document.getElementById('safe-signing-title').textContent).toBe('Transaction sent');
    expect(global.document.getElementById('safe-signing-content').innerHTML).toContain('https://gnosisscan.io/tx/0xexec');
    expect(events()).toEqual([['wallet:safe-executed', { safeIndex: 5, safeTxHash: '0xsafetx', hash: '0xexec' }]]);
  });

  // Codex round 19 on #1599, finding 8: the summary of an executed send
  // takes the sidebar only if nobody took it since the board opened, and
  // never over a live device confirmation (which used to throw, unseen).
  const EXECUTED = {
    success: true,
    outcome: {
      outcome: 'executed',
      safeTxHash: '0xsafetx',
      display: { toAddress: '0xabc', formattedAmount: '1', symbol: 'xDAI' },
      executed: { hash: '0xexec', explorerUrl: 'https://gnosisscan.io/tx/0xexec' },
    },
  };

  // Codex's third review of #1599: a summary shown, then taken down by
  // another screen, still does its close's work.
  test("an executed summary taken down by another screen: the pending row hears it, and the balances are read again", async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const env = await loadPanelBoard();
      await env.mod.openSafeSigningBoard(5);
      env.reply.resolve(EXECUTED);
      await flushMicrotasks();
      expect(env.screen.classList.contains('hidden')).toBe(false);
      global.window.dispatchEvent.mockClear();
      env.hiders.forEach((hide) => hide());
      expect(env.screen.classList.contains('hidden')).toBe(true);
      expect(events()).toEqual([['wallet:safe-signing-closed', undefined]]);
      const { refreshBalances } = await import('./balance-display.js');
      jest.advanceTimersByTime(3000);
      expect(refreshBalances).toHaveBeenCalled();
      // The home stays hidden behind the screen that took over.
      expect(env.identityView.classList.contains('hidden')).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('executed with its summary held back: the balances are still read again', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    try {
      const env = await loadPanelBoard();
      await env.mod.openSafeSigningBoard(5);
      env.sidebar.turn += 1; // another screen took the sidebar
      env.reply.resolve(EXECUTED);
      await flushMicrotasks();
      expect(env.screen.classList.contains('hidden')).toBe(true);
      const { refreshBalances } = await import('./balance-display.js');
      expect(refreshBalances).not.toHaveBeenCalled();
      jest.advanceTimersByTime(3000);
      expect(refreshBalances).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('executed after another screen took the sidebar: no summary over it, the event all the same', async () => {
    const env = await loadPanelBoard();
    await env.mod.openSafeSigningBoard(5);
    env.sidebar.turn += 1; // a Send the user started meanwhile
    env.reply.resolve(EXECUTED);
    await flushMicrotasks();
    expect(env.screen.classList.contains('hidden')).toBe(true);
    expect(env.hideAllSubscreens).not.toHaveBeenCalled();
    // With no summary to close, the pending row still hears the board is
    // done (#1599), as it does from a summary's close.
    expect(events()).toEqual([
      ['wallet:safe-executed', { safeIndex: 5, safeTxHash: '0xsafetx', hash: '0xexec' }],
      ['wallet:safe-signing-closed', undefined],
    ]);
  });

  test('executed while a device confirmation owns the sidebar: no summary, no throw, the event all the same', async () => {
    const env = await loadPanelBoard();
    await env.mod.openSafeSigningBoard(5);
    const token = {};
    env.flight.beginSignatureFlight(token);
    env.reply.resolve(EXECUTED);
    await flushMicrotasks();
    expect(env.screen.classList.contains('hidden')).toBe(true);
    expect(env.hideAllSubscreens).not.toHaveBeenCalled();
    expect(events()).toEqual([
      ['wallet:safe-executed', { safeIndex: 5, safeTxHash: '0xsafetx', hash: '0xexec' }],
      ['wallet:safe-signing-closed', undefined],
    ]);
    env.flight.endSignatureFlight(token);
  });

  // #1599: a board main couldn't open is said so, not taken for an open one.
  test("a board main couldn't open: the opener hears so, and no end is waited for", async () => {
    const env = await loadPanelBoard();
    env.walletMocks.safeBoard.mockResolvedValueOnce({ success: true, opened: false, outcome: { outcome: 'no-window' } });
    await expect(env.mod.openSafeSigningBoard(5)).resolves.toEqual({ opened: false, error: null });
    await flushMicrotasks();
    expect(env.walletMocks.safeBoardEnd).not.toHaveBeenCalled();
    expect(events()).toEqual([['wallet:safe-signing-closed', undefined]]);
  });

  test('a refusal from main: not opened, and why', async () => {
    const env = await loadPanelBoard();
    env.walletMocks.safeBoard.mockResolvedValueOnce({ success: false, opened: false, error: 'Too many prompts' });
    await expect(env.mod.openSafeSigningBoard(5)).resolves.toEqual({ opened: false, error: 'Too many prompts' });
  });

  test('a board that executed with no prompt needed answers opened with its outcome: the summary, no end asked', async () => {
    const env = await loadPanelBoard();
    env.walletMocks.safeBoard.mockResolvedValueOnce({ success: true, opened: true, ...EXECUTED });
    await expect(env.mod.openSafeSigningBoard(5)).resolves.toEqual({ opened: true, error: null });
    await flushMicrotasks();
    expect(env.walletMocks.safeBoardEnd).not.toHaveBeenCalled();
    expect(env.screen.classList.contains('hidden')).toBe(false);
  });

  test('discarded in the panel: the discard event, then closed', async () => {
    const env = await loadPanelBoard();
    await env.mod.openSafeSigningBoard(5);
    env.reply.resolve({ success: true, outcome: { outcome: 'discarded', safeTxHash: '0xsafetx' } });
    await flushMicrotasks();
    expect(events()).toEqual([
      ['wallet:safe-discarded', { safeIndex: 5, safeTxHash: '0xsafetx' }],
      ['wallet:safe-signing-closed', undefined],
    ]);
  });
});

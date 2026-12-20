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

  const walletMocks = {
    safeMessageState: jest.fn(async () => ({ success: false, error: 'no session' })),
    safeMessageSign: jest.fn(async () => ({ success: false, error: 'no session' })),
    safeMessageCancel: jest.fn(async () => ({ success: true })),
  };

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

  jest.doMock('./wallet-state.js', () => ({
    walletState: { identityView },
    registerScreenHider: jest.fn(),
    hideAllSubscreens: jest.fn(),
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

  return { mod, screen, identityView, walletMocks, ledger: global.window.ledger };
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
    const reply = deferred();
    Object.assign(env.walletMocks, {
      safeBoard: jest.fn(() => reply.promise),
      safeState: jest.fn(),
      safeSign: jest.fn(),
      safeExecute: jest.fn(),
      safeCancelPending: jest.fn(),
    });
    return { ...env, reply, answer };
  }

  const events = () => global.window.dispatchEvent.mock.calls.map(([event]) => [event.type, event.detail]);

  test('the opener asks main and goes on at once; the chrome signs, executes and discards nothing itself', async () => {
    const env = await loadPanelBoard();
    await env.mod.openSafeSigningBoard(5);
    expect(env.walletMocks.safeBoard).toHaveBeenCalledWith(5);
    for (const call of ['safeState', 'safeSign', 'safeExecute', 'safeCancelPending']) expect(env.walletMocks[call]).not.toHaveBeenCalled();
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

/**
 * wallet-ipc's Safe-send handlers (freedom-core design 0016, SAFE-3's PR
 * 4a): the chrome's confirmation of its own Safe send is the core's
 * (prepared, approved, minted: `confirmSafeSend`) and its send a proposal
 * (`proposeSafeSend`); every later step is the panel's board, with no
 * route of the chrome's own; the legacy safe-send and an executor-send are
 * never minted. What the core's path does is
 * safe/core-sends.test.js's.
 */

// The wallet's token snapshot (token-registry.js, freedom-core #784): every
// token a send names is current, but where a test says otherwise
// (`mockAssets.current`). The check's own cases: wallet-ipc.test.js.
const mockAssets = { current: () => true };
jest.mock('../token-registry', () => ({
  ...jest.requireActual('../token-registry'),
  assetCurrent: (...args) => mockAssets.current(...args),
}));

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn() },
  webContents: { fromId: jest.fn(() => null) },
  // A chrome's window, by its webContents (`windowId` on the test's fakes).
  BrowserWindow: {
    fromWebContents: jest.fn((contents) =>
      Number.isInteger(contents?.windowId) ? { id: contents.windowId, webContents: contents, isDestroyed: () => false } : null
    ),
  },
}));
jest.mock('qrcode', () => ({}));
jest.mock('./balance-service', () => ({}));
jest.mock('./chains', () => ({}));
jest.mock('./provider-manager', () => ({}));
jest.mock('./transaction-service', () => ({ namesOwnFees: () => true }));
jest.mock('./tx-recorder', () => ({ signAndRecord: jest.fn(), KINDS: { WALLET_SEND: 'wallet-send' } }));
jest.mock('../identity-manager', () => ({
  getActiveWalletIndex: jest.fn(() => 0),
  getWalletRecord: (index) =>
    index === 7
      ? { index, type: 'safe', address: '0x' + '77'.repeat(20) }
      : index === 6
        ? { index, type: 'remote', address: '0x' + '66'.repeat(20) }
        : null,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));
jest.mock('./rpc-manager', () => ({ retiredApiKeys: () => [] }));
jest.mock('../networks/network-registry', () => ({
  withoutApiKeys: (text) => String(text),
  // Freedom sends on every chain in these tests (freedom-browser #1665).
  chainSendable: () => true,
  assertChainSendable: () => {},
}));
jest.mock('./signers', () => ({ getSigner: jest.fn() }));
jest.mock('./dapp-permissions', () => ({ getPermission: jest.fn(() => null), getSigningAutoApprove: jest.fn(() => false) }));
jest.mock('../ens-resolver', () => ({ resolveEnsContent: jest.fn() }));
jest.mock('./safe/core-accounts', () => ({ activateSafe: jest.fn(), DEPLOY_CHAIN_ID: 100 }));
jest.mock('./auto-approve-pause', () => ({
  transactionAutoApprovePaused: jest.fn(async () => false),
  takeSiteTurn: jest.fn(async () => () => {}),
  sitePaymentWaiting: jest.fn(async () => false),
}));
jest.mock('./safe/safe-transactions', () => ({
  confirmSafeSend: jest.fn(),
  proposeSafeSend: jest.fn(),
  signSafePending: jest.fn(async () => ({ collected: 2 })),
  executeSafePending: jest.fn(async () => ({ status: 'awaiting' })),
  cancelSafeSend: jest.fn(async () => {}),
  getSafeSendState: jest.fn(() => null),
  getAllSafeSendStates: jest.fn(() => []),
  getPendingSetAside: jest.fn(() => null),
}));
// The window's approvals document (wallet-approvals.js): each test's own.
let mockWalletApprovals = { confirm: jest.fn() };
// The wallet's board service, as each test sets it.
let mockBoards = null;
jest.mock('../approvals/safe-boards', () => ({ getSafeBoards: () => mockBoards }));
jest.mock('../approvals/wallet-approvals', () => ({
  ...jest.requireActual('../approvals/wallet-approvals'),
  getWalletApprovals: () => mockWalletApprovals,
}));
const mockApprovals = require('../../../test/helpers/simulated-approvals').simulatedApprovals();
jest.mock('../core/vault-backend', () => ({ vaultBackend: { approval: mockApprovals.approval } }));

const { ipcMain } = require('electron');
const { registerWalletIpc } = require('./wallet-ipc');
const transactions = require('./safe/safe-transactions');
const confirmations = require('./signing-confirmation');

const TO = '0x2222222222222222222222222222222222222222';
const SAFE_TX = { to: TO, value: '5', data: '0x' };
const PAYLOAD = { tx: SAFE_TX, chainId: 100 };
const CHROME = { id: 41 };
const SHOWN = '0x' + 'cd'.repeat(32);
const BOARD = { safeIndex: 7, safeTxHash: SHOWN, collected: 1, threshold: 2 };
let handlers;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  confirmations._reset();
  mockApprovals.reset();
  mockWalletApprovals = { confirm: jest.fn() };
  for (const fn of Object.values(transactions)) fn.mockClear();
  ipcMain.handle.mockClear();
  registerWalletIpc();
  handlers = Object.fromEntries(ipcMain.handle.mock.calls.map(([channel, fn]) => [channel, fn]));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('on the core', () => {
  test("the chrome's confirmation of its Safe send is the core's: prepared, approved in the window's panel, minted", async () => {
    mockWalletApprovals = { confirm: jest.fn() };
    transactions.confirmSafeSend.mockResolvedValue({ approved: true, token: 'tok', expiresAt: 9 });
    const result = await handlers['wallet:confirm-signing']({ sender: CHROME }, 'safe-send', 7, PAYLOAD);
    expect(result).toEqual({ success: true, token: 'tok', expiresAt: 9 });
    expect(transactions.confirmSafeSend).toHaveBeenCalledWith({
      sender: CHROME,
      safeIndex: 7,
      request: PAYLOAD,
      approvals: mockWalletApprovals,
      // The asset check of the SafeTx the core builds, before the prompt,
      // while it is up and before the core mints (freedom-core #784).
      assetCheck: expect.any(Function),
    });
    // Main minted nothing of its own: the legacy form never.
    expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
  });

  // freedom-core #784: the Safe send's amount in a token's units is asked
  // only while that token is the wallet's, and minted only while it still
  // is; judged against the SafeTx the core built (Codex on
  // freedom-browser #1663, B1 and B4): an ERC-20 transfer there is that
  // token, a call without one the native currency.
  test("a Safe send whose token changed, or that moves another asset than named: refused with ASSET_CHANGED", async () => {
    const xdai = { chainId: 100, address: null, decimals: 18, symbol: 'xDAI' };
    const USDC = '0xDDAfbb505ad214D7b80b1f830fcCc89B60fb7A83';
    const usdc = { chainId: 100, address: USDC, decimals: 6, symbol: 'USDC' };
    // The core's SafeTx, as safe/core-sends.js hands it to the check.
    const built = (tx) => ({ chainId: 100, safeTx: { ...tx, operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', nonce: 3 }, safeTxHash: SHOWN });
    const transfer = { to: USDC, value: '0', data: `0xa9059cbb${'0'.repeat(24)}${TO.slice(2)}${'0'.repeat(58)}0f4240` };
    // The token registry's check, its contract part as token-registry.js has it.
    let current = true;
    mockAssets.current = jest.fn((asset, { contract }) =>
      current && (contract === null ? asset?.address === null : asset?.address?.toLowerCase() === String(contract).toLowerCase())
    );
    try {
      const outcomes = [];
      transactions.confirmSafeSend.mockImplementation(async ({ request, assetCheck }) => {
        assetCheck(built(request.tx));
        return { approved: true, token: 'tok', expiresAt: 9 };
      });
      const ask = (tx, asset) => handlers['wallet:confirm-signing']({ sender: CHROME }, 'safe-send', 7, { tx, chainId: 100 }, { asset });
      outcomes.push(await ask(SAFE_TX, xdai));
      outcomes.push(await ask(transfer, usdc));
      // ERC-20 transfer data named as the native currency, and the reverse.
      outcomes.push(await ask(transfer, xdai));
      outcomes.push(await ask(SAFE_TX, usdc));
      // The token changed (its decimals, say) since the review.
      current = false;
      outcomes.push(await ask(transfer, usdc));
      expect(outcomes.map((outcome) => outcome.success ? 'ok' : outcome.code)).toEqual(['ok', 'ok', 'ASSET_CHANGED', 'ASSET_CHANGED', 'ASSET_CHANGED']);
      expect(mockAssets.current).toHaveBeenCalledWith(xdai, { chainId: 100, contract: USDC });
      expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
    } finally {
      mockAssets.current = () => true;
      transactions.confirmSafeSend.mockReset();
    }
  });

  test('a refusal keeps its code: the panel\'s, the core\'s, and a locked vault as VAULT_LOCKED', async () => {
    transactions.confirmSafeSend.mockResolvedValueOnce({ approved: false, error: 'User rejected the request', code: 'USER_REJECTED' });
    expect(await handlers['wallet:confirm-signing']({}, 'safe-send', 7, PAYLOAD)).toEqual({
      success: false,
      error: 'User rejected the request',
      code: 'USER_REJECTED',
    });
    transactions.confirmSafeSend.mockRejectedValueOnce(Object.assign(new Error("Freedom couldn't verify this Safe"), { code: 'SAFE_UNVERIFIED' }));
    expect(await handlers['wallet:confirm-signing']({}, 'safe-send', 7, PAYLOAD)).toEqual({
      success: false,
      error: "Freedom couldn't verify this Safe",
      code: 'SAFE_UNVERIFIED',
    });
    // As the vault backend gives the core's `vault_locked` (key-store-messages.js).
    transactions.confirmSafeSend.mockRejectedValueOnce(Object.assign(new Error('Vault is locked'), { code: 'vault_locked' }));
    expect(await handlers['wallet:confirm-signing']({}, 'safe-send', 7, PAYLOAD)).toMatchObject({ success: false, code: 'VAULT_LOCKED' });
  });

  test("a site's Safe send is refused first: nothing prepared", async () => {
    const result = await handlers['wallet:confirm-signing']({}, 'safe-send', 7, { ...PAYLOAD, origin: 'https://app.example' });
    expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
    const sent = await handlers['wallet:safe-send']({}, 7, SAFE_TX, { site: 'https://app.example' }, 100, { confirmation: 'tok' });
    expect(sent).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
    expect(transactions.confirmSafeSend).not.toHaveBeenCalled();
    expect(transactions.proposeSafeSend).not.toHaveBeenCalled();
  });

  test('the send is a proposal of the token\'s SafeTx: no reservation or spend of main\'s own', async () => {
    transactions.proposeSafeSend.mockResolvedValue(BOARD);
    const display = { toAddress: TO, amount: '5' };
    const authorization = { confirmation: 'tok' };
    const result = await handlers['wallet:safe-send']({}, 7, SAFE_TX, display, 100, authorization);
    expect(result).toEqual({ success: true, state: BOARD });
    expect(transactions.proposeSafeSend).toHaveBeenCalledWith({ safeIndex: 7, tx: SAFE_TX, chainId: 100, display, authorization });
    expect(mockApprovals.calls).toEqual([]);
    transactions.proposeSafeSend.mockRejectedValueOnce(Object.assign(new Error('already waiting'), { code: 'SAFE_PENDING_EXISTS' }));
    expect(await handlers['wallet:safe-send']({}, 7, SAFE_TX, display, 100, authorization)).toMatchObject({
      success: false,
      code: 'SAFE_PENDING_EXISTS',
    });
  });

  // Every step after the proposal (an owner's signature, the execution, a
  // discard) is decided on the board in the window's approvals panel
  // (`wallet:safe-board`, approvals/safe-boards.js): the chrome has no
  // route of its own to any of them, for a SafeTx or a SafeMessage.
  test('the chrome signs, executes and discards no SafeTx or SafeMessage itself: only the board does', () => {
    for (const channel of [
      'wallet:safe-sign',
      'wallet:safe-execute',
      'wallet:safe-cancel-pending',
      'wallet:safe-message-sign',
      'wallet:safe-message-state',
      'wallet:safe-message-cancel',
    ]) {
      expect(handlers).not.toHaveProperty([channel]);
    }
    const safeChannels = Object.keys(handlers).filter((channel) => channel.startsWith('wallet:safe-')).sort();
    expect(safeChannels).toEqual(['wallet:safe-board', 'wallet:safe-board-end', 'wallet:safe-pending-list', 'wallet:safe-send', 'wallet:safe-state']);
  });

  test("an executor's fee is never minted by main (SAFE-3's PR 7: the core mints executor-send itself)", async () => {
    const offer = { chainId: 100, to: '0x' + '77'.repeat(20), value: '0', data: '0x', gasLimit: '21000', gasPrice: '1000000000' };
    expect(await handlers['wallet:confirm-signing']({}, 'executor-send', 0, offer)).toEqual({
      success: false,
      error: "This fee is confirmed through the identity core's own offer: nothing was minted",
      code: confirmations.NOT_CONFIRMED,
    });
    expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
  });

  test("the pending list and a Safe's state are the core's board, read", async () => {
    transactions.getAllSafeSendStates.mockResolvedValueOnce([BOARD]);
    // No damaged file set aside: nothing more to say (main's #1086).
    expect(await handlers['wallet:safe-pending-list']({})).toEqual({ success: true, states: [BOARD], storeNotice: null });
    // A damaged file the board's answer named: where it is now (#1086).
    transactions.getAllSafeSendStates.mockResolvedValueOnce([BOARD]);
    transactions.getPendingSetAside.mockReturnValueOnce('safe-pending.json.unreadable');
    const listed = await handlers['wallet:safe-pending-list']({});
    expect(listed).toMatchObject({ success: true, states: [BOARD] });
    expect(listed.storeNotice.message).toContain('safe-pending.json.unreadable');
    expect(listed.storeNotice.message).toContain('may still hold collected signatures');
    transactions.getSafeSendState.mockResolvedValueOnce(BOARD);
    expect(await handlers['wallet:safe-state']({}, 7)).toEqual({ success: true, state: BOARD });
  });
});

describe('the legacy safe-send is gone', () => {
  test("never minted for the chrome: its send goes to the core's prepare, and main issues nothing itself", async () => {
    transactions.confirmSafeSend.mockResolvedValueOnce({ approved: false, error: 'not verified', code: 'SAFE_UNVERIFIED' });
    const minted = await handlers['wallet:confirm-signing']({}, 'safe-send', 7, PAYLOAD);
    expect(minted).toMatchObject({ success: false, code: 'SAFE_UNVERIFIED' });
    expect(transactions.confirmSafeSend).toHaveBeenCalledWith(expect.objectContaining({ safeIndex: 7, request: PAYLOAD }));
    expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
  });

  test('the built form binds the SafeTx the core built, never a call alone', () => {
    expect(() => confirmations.bindingFor('safe-send', 7, PAYLOAD)).toThrow();
  });
});

// #1599: the board answers as soon as it has opened, or couldn't; how it
// ended comes from wallet:safe-board-end, for the window that opened it.
describe('the wallet board: opened, then ended', () => {
  const WINDOW = { id: 41, windowId: 3, once: jest.fn() };
  const settled = async (promise) => {
    const marker = {};
    return (await Promise.race([promise, new Promise((resolve) => setImmediate(() => resolve(marker)))])) !== marker;
  };

  test('answers once its first prompt is in the panel, with an id whose end comes later', async () => {
    let opened;
    let finish;
    mockBoards = {
      openWalletBoard: jest.fn((_windowId, _safeIndex, { onOpened }) => {
        opened = onOpened;
        return new Promise((resolve) => (finish = resolve));
      }),
    };
    const answer = handlers['wallet:safe-board']({ sender: WINDOW }, 7);
    expect(await settled(answer)).toBe(false);
    expect(mockBoards.openWalletBoard).toHaveBeenCalledWith(3, 7, expect.any(Object));
    opened();
    const open = await answer;
    expect(open).toEqual({ success: true, opened: true, boardId: expect.any(String) });
    const ending = handlers['wallet:safe-board-end']({ sender: WINDOW }, open.boardId);
    expect(await settled(ending)).toBe(false);
    finish({ outcome: 'parked' });
    await expect(ending).resolves.toEqual({ success: true, outcome: { outcome: 'parked' } });
    // Once, and only for the window that opened it.
    await expect(handlers['wallet:safe-board-end']({ sender: WINDOW }, open.boardId)).resolves.toMatchObject({ success: false });
  });

  test('the end, once collected, leaves no listener on the window', async () => {
    const sender = { id: 41, windowId: 3, once: jest.fn(), removeListener: jest.fn() };
    let opened;
    let finish;
    mockBoards = {
      openWalletBoard: jest.fn((_w, _s, { onOpened }) => {
        opened = onOpened;
        return new Promise((resolve) => (finish = resolve));
      }),
    };
    const answer = handlers['wallet:safe-board']({ sender }, 7);
    opened();
    const { boardId } = await answer;
    const forget = sender.once.mock.calls.find(([event]) => event === 'destroyed')?.[1];
    expect(typeof forget).toBe('function');
    finish({ outcome: 'parked' });
    await expect(handlers['wallet:safe-board-end']({ sender }, boardId)).resolves.toEqual({ success: true, outcome: { outcome: 'parked' } });
    expect(sender.removeListener).toHaveBeenCalledWith('destroyed', forget);
  });

  test("another window's refused collection leaves the end for the window that opened it; of two collections from it before the end, one gets it", async () => {
    let opened;
    let finish;
    mockBoards = {
      openWalletBoard: jest.fn((_w, _s, { onOpened }) => {
        opened = onOpened;
        return new Promise((resolve) => (finish = resolve));
      }),
    };
    const answer = handlers['wallet:safe-board']({ sender: WINDOW }, 7);
    opened();
    const { boardId } = await answer;
    await expect(handlers['wallet:safe-board-end']({ sender: { id: 99, windowId: 4 } }, boardId)).resolves.toMatchObject({ success: false });
    const first = handlers['wallet:safe-board-end']({ sender: WINDOW }, boardId);
    const second = handlers['wallet:safe-board-end']({ sender: WINDOW }, boardId);
    finish({ outcome: 'executed' });
    const answers = await Promise.all([first, second]);
    expect(answers.filter((a) => a.success === true)).toEqual([{ success: true, outcome: { outcome: 'executed' } }]);
    expect(answers.filter((a) => a.success === false)).toHaveLength(1);
  });

  test("another window doesn't get a board's end", async () => {
    let opened;
    mockBoards = {
      openWalletBoard: jest.fn((_w, _s, { onOpened }) => {
        opened = onOpened;
        return new Promise(() => {});
      }),
    };
    const answer = handlers['wallet:safe-board']({ sender: WINDOW }, 7);
    opened();
    const { boardId } = await answer;
    await expect(handlers['wallet:safe-board-end']({ sender: { id: 99, windowId: 4 } }, boardId)).resolves.toMatchObject({ success: false });
  });

  test.each([
    ['no window', { outcome: 'no-window' }, { success: true, opened: false }],
    ['nothing pending', { outcome: 'gone' }, { success: true, opened: false }],
    ['its prompt refused', { outcome: 'closed', reason: 'cancelled' }, { success: true, opened: false }],
    ['executed with no prompt needed', { outcome: 'executed', safeTxHash: SHOWN, executed: { hash: '0x1' } }, { success: true, opened: true }],
    ["the Safe's board already up", { outcome: 'open' }, { success: true, opened: true }],
  ])('a board that ended before it showed (%s) answers with its outcome at once', async (_label, outcome, expected) => {
    mockBoards = { openWalletBoard: jest.fn(async () => outcome) };
    await expect(handlers['wallet:safe-board']({ sender: WINDOW }, 7)).resolves.toEqual({ ...expected, outcome });
  });

  test('an error before it showed: not opened, and why', async () => {
    mockBoards = { openWalletBoard: jest.fn(async () => ({ error: { message: 'Too many prompts' } })) };
    await expect(handlers['wallet:safe-board']({ sender: WINDOW }, 7)).resolves.toEqual({ success: false, opened: false, error: 'Too many prompts' });
  });
});

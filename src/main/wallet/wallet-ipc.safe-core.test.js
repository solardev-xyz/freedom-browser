/**
 * wallet-ipc's Safe-send handlers (freedom-core design 0016, SAFE-3's PR
 * 4a): the chrome's confirmation of its own Safe send is the core's
 * (prepared, approved, minted: `confirmSafeSend`) and its send a proposal
 * (`proposeSafeSend`); no owner is confirmed again; its execution names
 * the board's SafeTx, the executor's fee acknowledged
 * (`executeChromeSafeSend`, SAFE-3's PR 4b); the legacy safe-send and an
 * executor-send are never minted. What the core's path does is
 * safe/core-sends.test.js's.
 */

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
jest.mock('./safe/core-messages', () => ({ sign: jest.fn(), state: jest.fn(), cancel: jest.fn() }));
jest.mock('./rpc-manager', () => ({ retiredApiKeys: () => [] }));
jest.mock('../networks/network-registry', () => ({ withoutApiKeys: (text) => String(text) }));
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
  executeChromeSafeSend: jest.fn(async () => ({ status: 'executed' })),
}));
let mockWalletApprovals = null;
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
  mockWalletApprovals = null;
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
    });
    // Main minted nothing of its own: the legacy form never.
    expect(mockApprovals.calls.filter((call) => call.method === 'approval.issue')).toEqual([]);
  });

  test("with the approvals document off, the prepared SafeTx goes back to the chrome to confirm: nothing minted", async () => {
    const prepared = { id: 'a'.repeat(32), nonce: 7 };
    transactions.confirmSafeSend.mockResolvedValueOnce({ approved: false, code: 'SAFE_TX_PREPARED', error: 'Confirm Safe transaction #7', prepared });
    expect(await handlers['wallet:confirm-signing']({}, 'safe-send', 7, PAYLOAD)).toEqual({
      success: false,
      error: 'Confirm Safe transaction #7',
      code: 'SAFE_TX_PREPARED',
      prepared,
    });
    // Confirmed with its id, which main reads (`request.prepared`).
    transactions.confirmSafeSend.mockResolvedValueOnce({ approved: true, token: 'tok', expiresAt: 9 });
    const again = await handlers['wallet:confirm-signing']({}, 'safe-send', 7, { ...PAYLOAD, prepared: prepared.id });
    expect(again).toEqual({ success: true, token: 'tok', expiresAt: 9 });
    expect(transactions.confirmSafeSend).toHaveBeenLastCalledWith(
      expect.objectContaining({ request: { ...PAYLOAD, prepared: prepared.id }, approvals: null })
    );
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

  test('no owner is confirmed again: a confirmation is burnt and refused, nothing signed', async () => {
    const result = await handlers['wallet:safe-sign']({}, 7, 1, { confirmation: 'tok' });
    expect(result).toMatchObject({ success: false, code: 'SIGNING_NOT_CONFIRMED' });
    expect(transactions.signSafePending).not.toHaveBeenCalled();
    expect(mockApprovals.calls.map((call) => [call.method, call.params])).toEqual([['approval.discard', { token: 'tok' }]]);
    // Without one, the owner signs (the core's `safe.sign_owner`), naming the SafeTx shown.
    expect(await handlers['wallet:safe-sign']({}, 7, 1, null, SHOWN)).toEqual({ success: true, state: { collected: 2 } });
    expect(transactions.signSafePending).toHaveBeenCalledWith(7, 1, { safeTxHash: SHOWN });
  });

  test("each step of the chrome's board names the SafeTx it shows: passed on, and one naming none refused unsent", async () => {
    // The sweep, an owner, the execution and the discard, with the SafeTx shown.
    await handlers['wallet:safe-sign']({}, 7, undefined, null, SHOWN);
    await handlers['wallet:safe-sign']({}, 7, 1, null, SHOWN);
    await handlers['wallet:safe-execute']({}, 7, { safeTxHash: SHOWN });
    await handlers['wallet:safe-cancel-pending']({}, 7, SHOWN);
    expect(transactions.signSafePending.mock.calls).toEqual([
      [7, undefined, { safeTxHash: SHOWN }],
      [7, 1, { safeTxHash: SHOWN }],
    ]);
    expect(transactions.executeChromeSafeSend).toHaveBeenCalledWith({
      sender: undefined,
      safeIndex: 7,
      safeTxHash: SHOWN,
      feeConfirmation: null,
      approvals: null,
    });
    expect(transactions.cancelSafeSend).toHaveBeenCalledWith(7, { safeTxHash: SHOWN });
    for (const fn of Object.values(transactions)) fn.mockClear();
    // Naming none, or not a SafeTx hash: refused, nothing asked of the core.
    for (const result of [
      await handlers['wallet:safe-sign']({}, 7, undefined),
      await handlers['wallet:safe-sign']({}, 7, 1, null, 'nope'),
      await handlers['wallet:safe-execute']({}, 7),
      await handlers['wallet:safe-execute']({}, 7, { feeConfirmation: { confirmation: 'x' } }),
      await handlers['wallet:safe-cancel-pending']({}, 7),
    ]) {
      expect(result).toMatchObject({ success: false, code: 'SAFE_DISCARDED' });
    }
    expect(transactions.signSafePending).not.toHaveBeenCalled();
    expect(transactions.executeSafePending).not.toHaveBeenCalled();
    expect(transactions.executeChromeSafeSend).not.toHaveBeenCalled();
    expect(transactions.cancelSafeSend).not.toHaveBeenCalled();
  });

  test("the execution names the board's SafeTx, and its fee confirmation, the ask main showed, goes to the core's route with the asking chrome", async () => {
    mockWalletApprovals = { confirm: jest.fn() };
    const options = { safeTxHash: BOARD.safeTxHash, feeConfirmation: { feeAskId: 'ask-1' } };
    expect(await handlers['wallet:safe-execute']({ sender: CHROME }, 7, options)).toEqual({ success: true, state: { status: 'executed' } });
    expect(transactions.executeChromeSafeSend).toHaveBeenCalledWith({
      sender: CHROME,
      safeIndex: 7,
      safeTxHash: BOARD.safeTxHash,
      feeConfirmation: { feeAskId: 'ask-1' },
      approvals: mockWalletApprovals,
    });
    expect(transactions.executeSafePending).not.toHaveBeenCalled();
    // The fee asked: its verdict and the core's offer reach the chrome.
    const offer = { feeAskId: 'ask-2', feeAskAgain: false, safeIndex: 7, executorIndex: 0, chainId: 100, to: '0x' + '77'.repeat(20), value: '0' };
    transactions.executeChromeSafeSend.mockRejectedValueOnce(
      Object.assign(new Error('fee'), { code: 'FEE_CHECK_NEEDS_CONFIRMATION', feeCheck: { above: true }, offer })
    );
    expect(await handlers['wallet:safe-execute']({ sender: CHROME }, 7, { safeTxHash: BOARD.safeTxHash })).toEqual({
      success: false,
      error: 'fee',
      code: 'FEE_CHECK_NEEDS_CONFIRMATION',
      feeCheck: { above: true },
      offer,
    });
    expect(transactions.executeChromeSafeSend).toHaveBeenLastCalledWith(
      expect.objectContaining({ safeTxHash: BOARD.safeTxHash, feeConfirmation: null })
    );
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

// A Safe owner's phone step the chrome starts (freedom-core design 0012, "The
// phone panel (PHN-3)", tier 1's "One per window"): one open per window,
// across its Safes and both calls; another refused REMOTE_BUSY at once,
// nothing asked of the core.
describe("one Safe owner's phone step the chrome started, per window", () => {
  const PHONE_OWNER = 6;
  const chromeOf = (windowId) => ({ sender: { id: 40 + windowId, windowId } });
  let release;

  beforeEach(() => {
    const coreMessages = require('./safe/core-messages');
    coreMessages.sign.mockReset();
    transactions.signSafePending.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ collected: 2 });
        })
    );
  });

  test('a second step for another Safe, through either call, is refused while the first is open', async () => {
    const coreMessages = require('./safe/core-messages');
    const first = handlers['wallet:safe-sign'](chromeOf(1), 7, PHONE_OWNER, null, SHOWN);
    await Promise.resolve();
    expect(transactions.signSafePending).toHaveBeenCalledTimes(1);
    // Another Safe's SafeTx, and a page's SafeMessage: refused, nothing asked.
    expect(await handlers['wallet:safe-sign'](chromeOf(1), 8, PHONE_OWNER, null, SHOWN)).toMatchObject({
      success: false,
      code: 'REMOTE_BUSY',
    });
    expect(await handlers['wallet:safe-message-sign'](chromeOf(1), 7, PHONE_OWNER, 'token')).toMatchObject({
      success: false,
      code: 'REMOTE_BUSY',
    });
    expect(transactions.signSafePending).toHaveBeenCalledTimes(1);
    expect(coreMessages.sign).not.toHaveBeenCalled();
    // A vault owner's step isn't a phone's: not counted.
    transactions.signSafePending.mockResolvedValueOnce({ collected: 1 });
    expect(await handlers['wallet:safe-sign'](chromeOf(1), 7, undefined, null, SHOWN)).toMatchObject({ success: true });
    // Another window's chrome starts its own.
    coreMessages.sign.mockResolvedValueOnce({ collected: 1 });
    expect(await handlers['wallet:safe-message-sign'](chromeOf(2), 7, PHONE_OWNER, 'token')).toMatchObject({ success: true });
    // Once the first ends, the window may start one again.
    release();
    expect(await first).toEqual({ success: true, state: { collected: 2 } });
    coreMessages.sign.mockResolvedValueOnce({ collected: 2 });
    expect(await handlers['wallet:safe-message-sign'](chromeOf(1), 7, PHONE_OWNER, 'token')).toMatchObject({ success: true });
  });
});

/**
 * wallet-ipc's Safe account handlers (freedom-core design 0016, SAFE-3's PR
 * 3; safe/core-accounts.js): activation takes the asking window, whose
 * approvals panel asks every time, and whether it is a speed-up; nothing
 * the chrome says of the fee or the deployment reaches it. What the core's
 * path does is safe/core-accounts.test.js's.
 */

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn() },
  webContents: { fromId: jest.fn(() => null) },
  BrowserWindow: { fromWebContents: jest.fn(() => null) },
}));
jest.mock('qrcode', () => ({}));
jest.mock('./balance-service', () => ({}));
jest.mock('./chains', () => ({}));
jest.mock('./provider-manager', () => ({}));
jest.mock('./transaction-service', () => ({ namesOwnFees: () => true }));
jest.mock('./tx-recorder', () => ({
  signAndRecord: jest.fn(),
  KINDS: { WALLET_SEND: 'wallet-send' },
}));
jest.mock('../identity-manager', () => ({
  getActiveWalletIndex: jest.fn(() => 0),
  getWalletRecord: () => null,
}));
jest.mock('./rpc-manager', () => ({ retiredApiKeys: () => [] }));
jest.mock('../networks/network-registry', () => ({
  withoutApiKeys: (text) => String(text),
  // Freedom sends on every chain in these tests (freedom-browser #1665).
  chainSendable: () => true,
  assertChainSendable: () => {},
}));
jest.mock('./signers', () => ({ getSigner: jest.fn() }));
jest.mock('./dapp-permissions', () => ({
  getPermission: jest.fn(() => null),
  getSigningAutoApprove: jest.fn(() => false),
}));
jest.mock('../ens-resolver', () => ({ resolveEnsContent: jest.fn() }));
jest.mock('./safe/core-accounts', () => ({
  createSafeAccount: jest.fn(),
  getSafeStatus: jest.fn(),
  activateSafe: jest.fn(),
  DEPLOY_CHAIN_ID: 100,
}));
jest.mock('../core/vault-backend', () => ({ vaultBackend: {} }));

const { ipcMain } = require('electron');
const { registerWalletIpc } = require('./wallet-ipc');
const service = require('./safe/core-accounts');

const CHROME = { id: 41 };
let handlers;

beforeEach(() => {
  for (const fn of [service.createSafeAccount, service.getSafeStatus, service.activateSafe])
    fn.mockReset();
  ipcMain.handle.mockClear();
  registerWalletIpc();
  handlers = Object.fromEntries(ipcMain.handle.mock.calls.map(([channel, fn]) => [channel, fn]));
});

describe('wallet:activate-safe', () => {
  test("the asking window and the speed-up alone: the chrome's fee word, ask ID or token reaches nothing", async () => {
    service.activateSafe.mockResolvedValue({ safeAddress: '0xsafe', hash: '0xhash' });
    await expect(handlers['wallet:activate-safe']({ sender: CHROME }, 7)).resolves.toEqual({
      success: true,
      safeAddress: '0xsafe',
      hash: '0xhash',
    });
    expect(service.activateSafe).toHaveBeenLastCalledWith(7, { sender: CHROME, speedUp: false });
    for (const options of [
      { feeAskId: 'ask-1', feeConfirmation: { confirmation: 'token' } },
      { feeAcknowledged: true },
      { feeCheck: { above: false, autoApprove: true } },
    ]) {
      await handlers['wallet:activate-safe']({ sender: CHROME }, 7, options);
      expect(service.activateSafe.mock.calls.at(-1)[1]).toEqual({ sender: CHROME, speedUp: false });
    }
    // A held activation's speed-up (SAFE-3's PR 7): only `true` asks for it.
    await handlers['wallet:activate-safe']({ sender: CHROME }, 7, { speedUp: true, feeAskId: 'ask-3' });
    expect(service.activateSafe.mock.calls.at(-1)[1]).toEqual({ sender: CHROME, speedUp: true });
    await handlers['wallet:activate-safe']({ sender: CHROME }, 7, { speedUp: 'yes' });
    expect(service.activateSafe.mock.calls.at(-1)[1].speedUp).toBe(false);
  });

  test("a rejection in the panel and the core's codes pass through; a locked vault is VAULT_LOCKED", async () => {
    service.activateSafe.mockRejectedValueOnce(
      Object.assign(new Error('User rejected the request'), { code: 'USER_REJECTED' })
    );
    await expect(handlers['wallet:activate-safe']({ sender: CHROME }, 7)).resolves.toEqual({
      success: false,
      code: 'USER_REJECTED',
      error: 'User rejected the request',
    });
    // The core's codes pass through; a locked vault is VAULT_LOCKED.
    service.activateSafe.mockRejectedValueOnce(
      Object.assign(new Error('Fund it'), { code: 'SAFE_NEEDS_FUNDS' })
    );
    await expect(handlers['wallet:activate-safe']({ sender: CHROME }, 7)).resolves.toEqual({
      success: false,
      code: 'SAFE_NEEDS_FUNDS',
      error: 'Fund it',
    });
    service.activateSafe.mockRejectedValueOnce(
      Object.assign(new Error('Vault is locked'), { code: 'vault_locked' })
    );
    await expect(handlers['wallet:activate-safe']({ sender: CHROME }, 7)).resolves.toMatchObject({
      code: 'VAULT_LOCKED',
    });
  });
});

describe('wallet:create-safe and wallet:get-safe-status', () => {
  test('the arguments as given, to core-accounts.js', async () => {
    service.createSafeAccount.mockResolvedValueOnce({ index: 9, type: 'safe' });
    await expect(
      handlers['wallet:create-safe']({ sender: CHROME }, 'Team', [0, 2], 1)
    ).resolves.toEqual({
      success: true,
      wallet: { index: 9, type: 'safe' },
    });
    expect(service.createSafeAccount).toHaveBeenCalledWith({
      name: 'Team',
      ownerIndexes: [0, 2],
      threshold: 1,
    });
    const status = { deployed: true, chainId: 100, setup: { state: 'unchanged' } };
    service.getSafeStatus.mockResolvedValueOnce(status);
    await expect(handlers['wallet:get-safe-status']({ sender: CHROME }, 7)).resolves.toEqual({
      success: true,
      status,
    });
    expect(service.getSafeStatus).toHaveBeenCalledWith(7);
  });

  test("a refusal keeps the core's code, for the Safe screen's Check on Phone", async () => {
    const message =
      '"Phone 1" can\'t own a Safe until it has been checked on your phone. ' +
      'Select it, open Wallet Settings and choose Check on Phone, then try again.';
    service.createSafeAccount.mockRejectedValueOnce(Object.assign(new Error(message), { code: 'REMOTE_ACCOUNT_UNCHECKED' }));
    await expect(handlers['wallet:create-safe']({ sender: CHROME }, 'Team', [0, 1000000], 1)).resolves.toEqual({
      success: false,
      error: message,
      code: 'REMOTE_ACCOUNT_UNCHECKED',
    });
    // An error with no code answers none.
    service.createSafeAccount.mockRejectedValueOnce(new Error('Duplicate owner accounts'));
    await expect(handlers['wallet:create-safe']({ sender: CHROME }, 'Team', [0, 0], 1)).resolves.toEqual({
      success: false,
      error: 'Duplicate owner accounts',
    });
  });
});

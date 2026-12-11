const { createIpcMainMock } = require('../../../../test/helpers/main-process-test-utils');

const mockIpcMain = createIpcMainMock();
const mockDiscoverAccounts = jest.fn();

jest.mock('electron', () => ({ ipcMain: mockIpcMain }));
jest.mock('./core-accounts', () => ({ discoverAccounts: (...args) => mockDiscoverAccounts(...args) }));

const mockRecords = { list: [] };
jest.mock('../../identity-manager', () => ({ getLedgerRecordsToCheck: () => mockRecords.list }));

const { registerLedgerIpc } = require('./ipc');

const ACCOUNTS = [{ path: "44'/60'/0'/0/0", address: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C' }];

beforeAll(() => registerLedgerIpc());

beforeEach(() => {
  mockDiscoverAccounts.mockReset();
  mockRecords.list = [];
});

describe('ledger:get-accounts (design 0016: the core drives the Ledger)', () => {
  test('discovery is the core’s ledger.accounts, the unmatched records’ check the core’s (#1065)', async () => {
    const mismatched = [{ index: 1000001, name: 'Planted', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', path: "44'/60'/1'/0/0" }];
    const accounts = ACCOUNTS.map((account) => ({ ...account, scheme: 'live', index: 0 }));
    mockDiscoverAccounts.mockResolvedValue({ accounts, mismatched });

    await expect(mockIpcMain.invoke('ledger:get-accounts', { scheme: 'live', start: 0, count: 1 })).resolves.toEqual({
      success: true,
      accounts,
      mismatched,
      updated: false,
    });
    expect(mockDiscoverAccounts).toHaveBeenCalledWith({ scheme: 'live', start: 0, count: 1 });
  });

  test('no options: discovery gets an empty range, which core-accounts.js reads with its defaults', async () => {
    mockDiscoverAccounts.mockResolvedValue({ accounts: [], mismatched: [] });
    await expect(mockIpcMain.invoke('ledger:get-accounts')).resolves.toEqual({ success: true, accounts: [], mismatched: [], updated: false });
    expect(mockDiscoverAccounts).toHaveBeenCalledWith({});
  });

  test.each([
    ['a match', []],
    ['a mismatch', [{ index: 1000001, addressCheck: 'mismatched' }]],
  ])('%s the check found says the records changed', async (_kind, after) => {
    mockRecords.list = [{ index: 1000001, addressCheck: 'unchecked' }];
    mockDiscoverAccounts.mockImplementation(async () => {
      mockRecords.list = after;
      return { accounts: [], mismatched: [] };
    });
    await expect(mockIpcMain.invoke('ledger:get-accounts')).resolves.toMatchObject({ updated: true });
  });

  test('a failure carries its LEDGER_* code and text', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockDiscoverAccounts.mockRejectedValue(
      Object.assign(new Error('Ledger is busy with another request. Finish or dismiss it on the device.'), { code: 'LEDGER_BUSY' })
    );
    await expect(mockIpcMain.invoke('ledger:get-accounts')).resolves.toEqual({
      success: false,
      error: 'Ledger is busy with another request. Finish or dismiss it on the device.',
      code: 'LEDGER_BUSY',
    });
  });

  test('the JS Ledger modules are gone: no device path but the core’s is left to call', () => {
    for (const removed of ['./transport', './signer', './account-checks', './ledger-backend-kind']) {
      expect(() => require.resolve(removed)).toThrow(/Cannot find module/);
    }
  });
});

describe("the hash-only notice's report and Cancel (design 0016, Q23; LDG-3's PR 11)", () => {
  test('registered; a report naming no notice changes nothing', () => {
    expect(mockIpcMain.listeners.has('ledger:hash-only-notice-shown')).toBe(true);
    expect(mockIpcMain.listeners.has('ledger:hash-only-notice-cancel')).toBe(true);
    expect(() => mockIpcMain.emit('ledger:hash-only-notice-shown', { sender: {} }, { id: 'ab'.repeat(16) })).not.toThrow();
    expect(() => mockIpcMain.emit('ledger:hash-only-notice-cancel', { sender: {} }, { id: 'ab'.repeat(16) })).not.toThrow();
  });
});

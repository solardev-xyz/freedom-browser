// A Safe made by Freedom, exported and imported again, with the real Safe
// stack: createSafeAccount stores the record the way the wallet does, the
// export reads it back, and the import's check predicts the address with
// the real predictSafeAddress. account-list.test.js mocks the predictor, so
// a drift between how a Safe is made and how its exported owners and salt
// are read back (owner order, the salt's type) would only show here.

jest.mock('electron', () => ({ app: { getPath: jest.fn() }, dialog: {} }));

const mockRecords = new Map();
jest.mock('../identity-manager', () => ({
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
  getWalletRecord: (index) => mockRecords.get(index) || null,
  addSafeWallet: async (name, params) => {
    const record = { index: 1000001, name, type: 'safe', ...params };
    mockRecords.set(record.index, record);
    return record;
  },
  markSafeDeployed: jest.fn(),
  getDerivedWallets: jest.fn(),
  previewAccountListImport: jest.fn(),
  applyAccountListImport: jest.fn(),
}));
// Only what createSafeAccount never touches; the executor is the real one.
jest.mock('./transaction-service', () => ({}));
jest.mock('./provider-manager', () => ({}));
jest.mock('../networks/chain-data-router', () => ({}));

const { createSafeAccount } = require('./safe/safe-service');
const { buildAccountList, parseAccountList, checkSafeAddresses } = require('./account-list');

const MAIN = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SECOND = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const LEDGER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';

beforeEach(() => {
  mockRecords.clear();
  mockRecords.set(0, { index: 0, name: 'Main Wallet', type: 'mnemonic', address: MAIN });
  mockRecords.set(1, { index: 1, name: 'Wallet 2', type: 'mnemonic', address: SECOND });
  mockRecords.set(1000000, {
    index: 1000000,
    name: 'Ledger 1',
    type: 'ledger',
    address: LEDGER,
    path: "44'/60'/0'/0/0",
  });
});

async function exportAndCheck(ownerIndexes, threshold, edit = (list) => list) {
  const safe = await createSafeAccount({ name: 'Joint', ownerIndexes, threshold });
  const list = edit(buildAccountList([...mockRecords.values()]));
  const accounts = parseAccountList(JSON.stringify(list));
  const safes = accounts.filter((account) => account.type === 'safe');
  const checks = new Map();
  await checkSafeAddresses(safes, checks);
  return { safe, safes, check: checks.get(safe.address.toLowerCase()) };
}

test('a 1-of-2 Safe exported from its record checks out on import', async () => {
  const { safe, safes, check } = await exportAndCheck([1000000, 0], 1);
  expect(safes).toEqual([
    expect.objectContaining({ address: safe.address, owners: [LEDGER, MAIN], threshold: 1 }),
  ]);
  expect(check).toBe(true);
});

test('a 2-of-3 Safe exported from its record checks out on import', async () => {
  const { check } = await exportAndCheck([0, 1, 1000000], 2);
  expect(check).toBe(true);
});

test("the owners' order and the salt are part of the address", async () => {
  const swapped = await exportAndCheck([0, 1000000], 1, (list) => {
    const safe = list.accounts.find((account) => account.type === 'safe');
    safe.owners.reverse();
    return list;
  });
  expect(swapped.check).toBe(false);

  const salted = await exportAndCheck([0, 1000000], 1, (list) => {
    const safe = list.accounts.find((account) => account.type === 'safe');
    safe.saltNonce = (BigInt(safe.saltNonce) + 1n).toString();
    return list;
  });
  expect(salted.check).toBe(false);
});

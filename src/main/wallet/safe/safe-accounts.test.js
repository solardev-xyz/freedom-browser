/**
 * A Safe's accounts as the identity core reads them (safe-accounts.js;
 * Codex's eighth look at #1566), over the core's `accounts.resolve {}`
 * answer for a file of records (test/helpers/accounts-resolve-core.js):
 * - the Safe's index one record, a Safe's, at the address the step knows;
 * - each owner's index one record, holding the address the Safe's state
 *   names in any form a record may hold (bare hex, any case, ICAP);
 * - the executor's index one record;
 * - ACCOUNT_UNKNOWN otherwise, accounts the core can't read included; the
 *   core's own `not_moved` as it is;
 * - main's record of a Safe (`fromRecord`, `checkRecord`): its address,
 *   and its owners by index, before the core has a state.
 */

const { getIcapAddress } = require('ethers');

const SAFE = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
const VAULT = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
const PHONE = '0x44f649fc8Dc77694E6ABEF1aA966983Dd6ED7C64';
const OTHER = '0x' + '0e'.repeat(20);

const mockRecords = { list: [] };
jest.mock('../../identity-manager', () => ({
  // Main's read: the first record at the index, as signing reads it.
  getWalletRecord: (index) => mockRecords.list.find((record) => record.index === index) ?? null,
  WALLET_TYPES: { MNEMONIC: 'mnemonic', LEDGER: 'ledger', REMOTE: 'remote', SAFE: 'safe' },
}));

const { accountResolveFor, metaOf, SET_ASIDE } = require('../../../../test/helpers/accounts-resolve-core');
const { createSafeAccounts, fromRecord, fromState } = require('./safe-accounts');

const records = () => [
  { index: 0, name: 'Main Wallet', address: VAULT, type: 'mnemonic' },
  { index: 6, name: 'Phone', address: PHONE, type: 'remote' },
  { index: 5, name: 'Joint', address: SAFE, type: 'safe', owners: [0, 6], threshold: 1 },
];

/** The module over the core's answer for `list` (or `meta`), with `options` for the fake core. */
function accountsOver(list, { meta = null, ...options } = {}) {
  mockRecords.list = list;
  // The vault's key at 0 is VAULT, the owner the Safe knows.
  const resolve = accountResolveFor(() => meta ?? metaOf(list), { unlocked: true, derive: (index) => (index === 0 ? VAULT : OTHER), ...options });
  return createSafeAccounts({ resolveAll: () => resolve.resolveAll() });
}

const UNKNOWN = (reason) => ({ code: 'ACCOUNT_UNKNOWN', reason });
const STATE = { owners: [{ index: 0, address: VAULT }, { index: 6, address: PHONE }], executorIndex: 0 };

describe('the Safe', () => {
  test('one record, a Safe\'s, at its address in any form a record may hold: the reading, by index', async () => {
    for (const address of [SAFE, SAFE.toLowerCase(), SAFE.slice(2), getIcapAddress(SAFE)]) {
      const wallets = await accountsOver(records()).check(5, { address, ...fromState(STATE) });
      expect(wallets.get(5)).toMatchObject({ kind: 'safe', recorded_address: SAFE });
      expect([...wallets.duplicates]).toEqual([]);
    }
  });

  test.each([
    ['a second record at its index', (list) => [...list, { index: 5, name: 'Other', address: OTHER, type: 'safe', owners: [0] }], /^Two accounts in your wallet have this Safe's number/],
    ['a record of another kind there', (list) => list.map((r) => (r.index === 5 ? { ...r, type: 'mnemonic' } : r)), /^This Safe isn't the account/],
    ['no record there', (list) => list.filter((r) => r.index !== 5), /^This Safe isn't the account/],
    ['another address there', (list) => list.map((r) => (r.index === 5 ? { ...r, address: OTHER } : r)), /^This Safe isn't the account/],
  ])('%s: refused', async (_label, change, message) => {
    await expect(accountsOver(change(records())).check(5, { address: SAFE })).rejects.toMatchObject({ ...UNKNOWN('safe'), message: expect.stringMatching(message) });
  });

  test('a second record after the Safe at its index refuses even where no address is known', async () => {
    const list = [...records(), { index: 5, name: 'Other', address: OTHER, type: 'safe', owners: [0] }];
    await expect(accountsOver(list).check(5, {})).rejects.toMatchObject(UNKNOWN('safe'));
  });
});

describe('its owners and executor', () => {
  test("each owner's address as its record stores it (bare hex, lowercase, ICAP), in the record and the state: one account each", async () => {
    for (const stored of [PHONE.slice(2), PHONE.toLowerCase(), getIcapAddress(PHONE)]) {
      const list = records().map((r) => (r.index === 6 ? { ...r, address: stored } : r));
      const state = { ...STATE, owners: [{ index: 0, address: VAULT }, { index: 6, address: stored }] };
      const wallets = await accountsOver(list).check(5, fromState(state));
      expect(wallets.get(6).recorded_address).toBe(PHONE);
    }
  });

  test.each([
    ["a second record at an owner's index, the owner's first", (list) => [...list, { index: 0, name: 'Another', address: OTHER, type: 'mnemonic' }], STATE, /^Two accounts in your wallet have the number of one of this Safe's owners/],
    ["an owner's record holding another address", (list) => list.map((r) => (r.index === 6 ? { ...r, address: OTHER } : r)), STATE, /^An owner of this Safe isn't/],
    ['an owner no longer in the wallet', (list) => list.filter((r) => r.index !== 6), STATE, /^An owner of this Safe isn't/],
    ['an owner the state names no address for', (list) => list, { ...STATE, owners: [{ index: 6, address: null }] }, /^An owner of this Safe isn't/],
    ['an owner whose index is no account number', (list) => list, { ...STATE, owners: [{ index: '6', address: PHONE }] }, /^An owner of this Safe isn't/],
  ])('%s: refused', async (_label, change, state, message) => {
    await expect(accountsOver(change(records())).check(5, fromState(state))).rejects.toMatchObject({ ...UNKNOWN('owner'), message: expect.stringMatching(message) });
  });

  // Codex's ninth look at #1566: a vault owner whose record stores the
  // Safe's owner address while the unlocked vault's key there is another
  // would sign as that other key: refused.
  test("a vault owner whose unlocked key isn't the address the Safe knows: refused; locked, its record's address counts", async () => {
    await expect(accountsOver(records(), { derive: () => OTHER }).check(5, fromState(STATE))).rejects.toMatchObject(UNKNOWN('owner'));
    await expect(accountsOver(records(), { derive: () => OTHER, unlocked: false }).check(5, fromState(STATE))).resolves.toBeDefined();
  });

  test("owners by index alone (no state yet): an index two records name refuses, an address isn't compared", async () => {
    const moved = records().map((r) => (r.index === 6 ? { ...r, address: OTHER } : r));
    await expect(accountsOver(moved).check(5, { owners: [{ index: 0 }, { index: 6 }] })).resolves.toBeInstanceOf(Map);
    const doubled = [...records(), { index: 6, name: 'Another', address: OTHER, type: 'remote' }];
    await expect(accountsOver(doubled).check(5, { owners: [{ index: 0 }, { index: 6 }] })).rejects.toMatchObject(UNKNOWN('owner'));
  });

  test("the executor's index two records name: refused", async () => {
    const list = [...records(), { index: 7, name: 'Payer', address: OTHER, type: 'mnemonic' }, { index: 7, name: 'Another', address: SAFE, type: 'mnemonic' }];
    await expect(accountsOver(list).check(5, { ...fromState(STATE), executorIndex: 7 })).rejects.toMatchObject({
      ...UNKNOWN('executor'),
      message: expect.stringMatching(/^Two accounts in your wallet have the number of the account that pays/),
    });
  });
});

describe("accounts the core can't read", () => {
  test.each([
    ['storage', { fail: 'storage' }],
    ['a reply too large to say', { fail: 'state_unknown' }],
    ['a file the core set aside', { meta: SET_ASIDE }],
  ])('%s: refused in plain words, reason unreadable', async (_label, options) => {
    await expect(accountsOver(records(), options).check(5, fromState(STATE))).rejects.toMatchObject({
      ...UNKNOWN('unreadable'),
      message: "Freedom couldn't read the wallet's accounts right now, so nothing was signed or sent. Try again.",
    });
  });

  test("before the metadata handoff, the core's own error goes on as it is", async () => {
    await expect(accountsOver(records(), { moved: false }).check(5, fromState(STATE))).rejects.toMatchObject({ code: 'not_moved' });
  });
});

describe("main's record of the Safe", () => {
  test('fromRecord: its address, and its owners by index', () => {
    mockRecords.list = records();
    expect(fromRecord(5)).toEqual({ address: SAFE, owners: [{ index: 0 }, { index: 6 }] });
  });

  test.each([
    ['no record', []],
    ["another kind's", [{ index: 5, name: 'Joint', address: SAFE, type: 'mnemonic' }]],
    ['no address', [{ index: 5, name: 'Joint', type: 'safe', owners: [0] }]],
    ['no list of owners', [{ index: 5, name: 'Joint', address: SAFE, type: 'safe', owners: 0 }]],
  ])('fromRecord with %s: refused', (_label, list) => {
    mockRecords.list = list;
    expect(() => fromRecord(5)).toThrow(expect.objectContaining(UNKNOWN('safe')));
  });

  test("checkRecord: the record's address and owners, or the owners a state names", async () => {
    const accounts = accountsOver(records());
    await expect(accounts.checkRecord(5)).resolves.toBeInstanceOf(Map);
    // The record's owners by index: a second record at one refuses.
    const doubled = accountsOver([...records(), { index: 6, name: 'Another', address: OTHER, type: 'remote' }]);
    await expect(doubled.checkRecord(5)).rejects.toMatchObject(UNKNOWN('owner'));
    // A state's owners, each at the address it names.
    await expect(accounts.checkRecord(5, { owners: [{ index: 6, address: OTHER }] })).rejects.toMatchObject(UNKNOWN('owner'));
    // Main's record of the Safe at another address than the core reads.
    mockRecords.list = records().map((r) => (r.index === 5 ? { ...r, address: OTHER } : r));
    const resolve = accountResolveFor(() => metaOf(records()), { unlocked: true });
    await expect(createSafeAccounts({ resolveAll: () => resolve.resolveAll() }).checkRecord(5)).rejects.toMatchObject(UNKNOWN('safe'));
  });
});

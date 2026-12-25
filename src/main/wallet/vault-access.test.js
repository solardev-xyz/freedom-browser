// withVaultAccount: the guard every vault-account signing goes through. It
// hands the operation a key reference for the identity core (freedom-core
// design 0002); no key reaches JS.
// Which account it is, the identity core answers (`accounts.resolve`,
// freedom-browser #1566): here its fake (test/helpers/accounts-resolve-core.js)
// over the file `mockWallet.meta` holds, the vault locked or not.
const mockResetVaultAutoLockTimer = jest.fn();
const mockWallet = { meta: undefined, unlocked: true, fail: null };
const { metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');

jest.mock('./account-resolve', () => {
  const core = require('../../../test/helpers/accounts-resolve-core');
  const actual = jest.requireActual('./account-resolve');
  return {
    ...actual,
    ...actual.createAccountResolve((query, caller) =>
      // `fail`: the code every request fails with (`not_moved` before the handoff).
      core.fakeAccountsCore(() => mockWallet.meta, { unlocked: mockWallet.unlocked, fail: mockWallet.fail })(query, caller)
    ),
  };
});
jest.mock('../vault-timer', () => ({
  resetVaultAutoLockTimer: mockResetVaultAutoLockTimer,
}));

const { withVaultAccount } = require('./vault-access');
const records = (...rows) => {
  mockWallet.meta = metaOf(rows);
};

beforeEach(() => {
  mockWallet.meta = undefined;
  mockWallet.unlocked = true;
  mockWallet.fail = null;
  mockResetVaultAutoLockTimer.mockClear();
});

describe('withVaultAccount', () => {
  test('passes the account key reference and returns the result', async () => {
    const operation = jest.fn(async (key) => `signed with ${key.kind} ${key.index}`);
    await expect(withVaultAccount(3, operation)).resolves.toBe('signed with account 3');
    // With the core's answer for the account (its key's address while unlocked).
    expect(operation).toHaveBeenCalledWith({ kind: 'account', index: 3 }, expect.objectContaining({ index: 3, kind: 'vault', can_sign: true }));
  });

  test('resets the auto-lock timer on success', async () => {
    await withVaultAccount(0, () => undefined);
    expect(mockResetVaultAutoLockTimer).toHaveBeenCalledTimes(1);
  });

  test('a locked vault (refused by the core) does not reset the timer', async () => {
    const locked = Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
    await expect(
      withVaultAccount(0, async () => {
        throw locked;
      })
    ).rejects.toBe(locked);
    expect(mockResetVaultAutoLockTimer).not.toHaveBeenCalled();
  });

  test('does not reset the timer when the operation throws', async () => {
    // Only successful work extends the auto-lock lease. Failed signs or
    // sends shouldn't keep an idle vault alive.
    await expect(
      withVaultAccount(0, () => {
        throw new Error('signing failed');
      })
    ).rejects.toThrow('signing failed');
    expect(mockResetVaultAutoLockTimer).not.toHaveBeenCalled();
  });

  test('hands on a mnemonic account in the high range that names its path', async () => {
    records({ index: 1000000, type: 'mnemonic', path: "m/44'/60'/0'/0/2" });
    const operation = jest.fn();
    await withVaultAccount(1000000, operation);
    expect(operation).toHaveBeenCalledWith({ kind: 'account', index: 1000000 }, expect.objectContaining({ index: 1000000, kind: 'vault' }));
  });

  test('refuses a mnemonic record in the high range that names no path', async () => {
    // Nothing writes this record, but signing at its index would be the
    // phantom account the deleted-account test below guards against.
    records({ index: 1000000, type: 'mnemonic' });
    const operation = jest.fn();
    await expect(withVaultAccount(1000000, operation)).rejects.toThrow(
      'This account keeps its key on another device'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  test.each([
    ['ledger', '0x209693Bc6afc0C5328bA36FaF03C514EF312287C'],
    ['remote', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'],
    ['safe', '0x41aD4887971f90BB3fE4d83eCa65177281283261'],
  ])('refuses a %s account index', async (type, address) => {
    // The chokepoint guard: even a caller that bypasses the signer factory
    // must never sign with a mnemonic key at a device account's index.
    records({ index: 3, type, address, path: "44'/60'/0'/0/0" });
    const operation = jest.fn();
    await expect(withVaultAccount(3, operation)).rejects.toThrow(
      'This account keeps its key on another device'
    );
    expect(operation).not.toHaveBeenCalled();
  });

  test('refuses a deleted hardware account', async () => {
    // Deleting a Ledger removes its record, so the record-type guard no
    // longer fires. The index range must be decisive on its own: otherwise
    // a stale reference signs with a phantom key at m/44'/60'/1000000'/0/0.
    // The core answers no account there (`absent`).
    records({ index: 0, name: 'Main Wallet' });
    const operation = jest.fn();
    await expect(withVaultAccount(1000000, operation)).rejects.toMatchObject({
      code: 'ACCOUNT_ABSENT',
      message: 'Device account no longer exists; reconnect the device',
    });
    expect(operation).not.toHaveBeenCalled();
  });

  // freedom-browser #1566 (option B): the account is the core's answer, and
  // each answer that can't be a vault account it signs as refuses here,
  // before the operation runs. A locked vault goes on: the core refuses the
  // operation itself, and the flow offers the unlock.
  test.each([
    ['two records at the index', () => records({ index: 3, name: 'One' }, { index: 3, name: 'Two' }), { code: 'ACCOUNT_AMBIGUOUS' }],
    ['a path the vault refuses', () => records({ index: 3, path: 7 }), { code: 'ACCOUNT_REFUSED', message: expect.stringMatching(/derivation path/) }],
    ["accounts the core can't read now", () => (mockWallet.fail = 'storage'), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['a reply too large to say', () => (mockWallet.fail = 'state_unknown'), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['a file the core set aside', () => (mockWallet.meta = SET_ASIDE), { code: 'ACCOUNTS_UNAVAILABLE' }],
    ['the metadata not handed over yet', () => (mockWallet.fail = 'not_moved'), { code: 'not_moved' }],
  ])('%s: refused, nothing run', async (_label, arrange, refusal) => {
    arrange();
    const operation = jest.fn();
    await expect(withVaultAccount(3, operation)).rejects.toMatchObject(refusal);
    expect(operation).not.toHaveBeenCalled();
  });

  // A record the vault refuses at one index refuses that index only: the
  // core signs at index 0 with the vault's key though no record names it
  // (Codex's eighth look at #1566 asked this pinned).
  test('a bad path at 2 refuses 2 only: an unrecorded 0 still runs', async () => {
    records({ index: 2, path: 7 });
    await expect(withVaultAccount(2, jest.fn())).rejects.toMatchObject({ code: 'ACCOUNT_REFUSED' });
    const operation = jest.fn(async () => 'ran');
    await expect(withVaultAccount(0, operation)).resolves.toBe('ran');
    expect(operation).toHaveBeenCalledWith({ kind: 'account', index: 0 }, expect.objectContaining({ index: 0, kind: 'vault', recorded: false }));
  });

  test('a locked vault goes on to the core, which refuses the operation itself', async () => {
    records({ index: 3, name: 'Spare' });
    mockWallet.unlocked = false;
    const operation = jest.fn(async () => 'ran');
    await expect(withVaultAccount(3, operation)).resolves.toBe('ran');
  });

  test.each([
    ['negative', -1],
    ['non-integer', 1.5],
    ['string', '0'],
    ['null', null],
    ['undefined', undefined],
    ['NaN', Number.NaN],
  ])('rejects %s walletIndex without running the operation', async (_label, badIndex) => {
    const operation = jest.fn();
    await expect(withVaultAccount(badIndex, operation)).rejects.toThrow('Invalid wallet index');
    expect(operation).not.toHaveBeenCalled();
    expect(mockResetVaultAutoLockTimer).not.toHaveBeenCalled();
  });
});

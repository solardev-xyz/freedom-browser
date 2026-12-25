// Which account signs, as the identity core answers it (`accounts.resolve`,
// freedom-core design 0013; freedom-browser #1566, option B): each answer
// the core gives, as main maps it. The answers come from the fake core
// (test/helpers/accounts-resolve-core.js), which answers as the real one
// does; the real one is asked in identity-manager.integration.test.js.
const mockBackend = { resolve: jest.fn() };
jest.mock('../core/vault-backend', () => ({
  vaultBackend: { accounts: { resolve: (...args) => mockBackend.resolve(...args) } },
}));

const accounts = require('./account-resolve');
const { createAccountResolve, signingRefusal, typeOf, isAccountRefusal } = accounts;
const { fakeAccountsCore, metaOf, SET_ASIDE } = require('../../../test/helpers/accounts-resolve-core');

const MAIN = '0x1111111111111111111111111111111111111111';
const PHONE = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const LEDGER = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';
const SAFE = '0x41aD4887971f90BB3fE4d83eCa65177281283261';
const HW = 1000000;

const coded = (code) => Object.assign(new Error(code), { code });
const errorOf = (promise) => promise.then(() => null, (err) => err);
const over = (meta, options = {}) => createAccountResolve(fakeAccountsCore(() => meta, options));

describe('by index', () => {
  const meta = metaOf([
    { index: 0, name: 'Main Wallet', address: MAIN },
    { index: 1, name: 'One' },
    { index: 1, name: 'Also one', type: 'remote', address: PHONE },
    { index: HW, name: 'Stax', type: 'ledger', address: LEDGER, path: "44'/60'/0'/0/0" },
  ]);

  test('ok: the account signing reads there, and the lock state', async () => {
    await expect(over(meta, { unlocked: true }).resolveIndex(0)).resolves.toEqual({
      unlocked: true,
      account: expect.objectContaining({ index: 0, kind: 'vault', can_sign: true, reason: null, recorded_address: MAIN }),
    });
    await expect(over(meta).resolveIndex(HW)).resolves.toMatchObject({
      unlocked: false,
      account: { kind: 'ledger', address: LEDGER, can_sign: true },
    });
  });

  test('two records at the index: ambiguous, refused', async () => {
    expect(await errorOf(over(meta).resolveIndex(1))).toMatchObject({
      code: 'ACCOUNT_AMBIGUOUS',
      message: expect.stringMatching(/^Two accounts in your wallet have this account's number/),
    });
  });

  test('no record at a device index: absent, refused as a device gone', async () => {
    expect(await errorOf(over(meta).resolveIndex(HW + 1))).toMatchObject({
      code: 'ACCOUNT_ABSENT',
      message: 'Device account no longer exists; reconnect the device',
    });
  });
});

describe('by address', () => {
  const meta = metaOf([
    { index: 0, name: 'Main Wallet', address: MAIN },
    { index: 2, name: 'Legacy' },
    { index: HW, name: 'Phone', type: 'remote', address: PHONE },
    { index: HW + 1, name: 'Phone again', type: 'remote', address: PHONE },
    { index: HW + 2, name: 'Safe', type: 'safe', address: SAFE, owners: [0], threshold: 1 },
  ]);

  test('the preferred index, when it may sign for the address; two that may: ambiguous', async () => {
    await expect(over(meta, { unlocked: true }).resolveAddress(PHONE, { preferIndex: HW + 1 })).resolves.toMatchObject({ index: HW + 1 });
    expect(await errorOf(over(meta, { unlocked: true }).resolveAddress(PHONE))).toMatchObject({
      code: 'ACCOUNT_AMBIGUOUS',
      message: expect.stringMatching(/^More than one account in your wallet has this address/),
    });
  });

  test('a record that never signs is still the answer, with its reason; none: no account', async () => {
    const safe = await over(meta, { unlocked: true }).resolveAddress(SAFE);
    expect(safe).toMatchObject({ index: HW + 2, kind: 'safe', reason: 'safe' });
    await expect(over(meta, { unlocked: true }).resolveAddress('0x9999999999999999999999999999999999999999')).resolves.toBeNull();
  });

  test('locked, with a record only the vault can give an address to: unlock first', async () => {
    expect(await errorOf(over(meta).resolveAddress('0x9999999999999999999999999999999999999999'))).toMatchObject({
      code: 'ACCOUNTS_LOCKED',
      message: expect.stringMatching(/^Unlock your wallet/),
    });
  });

  test('prefer_index goes only as an account number', async () => {
    const ask = fakeAccountsCore(() => meta);
    const resolver = createAccountResolve(ask);
    await resolver.resolveAddress(PHONE, { preferIndex: HW }).catch(() => null);
    await resolver.resolveAddress(PHONE, { preferIndex: -1 }).catch(() => null);
    await resolver.resolveAddress(PHONE, { preferIndex: '7' }).catch(() => null);
    expect(ask.calls.map((call) => call.query)).toEqual([
      { address: PHONE, prefer_index: HW },
      { address: PHONE },
      { address: PHONE },
    ]);
  });
});

describe('every record', () => {
  test("each with `shadowed` and `duplicate`, and the active index", async () => {
    const meta = metaOf([{ index: 1, name: 'One', type: 'remote', address: PHONE }, { index: 1, name: 'Two' }], { activeWalletIndex: 1 });
    const { accounts: all, activeIndex } = await over(meta).resolveAll();
    expect(activeIndex).toBe(1);
    expect(all).toEqual([
      expect.objectContaining({ index: 1, kind: 'phone', shadowed: false, duplicate: true }),
      expect.objectContaining({ index: 1, kind: 'vault', shadowed: true, duplicate: true, reason: 'shadowed' }),
    ]);
  });
});

describe("accounts the core can't read now", () => {
  test.each([
    ['a file the core set aside', { source: SET_ASIDE }],
    ['a read the OS failed (storage)', { fail: 'storage' }],
    ['a reply too large to say (state unknown)', { fail: 'state_unknown' }],
    ['a reply too large for one frame', { fail: 'too_large' }],
  ])('%s: ACCOUNTS_UNAVAILABLE, for every question', async (_label, { source = metaOf([]), fail = null }) => {
    const resolver = over(source, { fail });
    for (const ask of [() => resolver.resolveIndex(0), () => resolver.resolveAddress(PHONE), () => resolver.resolveAll()]) {
      expect(await errorOf(ask())).toMatchObject({
        code: 'ACCOUNTS_UNAVAILABLE',
        message: "Freedom couldn't read the wallet's accounts right now. Try again.",
      });
    }
  });

  test('an answer that is no answer is unavailable too', async () => {
    const resolver = createAccountResolve(async () => null);
    expect(await errorOf(resolver.resolveIndex(0))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    const odd = createAccountResolve(async () => ({ metadata: 'ok', unlocked: true, status: 'surprise', account: null }));
    expect(await errorOf(odd.resolveIndex(0))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(await errorOf(odd.resolveAddress(PHONE))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(await errorOf(odd.resolveAll())).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
  });

  // Before the metadata handoff the core refuses (`not_moved`; an older
  // core's request never goes, `requirement_unmet`): its signing refuses
  // then too, so the refusal goes on as the core's.
  test.each([['not_moved'], ['requirement_unmet']])('%s goes on as the core said it', async (code) => {
    const err = await errorOf(createAccountResolve(async () => Promise.reject(coded(code))).resolveIndex(0));
    expect(err).toMatchObject({ code });
    expect(isAccountRefusal(err)).toBe(false);
  });
});

// Codex rounds 6 and 7 on #1563, and its eighth look at #1566: no file
// beside a vault is metadata missing, not accounts removed. An answer that
// says an account isn't there is no answer then; with no vault, it is.
describe('no file', () => {
  const resolverFor = (vault) => createAccountResolve(fakeAccountsCore(() => undefined), { vaultExists: async () => vault });

  test('beside a vault: absent by index or address, or no records, is unavailable', async () => {
    const resolver = resolverFor(true);
    expect(await errorOf(resolver.resolveIndex(HW))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(await errorOf(resolver.resolveAddress(PHONE))).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    expect(await errorOf(resolver.resolveAll())).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    // The vault's own key at a low index is still the core's answer.
    await expect(resolver.resolveIndex(0)).resolves.toMatchObject({ account: { kind: 'vault' } });
  });

  // Codex's ninth look at #1566: the core answers active 0 then, its
  // default, not the account last used: no active account is known.
  test('beside a vault: no active account', async () => {
    expect(await errorOf(resolverFor(true).resolveActiveIndex())).toMatchObject({ code: 'ACCOUNTS_UNAVAILABLE' });
    await expect(resolverFor(false).resolveActiveIndex()).resolves.toBe(0);
  });

  test('with no vault: no account, and no records', async () => {
    const resolver = resolverFor(false);
    expect(await errorOf(resolver.resolveIndex(HW))).toMatchObject({ code: 'ACCOUNT_ABSENT' });
    await expect(resolver.resolveAddress(PHONE)).resolves.toBeNull();
    await expect(resolver.resolveAll()).resolves.toMatchObject({ accounts: [] });
  });
});

// The test core's own rules, as the real core's (Codex's ninth look at
// #1566; the parity test in identity-manager.integration.test.js checks
// them against the core): a falsy path is no path, and one key path is one
// key, however it is written.
describe("the test core's paths", () => {
  test('a falsy path: the index\'s own key below the device range, none above', async () => {
    const meta = metaOf([{ index: 1, path: '' }, { index: 2, path: false }, { index: 3, path: 0 }, { index: HW, path: '' }, { index: HW + 1, path: 0 }]);
    const resolver = over(meta, { unlocked: true });
    for (const index of [1, 2, 3]) await expect(resolver.resolveIndex(index)).resolves.toMatchObject({ account: { kind: 'vault', can_sign: true } });
    for (const index of [HW, HW + 1]) await expect(resolver.resolveIndex(index)).resolves.toMatchObject({ account: { reason: 'on_device' } });
  });

  test('one key path written two ways is one address, held twice', async () => {
    const meta = metaOf([{ index: HW, path: 'm/44/60' }, { index: HW + 1, path: '44/060' }]);
    const resolver = over(meta, { unlocked: true });
    const { account: first } = await resolver.resolveIndex(HW);
    const { account: second } = await resolver.resolveIndex(HW + 1);
    expect(second.address).toBe(first.address);
    expect(await errorOf(resolver.resolveAddress(first.address))).toMatchObject({ code: 'ACCOUNT_AMBIGUOUS' });
  });
});

describe('signingRefusal', () => {
  const account = (fields) => ({ index: 3, kind: 'vault', can_sign: false, ...fields });

  test('an account that signs, or that only the lock stops, goes on', () => {
    expect(signingRefusal(account({ can_sign: true, reason: null }))).toBeNull();
    expect(signingRefusal(account({ reason: 'locked' }))).toBeNull();
  });

  test.each([
    ['device_gone', 'ACCOUNT_REFUSED', /Device account no longer exists/],
    ['safe', 'ACCOUNT_REFUSED', /Safe accounts cannot sign directly/],
    ['on_device', 'ACCOUNT_REFUSED', /keeps its key on another device/],
    ['path', 'ACCOUNT_REFUSED', /derivation path/],
    ['ledger_record', 'ACCOUNT_REFUSED', /Ledger/],
    ['address', 'ACCOUNT_REFUSED', /phone account's address/],
    ['unknown_type', 'ACCOUNT_REFUSED', /doesn't know how to sign/],
    ['index', 'ACCOUNT_REFUSED', /past what can sign/],
    ['shadowed', 'ACCOUNT_AMBIGUOUS', /^Two accounts/],
    ['a reason the core may add later', 'ACCOUNT_REFUSED', /doesn't know how to sign/],
  ])('%s: refused (%s)', (reason, code, message) => {
    const refused = signingRefusal(account({ reason }));
    expect(refused).toMatchObject({ code, message: expect.stringMatching(message) });
    expect(isAccountRefusal(refused)).toBe(true);
  });

  test('no account at all is a device gone', () => {
    expect(signingRefusal(null)).toMatchObject({ code: 'ACCOUNT_ABSENT' });
  });
});

test("the core's kinds as main's record types", () => {
  expect(['vault', 'ledger', 'phone', 'safe', 'unknown', undefined].map((kind) => typeOf({ kind }))).toEqual([
    'mnemonic',
    'ledger',
    'remote',
    'safe',
    null,
    null,
  ]);
});

test("the app's resolver asks the core's accounts.resolve, as the caller asked", async () => {
  mockBackend.resolve.mockResolvedValue({ metadata: 'ok', unlocked: true, status: 'ok', account: { index: 0, kind: 'vault', can_sign: true, reason: null } });
  await accounts.resolveIndex(0, { caller: 'chrome' });
  await accounts.resolveAddress(PHONE, { preferIndex: 4 });
  expect(mockBackend.resolve.mock.calls).toEqual([
    [{ index: 0 }, 'chrome'],
    [{ address: PHONE, prefer_index: 4 }, null],
  ]);
});

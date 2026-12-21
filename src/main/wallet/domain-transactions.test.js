'use strict';

const { DomainTransactions } = require('./domain-transactions');
const { accountResolveFor, metaOf } = require('../../../test/helpers/accounts-resolve-core');
const account = { index: 0, address: '0x000000000000000000000000000000000000dEaD', type: 'mnemonic' };
const other = '0x000000000000000000000000000000000000bEEF';
// Which account signs is the identity core's answer (`accounts.resolve`,
// freedom-browser #1566) over `state.meta`, the wallet's file; `core` its
// options (`fail`: every request fails with that code).
function fixture(core = {}) {
  const state = { meta: metaOf([{ ...account }]) };
  const dependencies = { identityManager: { resolveActiveWalletIndex: jest.fn(async () => 0), getDerivedWallets: jest.fn(async () => [account]) },
    accounts: accountResolveFor(() => state.meta, core),
    estimateGas: jest.fn(async () => ({ gasLimit: '100000' })), getGasPrices: jest.fn(async () => ({ type: 'eip1559', maxFeePerGas: '10', maxPriorityFeePerGas: '1' })),
    balance: jest.fn(async () => 10n ** 22n), signAndRecord: jest.fn(async () => ({ hash: `0x${'a'.repeat(64)}` })), getSigner: jest.fn(async () => ({})) };
  const wallet = new DomainTransactions(dependencies);
  const plan = { id: 'domain_fixture', name: 'test.eth', step: 'commit', account, to: '0x0000000000000000000000000000000000000001', data: '0x1234', value: '123', label: 'Commit test.eth', summary: 'Commit costs gas; does not buy the name.' };
  const context = { requestApproval: jest.fn(async () => 'approved'), revalidate: jest.fn(async () => {}), beforeSend: jest.fn(async () => {}) };
  return { wallet, dependencies, plan, context, state };
}
const nothingAsked = f => {
  expect(f.context.requestApproval).not.toHaveBeenCalled();
  expect(f.context.beforeSend).not.toHaveBeenCalled();
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled();
};
test('shows exact intent and maximum fee, revalidates, journals then uses the existing recorder', async () => {
  const f = fixture();
  await f.wallet.send(f.plan, f.context);
  expect(f.context.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ action: 'wallet_transaction', operation: 'domain_execute',
    inputPreview: f.plan.summary, wallet: expect.objectContaining({ chainId: 1, data: '0x1234', maxFee: '0.000000000001 ETH' }) }));
  expect(f.context.revalidate.mock.invocationCallOrder[0]).toBeLessThan(f.context.beforeSend.mock.invocationCallOrder[0]);
  expect(f.context.beforeSend.mock.invocationCallOrder[0]).toBeLessThan(f.dependencies.signAndRecord.mock.invocationCallOrder[0]);
  expect(f.dependencies.signAndRecord).toHaveBeenCalledWith(expect.objectContaining({ chainId: 1, redactErrors: true }), {}, expect.objectContaining({ metadata: expect.objectContaining({ domainOperationId: f.plan.id }) }));
  expect(f.dependencies.getSigner.mock.invocationCallOrder[0]).toBeLessThan(f.context.beforeSend.mock.invocationCallOrder[0]);
});
test.each(['declined', 'withdrawn'])('a %s decision never signs or marks dispatch', async decision => {
  const f = fixture(); f.context.requestApproval.mockResolvedValue(decision);
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_DECLINED' });
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled(); expect(f.context.beforeSend).not.toHaveBeenCalled();
});
test('changed state or cancellation after approval prevents dispatch', async () => {
  const f = fixture(); f.context.revalidate.mockRejectedValue(new Error('stale'));
  await expect(f.wallet.send(f.plan, f.context)).rejects.toThrow('stale');
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled();
  const controller = new AbortController();
  const g = fixture(); g.context.signal = controller.signal;
  g.context.requestApproval.mockImplementation(async () => { controller.abort(); return 'approved'; });
  await expect(g.wallet.send(g.plan, g.context)).rejects.toThrow();
  expect(g.dependencies.signAndRecord).not.toHaveBeenCalled();
});
test('insufficient balance and unsupported signers never reach approval', async () => {
  const f = fixture(); f.dependencies.balance.mockResolvedValue(0n);
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_BALANCE' });
  expect(f.context.requestApproval).not.toHaveBeenCalled();
  f.state.meta = metaOf([{ ...account, type: 'safe' }]);
  await expect(f.wallet.account(0)).rejects.toThrow('supported');
});

// Codex's eighth look at #1566: which account a domain step signs as is the
// identity core's answer, asked before anything is shown, and signing's own
// refusal comes before the dispatch marker. A refused step asks nothing and
// marks nothing, so the operation stays ready to retry.
test('two records at the account\'s index ask nothing, mark no dispatch and send nothing', async () => {
  const f = fixture();
  f.state.meta = metaOf([{ ...account }, { index: 0, address: other, type: 'mnemonic' }]);
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining('Two accounts') });
  nothingAsked(f);
  expect(f.dependencies.getSigner).not.toHaveBeenCalled();
});

test('accounts the core can\'t read now ask nothing, mark no dispatch and send nothing', async () => {
  const f = fixture({ fail: 'storage' });
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining("couldn't read") });
  nothingAsked(f);
  expect(f.dependencies.getSigner).not.toHaveBeenCalled();
});

test('a record signing would refuse asks nothing', async () => {
  const f = fixture();
  f.state.meta = metaOf([{ index: 0, address: account.address, type: 'ledger', path: 'not a path' }]);
  f.plan.account = { ...account, type: 'ledger' };
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining('Ledger') });
  nothingAsked(f);
});

test('a second record at the index during approval marks no dispatch and sends nothing', async () => {
  const f = fixture();
  f.context.requestApproval.mockImplementation(async () => {
    f.state.meta = metaOf([{ ...account }, { index: 0, address: other, type: 'mnemonic' }]);
    return 'approved';
  });
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining('Two accounts') });
  expect(f.context.beforeSend).not.toHaveBeenCalled();
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled();
});

test('signing\'s own refusal comes before the dispatch marker', async () => {
  const f = fixture();
  const ambiguous = Object.assign(new Error("Two accounts in your wallet have this account's number, so Freedom can't tell which one this is."), { code: 'ACCOUNT_AMBIGUOUS' });
  f.dependencies.getSigner.mockRejectedValue(ambiguous);
  await expect(f.wallet.send(f.plan, f.context)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: ambiguous.message });
  expect(f.context.beforeSend).not.toHaveBeenCalled();
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled();
  // Any other failure to get the signer marks nothing either.
  const g = fixture();
  g.dependencies.getSigner.mockRejectedValue(new Error('backend gone'));
  await expect(g.wallet.send(g.plan, g.context)).rejects.toThrow('backend gone');
  expect(g.context.beforeSend).not.toHaveBeenCalled();
  expect(g.dependencies.signAndRecord).not.toHaveBeenCalled();
});

test('without an index, the core\'s active account is the one used, not the local read\'s', async () => {
  const f = fixture();
  f.state.meta = metaOf([{ ...account }, { index: 2, address: other, type: 'mnemonic', name: 'Savings' }], { activeWalletIndex: 0 });
  // The old local read says 0; the core says 2.
  f.dependencies.identityManager.getActiveWalletIndex = jest.fn(() => 0);
  f.dependencies.identityManager.resolveActiveWalletIndex.mockResolvedValue(2);
  expect(await f.wallet.account()).toEqual({ index: 2, address: other, type: 'mnemonic', name: 'Savings' });
  expect(f.dependencies.identityManager.getActiveWalletIndex).not.toHaveBeenCalled();
  // The core can't say which is active: nothing is chosen, never account 0.
  f.dependencies.identityManager.resolveActiveWalletIndex.mockRejectedValue(Object.assign(new Error("Freedom couldn't read the wallet's accounts right now. Try again."), { code: 'ACCOUNTS_UNAVAILABLE' }));
  await expect(f.wallet.account()).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining("couldn't read") });
});

test('an index the wallet doesn\'t list, or a device account gone, is refused', async () => {
  const f = fixture();
  await expect(f.wallet.account(3)).rejects.toThrow('supported');
  await expect(f.wallet.account(1000000)).rejects.toMatchObject({ code: 'DOMAIN_UNAVAILABLE', message: expect.stringContaining('no longer exists') });
});

test('a typed domain description reaches the approval card beside the exact transaction', async () => {
  const f = fixture();
  f.plan.presentation = { format: 'freedom-domain-approval/1', action: 'register_commit', name: 'test.eth',
    items: [{ label: 'Name', value: 'test.eth' }], contract: { address: f.plan.to, name: 'ENS ETHRegistrarController' } };
  await f.wallet.send(f.plan, f.context);
  const { wallet } = f.context.requestApproval.mock.calls[0][0];
  expect(wallet.domain).toEqual(f.plan.presentation);
  expect(wallet).toMatchObject({ to: f.plan.to, data: '0x1234', value: '0.000000000000000123 ETH' });
});

test.each([
  [{ type: 'eip1559', maxFeePerGas: '10' }],
  [{ type: 'eip1559', maxFeePerGas: '10', maxPriorityFeePerGas: null }],
  [{ type: 'eip1559', maxFeePerGas: '10', maxPriorityFeePerGas: '0' }],
  [{ type: 'eip1559', maxPriorityFeePerGas: '1' }],
])('a partial EIP-1559 quote %j is refused before approval', async fees => {
  const f = fixture(); f.dependencies.getGasPrices.mockResolvedValue(fees);
  await expect(f.wallet.send(f.plan, f.context)).rejects.toThrow('maximum network fee');
  expect(f.context.requestApproval).not.toHaveBeenCalled();
  expect(f.dependencies.signAndRecord).not.toHaveBeenCalled();
});

test('ownWallet checks an address against the profile’s own wallet list', async () => {
  const f = fixture();
  f.dependencies.identityManager.getDerivedWallets.mockResolvedValue([{ ...account, name: 'Savings\u202e' },
    { index: 1, address: '0x000000000000000000000000000000000000bEEF', type: 'safe', name: 'Team' }]);
  expect(await f.wallet.ownWallet(account.address.toLowerCase())).toEqual({ status: 'own', name: 'Savings ' });
  expect(await f.wallet.ownWallet('0x000000000000000000000000000000000000beef')).toEqual({ status: 'own', name: 'Team' });
  expect(await f.wallet.ownWallet('0x000000000000000000000000000000000000cafE')).toEqual({ status: 'other' });
  f.dependencies.identityManager.getDerivedWallets.mockResolvedValue([account, { index: 1, address: null, type: 'mnemonic' }]);
  expect(await f.wallet.ownWallet('0x000000000000000000000000000000000000cafE')).toEqual({ status: 'unknown' });
});

'use strict';

const { getAddress, formatEther } = require('ethers');
const { DomainError, refuse } = require('../domains/contracts');

const walletName = wallet => String(wallet.name || `Wallet ${wallet.index + 1}`).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 80);
const SIGNING_TYPES = ['mnemonic', 'ledger', 'remote'];

// Shared wallet bridge. DomainService supplies an already encoded typed plan;
// this module has no page API and never accepts calldata from an Agent tool.
class DomainTransactions {
  constructor(options = {}) {
    this.identity = options.identityManager || require('../identity-manager');
    // Domain reveal calldata contains a registration secret. Do not use the
    // general estimator's verbose RPC-error logger for this private workflow.
    this.estimateGas = options.estimateGas || (async tx => {
      const { toQuantity } = require('ethers');
      const response = await require('../networks/chain-data').request(1, 'eth_estimateGas', [{
        from: tx.from, to: tx.to, value: toQuantity(BigInt(tx.value)), data: tx.data,
      }]);
      return { gasLimit: (BigInt(response.result) * 120n / 100n).toString() };
    });
    this.getGasPrices = options.getGasPrices || require('./transaction-service').getGasPrices;
    this.signAndRecord = options.signAndRecord || require('./tx-recorder').signAndRecord;
    this.getSigner = options.getSigner || require('./signers').getSigner;
    // Which account signs, as the identity core answers it (./account-resolve.js, or a fake of it).
    this.accounts = options.accounts || require('./account-resolve');
    this.balance = options.balance || (async address => {
      const response = await require('../networks/chain-data').request(1, 'eth_getBalance', [address, 'latest']);
      return BigInt(response.result);
    });
  }
  // The account as the identity core signs as it (`accounts.resolve`,
  // freedom-browser #1566), asked before anything is shown: two records at
  // the index, a device account gone, a record signing would refuse, or
  // accounts the core can't read now refuse here, so no approval is asked
  // for a step that can't be sent and the operation stays ready to retry
  // (Codex's eighth look at #1566). Only an account the wallet lists is
  // offered; a vault account the lock alone stops goes on, and the
  // approval offers the unlock.
  async account(index) {
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) refuse('Choose a valid Freedom wallet account.', 'DOMAIN_INVALID');
    let account;
    try {
      // The core's active account (Codex's eighth look at #1566).
      const selected = index ?? (await this.identity.resolveActiveWalletIndex());
      ({ account } = await this.accounts.resolveIndex(selected));
    } catch (error) {
      throw this.#refusal(error);
    }
    const type = this.accounts.typeOf(account);
    if (account.recorded === false || !SIGNING_TYPES.includes(type)) refuse('Choose a supported Freedom wallet: local, Ledger or remote.');
    const refused = this.accounts.signingRefusal(account);
    if (refused) throw this.#refusal(refused);
    // A locked vault's record that holds no address: only the vault can say which it is.
    if (!account.address) refuse('Unlock your wallet so Freedom can tell which account this is.');
    return { index: account.index, address: getAddress(account.address), type, name: walletName(account) };
  }
  // An account refusal (./account-resolve.js) as a domain refusal, so the
  // reason reaches the Agent: nothing was asked or sent. Any other error
  // stays as it is.
  #refusal(error) {
    return this.accounts.isAccountRefusal(error) ? new DomainError('DOMAIN_UNAVAILABLE', error.message) : error;
  }
  // Whether an address is one of this profile's own wallets, decided from the
  // wallet list itself, never from anything a model says about the address.
  async ownWallet(address) {
    const wallets = await this.identity.getDerivedWallets();
    const own = wallets.find(item => item.address && item.address.toLowerCase() === String(address).toLowerCase());
    if (own) return { status: 'own', name: walletName(own) };
    // A locked vault can leave a wallet without a readable address.
    return { status: wallets.some(item => !item.address) ? 'unknown' : 'other' };
  }
  async send(plan, context) {
    if (typeof context.requestApproval !== 'function') refuse('This operation needs Freedom’s wallet approval surface.');
    context.signal?.throwIfAborted();
    const account = await this.account(plan.account.index);
    if (account.address !== plan.account.address || account.type !== plan.account.type) refuse('The selected wallet changed. Prepare a new domain operation.', 'DOMAIN_STALE');
    const intent = { to: plan.to, data: plan.data, value: plan.value, chainId: 1, redactErrors: true };
    const [estimate, fees] = await Promise.all([this.estimateGas({ from: account.address, ...intent }), this.getGasPrices(1)]);
    const tx = { ...intent, gasLimit: estimate.gasLimit,
      ...(fees.type === 'eip1559' ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas } : { gasPrice: fees.gasPrice }) };
    const gasPrice = tx.maxFeePerGas || tx.gasPrice;
    // A partial EIP-1559 quote (a cap without a priority fee) would be
    // re-quoted at signing, so the approved maximum fee would not be the one
    // signed. Refuse it here, like a missing or zero quote.
    if (!tx.gasLimit || !gasPrice || BigInt(tx.gasLimit) <= 0n || BigInt(gasPrice) <= 0n ||
        (fees.type === 'eip1559' && (!tx.maxPriorityFeePerGas || BigInt(tx.maxPriorityFeePerGas) <= 0n)) ||
        (tx.maxPriorityFeePerGas && BigInt(tx.maxPriorityFeePerGas) > BigInt(gasPrice))) refuse('The maximum network fee could not be determined.');
    const maxFee = BigInt(tx.gasLimit) * BigInt(gasPrice);
    const checkBalance = async () => {
      if (await this.balance(account.address) < BigInt(tx.value) + maxFee) refuse('This wallet needs more ETH for the domain operation and its maximum network fee.', 'DOMAIN_BALANCE');
    };
    await checkBalance();
    context.signal?.throwIfAborted();
    const decision = await context.requestApproval({
      action: 'wallet_transaction', operation: 'domain_execute', label: plan.label, inputPreview: plan.summary,
      wallet: { kind: 'transaction', chainId: 1, chainName: 'Ethereum', account,
        to: tx.to, value: `${formatEther(tx.value)} ETH`, maxFee: `${formatEther(maxFee)} ETH`,
        // The typed card description; the renderer falls back to the generic
        // transaction card (with this one-line-per-item summary) if it is invalid.
        summary: plan.summary, ...(plan.presentation && { domain: plan.presentation }),
        data: plan.data, requiresUnlock: account.type === 'mnemonic' },
    });
    if (![true, 'approved'].includes(decision) && decision?.status !== 'approved') throw new DomainError('DOMAIN_DECLINED', 'The domain transaction was not approved.');
    context.signal?.throwIfAborted();
    const current = await this.account(account.index);
    if (current.address !== account.address || current.type !== account.type) refuse('The wallet changed during approval.', 'DOMAIN_STALE');
    await context.revalidate();
    await checkBalance();
    context.signal?.throwIfAborted();
    // The signer before the journal (Codex's eighth look at #1566): its own
    // refusal (two records at the index now, a device account gone) comes
    // while nothing has been handed to it, so no dispatch marker says the
    // step may have been sent, and the operation stays ready to retry.
    let signer;
    try {
      // `expect`: the account the user approved (approved-accounts.js).
      signer = await this.getSigner(account.index, { expect: require('./approved-accounts').expectOf(account) });
    } catch (error) {
      throw this.#refusal(error);
    }
    // The account the signer signs as, against the one the approval showed
    // (Codex's eighth look at #1566). The check after approval comes before
    // the last balance check, and the record can change during it: another
    // valid path at the index is another key and address, another kind of
    // account another device. Either is refused here, before the dispatch
    // marker, so nothing is sent and the step stays ready. The signer's own
    // address is the one it signs with (a vault signer keeps the first it
    // answers), so it is asked last.
    const now = await this.account(account.index);
    let signerAddress;
    try {
      signerAddress = this.accounts.canonicalAddress(await signer.getAddress());
    } catch (error) {
      throw this.#refusal(error);
    }
    if (now.type !== account.type || now.address !== account.address || signerAddress !== account.address) {
      refuse('The wallet account changed after approval. Nothing was sent.');
    }
    context.signal?.throwIfAborted();
    // Journal durably before signing/broadcast; failure from this point is
    // uncertain until reconciled. No signer failure authorizes a second send.
    await context.beforeSend();
    context.signal?.throwIfAborted();
    return this.signAndRecord(tx, signer, {
      kind: require('./tx-recorder').KINDS.DAPP_SEND, fromAddress: account.address,
      metadata: { domainOperationId: plan.id, domain: plan.name, domainStep: plan.step },
    });
  }
}
module.exports = { DomainTransactions };

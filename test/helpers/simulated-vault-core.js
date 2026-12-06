/**
 * The identity core's signing methods (freedom-core design 0002) for unit
 * tests, simulated with ethers. The real core matches ethers byte for byte
 * for every input it accepts (freedom-core vectors/signing.json), so tests
 * of main's wiring can compare against ethers directly.
 *
 * `identity.isUnlocked()` drives the lock and `identity.exportPrivateKey()`
 * the key the simulation signs with; every call is recorded in
 * `core.calls` as `[method, ...args]`.
 */
const { Wallet, TypedDataEncoder } = require('ethers');
const { hashedTypes, simulatedApprovals } = require('./simulated-approvals');

/**
 * `core.approvals` (made here if the test gave none) simulates the core's
 * approval tokens (`simulated-approvals.js`): `approval.*`, and the check
 * each `sign.*` makes of the `authorization` it is given, before the key.
 */
function simulatedVaultBackend(identity, core) {
  const wallet = () => new Wallet(identity.exportPrivateKey());
  if (!core.approvals) core.approvals = simulatedApprovals();
  const approvals = core.approvals;
  const admit = (method, ...args) => {
    core.calls.push([method, ...args]);
    if (!identity.isUnlocked()) {
      throw Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
    }
  };
  return {
    addresses: async ({ accounts = [] } = {}) => {
      admit('keys.addresses', accounts);
      return {
        user_wallets: accounts.map((account) => ({ account, address: wallet().address })),
      };
    },
    sign: {
      transaction: async (key, tx, options = {}) => {
        // A flagged dApp send's `rule` reply (design 0012).
        const rule = approvals.authorize('sign.transaction', key.index, { tx }, options);
        admit('sign.transaction', key, tx);
        const fees =
          tx.type === 0
            ? { gasPrice: BigInt(tx.gas_price) }
            : {
                maxFeePerGas: BigInt(tx.max_fee_per_gas),
                maxPriorityFeePerGas: BigInt(tx.max_priority_fee_per_gas),
              };
        const raw = await wallet().signTransaction({
          type: tx.type,
          chainId: BigInt(tx.chain_id),
          nonce: Number(tx.nonce),
          gasLimit: BigInt(tx.gas_limit),
          to: tx.to,
          value: BigInt(tx.value),
          data: tx.data,
          ...fees,
        });
        return rule ? { raw, rule } : { raw };
      },
      message: async (key, bytes, options = {}) => {
        approvals.authorize('sign.message', key.index, { message: '0x' + Buffer.from(bytes).toString('hex') }, options);
        admit('sign.message', key, Buffer.from(bytes).toString('hex'));
        return wallet().signMessage(bytes);
      },
      // The core signs only the confirmed digest (freedom-core #88): any
      // other is invalid_argument, before the key (so also while locked).
      typedData: async (key, data, expectedHash, options = {}) => {
        core.calls.push(['sign.typed_data', key, data, expectedHash]);
        approvals.authorize(
          'sign.typed_data',
          key.index,
          {
            typed_data: data,
            ...(options.primaryType !== undefined ? { primary_type: options.primaryType } : {}),
            ...(options.chainId !== undefined ? { chain_id: options.chainId } : {}),
            expected_hash: expectedHash,
          },
          options
        );
        const types = hashedTypes(data.types, options.primaryType);
        const hash = TypedDataEncoder.hash(data.domain, types, data.message);
        if (expectedHash !== hash) {
          throw Object.assign(
            new Error('invalid typed data: typed data hash is not the confirmed one (expected_hash)'),
            { code: 'invalid_argument' }
          );
        }
        if (!identity.isUnlocked()) {
          throw Object.assign(new Error('Vault is locked'), { code: 'vault_locked' });
        }
        return wallet().signTypedData(data.domain, types, data.message);
      },
    },
    approval: approvals.approval,
    typedDataView: async (data, options = {}) => {
      core.calls.push(['typed_data.hash', data, options]);
      const named = { ...data, types: hashedTypes(data.types, options.primaryType) };
      return {
        hash: TypedDataEncoder.hash(named.domain, named.types, named.message),
        view: simulatedView(named, options),
      };
    },
    typedDataHash: async (data) => {
      core.calls.push(['typed_data.hash', data]);
      return TypedDataEncoder.hash(data.domain, data.types, data.message);
    },
  };
}

/**
 * The core's view of typed data (freedom-core design 0002, #88): ethers'
 * getPayload with primaryType as primary_type, and the three reports. The
 * simulated core passes the types it hashed (`hashedTypes`), so its view
 * names a primary type `match` or none `unknown`, as cored 0.40.0 does;
 * given other types, as the renderer's tests give it, the report reads
 * `mismatch` for a named type that isn't the root, as an older core's did.
 */
function simulatedView(data, { primaryType, chainId } = {}) {
  const payload = TypedDataEncoder.getPayload(data.domain, data.types, data.message);
  const declared = new Set((payload.types[payload.primaryType] || []).map((field) => field.name));
  const ignored = Object.keys(data.message || {})
    .filter((key) => !declared.has(key))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  let namedType = 'unknown';
  if (primaryType !== undefined) {
    namedType = typeof primaryType === 'string' && primaryType === payload.primaryType ? 'match' : 'mismatch';
  }
  const domainChain = data.domain?.chainId;
  let chain = 'unknown';
  if (domainChain === undefined || domainChain === null) chain = 'absent';
  else if (chainId !== undefined) chain = BigInt(domainChain) === BigInt(chainId) ? 'match' : 'mismatch';
  return {
    types: payload.types,
    domain: payload.domain,
    primary_type: payload.primaryType,
    message: payload.message,
    ignored,
    named_type: namedType,
    chain,
  };
}

module.exports = { simulatedVaultBackend, simulatedView };

const { ethers } = require('ethers');
const myotis = require('../myotis/myotis-manager');
const { ccipReadFetch, isHexData } = require('./ccip-fetch');
const {
  universalResolverCall,
  universalResolverReverse,
  isResolverNotFoundError,
} = require('../ens-resolver');

// Myotis 0.1.7's ENS API walks the legacy registry. Its generic EVM API
// verifies arbitrary calls against an attested optimistic root, so use that
// API for the canonical Universal Resolver and ethers' ERC-3668 driver.
class MyotisProvider extends ethers.AbstractProvider {
  constructor() {
    super(1, { cacheTimeout: -1 });
    this.epoch = myotis.getAvailabilityEpoch();
  }

  async _detectNetwork() {
    return ethers.Network.from(1);
  }

  // Bounds live in the shared helper — see `ccip-fetch.js`. The Colibri
  // provider uses the same function.
  async ccipReadFetch(transaction, data, urls) {
    return ccipReadFetch(transaction, data, urls);
  }

  async _perform(request) {
    if (request.method !== 'call') throw new Error('Unsupported Myotis ENS request');
    if (!myotis.isReady() || this.epoch !== myotis.getAvailabilityEpoch()) {
      throw new Error('Myotis availability changed during ENS resolution');
    }
    const tx = request.transaction;
    const rec = await myotis.ethCall({ to: tx.to, data: tx.data, block: 'latest' });
    if (!myotis.isReady() || this.epoch !== myotis.getAvailabilityEpoch()) {
      throw new Error('Myotis availability changed during ENS resolution');
    }
    if (rec.status === 'revert' && typeof rec.dataHex === 'string') {
      throw ethers.AbiCoder.getBuiltinCallException('call', tx, rec.dataHex);
    }
    // Not a grouped-loop regexp: see VALIDATING THE ANSWER in ccip-fetch.js.
    if (rec.status !== 'ok' || !isHexData(rec.resultHex)) {
      throw new Error('Myotis Universal Resolver call unavailable');
    }
    return rec.resultHex;
  }
}

async function resolveRecord({ method, name, addressHex, coinType = 60n }) {
  const provider = new MyotisProvider();
  // This provider requests latest (optimistic) state. Each callback
  // is independently verified; never claim finalized or block-pinned results.
  const metadata = { verified: false, blockNumber: null };
  try {
    if (method === 'reverse') {
      const result = await universalResolverReverse(
        provider,
        ethers.getBytes(addressHex),
        {},
        coinType
      );
      return { ...metadata, status: result.name ? 'ok' : 'noRecord', name: result.name };
    }
    const iface = new ethers.Interface([
      'function addr(bytes32) view returns (address)',
      'function addr(bytes32,uint256) view returns (bytes)',
      'function contenthash(bytes32) view returns (bytes)',
    ]);
    const fn =
      method === 'contenthash'
        ? 'contenthash'
        : coinType === 60n
          ? 'addr(bytes32)'
          : 'addr(bytes32,uint256)';
    const args = [ethers.namehash(name)];
    if (fn === 'addr(bytes32,uint256)') args.push(coinType);
    const { resolvedData } = await universalResolverCall(
      provider,
      name,
      iface.encodeFunctionData(fn, args)
    );
    const [value] = iface.decodeFunctionResult(fn, resolvedData);
    return {
      ...metadata,
      status: value === '0x' || value === ethers.ZeroAddress ? 'noRecord' : 'ok',
      ...(method === 'contenthash' ? { dataHex: value } : { addressHex: value }),
    };
  } catch (err) {
    // A name with no resolver: an address record says so (`noResolver`), so
    // the core's lookup off chain 1 stops there rather than reading the
    // default and Ethereum records too (cored 0.40.0; freedom-core design
    // 0004, "Address on any EVM chain"). The core takes `noResolver` for an
    // address record only; any other record of such a name is `noRecord`.
    if (isResolverNotFoundError(err)) {
      return { ...metadata, status: method === 'addr' ? 'noResolver' : 'noRecord' };
    }
    throw err;
  } finally {
    provider.destroy();
  }
}

module.exports = { MyotisProvider, resolveRecord };

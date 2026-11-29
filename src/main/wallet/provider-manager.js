/**
 * Provider Manager
 *
 * Manages ethers.js providers with fallback support for resilience.
 * Supports both public RPCs (for chains like Gnosis) and user-configured
 * RPC providers (for chains like Ethereum that require API keys).
 */

const { FallbackProvider, JsonRpcProvider } = require('ethers');
const { getChain, getAllChains } = require('./chains');
const registry = require('../networks/network-registry');
const {
  RPC_UNAVAILABLE,
  endpointFailure,
  providerRpcError,
  redactRpcText,
  loggableError,
} = require('./rpc-errors');

// Cache providers by chain ID
const providerCache = new Map();

// Provider configuration
const PROVIDER_CONFIG = {
  stallTimeout: 2000, // Time before trying next provider (increased for public RPCs)
  quorum: 1, // Require only 1 provider to agree (for speed)
  retries: 2, // Number of retries for failed requests
  retryDelay: 500, // Delay between retries in ms
};

/**
 * A JsonRpcProvider whose failed exchange throws no URL (#1040). Its URL
 * can be a keyed provider's, with the user's API key in it, and ethers
 * would quote it in the error's message, `info`, `request` and `response`
 * (rpc-errors.js). `_send` is where every exchange happens; a JSON-RPC
 * error answer is no failed exchange, and ethers builds its error from
 * the answer and the payload alone.
 */
class PoolProvider extends JsonRpcProvider {
  #chainId;

  constructor(url, chainId, options) {
    super(url, chainId, options);
    this.#chainId = chainId;
  }

  async _send(payload) {
    try {
      return await super._send(payload);
    } catch (err) {
      const method = Array.isArray(payload)
        ? payload.map((entry) => entry?.method).join(',')
        : payload?.method;
      throw endpointFailure(err, { chainId: this.#chainId, method });
    }
  }
}

function chainName(chainId) {
  return getChain(chainId)?.name || `chain ${chainId}`;
}

/**
 * The chain's rpc-role endpoint pool as JsonRpcProviders: keyless builtin
 * RPCs plus any keyed provider whose API key is configured, first URL
 * being the preferred one.
 */
function createProviderPool(chainId) {
  const rpcUrls = registry.getEndpoints(chainId, 'rpc');

  if (rpcUrls.length === 0) {
    const chain = getChain(chainId);
    throw new Error(
      `No RPC endpoints available for ${chain ? chain.name : `chain ${chainId}`}. ` +
        'Please configure an RPC provider (Alchemy, Infura, or DRPC) in Settings.'
    );
  }

  return rpcUrls.map(
    (url) =>
      new PoolProvider(url, chainId, {
        staticNetwork: true,
        batchMaxCount: 1, // Disable batching for public RPCs
      })
  );
}

/**
 * Create a FallbackProvider for a given chain
 */
function createFallbackProvider(chainId) {
  if (!getChain(chainId)) {
    throw new Error(`Unsupported chain ID: ${chainId}`);
  }

  const providers = createProviderPool(chainId).map((provider, index) => ({
    provider,
    priority: index === 0 ? 1 : 2, // First URL has higher priority
    weight: index === 0 ? 2 : 1,
    stallTimeout: PROVIDER_CONFIG.stallTimeout,
  }));

  return new FallbackProvider(providers, chainId, {
    quorum: PROVIDER_CONFIG.quorum,
  });
}

/**
 * Sleep helper for retries
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute a provider call with retry logic
 */
async function withRetry(fn, retries = PROVIDER_CONFIG.retries, chainId = null) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      console.warn(`[ProviderManager] Attempt ${attempt + 1} failed:`, redactRpcText(err.message));

      // If we hit a server error (403, 429, etc.), the FallbackProvider may be in a bad state
      // Clear the cache so the next attempt creates fresh providers
      if (chainId && isServerError(err)) {
        console.warn(`[ProviderManager] Server error detected, clearing provider cache for chain ${chainId}`);
        providerCache.delete(chainId);
      }

      if (attempt < retries) {
        await sleep(PROVIDER_CONFIG.retryDelay * (attempt + 1)); // Exponential backoff
      }
    }
  }
  throw lastError;
}

/**
 * Check if an error is a server-side error (rate limit, blocked, etc.)
 */
function isServerError(err) {
  const msg = err.message || '';
  return (
    err.code === RPC_UNAVAILABLE ||
    err.code === 'SERVER_ERROR' ||
    msg.includes('SERVER_ERROR') ||
    msg.includes('403') ||
    msg.includes('429') ||
    msg.includes('Too Many Requests') ||
    msg.includes('rate limit') ||
    msg.includes('blocked') ||
    msg.includes('invalid numeric value') // FallbackProvider quorum error from bad response
  );
}

/**
 * Get or create a provider for a chain
 */
function getProvider(chainId) {
  if (!providerCache.has(chainId)) {
    try {
      const provider = createFallbackProvider(chainId);
      providerCache.set(chainId, provider);
    } catch (err) {
      console.error(
        `[ProviderManager] Failed to create provider for chain ${chainId}:`,
        loggableError(err)
      );
      return null;
    }
  }
  return providerCache.get(chainId);
}

/**
 * Clear provider cache (for testing or when RPC config changes)
 * @param {number|string} [chainId] - Optional chain ID to clear specific cache
 */
function clearProviderCache(chainId) {
  if (chainId !== undefined) {
    providerCache.delete(chainId);
    providerCache.delete(String(chainId));
    providerCache.delete(Number(chainId));
  } else {
    providerCache.clear();
  }
}

/**
 * Called when RPC provider API keys change
 * Clears all cached providers so they get recreated with new URLs
 */
function onApiKeysChanged() {
  console.log('[ProviderManager] API keys changed, clearing provider cache');
  providerCache.clear();
  registry.invalidate();
}

/**
 * Get providers for all supported chains
 */
function getAllProviders() {
  const result = {};
  for (const chain of getAllChains()) {
    result[chain.chainId] = getProvider(chain.chainId);
  }
  return result;
}

/**
 * Test provider connectivity
 */
async function testProvider(chainId) {
  const provider = getProvider(chainId);
  if (!provider) {
    return { success: false, error: 'No provider available' };
  }

  try {
    const blockNumber = await provider.getBlockNumber();
    return { success: true, blockNumber };
  } catch (err) {
    // The renderer's answer (`wallet:test-provider`).
    const { message, code } = providerRpcError(err, chainId, chainName(chainId));
    return { success: false, error: message, code };
  }
}

module.exports = {
  getProvider,
  clearProviderCache,
  onApiKeysChanged,
  getAllProviders,
  testProvider,
  withRetry,
};

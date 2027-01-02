/**
 * Balance Service
 *
 * Fetches and caches wallet balances across chains.
 * Uses both in-memory cache (for speed) and persistent cache (for startup).
 * Dynamically fetches balances for all tokens registered in the chain registry.
 */

const { formatUnits, Interface } = require('ethers');
const chainData = require('../networks/chain-data');
const { getTokens, getToken, onTokensChanged } = require('../token-registry');
const { isChainAvailable } = require('../networks/network-registry');
const persistentCache = require('./balance-cache');

// ERC-20 ABI (minimal for balance checking)
const ERC20_ABI = ['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)'];
const ERC20_INTERFACE = new Interface(ERC20_ABI);

// In-memory balance cache (for fast repeated lookups within session)
const balanceCache = new Map();
// address (lowercase) -> { promise, generation }: the read under way, which
// reads of the same generation join.
const balanceRefreshes = new Map();
const CACHE_TTL_MS = 30000; // 30 seconds
// A cleared cache starts a new generation (per address, or for all): a read
// begun before the clear is not joined after it, and writes neither cache
// when it answers, so balances read before a payment was mined can't come
// back as fresh (#1598; Codex on #1648).
const balanceGenerations = new Map();
let allBalancesGeneration = 0;
const cacheKeyOf = (address) => `all:${address.toLowerCase()}`;
const generationOf = (key) => `${allBalancesGeneration}:${balanceGenerations.get(key) ?? 0}`;

/**
 * Get native token balance for an address on a chain, formatted with the
 * decimals of the chain's native currency as the wallet has it (`tokenInfo`:
 * a custom chain's may be 6), never an assumed 18 (Codex on
 * freedom-browser #1663, B8).
 */
async function getNativeBalance(address, chainId, tokenInfo) {
  try {
    const { result } = await chainData.request(chainId, 'eth_getBalance', [address, 'latest']);
    const balance = BigInt(result);

    return {
      raw: balance.toString(),
      formatted: formatUnits(balance, tokenInfo.decimals),
      symbol: tokenInfo.symbol,
      decimals: tokenInfo.decimals,
    };
  } catch (err) {
    console.error(`[BalanceService] Failed to get native balance for ${address} on chain ${chainId}:`, err.message);
    throw err;
  }
}

/**
 * Get ERC-20 token balance for an address
 */
async function getTokenBalance(address, tokenAddress, chainId, tokenInfo) {
  try {
    const [balanceCall, decimalsCall] = await Promise.all([
      chainData.request(chainId, 'eth_call', [
        { to: tokenAddress, data: ERC20_INTERFACE.encodeFunctionData('balanceOf', [address]) },
        'latest',
      ]),
      chainData.request(chainId, 'eth_call', [
        { to: tokenAddress, data: ERC20_INTERFACE.encodeFunctionData('decimals') },
        'latest',
      ]),
    ]);
    const [balance] = ERC20_INTERFACE.decodeFunctionResult('balanceOf', balanceCall.result);
    const [decimals] = ERC20_INTERFACE.decodeFunctionResult('decimals', decimalsCall.result);

    return {
      raw: balance.toString(),
      formatted: formatUnits(balance, decimals),
      symbol: tokenInfo.symbol,
      decimals: Number(decimals),
      tokenAddress,
    };
  } catch (err) {
    console.error(`[BalanceService] Failed to get token balance for ${address} (${tokenAddress}) on chain ${chainId}:`, err.message);
    throw err;
  }
}

/**
 * Get all balances for an address (native + known tokens)
 * Returns balances keyed by token key (e.g., "1:native", "100:0xdBF3...")
 * On fetch errors, preserves previous cached values instead of showing errors.
 */
function getAllBalances(address) {
  const key = address.toLowerCase();
  const generation = generationOf(key);
  const running = balanceRefreshes.get(key);
  if (running && running.generation === generation) return running.promise;
  const promise = fetchAllBalances(address, () => generationOf(key) === generation).finally(() => {
    if (balanceRefreshes.get(key)?.promise === promise) balanceRefreshes.delete(key);
  });
  balanceRefreshes.set(key, { promise, generation });
  return promise;
}

/** `current`: whether the cache generation the read began in still stands. */
async function fetchAllBalances(address, current = () => true) {
  const cacheKey = cacheKeyOf(address);
  const cached = balanceCache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return withCurrentMetadata(cached.data);
  }

  // Get previous cached data to preserve values for tokens that error
  const previousData = cached?.data || persistentCache.getBalancesFromCache(address) || {};

  // Get all registered tokens from the chain registry
  const registeredTokens = getTokens();

  const balances = {
    lastUpdated: new Date().toISOString(),
  };

  // Fetch balances in parallel for all registered tokens
  const fetchPromises = [];

  for (const [tokenKey, tokenInfo] of Object.entries(registeredTokens)) {
    const chainId = tokenInfo.chainId;

    // Skip tokens on unavailable chains (no RPC configured)
    if (!isChainAvailable(chainId)) {
      // Preserve previous cached value if available
      if (previousData[tokenKey] && !previousData[tokenKey].error) {
        balances[tokenKey] = previousData[tokenKey];
      }
      continue;
    }

    if (tokenInfo.address === null) {
      // Native token
      fetchPromises.push(
        getNativeBalance(address, chainId, tokenInfo)
          .then((b) => {
            balances[tokenKey] = b;
          })
          .catch((err) => {
            console.error(`[BalanceService] ${tokenInfo.symbol} balance error:`, err.message);
            // Preserve previous cached value on error, don't show error to UI
            if (previousData[tokenKey] && !previousData[tokenKey].error) {
              balances[tokenKey] = previousData[tokenKey];
            }
            // If no previous value, token simply won't appear in balances
          })
      );
    } else {
      // ERC-20 token
      fetchPromises.push(
        getTokenBalance(address, tokenInfo.address, chainId, tokenInfo)
          .then((b) => {
            balances[tokenKey] = b;
          })
          .catch((err) => {
            console.error(`[BalanceService] ${tokenInfo.symbol} balance error:`, err.message);
            // Preserve previous cached value on error, don't show error to UI
            if (previousData[tokenKey] && !previousData[tokenKey].error) {
              balances[tokenKey] = previousData[tokenKey];
            }
            // If no previous value, token simply won't appear in balances
          })
      );
    }
  }

  await Promise.all(fetchPromises);

  // A cache cleared since this read began: its answer is for its own
  // callers only, never cached (above).
  if (!current()) return withCurrentMetadata(balances);

  // Cache the result (in-memory)
  balanceCache.set(cacheKey, {
    data: balances,
    timestamp: Date.now(),
  });

  // Also save to persistent cache (will merge with existing, preserving old values for errors)
  persistentCache.setCachedBalances(address, balances);

  return withCurrentMetadata(balances);
}

/**
 * Get balances with cache-first strategy
 * Returns cached data immediately if available, with flag indicating source.
 * Optionally fetches fresh data in background.
 *
 * @param {string} address - Wallet address
 * @param {boolean} fetchFresh - Whether to fetch fresh data (default: true)
 * @returns {Promise<{balances: object, fromCache: boolean}>}
 */
async function getBalancesWithCache(address, fetchFresh = true) {
  // Check in-memory cache first
  const cacheKey = cacheKeyOf(address);
  const memoryCached = balanceCache.get(cacheKey);

  if (memoryCached && Date.now() - memoryCached.timestamp < CACHE_TTL_MS) {
    return { balances: withCurrentMetadata(memoryCached.data), fromCache: false }; // Fresh enough
  }

  // Check persistent cache
  const persistentCached = persistentCache.getBalancesFromCache(address);

  if (persistentCached) {
    // Return cached data immediately
    if (fetchFresh) {
      // Fetch fresh data in background (don't await)
      getAllBalances(address).catch((err) => {
        console.error('[BalanceService] Background refresh failed:', err.message);
      });
    }
    return { balances: withCurrentMetadata(persistentCached), fromCache: true };
  }

  // No cache available, must fetch
  if (fetchFresh) {
    const balances = await getAllBalances(address);
    return { balances, fromCache: false };
  }

  return { balances: null, fromCache: false };
}

/**
 * Clear balance cache for an address (both in-memory and persistent)
 */
// The wallet's tokens changed (the core's list adopted, a custom token
// added or removed): no answer read before stays cached, nor one still on
// its way is cached (freedom-core #784).
onTokensChanged(() => clearBalanceCache());

/**
 * `balances` as the wallet's tokens have them now: an entry for a token the
 * wallet no longer has is left out, and every other is formatted again
 * from its raw units with the decimals the token has now, the decimals the
 * Send form computes amounts with; one with no raw units to format is left
 * out. A stored `formatted` is never trusted: one persisted by a build that
 * formatted a native balance with 18 decimals reads right too (Codex on
 * freedom-browser #1663, B8). For every answer that leaves main, fresh,
 * cached or persisted (freedom-core #784).
 */
function withCurrentMetadata(balances) {
  if (!balances || typeof balances !== 'object') return balances;
  const out = {};
  for (const [key, entry] of Object.entries(balances)) {
    if (key === 'lastUpdated' || !entry || typeof entry !== 'object') {
      out[key] = entry;
      continue;
    }
    const token = getToken(key);
    // A token the wallet no longer has.
    if (!token) continue;
    if (typeof entry.raw !== 'string' || !/^\d+$/.test(entry.raw)) continue;
    out[key] = {
      ...entry,
      formatted: formatUnits(BigInt(entry.raw), token.decimals),
      decimals: token.decimals,
      symbol: token.symbol,
    };
  }
  return out;
}

function clearBalanceCache(address) {
  if (address) {
    const key = address.toLowerCase();
    balanceCache.delete(cacheKeyOf(address));
    balanceGenerations.set(key, (balanceGenerations.get(key) ?? 0) + 1);
    // Note: We don't clear persistent cache on normal refresh,
    // only in-memory cache. Persistent cache is for startup display.
  } else {
    balanceCache.clear();
    allBalancesGeneration += 1;
  }
}

/**
 * Clear all caches including persistent
 */
function clearAllCaches(address) {
  clearBalanceCache(address);
  persistentCache.clearCache(address);
}

/**
 * Format balance for display (with max decimals)
 */
function formatBalanceForDisplay(formatted, maxDecimals = 4) {
  const num = parseFloat(formatted);
  if (isNaN(num)) return '0';

  if (num === 0) return '0';
  if (num < 0.0001) return '<0.0001';

  // Format with appropriate decimals
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  });
}

module.exports = {
  getNativeBalance,
  getTokenBalance,
  getAllBalances,
  getBalancesWithCache,
  clearBalanceCache,
  clearAllCaches,
  formatBalanceForDisplay,
};

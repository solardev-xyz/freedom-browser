/**
 * Network configuration IPC.
 *
 * Bridges the settings UI (the Networks page + the ENS lens) to the
 * network registry: reads the merged config, applies mutations, and
 * manages keyed-provider API keys. After a mutation the downstream
 * provider/ENS caches are dropped so a config change takes effect
 * without a restart.
 */

const { ipcMain, webContents } = require('electron');
const IPC = require('../../shared/ipc-channels');
const registry = require('./network-registry');
const chainCatalog = require('./chain-catalog-host');
const tokenRegistry = require('../token-registry');
const rpcManager = require('../wallet/rpc-manager');
const { loadSettings } = require('../settings-store');
const log = require('../logger');

function broadcastNetworkConfigUpdated() {
  if (!webContents?.getAllWebContents) return;
  const payload = { ...loadSettings(), networkConfigUpdated: true };
  for (const wc of webContents.getAllWebContents()) {
    try {
      wc.send(IPC.SETTINGS_UPDATED, payload);
    } catch {
      // webContents may be destroyed
    }
  }
}

// registry.invalidate() already ran inside the mutation; this also drops
// the caches that sit downstream of the registry — the wallet provider
// pool and the ENS resolver pool — and gives the core every chain's new
// snapshot, ahead of the chain requests after it, so the change is
// reflected live.
function refreshDownstream() {
  require('../wallet/provider-manager').clearProviderCache();
  require('../ens-resolver').invalidateCachedProvider();
  require('../core/chain').chainSettingsChanged();
  broadcastNetworkConfigUpdated();
}

/**
 * An RPC endpoint the user typed must serve the chain it is saved for
 * (freedom-core design 0005, "Endpoints serve their chain"): each is asked
 * `eth_chainId` before the save. One that answers another chain refuses
 * the save; one whose check merely fails (down, a timeout) doesn't, and
 * stays out of the configuration until a retry succeeds. Null when they
 * may be saved, else the error to show.
 *
 * @param {Array<[number, string]>} pairs - (chain ID, URL)
 * @param {(chainId: number) => string|undefined} [nameOf]
 */
async function servesTheirChains(pairs, nameOf = (chainId) => registry.getNetwork(chainId)?.name) {
  const { checkEndpointChain } = require('../core/chain');
  const checks = pairs
    .filter(([, url]) => registry.validateRpcUrl(url) === null)
    .map(async ([chainId, url]) => {
      const served = await checkEndpointChain(chainId, url);
      return served === null || served === chainId ? null : { chainId, served };
    });
  const mismatch = (await Promise.all(checks)).find(Boolean);
  if (!mismatch) return null;
  const name = nameOf(mismatch.chainId) || `chain ${mismatch.chainId}`;
  return (
    `This endpoint serves another chain (chain ID ${mismatch.served}), not ${name}. ` +
    'Check the URL.'
  );
}

/** A hand-added RPC source's endpoints, checked as servesTheirChains. */
function servesItsChains(source) {
  if (source?.role !== 'rpc' || !source.coverage || typeof source.coverage !== 'object') {
    return null;
  }
  return servesTheirChains(
    Object.entries(source.coverage)
      .filter(([cid]) => /^[0-9]+$/.test(cid))
      .map(([cid, url]) => [Number(cid), url])
  );
}

/**
 * A chain added by hand (`options.entered`: its RPC URLs typed in the
 * manual form), checked as servesTheirChains. A chain picked from the
 * catalog keeps a catalog's handling: an endpoint of it that answers
 * another chain is left out, not refused.
 */
function addedServesItsChain(chain, rpcUrls, options) {
  const chainId = Number(chain?.chainId);
  if (options?.entered !== true || !Number.isSafeInteger(chainId) || chainId <= 0) return null;
  if (!Array.isArray(rpcUrls)) return null;
  return servesTheirChains(
    rpcUrls.filter((url) => typeof url === 'string').map((url) => [chainId, url.trim()]),
    () => (typeof chain.name === 'string' && chain.name.trim()) || undefined
  );
}

// The full config view: every network plus every endpoint source, with
// keyed providers tagged by whether an API key is configured, as the
// identity core answers the chrome (`secrets.rpc_api_key_status`, design
// 0013): presence only, never a key. When the core can't answer (it is
// down, or refuses), each keyed provider's `hasKey` is null (unknown) and
// the reason is logged here: the configuration itself lives in main, and
// the Chains page and the ENS lens still need it.
async function getConfig() {
  let withKey = null;
  try {
    withKey = await rpcManager.providersWithKeys({ caller: 'chrome' });
  } catch (err) {
    log.warn(
      `[network-ipc] RPC API key status unavailable (${err?.code || 'error'}): ` +
        require('../wallet/rpc-errors').redactRpcText(String(err?.message || err))
    );
  }
  const sources = registry.getEndpointSourceList().map((src) =>
    src.keyed ? { ...src, hasKey: withKey ? withKey.has(src.id) : null } : src
  );
  return { networks: withSendability(registry.getAllNetworks()), sources };
}

/**
 * `networks` with each custom chain Freedom sends nothing on marked
 * (`sendable: false`, and the currency decimals it was saved with), as
 * network-registry.js `chainSendable` decides it: the Settings page says
 * why on its page (freedom-browser #1665).
 */
function withSendability(networks) {
  const out = {};
  for (const [cid, network] of Object.entries(networks || {})) {
    out[cid] =
      network && !network.builtin && !registry.chainSendable(cid)
        ? { ...network, sendable: false, currencyDecimals: registry.nativeDecimalsOf(cid) }
        : network;
  }
  return out;
}

function normalizeChainForStorage(chain) {
  const nativeSymbol = chain?.nativeCurrency?.symbol || chain?.nativeSymbol;
  return nativeSymbol && !chain?.nativeSymbol
    ? { ...chain, nativeSymbol }
    : chain;
}

// The only decimals a chain's native currency may have (freedom-browser
// #1665): an EVM chain's value is always in wei, and the wallet reads every
// native amount with 18 (balances, fees, approvals, the Send review, the
// Agent, a phone). token-registry.js takes no native token with others, and
// the core's built-in chains all have 18 (core-builtins.js).
const NATIVE_DECIMALS = 18;
const NATIVE_DECIMALS_ERROR = 'Freedom supports only chains whose currency has 18 decimals.';

/**
 * A custom chain's native token, `{ token }`, or `{ error }` when the
 * chain can't have one: no currency symbol, or a currency that doesn't
 * have 18 decimals. None given is 18; any value given is read as the base
 * read it (`Number(decimals)`: "18" is 18, an explicit null is 0, and so
 * refused, as #1663 read it) and must be 18. `addChain` saves the chain
 * with 18 too. Checked before the chain is saved: no chain is added
 * without its native token.
 */
function nativeTokenForChain(chain, chainId) {
  const nativeCurrency = chain?.nativeCurrency || {};
  const symbol = String(nativeCurrency.symbol || chain?.nativeSymbol || '').trim();
  if (!symbol) return { error: 'A chain needs its currency symbol' };
  const given = nativeCurrency.decimals;
  if (given !== undefined && Number(given) !== NATIVE_DECIMALS) {
    return { error: NATIVE_DECIMALS_ERROR };
  }
  return {
    token: {
      chainId: Number(chainId),
      address: null,
      symbol,
      name: String(nativeCurrency.name || symbol).trim() || symbol,
      decimals: NATIVE_DECIMALS,
    },
  };
}

function registerNetworkConfigIpc() {
  ipcMain.handle('networks:get-config', async () => {
    try {
      await registry.builtinsReady();
      return { success: true, ...(await getConfig()) };
    } catch (err) {
      return { success: false, error: err?.message || 'Network configuration unavailable' };
    }
  });

  ipcMain.handle('networks:update-network', (_event, chainId, patch) => {
    registry.updateNetwork(chainId, patch);
    refreshDownstream();
    return { success: true };
  });

  ipcMain.handle('networks:upsert-source', async (_event, id, source) => {
    const error = await servesItsChains(source);
    if (error) return { success: false, error };
    const result = registry.upsertEndpointSource(id, source);
    if (result?.success === false) return result;
    refreshDownstream();
    return { success: true };
  });

  ipcMain.handle('networks:remove-source', (_event, id) => {
    registry.removeEndpointSource(id);
    refreshDownstream();
    return { success: true };
  });

  ipcMain.handle('networks:restore-source', (_event, id) => {
    registry.restoreEndpointSource(id);
    refreshDownstream();
    return { success: true };
  });

  ipcMain.handle('networks:reset-source-coverage', (_event, id, chainId) => {
    const result = registry.resetEndpointSourceCoverage(id, chainId);
    if (result?.success === false) return result;
    refreshDownstream();
    return { success: true };
  });

  // API keys for keyed providers, which the identity core keeps
  // (rpc-manager.js), set and removed as the chrome's. Once the core has
  // the change, rpc-manager reads the keys again; a change to them clears
  // wallet providers, and refreshDownstream (below) also drops ENS caches
  // and reconfigures the core's chains, so trust state follows the
  // effective endpoint list immediately. The same follows the keys' first
  // read at each start of the core.
  rpcManager.onKeysChanged(refreshDownstream);

  ipcMain.handle('networks:set-api-key', (_event, providerId, apiKey) => {
    return rpcManager.setApiKey(providerId, apiKey, { caller: 'chrome' });
  });

  ipcMain.handle('networks:remove-api-key', (_event, providerId) => {
    return rpcManager.removeApiKey(providerId, { caller: 'chrome' });
  });

  ipcMain.handle('networks:test-api-key', (_event, providerId, apiKey) => {
    return rpcManager.testApiKey(providerId, apiKey);
  });

  // The chainlist.org catalog backing the add-chain search. Both handlers
  // can hit the network, so they report failure as { success: false }
  // rather than rejecting.
  ipcMain.handle('networks:search-chains', async (_event, query) => {
    try {
      return { success: true, chains: await chainCatalog.searchChains(query) };
    } catch (err) {
      return { success: false, error: err.message || 'Chain catalog unavailable' };
    }
  });

  ipcMain.handle('networks:get-catalog-chain', async (_event, chainId) => {
    try {
      const chain = await chainCatalog.getCatalogChain(chainId);
      return chain
        ? { success: true, chain }
        : { success: false, error: 'Chain not found in catalog' };
    } catch (err) {
      return { success: false, error: err.message || 'Chain catalog unavailable' };
    }
  });

  // The chain set — the wallet and dapp provider read chains from here.
  // These answer once the running core has answered a valid list of
  // built-in chains, and refuse with the reason when it can't
  // (core-builtins.js): never a chain set without them, and no chain added
  // that could take a built-in chain's ID.
  ipcMain.handle('networks:get-chains', () =>
    withBuiltins(() => ({ success: true, chains: registry.getAllNetworks() }))
  );

  ipcMain.handle('networks:get-chain', (_event, chainId) =>
    withBuiltins(() => {
      const chain = registry.getNetwork(chainId);
      return chain ? { success: true, chain } : { success: false, error: 'Chain not found' };
    })
  );

  ipcMain.handle('networks:get-available-chains', () =>
    withBuiltins(() => ({ success: true, chains: registry.getAvailableChains() }))
  );

  ipcMain.handle('networks:is-chain-available', (_event, chainId) =>
    withBuiltins(() => ({ success: true, available: registry.isChainAvailable(chainId) }))
  );

  ipcMain.handle('networks:add-chain', (_event, chain, rpcUrls, options) =>
    withBuiltins(() => addChain(chain, rpcUrls, options))
  );

  ipcMain.handle('networks:remove-chain', (_event, chainId) =>
    withBuiltins(() => removeChain(chainId))
  );

  console.log('[NetworkConfig] IPC handlers registered');
}

/** `answer()` once the built-in chains are known; else their refusal. */
async function withBuiltins(answer) {
  try {
    await registry.builtinsReady();
  } catch (err) {
    return { success: false, error: err?.message || 'Built-in chains unavailable' };
  }
  return answer();
}

/**
 * Add a user-defined chain, or update one added before, with its native
 * token: balances iterate token entries, and the Send form picks the
 * native currency from them. The two are saved together or not at all
 * (Codex on freedom-browser #1663, D1): a chain whose native token can't
 * be had (no symbol, a currency that doesn't have 18 decimals) is refused
 * before anything is saved, and one whose token the registry then
 * refuses (a failed save) is put back as it was, with that refusal.
 */
async function addChain(chain, rpcUrls, options) {
  let normalizedChain = normalizeChainForStorage(chain);
  const native = nativeTokenForChain(normalizedChain, normalizedChain?.chainId);
  if (native.error) return { success: false, error: native.error };
  // The chain's currency with its 18 decimals, as its native token has
  // them, so the two records agree (the Payments page reads the chain's).
  if (normalizedChain?.nativeCurrency && typeof normalizedChain.nativeCurrency === 'object') {
    normalizedChain = {
      ...normalizedChain,
      nativeCurrency: { ...normalizedChain.nativeCurrency, decimals: native.token.decimals },
    };
  }
  const error = await addedServesItsChain(chain, rpcUrls, options);
  if (error) return { success: false, error };
  const previous = registry.getCustomChain(normalizedChain?.chainId);
  const result = registry.addCustomChain(normalizedChain, rpcUrls || []);
  if (!result.success) return result;
  const registered = tokenRegistry.addCustomToken({ ...native.token, chainId: Number(result.chainId) });
  if (!registered?.success) {
    registry.restoreCustomChain(result.chainId, previous);
    return {
      success: false,
      error: `The chain wasn't saved: its currency couldn't be added (${registered?.error || 'unknown error'})`,
    };
  }
  refreshDownstream();
  return result;
}

function removeChain(chainId) {
  const result = registry.removeCustomChain(chainId);
  if (result.success) {
    tokenRegistry.removeCustomToken(tokenRegistry.getTokenKey(Number(chainId), null));
    refreshDownstream();
  }
  return result;
}

module.exports = { registerNetworkConfigIpc, refreshDownstream };

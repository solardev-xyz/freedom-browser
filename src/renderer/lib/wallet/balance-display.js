/**
 * Balance Display Module
 *
 * Balance fetching, caching, asset list rendering, auto-refresh, and chain registry.
 */

import { walletState } from './wallet-state.js';
import { escapeHtml, formatBalance } from './wallet-utils.js';

// DOM references
let assetListEl;
let balanceErrorEl;

export function initBalanceDisplay() {
  assetListEl = document.getElementById('asset-list');
  balanceErrorEl = document.getElementById('balance-error');
}

// Balance answers, per account generation (forgetBalances starts a new one):
// an answer shows only while its address is still the active account's and
// its generation current. Fresh reads are numbered as they start, and only
// the latest one's answer to arrive yet shows: an older answer never
// replaces a newer one (#1571). A cached answer is provisional: it shows
// only until a fresh one has, and holds back no fresh read under way
// (#1599).
let balanceGeneration = 0;
let freshReads = 0;
let freshShown = 0;
// Whether a fresh answer has shown in this generation: a cached one doesn't then.
let freshInGeneration = false;
// Cached reads, numbered like the fresh ones: of two answering reversed,
// the older one shows nothing (#1599).
let cacheReads = 0;
let cacheShown = 0;
// The address whose balances are shown, or null while the active account's
// are still to be read (loading, not zero).
let balancesAddress = null;
const balanceListeners = [];

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** Whether the balances shown are the active account's (read, not loading). */
export function balancesKnown() {
  return balancesAddress !== null && sameAddress(balancesAddress, walletState.fullAddresses.wallet);
}

/** Run `fn` each time the active account's balances are shown. */
export function onBalancesShown(fn) {
  balanceListeners.push(fn);
}

/**
 * The token the wallet has under `key` now, as the asset lists hand it out
 * (`{ key, ...entry }`), or null. A form resolves its asset by key with it,
 * never from a list drawn before the registry was read again.
 */
export function tokenByKey(key) {
  const entry = typeof key === 'string' ? walletState.registeredTokens?.[key] : null;
  return entry ? { key, ...entry } : null;
}

const registryListeners = [];
/**
 * Run `fn` each time the chain registry is read again (loadChainRegistry):
 * a token's entry may have changed, as when the identity core's built-in
 * list comes (freedom-core #784).
 */
export function onRegistryLoaded(fn) {
  registryListeners.push(fn);
}

const failureListeners = [];
/** Run `fn` each time a read of the active account's balances fails (#1599). */
export function onBalancesFailed(fn) {
  failureListeners.push(fn);
}
const balancesFailed = () => failureListeners.forEach((fn) => fn());

/**
 * Forget the balances shown: the active account changed. Until the new
 * account's own are read, nothing (an asset list, Send's MAX or its balance
 * check) goes by the account before's, and no read still out for it shows.
 */
export function forgetBalances() {
  balanceGeneration += 1;
  freshShown = freshReads;
  cacheShown = cacheReads;
  freshInGeneration = false;
  balancesAddress = null;
  walletState.currentBalances = {};
  renderAssetList();
}

/**
 * Refresh the user wallet's balances. The Swarm node wallet's balances come
 * from the publish setup state (node-status.js), so the node card has one
 * source for them.
 * Runs silently in background - no loading indicators shown to user
 */
export async function refreshBalances(forceRefresh = false) {
  const userAddress = walletState.fullAddresses.wallet;

  // None for an account removed while main's is read back (#1599).
  if (!userAddress || walletState.accountPending) return;

  const read = { fresh: ++freshReads, generation: balanceGeneration };
  hideBalanceError();

  try {
    // Clear cache if force refresh
    if (forceRefresh) await window.wallet.clearBalanceCache(userAddress);

    const userResult = await window.wallet.getBalances(userAddress);

    if (userResult?.success) {
      displayUserBalances(read, userAddress, userResult.balances);
    } else {
      console.error('[WalletUI] Failed to fetch user balances:', userResult?.error);
      if (read.generation === balanceGeneration && sameAddress(userAddress, walletState.fullAddresses.wallet)) balancesFailed();
    }
  } catch (err) {
    console.error('[WalletUI] Failed to refresh balances:', err);
    // Only a failure of this account's generation: one for the account
    // before an A → B → A switch is no news for the form now (#1599).
    if (read.generation === balanceGeneration && sameAddress(userAddress, walletState.fullAddresses.wallet)) balancesFailed();
  }
}

// The newest token snapshot installed (main's version, token-registry.js):
// an answer older than it, from two reads that crossed, changes nothing
// (freedom-core #784).
let registryVersion = 0;
// Registry reads, numbered as they start, and the latest one whose answer
// was taken: an answer from a read older than it is dropped whole, chains
// and tokens together, and says nothing of the registry's state (Codex on
// freedom-browser #1663, B7).
let registryReads = 0;
let registryTaken = 0;
// What the last registry read taken said: why the chains and tokens are
// unavailable, or null. Only a registry read changes it.
let registryError = null;

/**
 * Load chain registry data. Resolves `{ ok, error }`: `ok` when both the
 * chains and the tokens were read. Main refuses them without the identity
 * core's built-in list; the wallet then says so, rather than show an empty
 * or loading list, and keeps what it had (freedom-core #784). The chains
 * and tokens are taken together or not at all: from one answer, the
 * newest read's, with both read and the tokens no older than the snapshot
 * installed. An answer overtaken by a newer read, or carrying an older
 * snapshot, changes nothing (`{ ok: false, stale: true }`), its failure
 * included.
 */
export async function loadChainRegistry() {
  const read = ++registryReads;
  // Overtaken: a newer read's answer was taken first.
  const overtaken = () => read < registryTaken;
  try {
    const [chainsResult, tokensResult] = await Promise.all([
      window.networks.getChains(),
      window.tokens.getTokens(),
    ]);
    if (overtaken()) return { ok: false, error: null, stale: true };
    const ok = Boolean(chainsResult?.success && tokensResult?.success);
    if (ok) {
      const version = Number.isSafeInteger(tokensResult.version) ? tokensResult.version : null;
      // An older snapshot than the one installed: crossed with a newer read.
      if (version !== null && version < registryVersion) return { ok: false, error: null, stale: true };
      if (version !== null) registryVersion = version;
    }
    registryTaken = read;
    if (ok) {
      walletState.registeredChains = chainsResult.chains;
      walletState.registeredTokens = tokensResult.tokens;
      registryListeners.forEach((fn) => fn());
    }
    const error = ok ? null : (!chainsResult?.success && chainsResult?.error) || tokensResult?.error || 'unavailable';
    showRegistryUnavailable(error);
    // The assets known now: what waited on them with the balances already
    // shown (a Send form's asset) picks again (#1599).
    if (ok && balancesKnown()) balanceListeners.forEach((fn) => fn());
    return { ok, error };
  } catch (err) {
    console.error('[WalletUI] Failed to load chain registry:', err);
    if (overtaken()) return { ok: false, error: null, stale: true };
    registryTaken = read;
    showRegistryUnavailable(err?.message || 'unavailable');
    return { ok: false, error: err?.message || 'unavailable' };
  }
}

/** The wallet's chains and tokens couldn't be read (`error`), said under
 * the asset list until a registry read succeeds; none (null) hides it. */
function showRegistryUnavailable(error) {
  registryError = error || null;
  if (!balanceErrorEl) return;
  const text = document.getElementById?.('balance-error-text');
  if (registryError) {
    if (text) text.textContent = `The wallet's chains and tokens are unavailable: ${registryError}`;
    balanceErrorEl.classList.remove('hidden');
  } else {
    if (text?.textContent?.startsWith("The wallet's chains and tokens are unavailable")) text.textContent = '';
    balanceErrorEl.classList.add('hidden');
  }
}

// ============================================
// Token/Chain Filter Helpers (reusable)
// ============================================

/**
 * Get tokens filtered by chain and with non-zero balance
 * @param {number|null} chainId - Filter by chain ID, or null for all chains
 * @returns {Array} Array of {key, ...tokenInfo} objects
 */
export function getTokensWithBalance(chainId = null) {
  return Object.entries(walletState.registeredTokens)
    .filter(([key, token]) => {
      if (chainId !== null && token.chainId !== chainId) return false;
      const balance = walletState.currentBalances[key];
      return balance && parseFloat(balance.formatted || '0') > 0;
    })
    .map(([key, token]) => ({ key, ...token }));
}

/**
 * Get chains that have tokens with non-zero balance
 * @returns {Array} Array of chain objects with chainId
 */
export function getChainsWithBalance() {
  const chainIds = new Set();
  for (const [key, token] of Object.entries(walletState.registeredTokens)) {
    const balance = walletState.currentBalances[key];
    if (balance && parseFloat(balance.formatted || '0') > 0) {
      chainIds.add(token.chainId);
    }
  }
  return [...chainIds]
    .map(id => ({ chainId: id, ...walletState.registeredChains[id] }))
    .sort((a, b) => a.chainId - b.chainId);
}

/**
 * Sort tokens: native first, then by chainId, then alphabetically
 */
export function sortTokens(tokens) {
  return [...tokens].sort((a, b) => {
    // Native tokens first
    if (a.address === null && b.address !== null) return -1;
    if (a.address !== null && b.address === null) return 1;
    // Then by chain ID
    if (a.chainId !== b.chainId) return a.chainId - b.chainId;
    // Then by symbol
    return a.symbol.localeCompare(b.symbol);
  });
}

/**
 * Render the asset list from registered tokens
 * Filters by selected chain and non-zero balance
 */
export function renderAssetList() {
  if (!assetListEl) return;

  assetListEl.innerHTML = '';

  // Use helper to get filtered tokens
  const filteredTokens = getTokensWithBalance(walletState.selectedChainId);
  const sortedTokens = sortTokens(filteredTokens);

  for (const token of sortedTokens) {
    const chain = walletState.registeredChains[token.chainId];
    const chainName = chain?.name || `Chain ${token.chainId}`;

    const row = document.createElement('div');
    row.className = 'asset-row';
    row.dataset.tokenKey = token.key;

    // Logo or placeholder
    const logoHtml = token.logo && token.builtin
      ? `<img class="asset-logo" src="assets/tokens/${token.logo}" alt="${token.symbol}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">`
      : '';

    const placeholderHtml = `<div class="asset-logo-placeholder" style="${token.logo && token.builtin ? 'display:none' : ''}">${token.symbol.charAt(0)}</div>`;

    // Only show chain name when "All Chains" is selected
    const chainNameHtml = walletState.selectedChainId === null
      ? `<span class="asset-chain">${escapeHtml(chainName)}</span>`
      : '';

    row.innerHTML = `
      <div class="asset-info-wrapper">
        ${logoHtml}
        ${placeholderHtml}
        <div class="asset-info">
          <span class="asset-symbol">${escapeHtml(token.symbol)}</span>
          ${chainNameHtml}
        </div>
      </div>
      <span class="asset-value" id="balance-${token.key.replace(':', '-')}">--</span>
    `;

    assetListEl.appendChild(row);
  }

  // Show appropriate state message
  if (sortedTokens.length === 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'asset-list-empty';

    if (Object.keys(walletState.currentBalances).length === 0) {
      // Balances not loaded yet
      emptyEl.textContent = 'Loading balances…';
    } else {
      // Balances loaded but all are zero
      emptyEl.textContent = 'No assets with balance';
    }

    assetListEl.appendChild(emptyEl);
  }

  // Update balance values for rendered elements
  for (const [tokenKey, balance] of Object.entries(walletState.currentBalances)) {
    const elementId = `balance-${tokenKey.replace(':', '-')}`;
    const balanceEl = document.getElementById(elementId);

    if (balanceEl && balance?.formatted) {
      balanceEl.textContent = formatBalance(balance.formatted);
    }
  }
}

/**
 * Display user wallet balances in the Wallet tab: `read`'s answer for
 * `address`, unless the account has changed since, or a newer fresh answer
 * shows already (for a cached answer: any fresh one).
 */
function displayUserBalances(read, address, balances) {
  if (!balances) return;
  if (!sameAddress(address, walletState.fullAddresses.wallet) || read.generation !== balanceGeneration) return;
  if (read.fresh === null) {
    if (freshInGeneration) return;
    if (read.cache < cacheShown) return;
    cacheShown = read.cache;
  } else {
    if (read.fresh < freshShown) return;
    freshShown = read.fresh;
    freshInGeneration = true;
  }
  balancesAddress = address;

  // Store balances and re-render to show only non-zero assets
  walletState.currentBalances = balances;
  renderAssetList();
  balanceListeners.forEach((fn) => fn());
}

/**
 * Load cached balances for instant display on startup
 */
export async function loadCachedBalances() {
  const userAddress = walletState.fullAddresses.wallet;

  // None for an account removed while main's is read back (#1599).
  if (!userAddress || walletState.accountPending) return;

  const read = { fresh: null, cache: ++cacheReads, generation: balanceGeneration };
  try {
    const userResult = await window.wallet.getBalancesCached(userAddress);
    // Its account removed while the cache was read: nothing of it shown.
    if (walletState.accountPending) return;

    if (userResult?.success && userResult.balances) {
      displayUserBalances(read, userAddress, userResult.balances);
    }
    const cacheMiss = !(userResult?.success && userResult.balances);
    if (cacheMiss && walletIsVisible()) await refreshBalances();
  } catch (err) {
    console.error('[WalletUI] Failed to load cached balances:', err);
  }
}

function walletIsVisible() {
  const walletTab = document.getElementById('tab-wallet');
  return walletTab && !document.hidden && walletTab.checkVisibility();
}

/**
 * Start automatic balance refresh
 */
export function startBalanceRefresh() {
  stopBalanceRefresh();
  walletState.balanceRefreshInterval = setInterval(() => {
    // Only refresh if wallet tab is visible
    if (walletIsVisible() && walletState.fullAddresses.wallet) {
      refreshBalances();
    }
  }, walletState.BALANCE_REFRESH_MS);
}

/**
 * Stop automatic balance refresh
 */
function stopBalanceRefresh() {
  if (walletState.balanceRefreshInterval) {
    clearInterval(walletState.balanceRefreshInterval);
    walletState.balanceRefreshInterval = null;
  }
}

// A balance read hides no registry error: that one goes only when the
// registry is read again (B7).
function hideBalanceError() {
  if (balanceErrorEl && !registryError) {
    balanceErrorEl.classList.add('hidden');
  }
}

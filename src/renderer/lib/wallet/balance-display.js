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

// Each balance read, numbered as it starts (cached or fresh): its answer is
// shown only while its address is still the active account's, and only if
// no later read's answer was shown first. A late answer for account A can't
// replace B's balances, nor an older answer a newer one (#1571).
let balanceReads = 0;
let balancesShown = 0;

/**
 * Forget the balances shown: the active account changed. Until the new
 * account's own are read, nothing (an asset list, Send's MAX or its balance
 * check) goes by the account before's, and no read still out for it shows.
 */
export function forgetBalances() {
  balanceReads += 1;
  balancesShown = balanceReads;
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

  if (!userAddress) return;

  const read = ++balanceReads;
  hideBalanceError();

  try {
    // Clear cache if force refresh
    if (forceRefresh) await window.wallet.clearBalanceCache(userAddress);

    const userResult = await window.wallet.getBalances(userAddress);

    if (userResult?.success) {
      displayUserBalances(read, userAddress, userResult.balances);
    } else if (userResult) {
      console.error('[WalletUI] Failed to fetch user balances:', userResult.error);
    }
  } catch (err) {
    console.error('[WalletUI] Failed to refresh balances:', err);
  }
}

/**
 * Load chain registry data
 */
export async function loadChainRegistry() {
  try {
    const [chainsResult, tokensResult] = await Promise.all([
      window.networks.getChains(),
      window.tokens.getTokens(),
    ]);

    if (chainsResult.success) {
      walletState.registeredChains = chainsResult.chains;
    }

    if (tokensResult.success) {
      walletState.registeredTokens = tokensResult.tokens;
    }
  } catch (err) {
    console.error('[WalletUI] Failed to load chain registry:', err);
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
 * Display user wallet balances in the Wallet tab: read `read`'s answer for
 * `address`, unless the account has changed or a later read shows already.
 */
function displayUserBalances(read, address, balances) {
  if (!balances) return;
  if (address !== walletState.fullAddresses.wallet || read < balancesShown) return;
  balancesShown = read;

  // Store balances and re-render to show only non-zero assets
  walletState.currentBalances = balances;
  renderAssetList();
}

/**
 * Load cached balances for instant display on startup
 */
export async function loadCachedBalances() {
  const userAddress = walletState.fullAddresses.wallet;

  if (!userAddress) return;

  const read = ++balanceReads;
  try {
    const userResult = await window.wallet.getBalancesCached(userAddress);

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

function hideBalanceError() {
  if (balanceErrorEl) {
    balanceErrorEl.classList.add('hidden');
  }
}

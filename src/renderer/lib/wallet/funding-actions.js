/**
 * Shared funding helpers for the Swarm node wallet.
 *
 * The node wallet only ever needs xDAI: the node swaps what it needs into
 * xBZZ itself when it buys storage (publish-setup-service.js).
 */

import { walletState } from './wallet-state.js';
import { openSend } from './send.js';
import { openReceive } from './receive.js';
import { GNOSIS_CHAIN_ID } from './wallet-utils.js';

export { GNOSIS_CHAIN_ID };
export const XDAI_TOKEN_KEY = '100:native';

// Keep in sync with normalizeTokenKey in src/main/token-registry.js.
export function normalizeTokenKey(rawKey) {
  if (typeof rawKey !== 'string') return rawKey;
  const colon = rawKey.indexOf(':');
  if (colon < 0) return rawKey;

  const chain = rawKey.slice(0, colon);
  const asset = rawKey.slice(colon + 1);
  return asset === 'native' ? rawKey : `${chain}:${asset.toLowerCase()}`;
}

// Balance maps carry normalized keys: the registry emits them, and the
// balance cache migrates any checksum-cased key it kept from before (#104).
// The key as given is still tried, for a caller that holds one verbatim.
export function getTokenMapEntry(map, tokenKey) {
  if (!map || !tokenKey) return null;

  const normalizedKey = normalizeTokenKey(tokenKey);
  if (Object.prototype.hasOwnProperty.call(map, normalizedKey)) return map[normalizedKey];
  if (Object.prototype.hasOwnProperty.call(map, tokenKey)) return map[tokenKey];
  return null;
}

export function hasPositiveTokenBalance(balances, tokenKey) {
  const balance = getTokenMapEntry(balances, tokenKey);
  return parseFloat(balance?.formatted || '0') > 0;
}

/**
 * The wallet of the Swarm node Freedom runs, from the publish setup state:
 * the node's own read of it, or before one, Freedom's node key, which that
 * node uses. Null for a node Freedom doesn't run (#1571): Freedom sends
 * nothing toward it.
 */
export function ownNodeWallet(setupState) {
  // Running (or a missed health check of the same process): not while it
  // stops, is stopped or starts, as Setup's pay step and the credit asks.
  const node = setupState?.node;
  if (node?.registryMode !== 'bundled' || (node.status !== 'running' && node.status !== 'error')) return null;
  return setupState.account?.walletAddress || walletState.fullAddresses.swarm || null;
}

/**
 * Top up the wallet of the Swarm node Freedom runs with xDAI.
 * - Main wallet has xDAI → open send flow pre-filled to the node wallet
 * - Main wallet empty → open receive screen (QR + address)
 * On a node Freedom doesn't run, nothing opens. `stillOwnNode(recipient)`
 * is asked again right before the Send signs (send.js `guard`).
 */
export function topUpXdai(setupState, { stillOwnNode = null } = {}) {
  const recipient = ownNodeWallet(setupState);
  if (!recipient) {
    return { error: "Freedom only tops up the Swarm node it runs." };
  }

  const hasMainXdai = hasPositiveTokenBalance(walletState.currentBalances, XDAI_TOKEN_KEY);

  if (!hasMainXdai) {
    openReceive();
    return { action: 'receive' };
  }

  openSend({
    recipient,
    chainId: GNOSIS_CHAIN_ID,
    tokenKey: XDAI_TOKEN_KEY,
    tokenSymbol: 'xDAI',
    ...(stillOwnNode ? { guard: () => stillOwnNode(recipient) } : {}),
  });
  return { action: 'send' };
}

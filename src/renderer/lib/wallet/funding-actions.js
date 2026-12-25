/**
 * Shared funding helpers for the Swarm node wallet.
 *
 * The node wallet only ever needs xDAI: the node swaps what it needs into
 * xBZZ itself when it buys storage (publish-setup-service.js).
 */

import { walletState } from './wallet-state.js';
import { openSend } from './send.js';
import { openReceive } from './receive.js';
import { balancesKnown, refreshBalances } from './balance-display.js';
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
 * The wallet of the Swarm node Freedom runs, from the publish setup state,
 * or null. Only while that node runs (not while it stops, is stopped or
 * starts), and only when the wallet it reports is the vault's own Bee
 * wallet, which main read (`ownWallet`): a node on a temporary identity,
 * before the vault's is put in, gets nothing (#1571).
 */
export function ownNodeWallet(setupState) {
  const node = setupState?.node;
  if (node?.registryMode !== 'bundled' || (node.status !== 'running' && node.status !== 'error')) return null;
  const own = typeof setupState.ownWallet === 'string' ? setupState.ownWallet.toLowerCase() : null;
  const reported = setupState.account?.walletAddress;
  if (!own || typeof reported !== 'string' || reported.toLowerCase() !== own) return null;
  return reported;
}

/**
 * Top up the wallet of the Swarm node Freedom runs with xDAI.
 * - Main wallet has xDAI → open send flow pre-filled to the node wallet,
 *   which Send checks is still the identity's own key right before signing
 * - Main wallet empty → open receive screen (QR + address)
 * Otherwise (ownNodeWallet), nothing opens. While the wallet's balances are
 * still loading, nothing opens either: no balance yet is not no xDAI
 * (#1599). Resolves `{ action }`, or `{ error }` saying why nothing opened,
 * a Send that didn't open included.
 */
export async function topUpXdai(setupState) {
  const recipient = ownNodeWallet(setupState);
  if (!recipient) {
    return { error: "Freedom is still setting up this node's wallet." };
  }
  if (!balancesKnown()) {
    // Read now, so "Try again" finds them: the Wallet tab's own reads wait
    // for it to show (#1599).
    void refreshBalances();
    return { error: "Your wallet's balances are still loading. Try again in a moment." };
  }

  const hasMainXdai = hasPositiveTokenBalance(walletState.currentBalances, XDAI_TOKEN_KEY);

  if (!hasMainXdai) {
    openReceive();
    return { action: 'receive' };
  }

  const result = await openSend({
    recipient,
    chainId: GNOSIS_CHAIN_ID,
    tokenKey: XDAI_TOKEN_KEY,
    tokenSymbol: 'xDAI',
    ownKey: true,
  });
  // Another screen took over, or a Safe's board opened instead: nothing to say.
  if (!result?.opened && !result?.superseded && !result?.board) {
    return { error: result?.reason || 'The Send screen could not open.' };
  }
  return { action: 'send' };
}

/**
 * Which sidebar view an identity status calls for (wallet-ui.js
 * `updateIdentityState`), decided from one status read.
 *
 * - no vault: 'setup', to create one;
 * - a vault with a usable main-wallet address: 'identity';
 * - a locked vault whose public addresses aren't stored, or aren't usable
 *   (a profile from before they were kept): 'unlock', since an unlock
 *   derives them and the core stores them, and setting up again would not
 *   reach that vault (#1571);
 * - otherwise 'setup'.
 */

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function isUsableAddress(value) {
  return typeof value === 'string' && ADDRESS.test(value);
}

/**
 * Whether a page's "Set up publishing" / "Manage storage" click, made while
 * the sidebar shows `view`, waits for the identity and then opens: on the
 * identity's setup and on its unlock alike (#1571).
 */
export function queuesPageRequest(view) {
  return view === 'setup' || view === 'unlock';
}

/**
 * Whether opening the sidebar on `view` reads the identity again: the
 * legacy unlock may have finished after a close (its late answer ignored),
 * and Touch ID may have been set up since (#1571).
 */
export function refreshesOnOpen(view) {
  return view === 'unlock';
}

export function identityViewFor(status) {
  if (!status?.hasVault) return 'setup';
  if (isUsableAddress(status.addresses?.userWallet)) return 'identity';
  if (!status.isUnlocked) return 'unlock';
  return 'setup';
}

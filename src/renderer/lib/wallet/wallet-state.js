/**
 * Shared mutable state for wallet UI modules.
 * All submodules import and mutate the same object reference — no stale reads.
 */

import { assertNoSignatureInFlight } from './signature-flight.js';

export const walletState = {
  // Identity
  identityData: null,

  // Multi-wallet
  derivedWallets: [],
  activeWalletIndex: 0,

  // Chain registry
  registeredTokens: {},
  registeredChains: {},

  // Balances
  currentBalances: {},
  balanceRefreshInterval: null,
  BALANCE_REFRESH_MS: 30000,

  // Selected chain (default to Gnosis Chain)
  selectedChainId: 100,

  // Full addresses for copy
  fullAddresses: {
    wallet: '',
    swarm: '',
    ipfs: '',
    radicle: '',
  },

  // Current view mode: 'setup' or 'identity' (set by coordinator showView)
  viewMode: 'setup',

  // Shared DOM reference (set by coordinator init)
  identityView: null,
};

// Registry of screen-hide functions for hideAllSubscreens. Hiding them is
// not taking the sidebar: the screen that takes it calls takeSidebar().
const screenHiders = [];

export function registerScreenHider(fn) {
  screenHiders.push(fn);
}

// Send's session ender (send.js registers it): a screen that takes the
// sidebar (takeSidebar) or a change of account ends the Send session, so
// nothing an earlier Send still awaits writes or opens (#1571).
let sendSessionEnder = null;

export function registerSendSessionEnder(fn) {
  sendSessionEnder = fn;
}

/**
 * End the Send session. `account`: the active account changed, so a Send
 * screen still up for the account before closes too.
 */
export function endSendSession({ account = false } = {}) {
  sendSessionEnder?.({ account });
}

// One more each time a screen takes the sidebar (takeSidebar): an opener
// that waits before it shows (a list it reads first) shows nothing once the
// sidebar was taken since, even by a screen that has closed again.
let sidebarTurn = 0;

export function currentSidebarTurn() {
  return sidebarTurn;
}

/**
 * The one way a screen takes the sidebar: the Send session ends, so nothing
 * an earlier Send still awaits (an opening's Safe state, a Continue, MAX, an
 * unlock) opens over this screen or writes into it, and the wallet home goes
 * (#1571). Every opener calls this rather than hiding the home itself.
 */
export function takeSidebar() {
  sidebarTurn += 1;
  endSendSession();
  walletState.identityView?.classList.add('hidden');
}

/** The active account, as one value to compare: its index and address. */
export function activeAccountKey() {
  return `${walletState.activeWalletIndex}:${String(walletState.fullAddresses.wallet || '').toLowerCase()}`;
}

/**
 * Hide every registered sub-screen so a caller can take over the sidebar.
 *
 * Refuses while a signature is in flight: that screen owns the sidebar
 * until the device prompt it produced is answered (see signature-flight.js).
 * Callers check the lock first and refuse the newcomer on their own error
 * channel; this throw is the backstop that turns a missed check into a
 * loud failure *before* anything is torn down, rather than a silent steal
 * of a live device confirmation.
 */
export function hideAllSubscreens() {
  assertNoSignatureInFlight();
  screenHiders.forEach(fn => fn());
}

/**
 * Shared mutable state for wallet UI modules.
 * All submodules import and mutate the same object reference — no stale reads.
 */

import { assertNoSignatureInFlight, isSignatureInFlight } from './signature-flight.js';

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
 * End the Send session. `takeover`: another screen takes the sidebar, so
 * Send's own screen goes too and its opener hears it handed off. `account`:
 * the active account changed (noteAccountChange), so a form still up for the
 * account before closes, and a Confirm under way remembers the change.
 */
export function endSendSession({ account = false, takeover = false } = {}) {
  sendSessionEnder?.({ account, takeover });
}

// Screens that show one account (Receive, Wallet Settings): told when the
// active account changes, they close rather than act for the account before.
const accountListeners = [];

export function onAccountChange(fn) {
  accountListeners.push(fn);
}

/**
 * The active account changed (wallet-selector.js setActiveAccount, the one
 * place that sets it): the Send session ends as for a handoff, and every
 * screen showing the account before closes (#1599).
 */
export function noteAccountChange() {
  sidebarTurn += 1;
  endSendSession({ account: true });
  accountListeners.forEach((fn) => fn());
}

// The sidebar's turn: one more each time a screen takes the sidebar
// (takeSidebar), an opener starts (startNavigation), the user leaves the
// screens for a tab or closes the sidebar (the coordinator's
// closeAllSubscreens), or the account changes. An opener that waits before
// it shows (a list it reads first) shows nothing once the turn has moved
// on: a newer request, a dismissal or a screen taken since, even one closed
// again (#1599).
let sidebarTurn = 0;

export function currentSidebarTurn() {
  return sidebarTurn;
}

/**
 * Start a navigation in the sidebar (an opener that reads before it shows,
 * a dismissal): any older one still waiting is overtaken. Returns this one's
 * turn, to compare with currentSidebarTurn() after each wait.
 */
export function startNavigation() {
  sidebarTurn += 1;
  return sidebarTurn;
}

/**
 * The one way a screen takes the sidebar: the Send session ends, so nothing
 * an earlier Send still awaits (an opening's Safe state, a Continue, MAX, an
 * unlock) opens over this screen or writes into it; a Send screen still up
 * goes with its opener's callback, told it was handed off; and the wallet
 * home goes (#1571, #1599). Every opener calls this rather than hiding the
 * home itself.
 *
 * Refused (false) while a signature is in flight: that screen owns the
 * sidebar until its device prompt is answered (signature-flight.js), and the
 * caller shows nothing. An opener that waited before taking the sidebar
 * checks the turn (currentSidebarTurn) it started on first.
 */
export function takeSidebar() {
  if (isSignatureInFlight()) return false;
  sidebarTurn += 1;
  endSendSession({ takeover: true });
  walletState.identityView?.classList.add('hidden');
  return true;
}

// Prompts a page waits on that have claimed the sidebar and are still
// reading before they show (an x402 card's unlock state): counted as up,
// so a link doesn't open Send under one about to appear (#1599).
let promptClaims = 0;

const claimListeners = new Set();

/**
 * Hold a prompt's claim until the returned release is called (once). The
 * last release tells `onPromptClaimsReleased` listeners: a link or a page's
 * request waiting on it goes ahead, the home already showing or not.
 */
export function holdPromptClaim() {
  promptClaims += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    promptClaims -= 1;
    if (promptClaims === 0) claimListeners.forEach((fn) => fn());
  };
}

/** Called each time the last prompt claim is released. Returns the unsubscriber. */
export function onPromptClaimsReleased(fn) {
  claimListeners.add(fn);
  return () => claimListeners.delete(fn);
}

/**
 * The wallet home again, when nothing has the sidebar: an opener that lost
 * its turn to something that took no screen (an account change, a request
 * that failed) leaves the sidebar usable rather than empty (#1599).
 * Whatever screen is up keeps it.
 */
export function showHomeIfUnowned() {
  if (walletState.viewMode !== 'identity' || !walletState.identityView) return false;
  if (typeof document !== 'undefined' && document.querySelector?.('#sidebar .sidebar-subscreen:not(.hidden)')) return false;
  walletState.identityView.classList.remove('hidden');
  return true;
}

export function promptClaimPending() {
  return promptClaims > 0;
}

/** An account, as one value to compare: its index and address. */
export function accountKeyOf(index, address) {
  return `${index}:${String(address || '').toLowerCase()}`;
}

/** The active account, as one value to compare. */
export function activeAccountKey() {
  return accountKeyOf(walletState.activeWalletIndex, walletState.fullAddresses.wallet);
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

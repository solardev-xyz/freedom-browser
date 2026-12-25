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

  // The account shown was removed (a deletion main answered) and main's
  // account isn't read back yet: the home says so, and reads no balances
  // for it (wallet-selector.js, #1599).
  accountPending: false,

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
  if (claims.size) noticeClaims();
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
  if (claims.size) noticeClaims();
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
  if (claims.size) noticeClaims();
  endSendSession({ takeover: true });
  walletState.identityView?.classList.add('hidden');
  return true;
}

// The claims on the sidebar by screens that took it and are still reading
// before they show, each for the sidebar's turn it was taken in (#1599). A
// claim stops counting as soon as the turn moves on (a dismissal, a newer
// screen, an account change), so one abandoned while it reads holds
// nothing. `prompt`: a page's prompt (an x402 card), which a link waits for.
const claims = new Set();

const claimListeners = new Set();
let claimNoticeQueued = false;

// Told after the handoff under way has finished (a replacement claims the
// sidebar in the same turn its hiders release the one before), never in
// the middle of it.
function noticeClaims() {
  if (claimNoticeQueued) return;
  claimNoticeQueued = true;
  queueMicrotask(() => {
    claimNoticeQueued = false;
    if (sidebarClaimed()) return;
    // The listeners as they are now: one added while they run (a waiter
    // waiting again) hears the next notice, never this one (#1599).
    [...claimListeners].forEach((fn) => fn());
  });
}

function hold(prompt) {
  const claim = { turn: sidebarTurn, prompt };
  claims.add(claim);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A claim whose turn has gone counted for nothing: its release changes
    // nothing, and tells nobody (#1599).
    const counted = current(claim);
    claims.delete(claim);
    if (counted) noticeClaims();
  };
}

/**
 * Hold a page prompt's claim until the returned release is called (once):
 * a link waits for it. Released, or its turn gone, the
 * `onPromptClaimsReleased` listeners hear it once the handoff is over.
 */
export function holdPromptClaim() {
  return hold(true);
}

/** Hold the sidebar for a screen still loading before it shows (#1599). */
export function holdSidebar() {
  return hold(false);
}

/** Called when no claim counts any more. Returns the unsubscriber. */
export function onPromptClaimsReleased(fn) {
  claimListeners.add(fn);
  return () => claimListeners.delete(fn);
}

const current = (claim) => claim.turn === sidebarTurn;

function sidebarClaimed() {
  for (const claim of claims) if (current(claim)) return true;
  return false;
}

/**
 * The wallet home again, when nothing has the sidebar: an opener that lost
 * its turn to something that took no screen (an account change, a request
 * that failed) leaves the sidebar usable rather than empty (#1599).
 * Whatever screen is up keeps it, and so does a screen that took it and is
 * still loading.
 */
export function showHomeIfUnowned() {
  if (walletState.viewMode !== 'identity' || !walletState.identityView) return false;
  if (sidebarClaimed()) return false;
  if (typeof document !== 'undefined' && document.querySelector?.('#sidebar .sidebar-subscreen:not(.hidden)')) return false;
  walletState.identityView.classList.remove('hidden');
  return true;
}

/** Whether a page's prompt has claimed the sidebar, on this turn. */
export function promptClaimPending() {
  for (const claim of claims) if (claim.prompt && current(claim)) return true;
  return false;
}

/** Whether anything has claimed the sidebar on this turn (a prompt, or a loading screen). */
export function sidebarClaimPending() {
  return sidebarClaimed();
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

/**
 * Wallet UI Coordinator
 *
 * Thin coordinator that initializes all wallet submodules,
 * owns view switching / tab switching, and re-exports the public API.
 */

import { showOnboarding } from './onboarding.js';
import { open as openSidebarPanel, isFeatureEnabled as isSidebarFeatureEnabled } from './sidebar.js';
import { isPrivateWindow } from './private-mode.js';
import { walletState, takeSidebar, hideAllSubscreens, startNavigation, promptClaimPending, onPromptClaimsReleased, sidebarClaimPending } from './wallet/wallet-state.js';
import { isSignatureInFlight, onSignatureFlightChange } from './wallet/signature-flight.js';
import { truncateAddress, timeAgo } from './wallet/wallet-utils.js';
import { describeRadicleIdentity } from './wallet/radicle-identity.js';

// Submodule imports
import { initBalanceDisplay, loadChainRegistry, refreshBalances, renderAssetList, loadCachedBalances, startBalanceRefresh, forgetBalances } from './wallet/balance-display.js';
import { initNodeStatus } from './wallet/node-status.js';
import { initRpcSettings } from './wallet/rpc-settings.js';
import { initDappConnect, updateConnectionBanner } from './wallet/dapp-connect.js';
import { initDappX402, updateX402ConnectionBanner } from './wallet/dapp-x402.js';
import { initSiweSignin } from './wallet/siwe-signin.js';
import { initRecentPayments, refreshRecentPayments } from './wallet/recent-payments.js';
import { initSend, openLinkSend, closeSend } from './wallet/send.js';
import { initExportMnemonic, closeExportMnemonic } from './wallet/export-mnemonic.js';
import {
  initAccountList,
  closeExportAccounts,
  closeImportAccounts,
} from './wallet/account-list.js';
import { initWalletSelector, loadDerivedWallets } from './wallet/wallet-selector.js';
import { initChainSwitcher, updateChainSwitcherDisplay } from './wallet/chain-switcher.js';
import { initReceive, closeReceive } from './wallet/receive.js';
import { initWalletSettings, closeWalletSettings } from './wallet/wallet-settings.js';
import { initCreateWallet, openCreateWallet, closeCreateWallet } from './wallet/create-wallet.js';
import { initConnectLedger, openConnectLedger, closeConnectLedger } from './wallet/connect-ledger.js';
import { initConnectPhone, openConnectPhone, closeConnectPhone } from './wallet/connect-phone.js';
import { initCreateSafe, openCreateSafe, closeCreateSafe } from './wallet/create-safe.js';
import { initSafeSigning, closeSafeSigning } from './wallet/safe-signing.js';
import { initSafePendingList, closeSafePendingList } from './wallet/safe-pending-list.js';
import { initHeldPayments, closeHeldPayments } from './wallet/held-payments.js';
import { initPublishSetup, openPublishSetup, closePublishSetup } from './wallet/publish-setup.js';
import { initStampManager, openStampManager, closeStampManager } from './wallet/stamp-manager.js';
import { initChequebookDeposit, closeChequebookDeposit } from './wallet/chequebook-deposit.js';
import { initRadicleConnection, updateRadicleConnectionBanner, closeRadiclePerms } from './wallet/radicle-connection.js';
import { initSwarmConnect, updateSwarmConnectionBanner } from './wallet/swarm-connect.js';
import { initVaultUnlock } from './wallet/vault-unlock.js';
import { identityViewFor, queuesPageRequest, refreshesOnOpen } from './wallet/identity-gate.js';
import { createSidebarUnlock } from './wallet/sidebar-unlock.js';
import { initPermissionManage, showDappPermissions, showSwarmPermissions, showX402Permissions, closeDappPerms, closeSwarmPerms, closeX402Perms } from './wallet/permission-manage.js';
import { initPublisherIdentities, closePublisherIdentities } from './wallet/publisher-identities.js';
import { initPublisherIdentityCreate, closePublisherIdentityCreate } from './wallet/publisher-identity-create.js';

// Re-export public API: the connection banners, repainted by dapp-provider.js
// at each tab switch, and the permission screens.
export { updateConnectionBanner, updateSwarmConnectionBanner, updateX402ConnectionBanner, updateRadicleConnectionBanner };
export { showDappPermissions, showSwarmPermissions, showX402Permissions };

// DOM references owned by the coordinator
let setupCta;
// A locked vault whose addresses aren't stored yet: unlock it here.
let unlockCta;
let sidebarUnlock = null;
let privateNotice;
let swarmIdEl;
let ipfsIdEl;
let setupErrorEl;
let setupBtnEl;
let ipfsCopyBtn;
let radicleIdEl;
let radicleNextGroup;
let radicleNextIdEl;
let passwordValueEl;
let touchIdValueEl;
let createdValueEl;

const IPFS_EPHEMERAL_LABEL = 'Ephemeral';
const IPFS_EPHEMERAL_TITLE =
  'freedom-ipfs uses ephemeral peer identities for read-only retrieval in this release.';

/**
 * Initialize the wallet UI module
 */
export function initWalletUi() {
  // Cache coordinator DOM references
  setupCta = document.getElementById('sidebar-setup-cta');
  unlockCta = document.getElementById('sidebar-unlock-cta');
  sidebarUnlock = createSidebarUnlock({
    passwordEl: document.getElementById('sidebar-unlock-password'),
    passwordBtn: document.getElementById('sidebar-unlock-password-btn'),
    touchIdBtn: document.getElementById('sidebar-unlock-touchid-btn'),
    errorEl: document.getElementById('sidebar-unlock-error'),
    // The core stores the profile's addresses as it unlocks: the sidebar
    // reads the status again, and a page's request waiting for it opens.
    onUnlocked: async () => {
      await updateIdentityState();
      resumePendingPublishSetup();
    },
  });
  setupErrorEl = document.getElementById('sidebar-setup-error');
  setupBtnEl = document.getElementById('sidebar-setup-btn');
  privateNotice = document.getElementById('sidebar-private-notice');
  walletState.identityView = document.getElementById('sidebar-identity');
  swarmIdEl = document.getElementById('sidebar-swarm-id');
  ipfsIdEl = document.getElementById('sidebar-ipfs-id');
  ipfsCopyBtn = document.querySelector('.node-copy-btn[data-copy="ipfs"]');
  radicleIdEl = document.getElementById('sidebar-radicle-id');
  radicleNextGroup = document.getElementById('sidebar-radicle-next-group');
  radicleNextIdEl = document.getElementById('sidebar-radicle-next-id');
  passwordValueEl = document.getElementById('sidebar-password-value');
  touchIdValueEl = document.getElementById('sidebar-touchid-value');
  createdValueEl = document.getElementById('sidebar-created-value');

  // Initialize all submodules
  initBalanceDisplay();
  initNodeStatus();
  initRpcSettings();
  initDappConnect();
  initSwarmConnect();
  initVaultUnlock();
  initPermissionManage();
  initRadicleConnection();
  initDappX402();
  initRecentPayments();
  initSiweSignin();
  initSend();
  initExportMnemonic(switchTab);
  initAccountList(switchTab);
  initWalletSelector(openCreateWallet, openConnectLedger, openConnectPhone, openCreateSafe);
  initChainSwitcher();
  initReceive();
  initWalletSettings(switchTab);
  initCreateWallet();
  initConnectLedger();
  initConnectPhone();
  initCreateSafe();
  initSafeSigning();
  initSafePendingList();
  initHeldPayments();
  initPublishSetup();
  initStampManager();
  initChequebookDeposit();
  initPublisherIdentities();
  initPublisherIdentityCreate();

  // Load chain registry (updates registeredTokens/registeredChains, then
  // render everything that depends on those — the asset list AND the
  // recent-payments mini-section which reads symbols/decimals from
  // walletState.registeredTokens to format amounts).
  loadChainRegistry().then(() => {
    updateChainSwitcherDisplay();
    renderAssetList();
    refreshRecentPayments().catch((err) => console.error('[wallet-ui] recent payments upgrade-after-registry failed:', err));
  });

  // The chains or tokens changed in main: the settings page's, or the
  // identity core's built-in list, which comes at its start (freedom-core
  // #784). The registry is read again, and the balances with it.
  const reread = () =>
    loadChainRegistry().then(() => {
      updateChainSwitcherDisplay();
      renderAssetList();
      refreshBalances(true);
    });
  window.addEventListener?.('settings:updated', (event) => {
    if (event?.detail?.networkConfigUpdated === true) reread();
  });
  // A new token snapshot in main (token-registry.js): the balances shown
  // were read with the tokens before, so they go at once, and are read
  // again with the new ones.
  window.addEventListener?.('tokens:changed', () => {
    forgetBalances();
    reread();
  });

  // Setup coordinator event listeners
  setupCoordinatorListeners();

  // Listen for identity changes
  document.addEventListener('identity-ready', async () => {
    console.log('[WalletUI] Identity ready event received');
    await updateIdentityState();
    resumePendingPublishSetup();
  });

  // Closing or skipping the onboarding dialog walks away from the identity
  // step, so a publish setup asked for before it is dropped too (#719).
  document.addEventListener('onboarding-dismissed', () => {
    pendingPublishSetupTarget = null;
  });

  // Listen for sidebar close to clean up sub-screens
  // A new visit to the legacy unlock: the identity, and whether Touch ID is
  // set up, read afresh (an unlock may have finished after a close).
  document.addEventListener('sidebar-opened', () => {
    // A page's request this visit queued opens once the identity loads.
    if (refreshesOnOpen(walletState.viewMode)) void updateIdentityState().then(() => resumePendingPublishSetup());
  });

  document.addEventListener('sidebar-closed', () => {
    // A dismissal in every view (setup's Radicle Manage included): an
    // opener still reading reopens nothing (#1599).
    startNavigation();
    pendingPublishSetupTarget = null;
    // An unlock typed or on its way ends with the sidebar.
    sidebarUnlock?.end();
    closeAllSubscreens();
  });

  // Initial state check: a page's request queued before it (the setup
  // view) goes once it finds an identity, as after an identity-ready event
  // (#1599).
  void updateIdentityState().then(() => resumePendingPublishSetup());

  // The Radicle DID shown is the running node's, which a start, a restart
  // or a stop changes (freedom-core design 0008, Main's side): shown again
  // at each Radicle status.
  window.radicle?.onStatusUpdate?.(() => {
    if (walletState.viewMode === 'identity' && walletState.identityData?.radicle) {
      void refreshRadicleIdentity();
    }
  });

  console.log('[WalletUI] Initialized');
}

/**
 * Setup coordinator-level event listeners
 */
function setupCoordinatorListeners() {
  // Setup button - open onboarding
  const setupBtn = document.getElementById('sidebar-setup-btn');
  if (setupBtn) {
    setupBtn.addEventListener('click', () => {
      showOnboarding();
    });
  }

  // Copy node identities
  document.querySelectorAll('.node-copy-btn, .node-copy-btn-inline[data-copy]').forEach(btn => {
    btn.addEventListener('click', () => {
      const type = btn.dataset.copy;
      if (type) {
        copyToClipboard(type, btn);
      }
    });
  });

  // The tab bar lives in the always-visible sidebar header, above whatever
  // approval screen is up, so it gets the same treatment as the close
  // button: visibly dead while a device confirmation owns the sidebar.
  const tabs = Array.from(document.querySelectorAll('.sidebar-tab'));
  // A view switch that waited for a device confirmation goes ahead once it
  // is answered.
  onSignatureFlightChange((inFlight) => {
    if (inFlight || deferredView === null) return;
    const view = deferredView;
    deferredView = null;
    showView(view);
  });
  onSignatureFlightChange((inFlight) => {
    tabs.forEach(tab => {
      tab.disabled = inFlight;
      tab.title = inFlight ? 'Finish the confirmation on your device first' : '';
    });
  });

  // Tab switching
  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const tabName = tab.dataset.tab;
      // The user's own tab pick: a page's request still queued doesn't move
      // them to another tab after it (#1599).
      pendingPublishSetupTarget = null;
      switchTab(tabName);
      if ((tabName === 'wallet' || tabName === 'nodes') && (walletState.fullAddresses.wallet || walletState.fullAddresses.swarm)) {
        refreshBalances();
      }
      if (tabName === 'wallet') {
        refreshRecentPayments().catch((err) => console.error('[wallet-ui] recent payments refresh failed:', err));
      }
    });
  });
}

let identityDataReads = 0;

// The status fields both the full identity load and a Radicle refresh write
// (the identity data, the Radicle DID), as one sequence: neither an older
// load nor an older refresh writes over a newer one's, and leaving the
// identity view ends both, so one from before it never writes over the
// view's next load (#1599).
let statusWrites = 0;

/**
 * Update identity state - called on init and after state changes
 */
export async function updateIdentityState() {
  // Private windows inject no wallet providers and persist nothing, so the
  // panel must not offer identity setup here: the "Get Started" CTA would
  // walk the user into creating/unlocking a vault this window cannot use
  // (#240). Say so instead — the same promise the private start page makes.
  if (isPrivateWindow()) {
    showView('private');
    return;
  }

  // Each status read, numbered: only the latest one's answer changes the
  // view, so an older read answering last (a locked status from before an
  // unlock, say) never closes a newer visit (#1599).
  const read = ++statusReads;
  try {
    const status = await window.identity.getStatus();
    if (read !== statusReads) return;
    // The identity folder couldn't be read (say, it is a symbolic link,
    // which Freedom refuses, K-3): say why here rather than only offering
    // a setup that would fail on the same folder.
    showSetupError(status?.error);

    const view = identityViewFor(status);
    if (view === 'identity') {
      showView('identity');
      await loadIdentityData();
      return;
    }
    if (view === 'unlock') {
      showView('unlock');
      void sidebarUnlock?.offerTouchId();
      return;
    }

    showView('setup');

  } catch (err) {
    console.error('[WalletUI] Failed to update identity state:', err);
    if (read !== statusReads) return;
    showSetupError(null);
    showView('setup');
  }
}
let statusReads = 0;

/**
 * Show why the identity folder can't be used, or clear it. While a reason is
 * shown, Get Started is disabled: setup would only fail on the same folder.
 */
function showSetupError(message) {
  if (setupErrorEl) {
    setupErrorEl.textContent = message || '';
    setupErrorEl.classList.toggle('hidden', !message);
  }
  if (setupBtnEl) setupBtnEl.disabled = Boolean(message);
}

/** Whether a sub-screen has the sidebar now. */
function sidebarScreenUp() {
  return Boolean(document.querySelector('#sidebar .sidebar-subscreen:not(.hidden)'));
}

/**
 * Whether a prompt a page waits on has the sidebar: a modal screen (vault
 * unlock, SIWE, an x402 card), which covers the tabs and the close button.
 */
function sidebarPromptUp() {
  return Boolean(document.querySelector('#sidebar .sidebar-modal:not(.hidden)')) || promptClaimPending();
}

// A view switch away from the identity that waited for a device
// confirmation to be answered (showView): applied once it is.
let deferredView = null;

// Run `fn` once the wallet home is showing again (a prompt closed): a
// destination that had to wait goes there then. One waiter at a time.
let homeWaiter = null;
function whenHomeShown(fn) {
  const home = walletState.identityView;
  if (!home || typeof MutationObserver !== 'function') return;
  homeWaiter?.disconnect();
  homeClaimWaiter?.();
  const done = () => {
    homeWaiter?.disconnect();
    homeWaiter = null;
    homeClaimWaiter?.();
    homeClaimWaiter = null;
    fn();
  };
  // Detached only once the sidebar is free: the home showing, and no
  // prompt, screen or signature over it. Otherwise it keeps waiting, and a
  // release that changes nothing calls nothing again (#1599).
  const free = () =>
    !home.classList.contains('hidden') && !sidebarPromptUp() && !sidebarScreenUp() && !isSignatureInFlight();
  homeWaiter = new MutationObserver(() => {
    if (free()) done();
  });
  homeWaiter.observe(home, { attributes: true, attributeFilter: ['class'] });
  // A prompt's claim released with the home already showing changes no
  // class: its release says so instead (#1599).
  homeClaimWaiter = onPromptClaimsReleased(() => {
    if (free()) done();
  });
}
let homeClaimWaiter = null;

/**
 * Show a specific view. Leaving the identity view hands the sidebar over:
 * the identity's screens close (none stays up over the setup or unlock
 * step) and takeSidebar() ends the Send session, so a Send still opening
 * opens nothing there. Entering it shows the wallet home only if no screen
 * took the sidebar meanwhile (a site's prompt during the setup or unlock
 * step, say): that screen keeps it, and closing it brings the home back
 * (#1599).
 */
function showView(view) {
  if (walletState.viewMode === 'identity' && view !== 'identity') {
    // A live device confirmation owns the sidebar: the switch waits for it
    // to be answered, rather than changing mode with its screen still up.
    if (isSignatureInFlight()) {
      deferredView = view;
      return;
    }
    // Leaving the identity: an identity data read, or a Radicle refresh,
    // still on its way writes nothing (#1599).
    identityDataReads += 1;
    statusWrites += 1;
    closeAllSubscreens();
    // The prompts a page waits on (vault unlock, SIWE, an x402 card) stay up
    // through a tab change, but can't be answered without the identity:
    // their hiders take them down now. The vault unlock is answered; an
    // x402 card is settled on its own detection (a page's own 402 stays
    // with main); a SIWE sign-in is parked, and comes back with its tab.
    hideAllSubscreens();
    takeSidebar();
  }
  deferredView = null;
  walletState.viewMode = view;
  setupCta?.classList.toggle('hidden', view !== 'setup');
  unlockCta?.classList.toggle('hidden', view !== 'unlock');
  privateNotice?.classList.toggle('hidden', view !== 'private');
  // A screen up, or one that took the sidebar and is still loading (a
  // page's card reading its unlock state), keeps the home hidden (#1599).
  walletState.identityView?.classList.toggle('hidden', view !== 'identity' || sidebarScreenUp() || sidebarClaimPending());

  // Only the identity view has tabs to switch between.
  const tabBar = document.querySelector('.sidebar-tabs');
  tabBar?.classList.toggle('hidden', view !== 'identity');
}

/**
 * Load and display identity data
 */
async function loadIdentityData() {
  // Each read, numbered: an older one answering last writes nothing (#1599).
  const read = ++identityDataReads;
  // Its place among the status writes (`statusWrites`): a Radicle refresh
  // started after it has the newer status.
  const writes = ++statusWrites;
  try {
    const status = await window.identity.getStatus();
    if (read !== identityDataReads) return;
    if (writes === statusWrites) walletState.identityData = status;

    // Load derived wallets (multi-wallet support)
    await loadDerivedWallets();
    if (read !== identityDataReads) return;

    // Display Swarm/Bee address
    if (status.addresses?.beeWallet) {
      const addr = status.addresses.beeWallet;
      walletState.fullAddresses.swarm = addr;
      swarmIdEl.textContent = truncateAddress(addr);
      swarmIdEl.title = addr;
    }

    // Display IPFS identity mode / Peer ID
    if (status.addresses?.ipfsPeerId) {
      const peerId = status.addresses.ipfsPeerId;
      walletState.fullAddresses.ipfs = peerId;
      ipfsIdEl.textContent = truncateAddress(peerId, 8, 6);
      ipfsIdEl.title = peerId;
      if (ipfsCopyBtn) {
        ipfsCopyBtn.hidden = false;
        ipfsCopyBtn.disabled = false;
        ipfsCopyBtn.title = 'Copy';
      }
    } else if (status.ipfsIdentityMode === 'ephemeral') {
      delete walletState.fullAddresses.ipfs;
      ipfsIdEl.textContent = IPFS_EPHEMERAL_LABEL;
      ipfsIdEl.title = IPFS_EPHEMERAL_TITLE;
      if (ipfsCopyBtn) {
        ipfsCopyBtn.hidden = true;
        ipfsCopyBtn.disabled = true;
        ipfsCopyBtn.title = 'No stable IPFS Peer ID to copy';
      }
    } else {
      delete walletState.fullAddresses.ipfs;
      ipfsIdEl.textContent = '--';
      ipfsIdEl.title = '';
      if (ipfsCopyBtn) {
        ipfsCopyBtn.hidden = false;
        ipfsCopyBtn.disabled = true;
        ipfsCopyBtn.title = 'No IPFS Peer ID to copy';
      }
    }

    // Display Radicle DID, unless a Radicle refresh since has a newer one
    // (a selector load waited on above, say).
    if (writes === statusWrites) renderRadicleIdentity(status);

    // Update security status
    await updateSecurityStatus(() => read === identityDataReads);
    if (read !== identityDataReads) return;

    // Load cached balances first (instant display), then refresh in background
    if (walletState.fullAddresses.wallet || walletState.fullAddresses.swarm) {
      await loadCachedBalances();
      startBalanceRefresh();
    }

  } catch (err) {
    console.error('[WalletUI] Failed to load identity data:', err);
  }
}

/**
 * The Radicle card's DID (wallet/radicle-identity.js): the running node's,
 * with the next start's apart.
 */
function renderRadicleIdentity(status) {
  const view = describeRadicleIdentity(status);
  if (view.did) walletState.fullAddresses.radicle = view.did;
  else delete walletState.fullAddresses.radicle;
  radicleIdEl.textContent = view.text;
  radicleIdEl.title = view.title;
  if (view.next) walletState.fullAddresses.radicleNext = view.next.did;
  else delete walletState.fullAddresses.radicleNext;
  if (radicleNextIdEl) {
    radicleNextIdEl.textContent = view.next?.text ?? '';
    radicleNextIdEl.title = view.next?.title ?? '';
  }
  radicleNextGroup?.classList.toggle('hidden', !view.next);
}

async function refreshRadicleIdentity() {
  const writes = ++statusWrites;
  try {
    const status = await window.identity.getStatus();
    if (writes !== statusWrites || walletState.viewMode !== 'identity') return;
    walletState.identityData = status;
    renderRadicleIdentity(status);
  } catch (err) {
    console.error('[WalletUI] Failed to refresh the Radicle identity:', err);
  }
}

/**
 * Update security status display
 */
// `isCurrent`: whether the read that asked is still the latest (#1599).
async function updateSecurityStatus(isCurrent = () => true) {
  try {
    const vaultMeta = await window.identity.getVaultMeta();
    if (!isCurrent()) return;

    if (passwordValueEl) {
      if (vaultMeta?.userKnowsPassword === false) {
        passwordValueEl.textContent = 'Touch ID only';
        passwordValueEl.classList.add('warning');
        passwordValueEl.classList.remove('success');
      } else {
        passwordValueEl.textContent = 'User-defined';
        passwordValueEl.classList.remove('warning');
        passwordValueEl.classList.remove('success');
      }
    }

    if (createdValueEl && vaultMeta?.createdAt) {
      createdValueEl.textContent = timeAgo(new Date(vaultMeta.createdAt));
    }
  } catch (err) {
    console.error('[WalletUI] Failed to load vault meta:', err);
  }

  try {
    const canUseTouchId = await window.quickUnlock.canUseTouchId();
    const isEnabled = await window.quickUnlock.isEnabled();
    if (!isCurrent()) return;

    if (!canUseTouchId) {
      touchIdValueEl.textContent = 'Not available';
    } else if (isEnabled) {
      touchIdValueEl.textContent = 'Enabled';
      touchIdValueEl.classList.add('success');
      touchIdValueEl.classList.remove('warning');
    } else {
      touchIdValueEl.textContent = 'Disabled';
    }
  } catch {
    // A failed read for an older request writes nothing over a newer one's
    // answer (#1599).
    if (!isCurrent()) return;
    touchIdValueEl.textContent = '--';
  }
}

// ============================================
// Tab Switching
// ============================================

/**
 * Open the sidebar, switch to the Nodes tab, and surface the publish setup
 * (`target` 'setup', the default) or the storage screen ('storage'). The
 * entry point for the freedom://settings and freedom://publish deep links.
 *
 * Bails out when:
 *  - the Identity & Wallet feature is disabled (sidebar.open() would no-op
 *    silently while the screen would still start watching the node state)
 *  - the user is in onboarding (switchTab no-ops in setup mode and we don't
 *    want publish-setup floating on top of the wizard)
 */
export function openPublishSetupFlow(target = 'setup', options = {}) {
  if (!isSidebarFeatureEnabled()) return false;
  if (walletState.viewMode !== 'identity') return false;
  openSidebarPanel();
  switchTab('nodes');
  if (target === 'storage') openStampManager();
  else openPublishSetup(options);
  return true;
}

// The publish setup a user asked for (an internal page's "Set up publishing")
// before this profile had an identity, opened once the identity is ready.
// Dropped when the user walks away from it: the sidebar closes, or the
// onboarding dialog is closed or skipped.
let pendingPublishSetupTarget = null;

/**
 * An internal page's "Set up publishing" / "Manage storage" button
 * (freedom://publish, freedom://settings). Unlike a site's request, the user
 * clicked for this, so the click must always show something (#719): with no
 * identity yet the publish setup cannot open, so the sidebar opens on its
 * identity step and the publish setup follows once that is done; in a
 * private window the sidebar says why it has no wallet.
 */
export function openPublishSetupFromPage(target = 'setup') {
  pendingPublishSetupTarget = null;
  // A prompt a page waits on has the sidebar: this click's destination waits
  // for it, as one made before the identity was ready does.
  if (walletState.viewMode === 'identity' && isSidebarFeatureEnabled() && (sidebarPromptUp() || isSignatureInFlight())) {
    pendingPublishSetupTarget = target === 'storage' ? 'storage' : 'setup';
    openSidebarPanel();
    whenHomeShown(resumePendingPublishSetup);
    return true;
  }
  if (openPublishSetupFlow(target)) return true;
  if (!isSidebarFeatureEnabled()) return false;
  if (queuesPageRequest(walletState.viewMode)) {
    pendingPublishSetupTarget = target === 'storage' ? 'storage' : 'setup';
  }
  openSidebarPanel();
  return true;
}

function resumePendingPublishSetup() {
  const target = pendingPublishSetupTarget;
  if (!target || walletState.viewMode !== 'identity') return;
  // A prompt a page waits on, or a device confirmation, has the sidebar:
  // the destination is kept, and opens once the home shows again, rather
  // than switching tabs under the prompt (#1599). A sidebar close or a
  // dismissed onboarding still drops it.
  // Another screen up (a Send the user started) is theirs too: the
  // destination waits for the home as well.
  if (sidebarPromptUp() || isSignatureInFlight() || sidebarScreenUp()) {
    whenHomeShown(resumePendingPublishSetup);
    return;
  }
  pendingPublishSetupTarget = null;
  openPublishSetupFlow(target);
}

// Per site, when its publish request was last routed into the setup screen:
// an app that retries in a loop must not keep pulling the sidebar open.
const PUBLISH_SETUP_ROUTE_INTERVAL_MS = 60_000;
const publishSetupRoutedAt = new Map();

/**
 * A site's Swarm write failed because publishing is not set up (the swarm
 * provider's 4900 reasons). Show the setup screen, naming the site, unless
 * the user is busy in the sidebar or was sent there for this site a moment
 * ago. Opening the setup switches tabs, which closes every sub-screen (a
 * half-filled Send form included), so any open one wins over the site.
 * `reason` is the 4900 reason, so the screen can say why when the node is
 * otherwise ready (a write with no batch that has room for it).
 */
export function routeToPublishSetup(origin, reason = null) {
  if (isSignatureInFlight()) return false;
  // A screen up, or a page's card that has claimed the sidebar and is still
  // reading before it shows (#1599), keeps it.
  if (sidebarScreenUp() || promptClaimPending()) return false;
  const now = Date.now();
  const last = publishSetupRoutedAt.get(origin);
  if (last !== undefined && now - last < PUBLISH_SETUP_ROUTE_INTERVAL_MS) return false;
  if (!openPublishSetupFlow('setup', { origin, reason })) return false;
  publishSetupRoutedAt.set(origin, now);
  return true;
}

// Open the wallet sidebar's Send screen with pre-filled recipient / chain /
// amount. Used by the ethereum: URI scheme handler (EIP-681) so static web
// pages can offer "Tip" links that route straight into the send flow.
//
// Same bail conditions as openPublishSetupFlow, but reported back to the
// caller: each refusal has a different way out for the user (turn the feature
// on, open a normal window, finish identity setup), so a single boolean would
// force the caller to guess — and guessing "enable the feature" at a user
// whose wallet is already enabled leaves them no path forward (#240).
// Returns 'ok' when the send screen's opening was accepted (a Safe's opening
// can still fail after, and says so on the wallet home), otherwise one of
// the reasons.
export const SEND_FLOW_OK = 'ok';
export const SEND_FLOW_DISABLED = 'disabled';
export const SEND_FLOW_PRIVATE = 'private';
export const SEND_FLOW_SETUP = 'setup';
// A prompt a page waits on (vault unlock, SIWE, an x402 card) or a device
// confirmation has the sidebar: the link doesn't open Send under it (#1599).
// The sidebar shows that prompt, and the link can be opened again after.
export const SEND_FLOW_BUSY = 'busy';

export function openSendFlow({ recipient, chainId, amount } = {}) {
  if (!isSidebarFeatureEnabled()) return SEND_FLOW_DISABLED;
  if (walletState.viewMode === 'private') return SEND_FLOW_PRIVATE;
  if (walletState.viewMode !== 'identity') return SEND_FLOW_SETUP;
  if (sidebarPromptUp() || isSignatureInFlight()) {
    openSidebarPanel();
    return SEND_FLOW_BUSY;
  }
  openSidebarPanel();
  switchTab('wallet');
  openLinkSend({ recipient, chainId, amount });
  return SEND_FLOW_OK;
}

/**
 * Switch between Wallet and Identity tabs
 */
function switchTab(tabName) {
  if (walletState.viewMode !== 'identity') return;
  // Swapping panels puts the identity view back on screen alongside a live
  // device confirmation the renderer cannot recall — and the cascade below
  // would tear that confirmation's neighbours down. The approval screen owns
  // the sidebar until the device answers (see signature-flight.js).
  if (isSignatureInFlight()) {
    console.warn('[WalletUI] Tab not switched: a signature is in flight');
    return;
  }

  closeAllSubscreens();

  document.querySelectorAll('.sidebar-tab').forEach(tab => {
    if (tab.dataset.tab === tabName) {
      tab.classList.add('active');
    } else {
      tab.classList.remove('active');
    }
  });

  document.querySelectorAll('.tab-panel').forEach(panel => {
    if (panel.id === `tab-${tabName}`) {
      panel.classList.remove('hidden');
    } else {
      panel.classList.add('hidden');
    }
  });
}

/**
 * Close all open sub-screens (proper cleanup)
 *
 * Refuses while a signature is in flight. Only closeSend() carries its own
 * ownership check; every other close* here un-hides the identity view
 * unconditionally, so running the cascade over a live confirmation would
 * stack an interactive identity view (with its own unguarded Receive /
 * Settings / Ledger openers) on top of the device prompt — see
 * wallet/signature-flight.js.
 */
function closeAllSubscreens() {
  if (walletState.viewMode !== 'identity') return;
  if (isSignatureInFlight()) {
    console.warn('[WalletUI] Sub-screens not closed: a signature is in flight');
    return;
  }
  // A dismissal: an opener still reading (Publisher Identities, a
  // permission screen, a list) shows nothing over the tab picked, and
  // reopens no closed sidebar (#1599).
  startNavigation();

  closeExportMnemonic();
  closeExportAccounts();
  closeImportAccounts();
  closeCreateWallet();
  closeConnectLedger();
  closeConnectPhone();
  closeCreateSafe();
  closeSafeSigning();
  closeSafePendingList();
  closeHeldPayments();
  closeReceive();
  closeWalletSettings();
  closeSend();
  closePublishSetup();
  closeStampManager();
  closeChequebookDeposit();
  closeDappPerms();
  closeSwarmPerms();
  closeX402Perms();
  // Its screen hider isn't run here (no hideAllSubscreens): closed like its
  // siblings. The vault unlock, SIWE and x402 cards are left up on purpose:
  // prompts a page is waiting on, which survive a tab change or a closed
  // sidebar and are there when it opens again (modal, they cover the tabs
  // and the close button anyway). Leaving the identity view answers them
  // (showView).
  closeRadiclePerms();
  closePublisherIdentities();
  closePublisherIdentityCreate({ reject: true });
}

/**
 * Copy address to clipboard
 */
async function copyToClipboard(type, buttonEl) {
  const address = walletState.fullAddresses[type];
  if (!address) return;

  try {
    await window.electronAPI.copyText(address);

    buttonEl.classList.add('copied');
    setTimeout(() => {
      buttonEl.classList.remove('copied');
    }, 1500);
  } catch (err) {
    console.error('[WalletUI] Copy failed:', err);
  }
}

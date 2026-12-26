/**
 * Node Status Module
 *
 * Node cards, status badges, Swarm balances, and publishing setup CTA.
 *
 * The Swarm card renders the main-process publish setup state
 * (src/main/swarm/publish-setup-service.js): the node's mode, its wallet and
 * chequebook balances, and whether it can publish. The balances are chain
 * reads, so the card asks the service to poll them only while it is on
 * screen.
 *
 * Its Browsing Credit group (#488) renders the browsing credit service
 * (src/main/swarm/browsing-credit-service.js): the chequebook's spendable
 * balance, the recent spend, whether the node pays peers, and the node's
 * `swap-enable` switch. It is read on the same on-screen cadence.
 */

import { state } from '../state.js';
import { truncateAddress } from './wallet-utils.js';
import { walletState } from './wallet-state.js';
import { isUsableAddress } from './identity-gate.js';
import { describePublishCta, formatSwarmMode } from './swarm-readiness.js';
import { openPublishSetup } from './publish-setup.js';
import { openStampManager } from './stamp-manager.js';
import { topUpXdai, ownNodeWallet } from './funding-actions.js';
import { openChequebookDeposit } from './chequebook-deposit.js';
import { openPublisherIdentities } from './publisher-identities.js';
import { describeBrowsingCredit } from './browsing-credit.js';
import { swapHeld } from './swap-check.js';

// Share of the Swarm card that must be on screen for it to count as shown.
const CARD_VISIBLE_RATIO = 0.05;
// How often the Browsing Credit group re-reads while the card is shown. The
// service throttles the chain reads behind it to the same pace.
const CREDIT_REFRESH_MS = 15_000;

// DOM references
let swarmModeBadge;
let swarmStatusBadge;
let swarmCardContent;
let swarmBalanceXdaiEl;
let swarmTopUpXdaiEl;
let swarmWalletIdEl;
let swarmWalletCopyEl;
let swarmWalletOtherEl;
let swarmTopUpErrorEl;
let swarmBalanceXbzzEl;
let swarmWalletGroup;
let swapPendingEl;
let swarmChequebookGroup;
let swarmChequebookAddress;
let swarmChequebookBalance;
let swarmIdentitiesCta;
let swarmSetupCta;
let swarmSetupBtn;
let swarmSetupBtnLabel;
let swarmSetupHint;
let creditEls = {};

let setupState = null;
let chequebookFullAddress = null;
let currentCtaTarget = null; // 'setup' | 'storage' | null
let cardWatched = false;
let creditState = null;
let creditTimer = null;
let creditRequest = 0;
let toggleInFlight = false;

// Node status tracking
let nodeStatusUnsubscribers = [];

export function initNodeStatus() {
  swarmModeBadge = document.getElementById('swarm-mode-badge');
  swarmStatusBadge = document.getElementById('swarm-status-badge');
  swarmCardContent = document.getElementById('swarm-card-content');
  swarmBalanceXdaiEl = document.getElementById('swarm-balance-xdai');
  swarmTopUpXdaiEl = document.getElementById('swarm-topup-xdai');
  swarmWalletIdEl = document.getElementById('sidebar-swarm-id');
  swarmWalletCopyEl = document.getElementById('swarm-wallet-copy');
  swarmWalletOtherEl = document.getElementById('swarm-wallet-other');
  swarmTopUpErrorEl = document.getElementById('swarm-topup-error');
  swarmBalanceXbzzEl = document.getElementById('swarm-balance-xbzz');
  swarmWalletGroup = document.getElementById('swarm-wallet-group');
  swapPendingEl = document.getElementById('swarm-swap-pending');
  swarmChequebookGroup = document.getElementById('swarm-chequebook-group');
  swarmChequebookAddress = document.getElementById('swarm-chequebook-address');
  swarmChequebookBalance = document.getElementById('swarm-chequebook-balance');
  swarmIdentitiesCta = document.getElementById('swarm-identities-cta');
  swarmSetupCta = document.getElementById('swarm-setup-cta');
  swarmSetupBtn = document.getElementById('swarm-setup-btn');
  swarmSetupBtnLabel = document.getElementById('swarm-setup-btn-label');
  swarmSetupHint = document.getElementById('swarm-setup-hint');
  creditEls = {
    group: document.getElementById('swarm-credit-group'),
    tier: document.getElementById('swarm-credit-tier'),
    available: document.getElementById('swarm-credit-available'),
    detail: document.getElementById('swarm-credit-detail'),
    spend: document.getElementById('swarm-credit-spend'),
    status: document.getElementById('swarm-credit-status'),
    topUpCta: document.getElementById('swarm-credit-topup-cta'),
    topUp: document.getElementById('swarm-credit-topup'),
    toggle: document.getElementById('swarm-credit-switch'),
    toggleHint: document.getElementById('swarm-credit-toggle-hint'),
    note: document.getElementById('swarm-credit-note'),
    refillCap: document.getElementById('swarm-credit-refill-cap'),
    refillRow: document.getElementById('swarm-credit-refill-row'),
    refillStatus: document.getElementById('swarm-credit-refill-status'),
  };

  setupNodeCards();

  // Only the vault's own Bee wallet, on the node Freedom runs, is topped up
  // from here (#1571); another node's balances are there to read. The Send
  // checks it is still the identity's own key right before it signs.
  swarmTopUpXdaiEl?.addEventListener('click', async () => {
    if (!ownNodeWallet(setupState)) return;
    showTopUpError(null);
    const result = await topUpXdai(setupState);
    // Why nothing opened (balances still loading, a Safe's state unreadable).
    showTopUpError(result?.error);
  });

  document.getElementById('swarm-topup-chequebook')?.addEventListener('click', () => {
    openChequebookDeposit();
  });

  creditEls.topUp?.addEventListener('click', () => openChequebookDeposit());
  creditEls.refillCap?.addEventListener('change', () => {
    void handleRefillCapChange(creditEls.refillCap.value);
  });
  creditEls.toggle?.addEventListener('change', () => {
    void handleSwapToggle(creditEls.toggle.checked);
  });

  const chequebookCopyBtn = document.getElementById('swarm-chequebook-copy');
  if (chequebookCopyBtn) {
    chequebookCopyBtn.addEventListener('click', () => {
      copyWithFeedback(chequebookFullAddress, chequebookCopyBtn);
    });
  }

  subscribeToSetupState();
  watchCardVisibility();
  subscribeToNodeStatus();
}

function setupNodeCards() {
  document.querySelectorAll('.node-card-header').forEach((header) => {
    header.addEventListener('click', () => {
      const nodeName = header.dataset.node;
      toggleNodeCard(nodeName);
    });
  });

  if (swarmSetupBtn) {
    swarmSetupBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      handleSetupCtaClick();
    });
  }

  const swarmIdentitiesBtn = document.getElementById('swarm-identities-btn');
  if (swarmIdentitiesBtn) {
    swarmIdentitiesBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openPublisherIdentities();
    });
  }
}

/**
 * The Swarm card opened to the node wallet's balances: where the user checks
 * a swap that may still land (publish-setup.js, Check Node Wallet).
 */
/** Say under the node wallet why a top-up opened nothing, or nothing (null). */
function showTopUpError(message) {
  if (!swarmTopUpErrorEl) return;
  swarmTopUpErrorEl.textContent = message || '';
  swarmTopUpErrorEl.classList.toggle('hidden', !message);
}

export function revealSwarmWallet() {
  const card = document.getElementById('node-card-swarm');
  const content = document.getElementById('swarm-card-content');
  if (card && content && !card.classList.contains('expanded')) {
    card.classList.add('expanded');
    content.classList.remove('hidden');
  }
  swarmWalletGroup?.scrollIntoView?.({ block: 'nearest' });
}

function toggleNodeCard(nodeName) {
  const card = document.getElementById(`node-card-${nodeName}`);
  const content = document.getElementById(`${nodeName}-card-content`);

  if (!card || !content) return;

  const isExpanded = card.classList.contains('expanded');

  if (isExpanded) {
    card.classList.remove('expanded');
    content.classList.add('hidden');
  } else {
    card.classList.add('expanded');
    content.classList.remove('hidden');
  }
}

function subscribeToSetupState() {
  if (!window.publishSetup) return;
  window.publishSetup.onState((next) => {
    setupState = next;
    updateSwarmUi();
  });
  window.publishSetup
    .getState()
    .then((initial) => {
      setupState = initial || setupState;
      updateSwarmUi();
    })
    .catch((err) => console.error('[WalletUI] Failed to read publish setup state:', err));
}

// The wallet and chequebook balances are RPC reads on the node: ask for them
// only while the Swarm card is actually on screen (sidebar open, Nodes tab,
// card expanded).
function watchCardVisibility() {
  if (!swarmCardContent || typeof IntersectionObserver !== 'function') return;
  // A collapsed sidebar is 0 px wide and clips the card rather than hiding
  // it, which can still count as a zero-area intersection: go by the ratio.
  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries.some((entry) => entry.intersectionRatio >= CARD_VISIBLE_RATIO);
      if (visible === cardWatched) return;
      cardWatched = visible;
      void window.publishSetup?.watch('node-card', visible);
      if (visible) startCreditRefresh();
      else stopCreditRefresh();
    },
    { threshold: [0, CARD_VISIBLE_RATIO] }
  );
  observer.observe(swarmCardContent);
}

function subscribeToNodeStatus() {
  nodeStatusUnsubscribers.forEach((unsub) => unsub?.());
  nodeStatusUnsubscribers = [];

  if (window.ant?.onStatusUpdate) {
    const unsubBee = window.ant.onStatusUpdate(({ status }) => {
      updateSwarmStatus(status);
    });
    if (unsubBee) nodeStatusUnsubscribers.push(unsubBee);
  }

  if (window.ipfs?.onStatusUpdate) {
    const unsubIpfs = window.ipfs.onStatusUpdate(({ status }) => {
      updateNodeBadge('ipfs-status-badge', status);
    });
    if (unsubIpfs) nodeStatusUnsubscribers.push(unsubIpfs);
  }

  if (window.radicle?.onStatusUpdate) {
    const unsubRadicle = window.radicle.onStatusUpdate(({ status }) => {
      updateNodeBadge('radicle-status-badge', status);
    });
    if (unsubRadicle) nodeStatusUnsubscribers.push(unsubRadicle);
  }

  fetchInitialNodeStatus();
}

async function fetchInitialNodeStatus() {
  try {
    if (window.ant?.getStatus) {
      const { status } = await window.ant.getStatus();
      updateSwarmStatus(status);
    }

    if (window.ipfs?.getStatus) {
      const { status } = await window.ipfs.getStatus();
      updateNodeBadge('ipfs-status-badge', status);
    }

    if (window.radicle?.getStatus) {
      const { status } = await window.radicle.getStatus();
      updateNodeBadge('radicle-status-badge', status);
    }
  } catch (err) {
    console.error('[WalletUI] Failed to fetch initial node status:', err);
  }
}

function getStatusBadgeState(status) {
  switch (status) {
    case 'running':
      return { text: 'Running', value: 'running' };
    case 'starting':
      return { text: 'Starting', value: 'starting' };
    case 'stopping':
      return { text: 'Stopping', value: 'starting' };
    case 'error':
      return { text: 'Error', value: 'error' };
    case 'stopped':
    default:
      return { text: 'Stopped', value: 'stopped' };
  }
}

function updateSwarmStatus(status) {
  const previous = state.currentAntStatus;
  state.currentAntStatus = status;
  if (status !== previous && cardWatched) void refreshCredit();

  if (swarmStatusBadge) {
    const badgeState = getStatusBadgeState(status);
    swarmStatusBadge.textContent = badgeState.text;
    swarmStatusBadge.dataset.status = badgeState.value;
  }
}

function updateSwarmUi() {
  const modeLabel = formatSwarmMode(setupState?.nodeMode);
  if (swarmModeBadge) {
    swarmModeBadge.textContent = modeLabel || '';
    swarmModeBadge.classList.toggle('hidden', !modeLabel);
  }
  updateSwarmBalances();
  updateSwarmSetupCta();
  renderCredit();
}

// ---------------------------------------------------------------------------
// Browsing credit (#488)
// ---------------------------------------------------------------------------

function startCreditRefresh() {
  stopCreditRefresh();
  void refreshCredit();
  creditTimer = setInterval(() => void refreshCredit(), CREDIT_REFRESH_MS);
}

function stopCreditRefresh() {
  if (creditTimer) clearInterval(creditTimer);
  creditTimer = null;
}

async function refreshCredit() {
  if (!window.browsingCredit?.getState) return;
  const request = ++creditRequest;
  try {
    const next = await window.browsingCredit.getState();
    // A read that started before the switch was flipped is older than the
    // flip's own answer.
    if (request !== creditRequest || toggleInFlight) return;
    creditState = next;
  } catch (err) {
    console.error('[WalletUI] Failed to read browsing credit:', err);
  }
  renderCredit();
}

async function handleSwapToggle(enabled) {
  if (!window.browsingCredit?.setSwapEnable || toggleInFlight) return;
  toggleInFlight = true;
  creditRequest += 1;
  // Show the change while the node takes it, with the switch where the user put it.
  if (creditState) {
    creditState = {
      ...creditState,
      swapEnable: enabled,
      toggle: { inProgress: true, error: null },
    };
  }
  renderCredit();
  let result;
  try {
    result = await window.browsingCredit.setSwapEnable(enabled);
  } catch (err) {
    result = { ok: false, error: err?.message || null };
  }
  toggleInFlight = false;
  if (result?.state) creditState = result.state;
  if (!result?.ok && creditState) {
    creditState = {
      ...creditState,
      swapEnable: result?.state ? result.state.swapEnable : !enabled,
      toggle: { inProgress: false, error: result?.error || 'Could not change the setting.' },
    };
  }
  renderCredit();
}

// The weekly cap on the node's own chequebook refills: raising it asks the
// approvals panel (refill-cap.js); lowering it or turning refills off asks
// nothing. With none set, the node refills nothing by itself and Top Up
// Credit stays the way to add credit.
let refillInFlight = false;
let refillError = null;

async function handleRefillCapChange(value) {
  if (!window.browsingCredit?.setRefillCap || refillInFlight) return;
  refillInFlight = true;
  refillError = null;
  renderCredit();
  let result;
  try {
    result = await window.browsingCredit.setRefillCap(value === '' ? null : value);
  } catch (err) {
    result = { ok: false, error: err?.message || null };
  }
  refillInFlight = false;
  if (result?.ok && creditState) creditState = { ...creditState, refillCap: result.cap };
  else if (result && !result.ok && result.error) refillError = result.error;
  renderCredit();
}

function renderRefillCap() {
  const select = creditEls.refillCap;
  if (!select) return;
  // Only the bundled node's transactions pass Freedom's check: an external
  // or reused node's refills are its own, so no limit is offered for it.
  const managed = creditState?.support !== 'unmanaged';
  creditEls.refillRow?.classList.toggle('hidden', !managed);
  if (!managed) {
    setLine(creditEls.refillStatus, null);
    return;
  }
  // A rejection in the panel puts it back where it was.
  select.value = creditState?.refillCap?.capPlur ?? '';
  select.disabled = refillInFlight || !window.browsingCredit?.setRefillCap;
  setLine(creditEls.refillStatus, refillError);
  if (creditEls.refillStatus) creditEls.refillStatus.dataset.level = refillError ? 'error' : '';
}

function setLine(el, text) {
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function renderCredit() {
  // The publish CTA warns when paying peers is off, so it follows the credit.
  updateSwarmSetupCta();
  const view = describeBrowsingCredit(creditState, setupState);
  creditEls.group?.classList.toggle('hidden', !view.visible);
  if (!view.visible) return;

  if (creditEls.tier) {
    creditEls.tier.classList.toggle('hidden', !view.tier);
    creditEls.tier.textContent = view.tier?.text || '';
    // Reuse the node badge palette: green while paying, grey on the free tier.
    creditEls.tier.dataset.status = view.tier?.value === 'paying' ? 'running' : 'stopped';
  }
  if (creditEls.available) creditEls.available.textContent = view.available;
  setLine(creditEls.detail, view.detail);
  setLine(creditEls.spend, view.spend);
  setLine(creditEls.status, view.status);
  if (creditEls.status) creditEls.status.dataset.level = view.level;
  creditEls.topUpCta?.classList.toggle('hidden', !view.showTopUp);
  if (creditEls.toggle) {
    creditEls.toggle.checked = view.toggle.checked;
    creditEls.toggle.disabled = view.toggle.disabled;
  }
  if (creditEls.toggleHint) creditEls.toggleHint.textContent = view.toggle.hint;
  setLine(creditEls.note, view.costNote);
  renderRefillCap();
}

// Balances of a wallet that isn't the identity's: whose, and the actual
// reason, not a promise of work that isn't under way.
function describeOtherWallet(reported) {
  // Known to differ, or not comparable (the identity's address unknown).
  const base = setupState?.ownWallet
    ? `These are the balances of the wallet your node runs on now (${reported}), not your identity's.`
    : `These are the balances of the wallet your node reports (${reported}); whether it's your identity's isn't known yet.`;
  const mode = setupState?.node?.registryMode;
  if (mode === 'external' || mode === 'reused') return `${base} Freedom doesn't run this node.`;
  const reason = setupState?.ownWalletReason;
  if (reason === 'locked') return `${base} Unlock your wallet to check it.`;
  if (reason === 'setting-up' || (setupState?.ownWallet && reason == null)) return `${base} Freedom is still setting up this node's wallet.`;
  return `${base} Freedom couldn't read your wallet's address.`;
}

function updateSwarmBalances() {
  const account = setupState?.account;
  // The header's address (and its Copy) is the identity's Bee wallet; the
  // balances below are the wallet the node reports. While those differ (a
  // node on a temporary identity), the header's address goes, and the
  // balances say whose they are (#1571).
  const reported = typeof account?.walletAddress === 'string' ? account.walletAddress.toLowerCase() : null;
  const own = typeof setupState?.ownWallet === 'string' ? setupState.ownWallet.toLowerCase() : null;
  const otherWallet = reported !== null && reported !== own;
  // The header shows, and Copy copies, the one verified address: the
  // identity's own, once main has read it (after an unlock, say).
  if (!otherWallet && isUsableAddress(setupState?.ownWallet)) {
    walletState.fullAddresses.swarm = setupState.ownWallet;
    if (swarmWalletIdEl) {
      swarmWalletIdEl.textContent = truncateAddress(setupState.ownWallet);
      swarmWalletIdEl.title = setupState.ownWallet;
    }
  }
  // Shown, and copied, only while main reads the identity's address now: a
  // value cached from before (walletState) shows nothing once it's gone.
  const headerHidden = otherWallet || !isUsableAddress(setupState?.ownWallet);
  swarmWalletIdEl?.classList.toggle('hidden', headerHidden);
  swarmWalletCopyEl?.classList.toggle('hidden', headerHidden);
  if (swarmWalletOtherEl) {
    swarmWalletOtherEl.textContent = otherWallet ? describeOtherWallet(reported) : '';
    swarmWalletOtherEl.classList.toggle('hidden', !otherWallet);
  }
  // Clickable only for the wallet of the node Freedom runs.
  const canTopUp = Boolean(ownNodeWallet(setupState));
  if (swarmTopUpXdaiEl) {
    swarmTopUpXdaiEl.classList.toggle('node-balance-clickable', canTopUp);
    swarmTopUpXdaiEl.title = canTopUp ? 'Click to top up' : '';
    swarmTopUpXdaiEl.setAttribute('aria-disabled', canTopUp ? 'false' : 'true');
  }
  const hasWallet = Boolean(account && (account.xdai !== null || account.bzz !== null));
  // A swap that may still land: these balances may not show it yet, and a
  // balance whose last read failed is last known. The group stays while
  // it is held, even with no balance read (Ant may answer none), so the
  // wallet check always finds the note.
  const held = swapHeld(setupState);
  swarmWalletGroup?.classList.toggle('hidden', !hasWallet && !held);
  const shown = (value) => value ?? (held ? 'unavailable' : '--');
  if (swarmBalanceXdaiEl) swarmBalanceXdaiEl.textContent = shown(account?.xdai);
  if (swarmBalanceXbzzEl) swarmBalanceXbzzEl.textContent = shown(account?.bzz);
  const unread = setupState?.accountError === true || account?.stale === true;
  if (swapPendingEl) {
    const missing = held && account?.xdai == null && account?.bzz == null;
    swapPendingEl.textContent = held
      ? `A swap of xDAI for xBZZ your node started may still be on its way, so these balances may not show it yet${unread ? ", and Freedom couldn't read them just now" : missing ? ', and the node gave none just now' : ''}. Unchanged balances can still mean it is pending.`
      : '';
    swapPendingEl.classList.toggle('hidden', !held);
  }

  const chequebook = account?.chequebook;
  // With no chequebook yet, the group still leads to Check Deposit while it
  // lists a payment of Freedom's (a first purchase's swap goes out before
  // there is one, #1571).
  const payments = setupState?.payments;
  const listed = ['open', 'notes', 'settled'].some((list) => Array.isArray(payments?.[list]) && payments[list].length > 0);
  swarmChequebookGroup?.classList.toggle('hidden', !chequebook && !listed);
  chequebookFullAddress = chequebook?.address || null;
  // Copy only an address there is.
  document.getElementById('swarm-chequebook-copy')?.classList.toggle('hidden', !chequebookFullAddress);
  if (!chequebook) {
    // "None yet" only on the node's word (main's chequebookState 'absent');
    // missing, malformed or unread is unknown (Codex round 27).
    if (swarmChequebookAddress) {
      swarmChequebookAddress.textContent = account?.chequebookState === 'absent' ? 'None yet' : 'Unknown';
      swarmChequebookAddress.title = '';
    }
    if (swarmChequebookBalance) swarmChequebookBalance.textContent = '--';
    return;
  }

  if (swarmChequebookAddress) {
    swarmChequebookAddress.textContent = truncateAddress(chequebook.address);
    swarmChequebookAddress.title = chequebook.address;
  }
  if (swarmChequebookBalance) swarmChequebookBalance.textContent = chequebook.deposit ?? '--';
}

function handleSetupCtaClick() {
  if (!currentCtaTarget) return;
  if (currentCtaTarget === 'storage') {
    openStampManager();
  } else {
    openPublishSetup();
  }
}

function updateSwarmSetupCta() {
  const cta = describePublishCta(setupState, creditState);

  swarmSetupCta?.classList.toggle('hidden', !cta.visible);
  currentCtaTarget = cta.visible && !cta.disabled ? cta.target : null;
  if (swarmSetupBtn) swarmSetupBtn.disabled = cta.disabled;
  if (swarmSetupBtnLabel) swarmSetupBtnLabel.textContent = cta.label;
  if (swarmSetupHint) swarmSetupHint.textContent = cta.hint;

  // Show publisher identities button when identities exist
  updatePublisherIdentitiesButton();
}

async function updatePublisherIdentitiesButton() {
  if (!swarmIdentitiesCta) return;
  try {
    const entries = await window.swarmFeedStore?.getAllOrigins?.();
    swarmIdentitiesCta.classList.toggle('hidden', !entries || entries.length === 0);
  } catch {
    swarmIdentitiesCta.classList.add('hidden');
  }
}

async function copyWithFeedback(text, buttonEl) {
  if (!text) return;
  try {
    await window.electronAPI?.copyText?.(text);
    buttonEl.classList.add('copied');
    setTimeout(() => buttonEl.classList.remove('copied'), 1500);
  } catch {
    // Non-critical
  }
}

function updateNodeBadge(elementId, status) {
  const badge = document.getElementById(elementId);
  if (badge) {
    const badgeState = getStatusBadgeState(status);
    badge.textContent = badgeState.text;
    badge.dataset.status = badgeState.value;
  }
}

/**
 * Permission Management Subscreens
 *
 * Per-site permission management for wallet and Swarm connections.
 * Accessible by clicking the connection banner info area.
 */

import { walletState, hideAllSubscreens, registerScreenHider, takeSidebar, currentSidebarTurn, startNavigation, showHomeIfUnowned, holdSidebar } from './wallet-state.js';
import { isSignatureInFlight } from './signature-flight.js';
import { open as openSidebarPanel } from '../sidebar.js';
import { updateConnectionBanner, disconnectDapp } from './dapp-connect.js';
import { updateSwarmConnectionBanner, disconnectSwarmApp } from './swarm-connect.js';
import { showVaultUnlock } from './vault-unlock.js';
import { showPublisherIdentityCreate, turnOffFeedAutoApprove, feedAutoApproveNote } from './publisher-identity-create.js';
import {
  BEE_WALLET_IDENTITY_ID,
  getActivePublisherIdentity,
  identityLabel,
  renderPublisherIdentitySelector,
} from './publisher-identity-selector.js';
import { updateX402ConnectionBanner, disconnectX402 } from './dapp-x402.js';
import { formatRawTokenBalance, toAtomicUnits, X402_WINDOW_OPTIONS } from './wallet-utils.js';

// Wallet permission management
let dappPermsScreen;
let dappPermsBack;
let dappPermsSite;
let dappPermsSigningToggle;
let dappPermsError;
let swarmPermsError;
let dappPermsTxList;
let dappPermsDisconnect;
let dappPermsKey = null;

// Swarm permission management
let swarmPermsScreen;
let swarmPermsBack;
let swarmPermsSite;
let swarmPermsPublishToggle;
let swarmPermsFeedsToggle;
let swarmPermsSigningToggle;
let swarmPermsMessagingToggle;
let swarmPermsStorageToggle;
let swarmPermsActList;
let swarmPermsManifestSection;
let swarmPermsManifestList;
let swarmPermsIdentitySelector;
let swarmPermsIdentityNote;
let swarmPermsDisconnect;
let swarmPermsKey = null;
let swarmPermsIdentityState = null;

// x402 permission management
let x402PermsScreen;
let x402PermsBack;
let x402PermsSite;
let x402PermsError;
let x402PermsList;
let x402PermsRevokeAll;
let x402PermsKey = null;

// Window selector options now live in wallet-utils.js as
// `X402_WINDOW_OPTIONS` so the grant editor on the approval card uses
// the same list.

export function initPermissionManage() {
  // Wallet permission screen
  dappPermsScreen = document.getElementById('sidebar-dapp-permissions');
  dappPermsBack = document.getElementById('dapp-perms-back');
  dappPermsSite = document.getElementById('dapp-perms-site');
  dappPermsSigningToggle = document.getElementById('dapp-perms-signing-toggle');
  dappPermsTxList = document.getElementById('dapp-perms-tx-list');
  dappPermsDisconnect = document.getElementById('dapp-perms-disconnect');
  dappPermsError = document.getElementById('dapp-perms-error');

  dappPermsBack?.addEventListener('click', closeDappPerms);
  dappPermsDisconnect?.addEventListener('click', handleDappDisconnect);
  registerScreenHider(() => closeDappPerms());
  // Signing auto-approve is turned on only from a signing prompt main shows
  // (freedom-core design 0011, PRQ-5a): here it can only be turned off.
  dappPermsSigningToggle?.addEventListener('change', async () => {
    const origin = dappPermsKey;
    if (!origin) return;
    if (dappPermsSigningToggle.checked) {
      dappPermsSigningToggle.checked = false;
      dappPermsSigningToggle.disabled = true;
      return;
    }
    // For the site it was pressed on; its answer changes the control only
    // while that site's visit is still up (#1599).
    const current = dappVisitOf(origin);
    let off = false;
    try {
      off = (await window.dappPermissions.setSigningAutoApprove(origin, false)) === true;
    } catch (err) {
      console.error('[WalletUI] Turning signing auto-approve off failed:', err);
    }
    if (!current()) return;
    if (!off) {
      // Main didn't confirm it (a refused or failed revoke): the rule as a
      // read that can tell shows it, and while it may still stand (still on,
      // or not readable) the switch there to try again (#1599).
      let answer = null;
      try {
        answer = await window.dappPermissions.readPermission(origin);
      } catch (err) {
        console.error('[WalletUI] Reading the signing rule again failed:', err);
      }
      if (!current()) return;
      const on = answer?.read !== true || signingRuleOf(answer.permission);
      setSigningToggle(on, on ? "Couldn't turn this off. Try again." : null);
      setDappPermsError('signing', on ? "Couldn't turn off auto-approve for signatures: it may still be on. Try again." : '');
      updateConnectionBanner(origin);
      return;
    }
    setSigningToggle(false);
    setDappPermsError('signing', '');
    updateConnectionBanner(origin);
  });

  // Swarm permission screen
  swarmPermsScreen = document.getElementById('sidebar-swarm-permissions');
  swarmPermsBack = document.getElementById('swarm-perms-back');
  swarmPermsSite = document.getElementById('swarm-perms-site');
  swarmPermsPublishToggle = document.getElementById('swarm-perms-publish-toggle');
  swarmPermsFeedsToggle = document.getElementById('swarm-perms-feeds-toggle');
  swarmPermsSigningToggle = document.getElementById('swarm-perms-signing-toggle');
  swarmPermsMessagingToggle = document.getElementById('swarm-perms-messaging-toggle');
  swarmPermsStorageToggle = document.getElementById('swarm-perms-storage-toggle');
  swarmPermsActList = document.getElementById('swarm-perms-act-list');
  swarmPermsManifestSection = document.getElementById('swarm-perms-manifest-section');
  swarmPermsManifestList = document.getElementById('swarm-perms-manifest-list');
  swarmPermsIdentitySelector = document.getElementById('swarm-perms-identity-selector');
  swarmPermsIdentityNote = document.getElementById('swarm-perms-identity-note');
  swarmPermsDisconnect = document.getElementById('swarm-perms-disconnect');
  swarmPermsError = document.getElementById('swarm-perms-error');

  swarmPermsBack?.addEventListener('click', closeSwarmPerms);
  swarmPermsDisconnect?.addEventListener('click', handleSwarmDisconnect);
  registerScreenHider(() => closeSwarmPerms());
  // Every Swarm rule is turned on only with "Always allow" on the prompt
  // main shows for it (freedom-core design 0011, PRQ-7c and 7d): here each
  // can only be turned off.
  for (const [toggle, type] of [
    [swarmPermsPublishToggle, 'publish'],
    [swarmPermsFeedsToggle, 'feeds'],
    [swarmPermsSigningToggle, 'signing'],
  ]) {
    toggle?.addEventListener('change', async () => {
      if (!swarmPermsKey) return;
      if (toggle.checked) {
        toggle.checked = false;
        syncSwarmRuleToggles();
        return;
      }
      const origin = swarmPermsKey;
      // The feed rule's own write: a follow-up read for it from before (an
      // activation's) writes nothing over this one's outcome (#1599).
      const op = type === 'feeds' ? ++swarmFeedOps : swarmFeedOps;
      const visit = swarmVisitOf(origin);
      const current = () => visit() && (type !== 'feeds' || op === swarmFeedOps);
      let off = false;
      try {
        off = (await window.swarmPermissions.setAutoApprove(origin, type, false)) === true;
      } catch (err) {
        console.error(`[WalletUI] Turning off Swarm ${type} auto-approve failed:`, err);
      }
      if (!current()) return;
      // Not turned off (refused, or main couldn't write it): the rule may
      // still be on, so its box stays on to try again (#1599).
      if (!off) toggle.checked = true;
      if (off) swarmToggleNotes.delete(toggle);
      else swarmToggleNotes.set(toggle, "Couldn't turn this off. Try again.");
      syncSwarmRuleToggles();
      setSwarmPermsError(type, off ? '' : `Couldn't turn the ${type} rule off: it may still be on. Try again.`);
      // A note that the feed rule may still be on says what is so now.
      if (off && type === 'feeds') {
        swarmFeedText = feedAutoApproveNote('off', ABOVE);
        if (swarmFeedNote) {
          swarmFeedNote = false;
          if (swarmPermsIdentityNote) swarmPermsIdentityNote.textContent = swarmFeedText;
        }
      }
      updateSwarmConnectionBanner(origin);
    });
  }
  // Messaging is granted only from a messaging prompt main shows (freedom-
  // core design 0011, PRQ-7b): here it can only be revoked.
  swarmPermsMessagingToggle?.addEventListener('change', async () => {
    if (!swarmPermsKey) return;
    if (swarmPermsMessagingToggle.checked) {
      swarmPermsMessagingToggle.checked = false;
      syncSwarmMessagingToggle();
      return;
    }
    const origin = swarmPermsKey;
    const current = swarmVisitOf(origin);
    let off = false;
    try {
      off = (await window.swarmPermissions.revokeMessaging(origin)) === true;
    } catch (err) {
      console.error('[WalletUI] Revoking Swarm messaging failed:', err);
    }
    if (!current()) return;
    // Not revoked: it may still stand, so its box stays on to try again.
    if (!off) swarmPermsMessagingToggle.checked = true;
    if (off) swarmToggleNotes.delete(swarmPermsMessagingToggle);
    else swarmToggleNotes.set(swarmPermsMessagingToggle, "Couldn't turn this off. Try again.");
    syncSwarmMessagingToggle();
    setSwarmPermsError('messaging', off ? '' : "Couldn't turn off messaging for this site: it may still be on. Try again.");
    updateSwarmConnectionBanner(origin);
  });
  // Storage access (#1416), likewise granted only from main's storage
  // prompt. Off: the site stops seeing the batches it added; they stay with
  // the node, and still its.
  swarmPermsStorageToggle?.addEventListener('change', async () => {
    if (!swarmPermsKey) return;
    if (swarmPermsStorageToggle.checked) {
      swarmPermsStorageToggle.checked = false;
      syncSwarmStorageToggle();
      return;
    }
    const origin = swarmPermsKey;
    const current = swarmVisitOf(origin);
    let off = false;
    try {
      off = (await window.swarmPermissions.revokeStorage(origin)) === true;
    } catch (err) {
      console.error('[WalletUI] Revoking Swarm storage failed:', err);
    }
    if (!current()) return;
    if (!off) swarmPermsStorageToggle.checked = true;
    if (off) swarmToggleNotes.delete(swarmPermsStorageToggle);
    else swarmToggleNotes.set(swarmPermsStorageToggle, "Couldn't turn this off. Try again.");
    syncSwarmStorageToggle();
    setSwarmPermsError('storage', off ? '' : "Couldn't turn off storage access for this site: it may still be on. Try again.");
    updateSwarmConnectionBanner(origin);
  });

  // x402 permission screen
  x402PermsScreen = document.getElementById('sidebar-x402-permissions');
  x402PermsBack = document.getElementById('x402-perms-back');
  x402PermsSite = document.getElementById('x402-perms-site');
  x402PermsError = document.getElementById('x402-perms-error');
  x402PermsList = document.getElementById('x402-perms-list');
  x402PermsRevokeAll = document.getElementById('x402-perms-revoke-all');

  x402PermsBack?.addEventListener('click', closeX402Perms);
  x402PermsRevokeAll?.addEventListener('click', handleX402RevokeAll);
  registerScreenHider(() => closeX402Perms());
}

/**
 * These management subscreens are opened from the connection banners, but
 * the banners live in the identity view that an approval screen hides — so
 * this is belt-and-braces against any future entry point: while a device
 * confirmation is live it owns the sidebar (see signature-flight.js) and
 * nothing may repaint over it.
 */
function signatureInFlightBlocks(what) {
  if (!isSignatureInFlight()) return false;
  console.warn(`[PermissionManage] ${what} not opened: a signature is already in flight`);
  return true;
}

export async function showDappPermissions(permissionKey) {
  if (signatureInFlightBlocks('dapp permissions')) return;
  // Read first: a newer request, a dismissal or a screen that took the
  // sidebar meanwhile wins, and this shows nothing (#1599).
  const turn = startNavigation();

  const permission = await window.dappPermissions.getPermission(permissionKey);
  if (!permission || turn !== currentSidebarTurn()) return;

  if (signatureInFlightBlocks('dapp permissions')) return;
  hideAllSubscreens();
  dappVisit += 1;
  dappPermsKey = permissionKey;
  if (dappPermsSite) dappPermsSite.textContent = permissionKey;

  setSigningToggle(signingRuleOf(permission));
  resetDappErrors();

  renderTxRules(txRulesOf(permission));

  if (!takeSidebar()) return;
  dappPermsScreen?.classList.remove('hidden');
  openSidebarPanel();
}

/**
 * Whether a site stores a signing rule (freedom-core design 0012, Q9): the
 * limited one "Always allow" writes, or today's flag, which answers nothing
 * now but an older build still would. Turning it off clears both.
 */
function signingRuleOf(permission) {
  const rules = permission?.autoApprove;
  return rules?.signing === true || Boolean(rules?.limited?.signing);
}

/**
 * A site's contract rules, each call once: the limited ones "Always allow"
 * writes (design 0012, Q9) and today's, which answer nothing now but an
 * older build still would. Removing one clears both for that call.
 */
function txRulesOf(permission) {
  const rules = permission?.autoApprove;
  const all = [
    ...(Array.isArray(rules?.limited?.transactions) ? rules.limited.transactions : []),
    ...(Array.isArray(rules?.transactions) ? rules.transactions : []),
  ];
  const seen = new Set();
  return all.filter((rule) => {
    if (typeof rule?.to !== 'string' || typeof rule?.selector !== 'string') return false;
    const call = `${rule.to.toLowerCase()} ${rule.selector.toLowerCase()} ${rule.chainId}`;
    if (seen.has(call)) return false;
    seen.add(call);
    return true;
  });
}

// The contract rules as last drawn.
let drawnTxRules = [];

function renderTxRules(rules) {
  if (!dappPermsTxList) return;
  drawnTxRules = rules;

  if (!rules.length) {
    dappPermsTxList.innerHTML = '<div class="perms-empty">No auto-approved calls</div>';
    return;
  }

  dappPermsTxList.innerHTML = '';
  for (const rule of rules) {
    const row = document.createElement('div');
    row.className = 'perms-tx-rule';

    const info = document.createElement('div');
    info.className = 'perms-tx-info';

    const addr = document.createElement('code');
    addr.className = 'perms-tx-addr';
    addr.textContent = `${rule.to.slice(0, 10)}…${rule.to.slice(-6)}`;
    addr.title = rule.to;

    const sel = document.createElement('code');
    sel.className = 'perms-tx-selector';
    sel.textContent = rule.selector;

    const chain = document.createElement('span');
    chain.className = 'perms-tx-chain';
    chain.textContent = `chain ${rule.chainId}`;

    info.appendChild(addr);
    info.appendChild(sel);
    info.appendChild(chain);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'perms-tx-remove';
    removeBtn.textContent = 'Remove';
    // The row's own site: removed there, and the list read again for it,
    // written only while that site's visit is up (#1599).
    const origin = dappPermsKey;
    removeBtn.addEventListener('click', async () => {
      const current = dappVisitOf(origin);
      let removed = false;
      try {
        removed = (await window.dappPermissions.removeTransactionAutoApprove(origin, rule.to, rule.selector, rule.chainId)) === true;
      } catch (err) {
        console.error('[WalletUI] Removing a contract rule failed:', err);
      }
      // Reconciled against a list a read could tell: the rule gone from it
      // is gone, whatever the write answered (another window removed it,
      // say); still there, it may stand. One that can't be read leaves the
      // list as drawn, but for a rule main confirmed removed (#1599).
      let answer = null;
      try {
        answer = await window.dappPermissions.readPermission(origin);
      } catch (err) {
        console.error('[WalletUI] Reading the contract rules again failed:', err);
      }
      if (!current()) return;
      if (answer?.read === true) {
        const rules = txRulesOf(answer.permission);
        renderTxRules(rules);
        const stands = rules.some((r) => sameTxRule(r, rule));
        setDappPermsError('rule', stands ? "Couldn't remove that contract rule: it still stands. Try again." : '');
      } else if (removed) {
        renderTxRules(drawnTxRules.filter((r) => !sameTxRule(r, rule)));
        setDappPermsError('rule', "That contract rule was removed, but the list couldn't be read again.");
      } else {
        setDappPermsError('rule', "Couldn't remove that contract rule: it may still stand. Try again.");
      }
      updateConnectionBanner(origin);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    dappPermsTxList.appendChild(row);
  }
}

const sameTxRule = (a, b) =>
  String(a.to).toLowerCase() === String(b.to).toLowerCase() &&
  String(a.selector).toLowerCase() === String(b.selector).toLowerCase() &&
  Number(a.chainId) === Number(b.chainId);

// The signing switch: on or off, its title for off (only a signing prompt
// turns it on) unless `note` says why it is on (#1599).
function setSigningToggle(on, note = null) {
  if (!dappPermsSigningToggle) return;
  dappPermsSigningToggle.checked = on;
  // Off can't be turned on here: only from a signing prompt.
  dappPermsSigningToggle.disabled = !on;
  dappPermsSigningToggle.title = note ?? (on ? '' : 'Turn this on with “Always allow” on a signing request from this site');
}

// Each control's failure on a permission screen, by control: shown
// together, each cleared only by its own control's success, and all reset
// with the visit (#1599).
const dappErrors = new Map();
const swarmErrors = new Map();
// A Swarm switch's own failure note, kept as its title through syncs.
const swarmToggleNotes = new Map();

function showErrors(el, errors) {
  if (!el) return;
  const text = [...errors.values()].join(' ');
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function setDappPermsError(control, message) {
  if (message) dappErrors.set(control, message);
  else dappErrors.delete(control);
  showErrors(dappPermsError, dappErrors);
}

function setSwarmPermsError(control, message) {
  if (message) swarmErrors.set(control, message);
  else swarmErrors.delete(control);
  showErrors(swarmPermsError, swarmErrors);
}

function resetDappErrors() {
  dappErrors.clear();
  showErrors(dappPermsError, dappErrors);
}

function resetSwarmErrors() {
  swarmErrors.clear();
  swarmToggleNotes.clear();
  swarmFeedNote = false;
  swarmFeedText = '';
  showErrors(swarmPermsError, swarmErrors);
}

// Each dApp permission screen's site, as one visit (#1599).
let dappVisit = 0;
const dappVisitOf = (origin) => {
  const visit = dappVisit;
  return () => dappVisit === visit && dappPermsKey === origin;
};

export function closeDappPerms() {
  dappVisit += 1;
  resetDappErrors();
  dappPermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  dappPermsKey = null;
}

async function handleDappDisconnect() {
  if (!dappPermsKey) return;
  // A screen that took the sidebar while the disconnect ran keeps it: the
  // home isn't put back over it (#1599).
  const turn = currentSidebarTurn();
  const current = dappVisitOf(dappPermsKey);
  const disconnected = await disconnectDapp(dappPermsKey);
  if (turn !== currentSidebarTurn()) return;
  if (!disconnected) {
    // Not confirmed: the site may still be connected, so its screen stays,
    // and says so (#1599).
    if (current()) setDappPermsError('disconnect', "Couldn't disconnect this site: it may still be connected. Try again.");
    return;
  }
  closeDappPerms();
}

export async function showSwarmPermissions(permissionKey, options = {}) {
  if (signatureInFlightBlocks('swarm permissions')) return;
  // Read first: a newer request, a dismissal or a screen that took the
  // sidebar meanwhile (its own unlock prompt aside) wins (#1599).
  const turn = startNavigation();

  const permission = await window.swarmPermissions.getPermission(permissionKey);
  if (!permission) return;

  const unlockedTurn = await ensurePublisherIdentityUnlocked(permissionKey, turn);
  if (unlockedTurn === null || unlockedTurn !== currentSidebarTurn()) return;

  if (signatureInFlightBlocks('swarm permissions')) return;
  hideAllSubscreens();
  // Claimed before the rest loads, so no screen starts from the home
  // meanwhile; one that takes the sidebar anyway keeps it.
  if (!takeSidebar()) return;
  const claim = currentSidebarTurn();
  // Held while it loads: an older opener giving the home back finds it
  // taken (#1599).
  const releaseHold = holdSidebar();
  let shown = false;
  try {
    swarmVisit += 1;
    swarmPermsKey = permissionKey;
    resetSwarmErrors();
    if (swarmPermsSite) swarmPermsSite.textContent = permissionKey;

    if (swarmPermsPublishToggle) swarmPermsPublishToggle.checked = permission.autoApprove?.publish === true;
    if (swarmPermsFeedsToggle) swarmPermsFeedsToggle.checked = permission.autoApprove?.feeds === true;
    if (swarmPermsSigningToggle) swarmPermsSigningToggle.checked = permission.autoApprove?.signing === true;
    syncSwarmRuleToggles();
    // Each read is written only while this load is still the screen's: a
    // newer request or a screen taken meanwhile writes nothing of it.
    const loading = () => claim === currentSidebarTurn() && swarmPermsKey === permissionKey;
    if (swarmPermsMessagingToggle) {
      const messaging = await window.swarmPermissions.hasMessagingGrant(permissionKey);
      if (!loading()) return;
      swarmPermsMessagingToggle.checked = messaging;
      syncSwarmMessagingToggle();
    }
    await refreshSwarmStorageToggle(permissionKey, loading);
    await renderActGrants(permissionKey, loading);
    await renderManifestGrant(permissionKey, loading);
    await refreshSwarmIdentitySection('', loading);

    if (claim !== currentSidebarTurn() || isSignatureInFlight()) return;
    swarmPermsScreen?.classList.remove('hidden');
    shown = true;
    openSidebarPanel();

    if (options.focusIdentity) {
      document.getElementById('swarm-perms-identity-section')?.scrollIntoView({ block: 'nearest' });
    }
  } finally {
    // A load that failed, its claim still standing: back to the home rather
    // than an empty sidebar.
    releaseHold();
    if (!shown && !isSignatureInFlight()) {
      if (claim === currentSidebarTurn()) closeSwarmPerms();
      // Its turn lost to something that took no screen (an account change,
      // a request that failed): the home again, rather than an empty
      // sidebar (#1599). A screen that took over keeps it.
      else showHomeIfUnowned();
    }
  }
}

/**
 * The publishers this site may open ACT shares from without asking (#648),
 * each with its own Remove: the rule is per publisher, so is its revocation.
 * Only the site's own ACT prompt allows one; here one only goes.
 */
// `isCurrent`: whether what was read is still for the screen up. The
// screen's own opener passes its load's (#1599); a refresh from the screen
// checks its site.
async function renderActGrants(origin, isCurrent = () => swarmPermsKey === origin) {
  if (!swarmPermsActList) return true;
  let grants;
  try {
    grants = (await window.swarmPermissions.getActGrants(origin)) || [];
  } catch (err) {
    console.error('[PermissionManage] Failed to load ACT rules:', err);
    // Not read: the list stays as drawn, never emptied (#1599).
    if (isCurrent()) setSwarmPermsError('act-list', "Couldn't read the publishers allowed without asking.");
    return false;
  }
  if (!isCurrent()) return true;
  setSwarmPermsError('act-list', '');
  drawActGrants(origin, grants);
  return true;
}

// The ACT publishers as last drawn.
let drawnActGrants = [];

function drawActGrants(origin, grants) {
  drawnActGrants = grants;

  swarmPermsActList.innerHTML = '';
  if (!grants.length) {
    const empty = document.createElement('div');
    empty.className = 'perms-empty';
    empty.textContent = 'No publishers allowed without asking';
    swarmPermsActList.appendChild(empty);
    return;
  }

  for (const grant of grants) {
    const row = document.createElement('div');
    row.className = 'perms-tx-rule';

    const info = document.createElement('div');
    info.className = 'perms-tx-info';

    const key = document.createElement('code');
    key.className = 'perms-tx-addr perms-act-key';
    key.textContent = grant.publicKey;

    const address = document.createElement('span');
    address.className = 'perms-tx-chain';
    address.textContent = grant.address;

    info.appendChild(key);
    info.appendChild(address);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'perms-tx-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', async () => {
      // The visit it was pressed on: its list redrawn only on that visit.
      const current = swarmVisitOf(origin);
      let removed = false;
      try {
        removed = (await window.swarmPermissions.revokeAct(origin, grant.publicKey)) === true;
      } catch (err) {
        console.error('[PermissionManage] Removing an ACT publisher failed:', err);
      }
      // Reconciled against the grant as a read could tell (#1599).
      let answer = null;
      try {
        answer = await window.swarmPermissions.readPermission?.(origin);
      } catch (err) {
        console.error('[PermissionManage] Reading the site again failed:', err);
      }
      if (!current()) return;
      if (answer?.read === true) {
        await renderActGrants(origin, current);
        if (!current()) return;
        const stands = Boolean(answer.permission?.act && Object.hasOwn(answer.permission.act, grant.publicKey));
        setSwarmPermsError('act', stands ? "Couldn't remove that publisher: it is still allowed. Try again." : '');
      } else {
        setSwarmPermsError('act', removed ? '' : "Couldn't remove that publisher: it may still be allowed. Try again.");
        if (removed) drawActGrants(origin, drawnActGrants.filter((g) => g.publicKey !== grant.publicKey));
      }
      updateSwarmConnectionBanner(origin);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    swarmPermsActList.appendChild(row);
  }
}

async function renderManifestGrant(origin, isCurrent = () => swarmPermsKey === origin) {
  if (!swarmPermsManifestSection || !swarmPermsManifestList) return;
  const record = await window.swarmManifest?.get?.(origin);
  if (!isCurrent()) return;
  const entries = Object.entries(record?.acknowledged || {});
  swarmPermsManifestSection.classList.toggle('hidden', entries.length === 0);
  swarmPermsManifestList.innerHTML = '';
  for (const [capability, decision] of entries) {
    const row = document.createElement('div');
    row.className = 'perms-toggle-row';
    const label = document.createElement('span');
    label.className = 'perms-label';
    label.textContent = `${capability} · ${decision.decision === 'managed' ? 'allowed by manifest' : 'individual approvals'}`;
    row.appendChild(label);
    if (decision.decision === 'managed') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'perms-tx-remove';
      button.textContent = 'Ask each time';
      button.addEventListener('click', async () => {
        const current = swarmVisitOf(origin);
        let done = true;
        try {
          await window.swarmManifest.useIndividual(origin, capability);
        } catch (err) {
          done = false;
          console.error('[PermissionManage] Asking each time failed:', err);
        }
        if (!current()) return;
        setSwarmPermsError('manifest', done ? '' : `Couldn't switch ${capability} to asking each time. Try again.`);
        await refreshSwarmPermissionControls(origin, current);
        if (!current()) return;
        await renderManifestGrant(origin, current);
      });
      row.appendChild(button);
    }
    swarmPermsManifestList.appendChild(row);
  }
  const latestReceipt = record?.receipts?.at?.(-1);
  if (latestReceipt) {
    const receipt = document.createElement('div');
    receipt.className = 'perms-empty';
    receipt.textContent = `Last batch decision: ${latestReceipt.outcome} · ${new Date(latestReceipt.decidedAt).toLocaleString()}`;
    swarmPermsManifestList.appendChild(receipt);
  }
}

// The screen's controls read again for `origin`: each read written only
// while that site's visit is still up (#1599).
// `isCurrent`: the caller's own visit (a follow-up that started on it), else
// the visit as it is now.
async function refreshSwarmPermissionControls(origin, isCurrent = null) {
  const current = isCurrent || swarmVisitOf(origin);
  // The rules from a read that could be made (#1599): one that can't, or a
  // write for the site still hiding its grant, leaves every switch as drawn.
  let answer = null;
  try {
    answer = await window.swarmPermissions.readPermission?.(origin);
  } catch (err) {
    console.error('[PermissionManage] Reading the Swarm rules failed:', err);
  }
  if (!current()) return;
  if (answer?.read !== true) {
    setSwarmPermsError('controls', "Couldn't read this site's rules again: they show as they last were.");
    return;
  }
  setSwarmPermsError('controls', '');
  const permission = answer.permission;
  if (swarmPermsPublishToggle) swarmPermsPublishToggle.checked = permission?.autoApprove?.publish === true;
  if (swarmPermsFeedsToggle) swarmPermsFeedsToggle.checked = permission?.autoApprove?.feeds === true;
  if (swarmPermsSigningToggle) swarmPermsSigningToggle.checked = permission?.autoApprove?.signing === true;
  syncSwarmRuleToggles();
  if (swarmPermsMessagingToggle) {
    const messaging = await window.swarmPermissions.hasMessagingGrant(origin);
    if (!current()) return;
    swarmPermsMessagingToggle.checked = messaging;
    syncSwarmMessagingToggle();
  }
  await refreshSwarmStorageToggle(origin, current);
  await renderActGrants(origin, current);
  if (current()) updateSwarmConnectionBanner(origin);
}

async function refreshSwarmStorageToggle(origin, isCurrent = () => swarmPermsKey === origin) {
  if (!swarmPermsStorageToggle) return;
  const granted = (await window.swarmPermissions.hasStorageGrant?.(origin)) === true;
  if (!isCurrent()) return;
  swarmPermsStorageToggle.checked = granted;
  syncSwarmStorageToggle();
}

// Off can't be turned on here: only from a storage prompt.
function syncSwarmStorageToggle() {
  if (!swarmPermsStorageToggle) return;
  swarmPermsStorageToggle.disabled = !swarmPermsStorageToggle.checked;
  swarmPermsStorageToggle.title = swarmToggleNotes.get(swarmPermsStorageToggle) ?? (swarmPermsStorageToggle.checked
    ? ''
    : 'This site asks for storage access when it first adds storage or signs you in');
}

// Off can't be turned on here: only from a messaging prompt.
function syncSwarmMessagingToggle() {
  if (!swarmPermsMessagingToggle) return;
  swarmPermsMessagingToggle.disabled = !swarmPermsMessagingToggle.checked;
  swarmPermsMessagingToggle.title = swarmToggleNotes.get(swarmPermsMessagingToggle) ?? (swarmPermsMessagingToggle.checked
    ? ''
    : 'This site asks for messaging access when it first sends or receives a message');
}

// Off can't be turned on here: only from the rule's own prompt.
function syncSwarmRuleToggles() {
  for (const [toggle, request] of [
    [swarmPermsPublishToggle, 'publish'],
    [swarmPermsFeedsToggle, 'feed'],
    [swarmPermsSigningToggle, 'publisher signing'],
  ]) {
    if (!toggle) continue;
    toggle.disabled = !toggle.checked;
    toggle.title = swarmToggleNotes.get(toggle) ?? (toggle.checked ? '' : `Turn this on with “Always allow” on a ${request} request from this site`);
  }
}

export function closeSwarmPerms() {
  swarmVisit += 1;
  resetSwarmErrors();
  swarmPermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  swarmPermsKey = null;
  swarmPermsIdentityState = null;
  if (swarmPermsActList) swarmPermsActList.innerHTML = '';
  if (swarmPermsIdentitySelector) swarmPermsIdentitySelector.innerHTML = '';
  if (swarmPermsIdentityNote) {
    swarmPermsIdentityNote.textContent = '';
    swarmPermsIdentityNote.classList.add('hidden');
  }
}

async function handleSwarmDisconnect() {
  if (!swarmPermsKey) return;
  // As for a dApp's: a screen that took the sidebar meanwhile keeps it.
  const turn = currentSidebarTurn();
  const current = swarmVisitOf(swarmPermsKey);
  const disconnected = await disconnectSwarmApp(swarmPermsKey);
  if (turn !== currentSidebarTurn()) return;
  if (!disconnected) {
    // Not confirmed: the site may still be connected; its screen stays, and
    // says so (#1599).
    if (current()) setSwarmPermsError('disconnect', "Couldn't disconnect this site: it may still be connected. Try again.");
    return;
  }
  closeSwarmPerms();
}

/**
 * Unlock the vault for `permissionKey` if it is locked. Resolves the sidebar
 * turn to compare against afterwards: `turn` when no prompt was needed, the
 * unlock prompt's own when one was shown; null when it wasn't unlocked, or
 * another screen took the sidebar before the prompt would have.
 */
async function ensurePublisherIdentityUnlocked(permissionKey, turn) {
  try {
    const status = await window.identity.getStatus();
    if (status.isUnlocked) return turn;
    if (turn !== currentSidebarTurn()) return null;
    const unlocking = showVaultUnlock(permissionKey);
    const promptTurn = currentSidebarTurn();
    await unlocking;
    return promptTurn;
  } catch {
    return null;
  }
}

async function refreshSwarmIdentitySection(note = '', isCurrent = null) {
  const origin = swarmPermsKey;
  if (!origin) return;
  const current = isCurrent || (() => swarmPermsKey === origin);
  let state;
  try {
    state = await loadOrCreateIdentityState(origin);
  } catch (err) {
    console.error('[PermissionManage] Failed to load Swarm identities:', err);
    state = null;
  }
  if (!current()) return;
  swarmPermsIdentityState = state;
  renderSwarmIdentitySection(note);
}

async function loadOrCreateIdentityState(origin) {
  let state = await window.swarmFeedStore.getOriginIdentities(origin);
  if (!state?.activeIdentityId) {
    state = await window.swarmFeedStore.createAppScopedIdentity(origin);
  }
  return state;
}

function renderSwarmIdentitySection(note) {
  renderPublisherIdentitySelector(swarmPermsIdentitySelector, swarmPermsIdentityState, {
    onSelect: (identity) => activateSwarmIdentity(identity),
    onCreateAppScoped: () => createSwarmAppScopedIdentity(),
  });

  if (swarmPermsIdentityNote) {
    swarmPermsIdentityNote.textContent = note;
    swarmPermsIdentityNote.classList.toggle('hidden', !note);
  }
}

// Each Swarm permission screen's site, as one visit: one more each time it
// opens for a site or closes. A follow-up (an identity activated, one
// created) acts for the site it started on, and writes the screen only on
// that visit (#1599).
let swarmVisit = 0;
const swarmVisitOf = (origin) => {
  const visit = swarmVisit;
  return () => swarmVisit === visit && swarmPermsKey === origin;
};

// Show the site's feed auto-approve as read back after turning it off
// (`turnOffFeedAutoApprove`), only while `isCurrent`: off as off; still on,
// or unknown, as possibly on, its switch there to turn it off again. Only
// the feed switch: the site's other rules weren't read here, and stay as
// drawn, an unreadable grant never showing them off (#1599).
function showFeedRule(origin, rule, isCurrent) {
  if (!isCurrent()) return;
  if (swarmPermsFeedsToggle) swarmPermsFeedsToggle.checked = rule !== 'off';
  syncSwarmRuleToggles();
  updateSwarmConnectionBanner(origin);
}

// Each change of the feed rule's display on the Swarm screen, numbered: an
// identity activation, a creation's return and the feed switch itself. Only
// the latest writes the switch and the rule's part of the note (#1599).
let swarmFeedOps = 0;
// Each identity selection on the Swarm screen, numbered: an activation and
// a creation's saved return. Only the latest renders the selector and its
// note; a feed switch press meanwhile doesn't hold it back (#1599).
let swarmSelectionOps = 0;
// The identity note says the feed rule may still be on.
let swarmFeedNote = false;
// The latest feed outcome's sentence, for a newer selection's note.
let swarmFeedText = '';

// Where this screen sends the user to turn the rule off again.
const ABOVE = 'above';

async function activateSwarmIdentity(identity) {
  const origin = swarmPermsKey;
  if (!origin || !identity) return;
  if (identity.id === swarmPermsIdentityState?.activeIdentityId) return;
  const visit = swarmVisitOf(origin);
  // The latest selection, and separately the latest feed outcome, on this
  // visit: an older activation finishing after a newer choice writes
  // nothing; one whose feed result a later press of the feed switch
  // replaced still shows its identity, with that press's outcome (#1599).
  const selection = ++swarmSelectionOps;
  const feedOp = ++swarmFeedOps;
  const selected = () => visit() && selection === swarmSelectionOps;
  const feedCurrent = () => visit() && feedOp === swarmFeedOps;

  const state =
    identity.id === BEE_WALLET_IDENTITY_ID
      ? await window.swarmFeedStore.ensureAntWalletIdentity(origin, { activate: true })
      : await window.swarmFeedStore.activateFeedIdentity(origin, identity.id);
  if (selected()) swarmPermsIdentityState = state;
  // Turned off for `origin`, whatever screen is up by then, and read back:
  // said off only when it is (#1599).
  const rule = await turnOffFeedAutoApprove(origin);
  showFeedRule(origin, rule, feedCurrent);
  if (feedCurrent()) {
    swarmFeedNote = rule !== 'off';
    swarmFeedText = feedAutoApproveNote(rule, ABOVE);
  }
  if (!selected()) return;
  renderSwarmIdentitySection(`${identityLabel(getActivePublisherIdentity(state))} is now active. ${swarmFeedText}`.trim());
}

async function createSwarmAppScopedIdentity() {
  const origin = swarmPermsKey;
  if (!origin) return;
  swarmPermsScreen?.classList.add('hidden');
  const creating = showPublisherIdentityCreate(origin);
  // The creation screen's turn: one after it is another screen's, which
  // keeps the sidebar whether the creation ends saved or dismissed.
  const turn = currentSidebarTurn();
  const ours = () => swarmPermsKey === origin;
  // Set once this screen is back (reclaimed): its visit from then on is
  // the one a later failure checks (#1599).
  let current = null;
  try {
    const state = await creating;
    if (turn !== currentSidebarTurn() || !ours() || !takeSidebar()) {
      if (ours()) swarmPermsKey = null;
      // Its turn went to something that took no screen (an account
      // change): the home again rather than an empty sidebar.
      showHomeIfUnowned();
      return;
    }
    const visit = swarmVisitOf(origin);
    current = visit;
    swarmPermsScreen?.classList.remove('hidden');
    if (state) {
      // The creation turned the site's feed auto-approve off itself
      // (publisher-identity-create.js), and read it back: the screen says
      // what is so, and shows the rule as read, unless a newer change of
      // the feed rule's display came since (#1599).
      // Saved: the newest selection and feed outcome, as it returns.
      ++swarmSelectionOps;
      ++swarmFeedOps;
      swarmPermsIdentityState = state;
      showFeedRule(origin, state.feedAutoApprove, visit);
      swarmFeedNote = state.feedAutoApprove !== 'off';
      swarmFeedText = feedAutoApproveNote(state.feedAutoApprove, ABOVE);
      const label = identityLabel(getActivePublisherIdentity(state));
      renderSwarmIdentitySection(`${label} was created and selected. ${swarmFeedText}`);
    } else {
      // Cancelled: nothing selected, so no number moves; its read of the
      // identities writes only if no selection came while it read (#1599).
      const selection = swarmSelectionOps;
      await refreshSwarmIdentitySection('', () => visit() && selection === swarmSelectionOps);
    }
  } catch (err) {
    console.error('[PermissionManage] Publisher identity creation dismissed:', err);
    // Back on its screen already: only that visit's own failure is its to
    // handle, never a newer visit's.
    if (current) return;
    // A tab change or the sidebar closing dismissed it: the home is back.
    // Another screen took the sidebar: it keeps it, home stays hidden.
    // Another site's screen up by then is that site's.
    if (!ours()) return;
    if (turn === currentSidebarTurn() && !isSignatureInFlight()) closeSwarmPerms();
    else {
      swarmPermsKey = null;
      showHomeIfUnowned();
    }
  }
}

export async function showX402Permissions(originKey) {
  if (signatureInFlightBlocks('x402 permissions')) return;

  hideAllSubscreens();
  // Claimed before the caps load, so no screen starts from the home
  // meanwhile; one that takes the sidebar anyway keeps it (#1599).
  if (!takeSidebar()) return;
  const claim = currentSidebarTurn();
  const releaseHold = holdSidebar();
  let shown = false;
  try {
    x402Visit += 1;
    x402PermsKey = originKey;
    // Another site's rows are never kept for this one.
    if (x402ListDrawnFor !== originKey) x402ListDrawnFor = null;
    if (x402PermsSite) x402PermsSite.textContent = originKey;
    setX402PermsError('');

    await renderX402Permissions(() => claim === currentSidebarTurn() && x402PermsKey === originKey);

    if (claim !== currentSidebarTurn() || isSignatureInFlight()) return;
    x402PermsScreen?.classList.remove('hidden');
    shown = true;
    openSidebarPanel();
  } finally {
    releaseHold();
    if (!shown && !isSignatureInFlight()) {
      if (claim === currentSidebarTurn()) closeX402Perms();
      // Its turn lost to something that took no screen (an account change,
      // a request that failed): the home again, rather than an empty
      // sidebar (#1599). A screen that took over keeps it.
      else showHomeIfUnowned();
    }
  }
}

// `isCurrent`: whether the list read is still for the screen up (#1599).
// The site's caps come from a read that says whether it could be made
// (`x402ReadPermissions`): main's mirror drops a site's caps while a
// revoke runs or a read fails, which says nothing of what the core holds.
// One that can't be made never shows "no caps": the rows drawn for this
// site stay, or the list says it can't tell, with Try again (#1599).
async function renderX402Permissions(isCurrent = null) {
  const origin = x402PermsKey;
  if (!x402PermsList || !origin) return;
  const current = isCurrent || (() => x402PermsKey === origin);

  let answer = null;
  try {
    answer = await window.electronAPI.x402ReadPermissions?.(origin);
  } catch (err) {
    console.error('[PermissionManage] Reading the caps failed:', err);
  }
  if (!current()) return;
  if (answer?.read !== true) {
    if (x402ListDrawnFor !== origin) renderX402Unknown(origin, current);
    return;
  }
  const perms = answer.permissions || [];
  if (!current()) return;
  if (perms.length === 0) {
    x402PermsList.innerHTML = '<div class="perms-empty">No active auto-pay caps for this site</div>';
    x402ListDrawnFor = origin;
    return;
  }

  // Resolve asset + chain metadata for each cap in parallel — needed for
  // human-readable amounts and chain names. Both IPCs return envelopes
  // (`{success, token}` / `{success, chain}`); unwrap them here.
  const blocks = await Promise.all(
    perms.map(async (perm) => {
      const [tokenResult, chainResult] = await Promise.all([
        window.tokens.getToken(`${perm.chainId}:${perm.asset}`),
        window.networks.getChain(perm.chainId),
      ]);
      return buildX402PermBlock(perm, tokenResult?.token, chainResult?.chain);
    })
  );

  if (!current()) return;
  x402PermsList.innerHTML = '';
  for (const block of blocks) x402PermsList.appendChild(block);
  x402ListDrawnFor = origin;
}

// The site whose caps the list shows as read (none while it can't tell).
let x402ListDrawnFor = null;

// The list for a site whose caps can't be read: said so, with Try again.
function renderX402Unknown(origin, current) {
  x402ListDrawnFor = null;
  x402PermsList.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'perms-empty';
  note.textContent = "Couldn't read this site's auto-pay allowances.";
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'perms-tx-remove';
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => {
    if (current()) void renderX402Permissions(current);
  });
  x402PermsList.appendChild(note);
  x402PermsList.appendChild(retry);
}

function buildX402PermBlock(perm, asset, chain) {
  const block = document.createElement('div');
  block.className = 'x402-perm-block';

  // Missing asset metadata means we can't safely format amounts or let
  // the user edit the cap. Surface a friendly placeholder and a hint to
  // refresh the wallet view rather than the raw atomic units.
  if (!asset || typeof asset.decimals !== 'number') {
    block.appendChild(buildPermHeader('Unknown asset', chain));
    const meta = document.createElement('div');
    meta.className = 'x402-perm-meta';
    meta.textContent = 'This cap is for a token your wallet hasn’t indexed yet. Reload the wallet to refresh.';
    block.appendChild(meta);
    return block;
  }

  const { symbol, decimals } = asset;
  block.appendChild(buildPermHeader(symbol, chain));
  block.appendChild(buildUsageBar(perm, decimals, symbol));
  block.appendChild(buildExpiryLine(perm));
  block.appendChild(buildEditDivider());
  block.appendChild(buildCapField(perm, decimals, symbol));
  block.appendChild(buildWindowField(perm));
  block.appendChild(buildCapEditNote());
  return block;
}

// A cap's amount and window are the identity core's (freedom-core design
// 0012, X402-2): the pane lowers either through the core's narrowing
// (`x402.update`, cored 0.19.0), and never raises one. The fields offer
// only a smaller amount or a shorter window, and the core refuses anything
// that isn't strictly narrower. Raising a cap takes a payment's approval
// that sets a new one.
const NARROW_ONLY =
  'An auto-pay cap can only be lowered here. To raise it, set a new cap when you next approve a payment.';

function buildCapEditNote() {
  const note = document.createElement('div');
  note.className = 'x402-perm-meta';
  note.textContent =
    'You can lower this cap or shorten its window here; a shorter window counts from when the cap was set. ' +
    'To raise either, set a new cap when you next approve a payment.';
  return note;
}

function buildPermHeader(symbol, chain) {
  const header = document.createElement('div');
  header.className = 'x402-perm-header';

  const name = document.createElement('span');
  name.className = 'x402-perm-asset-name';
  name.textContent = symbol;

  const chainBadge = document.createElement('span');
  chainBadge.className = 'x402-perm-chain-badge';
  chainBadge.textContent = chain?.name || chain?.shortName || `chain ${chain?.chainId ?? '?'}`;

  header.appendChild(name);
  header.appendChild(chainBadge);
  return header;
}

function buildUsageBar(perm, decimals, symbol) {
  const wrap = document.createElement('div');
  wrap.className = 'x402-perm-usage';

  const cap = BigInt(perm.capAmount);
  const spent = BigInt(perm.spentAmount);
  const pct = cap > 0n ? Number((spent * 1000n) / cap) / 10 : 0;

  const bar = document.createElement('div');
  bar.className = 'x402-perm-bar';
  const fill = document.createElement('div');
  fill.className = 'x402-perm-bar-fill';
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  bar.appendChild(fill);

  const summary = document.createElement('div');
  summary.className = 'x402-perm-usage-summary';
  summary.textContent =
    `${formatHumanAmount(spent.toString(), decimals)} of ${formatHumanAmount(cap.toString(), decimals)} ${symbol} spent`;

  wrap.appendChild(summary);
  wrap.appendChild(bar);
  return wrap;
}

function buildExpiryLine(perm) {
  const line = document.createElement('div');
  line.className = 'x402-perm-expiry';
  const expiresAtMs = perm.expiresAt * 1000;
  const absolute = new Date(expiresAtMs).toLocaleDateString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric',
  });
  const secondsLeft = perm.expiresAt - Math.floor(Date.now() / 1000);
  line.textContent = `Resets ${absolute} (${formatRelativeFuture(secondsLeft)})`;
  return line;
}

function buildEditDivider() {
  const div = document.createElement('div');
  div.className = 'x402-perm-divider';
  div.textContent = 'Lower';
  return div;
}

function buildCapField(perm, decimals, symbol) {
  const capField = document.createElement('div');
  capField.className = 'x402-perm-field';
  const capLabel = document.createElement('label');
  capLabel.textContent = 'Spend cap';
  const capWrap = document.createElement('div');
  capWrap.className = 'x402-perm-input-wrap';
  const capInput = document.createElement('input');
  capInput.type = 'number';
  capInput.min = '0';
  capInput.step = '1';
  capInput.className = 'x402-perm-input';
  capInput.value = atomicToWhole(perm.capAmount, decimals);
  // Whole units below the cap: the field offers no larger amount.
  capInput.max = capInput.value;
  capInput.addEventListener('change', async () => {
    const whole = capInput.value.trim();
    if (!/^\d+$/.test(whole) || whole === '0') {
      capInput.value = atomicToWhole(perm.capAmount, decimals);
      return;
    }
    const capAmount = toAtomicUnits(whole, decimals);
    if (BigInt(capAmount) >= BigInt(perm.capAmount)) {
      capInput.value = atomicToWhole(perm.capAmount, decimals);
      setX402PermsError(NARROW_ONLY);
      return;
    }
    await saveX402Patch(perm, { capAmount });
  });
  const suffix = document.createElement('span');
  suffix.className = 'x402-perm-input-suffix';
  suffix.textContent = symbol;
  capWrap.appendChild(capInput);
  capWrap.appendChild(suffix);
  capField.appendChild(capLabel);
  capField.appendChild(capWrap);
  return capField;
}

function buildWindowField(perm) {
  const windowField = document.createElement('div');
  windowField.className = 'x402-perm-field';
  const windowLabel = document.createElement('label');
  windowLabel.textContent = 'Resets every';
  const windowSelect = document.createElement('select');
  windowSelect.className = 'x402-perm-select';
  const currentWindow = perm.expiresAt - perm.createdAt;
  // The current window, and only shorter ones: a narrowing never widens.
  const known = X402_WINDOW_OPTIONS.find((opt) => opt.seconds === currentWindow);
  const options = [
    known ?? { label: 'Current', seconds: currentWindow },
    ...X402_WINDOW_OPTIONS.filter((opt) => opt.seconds < currentWindow),
  ].sort((a, b) => a.seconds - b.seconds);
  for (const opt of options) {
    const o = document.createElement('option');
    o.value = String(opt.seconds);
    o.textContent = opt.label;
    if (opt.seconds === currentWindow) o.selected = true;
    windowSelect.appendChild(o);
  }
  windowSelect.addEventListener('change', async () => {
    const windowSeconds = Number(windowSelect.value);
    if (!(windowSeconds < currentWindow)) {
      windowSelect.value = String(currentWindow);
      setX402PermsError(NARROW_ONLY);
      return;
    }
    await saveX402Patch(perm, { windowSeconds });
  });
  windowField.appendChild(windowLabel);
  windowField.appendChild(windowSelect);
  return windowField;
}

// Whole-unit view of an atomic-units string ("10000000" with 6 decimals → "10").
// Truncates fractional sub-units; the cap input only accepts whole units so
// round-tripping stays lossless.
function atomicToWhole(atomic, decimals) {
  const formatted = formatRawTokenBalance(atomic, decimals);
  if (formatted === '--') return '0';
  return formatted.split('.')[0].replace(/,/g, '');
}

function formatHumanAmount(atomic, decimals) {
  const formatted = formatRawTokenBalance(atomic, decimals);
  return formatted === '--' ? '0' : formatted;
}

// Relative "in N days / hours" for future-only seconds. Negative input
// shouldn't happen — expired records are compacted in main on read —
// but fall back to "soon" rather than rendering "-1 days".
function formatRelativeFuture(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 60) return 'soon';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `in ${days} days`;
  const months = Math.floor(days / 30);
  if (months < 24) return `in ${months} month${months === 1 ? '' : 's'}`;
  return `in ${Math.floor(months / 12)} years`;
}

async function saveX402Patch(perm, patch) {
  setX402PermsError('');
  // The site's screen this edit was made on: its error and refresh are
  // written only while that visit is up (#1599).
  const current = x402VisitOf(x402PermsKey);
  try {
    const edit = {
      origin: perm.origin,
      chainId: perm.chainId,
      asset: perm.asset,
      ...patch,
    };
    // A narrowing, the core's (`x402.update`): it can only take auto-pay
    // away, so no confirmation is minted for it (a widening, which #1023's
    // confirmation guarded, isn't possible here at all).
    const result = await window.electronAPI.x402UpdatePermission(edit);
    if (!result?.success) {
      throw new Error(result?.error || 'Could not update this auto-pay cap.');
    }
  } catch (err) {
    const message = err?.message || 'Could not update this auto-pay cap.';
    console.error('[x402] permission update failed:', err);
    if (!current()) return false;
    setX402PermsError(message);
    await refreshX402PermissionViews(current);
    return false;
  }
  // The detail subscreen and the wallet-tab banner both need a refreshed
  // view; fire them concurrently rather than awaiting sequentially.
  if (current()) await refreshX402PermissionViews(current);
  return true;
}

// Each x402 permission screen's site, as one visit (#1599).
let x402Visit = 0;
const x402VisitOf = (origin) => {
  const visit = x402Visit;
  return () => x402Visit === visit && x402PermsKey === origin;
};

// `current`: the visit the refresh is for; its list is drawn only while
// that visit is up, never for a reopened screen of the same site (#1599).
async function refreshX402PermissionViews(current = null) {
  await Promise.all([
    renderX402Permissions(current),
    updateX402ConnectionBanner(x402PermsKey),
  ]);
}

function setX402PermsError(message) {
  if (!x402PermsError) return;
  x402PermsError.textContent = message || '';
  x402PermsError.classList.toggle('hidden', !message);
}

export function closeX402Perms() {
  x402Visit += 1;
  x402PermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  x402PermsKey = null;
}

async function handleX402RevokeAll() {
  if (!x402PermsKey) return;
  // As for a dApp's: a screen that took the sidebar meanwhile keeps it.
  const turn = currentSidebarTurn();
  const current = x402VisitOf(x402PermsKey);
  const disconnected = await disconnectX402(x402PermsKey);
  if (turn !== currentSidebarTurn()) return;
  if (!disconnected) {
    // Not confirmed: the site's caps may still stand, so the screen stays,
    // says so, and shows them as main reads them now (#1599).
    if (!current()) return;
    setX402PermsError("Couldn't disconnect this site: its auto-pay allowances may still stand. Try again.");
    await renderX402Permissions(current);
    return;
  }
  closeX402Perms();
}

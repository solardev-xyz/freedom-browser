/**
 * Permission Management Subscreens
 *
 * Per-site permission management for wallet and Swarm connections.
 * Accessible by clicking the connection banner info area.
 */

import { walletState, hideAllSubscreens, registerScreenHider, takeSidebar, currentSidebarTurn, startNavigation, showHomeIfUnowned, holdSidebar } from './wallet-state.js';
import { isSignatureInFlight } from './signature-flight.js';
import { swarmRuleAnswers, swarmRuleStatus } from './swarm-rule-status.js';
import { open as openSidebarPanel } from '../sidebar.js';
import { updateConnectionBanner, disconnectDapp } from './dapp-connect.js';
import { updateSwarmConnectionBanner, disconnectSwarmApp, noteSwarmManageRead, swarmDisconnectNote } from './swarm-connect.js';
import { showVaultUnlock } from './vault-unlock.js';
import { showPublisherIdentityCreate } from './publisher-identity-create.js';
import {
  BEE_WALLET_IDENTITY_ID,
  getActivePublisherIdentity,
  identityLabel,
  renderPublisherIdentitySelector,
  identityChangeFailedNote,
} from './publisher-identity-selector.js';
import { updateX402ConnectionBanner, disconnectX402 } from './dapp-x402.js';
import {
  formatRawTokenBalance,
  formatTokenAmountExact,
  validateSpendCap,
  X402_WINDOW_OPTIONS,
} from './wallet-utils.js';

// Wallet permission management
let dappPermsScreen;
let dappPermsBack;
let dappPermsSite;
let dappPermsSigningToggle;
let dappPermsError;
let dappPermsTxList;
let dappPermsDisconnect;
let dappPermsKey = null;

// Swarm permission management
let swarmPermsScreen;
let swarmPermsBack;
let swarmPermsSite;
let swarmPermsError;
let swarmPermsSwitches;
let swarmPermsPublishToggle;
let swarmPermsFeedsToggle;
let swarmPermsSigningToggle;
// Each bound rule's reason row (freedom-cored 0.49.0): its callout, text and
// Remove button, by rule.
const swarmRuleReasons = { feeds: null, signing: null };
let swarmPermsMessagingToggle;
let swarmPermsStorageToggle;
let swarmPermsActList;
let swarmPermsManifestSection;
let swarmPermsManifestList;
let swarmPermsIdentitySelector;
let swarmPermsIdentityNote;
let swarmPermsIdentityUnread;
let swarmPermsIdentityUnreadText;
let swarmPermsIdentityRetry;
let swarmPermsDisconnect;
// The Swarm screen as one opening shows its site: `{ key, opening,
// loading, generation, changes, actRows, identityActions, identityState,
// identityNote, identityUnread, feedsRead }`, a new one each time it opens,
// null while closed. Every async step in this section captures the opening
// it began for and, after each await, renders only while that opening is
// still the screen's (`swarmViewIs`), and, while it loads, still holds the
// sidebar it claimed (`loading`, `swarmViewLive`, #1599). The guard skips
// showing, never a write once made: a change the user asked for (a switch,
// "Ask each time", an ACT rule removed, an identity picked) goes to main
// whatever the screen shows by then, and so does the feed rule main turns
// off before any signer switch (feed-store.js). A click is a change asked
// for only while its control's opening is the screen's: each row and pick
// is bound to its opening, and one of an opening the screen no longer shows
// sends nothing; closing and each opening clear the site's rows besides.
// Only what the user would no longer see begin is skipped for an opening
// that is no longer the latest (`swarmViewShowing`): an unlock prompt, the
// create prompt, an identity made because the site had none. Within an
// opening, each change and each read of the site takes the next
// `generation`: only the newest read renders, and every change ends with a
// read, so the last one repaints every switch (#1629). Each change's
// outcome waits in `changes`, by control, until a read begun after its
// write answered renders, which says it (#1599).
let swarmView = null;
// Each call to show the screen, and each time the user leaves it (Back,
// Disconnect, the sidebar closed): only the latest opening goes on.
let swarmOpenings = 0;
const swarmViewIs = (view) => view !== null && view === swarmView;
const swarmViewShowing = (view) => swarmViewIs(view) && view.opening === swarmOpenings;
// The screen's opening, and, until it has shown, its claim on the sidebar
// still standing: an opening whose turn went to something else (an account
// change, a site payment's read) renders nothing and makes nothing (#1599).
const swarmViewLive = (view) => swarmViewIs(view) && (!view.loading || view.loading());
const SWARM_UNREADABLE = "Couldn't read this site's permissions from the identity core. What's shown may be out of date.";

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
  swarmPermsError = document.getElementById('swarm-perms-error');
  swarmPermsSwitches = document.getElementById('swarm-perms-switches');
  swarmPermsPublishToggle = document.getElementById('swarm-perms-publish-toggle');
  swarmPermsFeedsToggle = document.getElementById('swarm-perms-feeds-toggle');
  swarmPermsSigningToggle = document.getElementById('swarm-perms-signing-toggle');
  for (const type of ['feeds', 'signing']) {
    swarmRuleReasons[type] = {
      row: document.getElementById(`swarm-perms-${type}-reason`),
      text: document.getElementById(`swarm-perms-${type}-reason-text`),
      remove: document.getElementById(`swarm-perms-${type}-remove`),
    };
  }
  swarmPermsMessagingToggle = document.getElementById('swarm-perms-messaging-toggle');
  swarmPermsStorageToggle = document.getElementById('swarm-perms-storage-toggle');
  swarmPermsActList = document.getElementById('swarm-perms-act-list');
  swarmPermsManifestSection = document.getElementById('swarm-perms-manifest-section');
  swarmPermsManifestList = document.getElementById('swarm-perms-manifest-list');
  swarmPermsIdentitySelector = document.getElementById('swarm-perms-identity-selector');
  swarmPermsIdentityNote = document.getElementById('swarm-perms-identity-note');
  swarmPermsIdentityUnread = document.getElementById('swarm-perms-identity-unread');
  swarmPermsIdentityUnreadText = document.getElementById('swarm-perms-identity-unread-text');
  swarmPermsIdentityRetry = document.getElementById('swarm-perms-identity-retry');
  swarmPermsDisconnect = document.getElementById('swarm-perms-disconnect');

  swarmPermsBack?.addEventListener('click', closeSwarmPerms);
  // The site's identities couldn't be read: the screen's own way in again,
  // the vault unlocked first if it's locked, then every reading afresh. The
  // identity change's note goes along, said from the new readings.
  swarmPermsIdentityRetry?.addEventListener('click', () => {
    const view = swarmView;
    if (!view || !swarmViewShowing(view)) return;
    return showSwarmPermissions(view.key, { focusIdentity: true, identityNote: view.identityNote });
  });
  swarmPermsDisconnect?.addEventListener('click', handleSwarmDisconnect);
  // Another screen taking the sidebar (an opening's own unlock prompt
  // among them) closes this one, and leaves the opening on its way.
  registerScreenHider(() => closeSwarmScreen());
  // Every Swarm rule is turned on only with "Always allow" on the prompt
  // main shows for it (freedom-core design 0011, PRQ-7c and 7d): here each
  // can only be turned off.
  for (const [toggle, type] of [
    [swarmPermsPublishToggle, 'publish'],
    [swarmPermsFeedsToggle, 'feeds'],
    [swarmPermsSigningToggle, 'signing'],
  ]) {
    toggle?.addEventListener('change', async () => {
      const view = swarmView;
      if (!view) return;
      if (toggle.checked) {
        toggle.checked = false;
        syncSwarmRuleToggles();
        return;
      }
      await turnSwarmSwitchOff(
        view,
        toggle,
        (origin) => window.swarmPermissions.setAutoApprove(origin, type, false),
        type,
        syncSwarmRuleToggles
      );
    });
  }
  // A saved feed or signing rule that covers no active signer can be
  // removed while it's inactive, as its switch would turn it off.
  for (const [toggle, type] of [
    [swarmPermsFeedsToggle, 'feeds'],
    [swarmPermsSigningToggle, 'signing'],
  ]) {
    swarmRuleReasons[type].remove?.addEventListener('click', async () => {
      const view = swarmView;
      if (!view) return;
      await turnSwarmSwitchOff(
        view,
        toggle,
        (origin) => window.swarmPermissions.setAutoApprove(origin, type, false),
        type,
        syncSwarmRuleToggles
      );
    });
  }
  // Messaging is granted only from a messaging prompt main shows (freedom-
  // core design 0011, PRQ-7b): here it can only be revoked.
  swarmPermsMessagingToggle?.addEventListener('change', async () => {
    const view = swarmView;
    if (!view) return;
    if (swarmPermsMessagingToggle.checked) {
      swarmPermsMessagingToggle.checked = false;
      syncSwarmMessagingToggle();
      return;
    }
    await turnSwarmSwitchOff(
      view,
      swarmPermsMessagingToggle,
      (origin) => window.swarmPermissions.revokeMessaging(origin),
      'messaging',
      syncSwarmMessagingToggle
    );
  });
  // Storage access (#1416), likewise granted only from main's storage
  // prompt. Off: the site stops seeing the batches it added; they stay with
  // the node, and still its.
  swarmPermsStorageToggle?.addEventListener('change', async () => {
    const view = swarmView;
    if (!view) return;
    if (swarmPermsStorageToggle.checked) {
      swarmPermsStorageToggle.checked = false;
      syncSwarmStorageToggle();
      return;
    }
    await turnSwarmSwitchOff(
      view,
      swarmPermsStorageToggle,
      (origin) => window.swarmPermissions.revokeStorage(origin),
      'storage',
      syncSwarmStorageToggle
    );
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
  // A new token snapshot in main (token-registry.js, freedom-core #784):
  // the caps shown were formatted, and their fields would be read, with
  // the decimals before. The list is read again, for this visit, and no
  // field keeps what was typed (Codex on freedom-browser #1663, B5).
  window.addEventListener?.('tokens:changed', () => {
    if (!x402PermsKey) return;
    void refreshX402PermissionViews(x402VisitOf(x402PermsKey));
  });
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

  // Held while it reads: a request a signature held back waits for it, as
  // for any screen that has taken the sidebar (#1599).
  const releaseRead = holdSidebar();
  let permission;
  try {
    permission = await window.dappPermissions.getPermission(permissionKey);
  } finally {
    releaseRead();
  }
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
    // The row's own site and visit: removed there only while that visit is
    // up, checked before anything is sent, and the list read again for it,
    // written only on that visit (#1599).
    const origin = dappPermsKey;
    const rowVisit = dappVisitOf(origin);
    removeBtn.addEventListener('click', async () => {
      if (!rowVisit()) return;
      const current = rowVisit;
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
      // Its own error, by the rule: another rule's outcome leaves it (#1599).
      const errorKey = `rule ${txRuleKey(rule)}`;
      if (answer?.read === true) {
        const rules = txRulesOf(answer.permission);
        renderTxRules(rules);
        const stands = rules.some((r) => sameTxRule(r, rule));
        setDappPermsError(errorKey, stands ? "Couldn't remove that contract rule: it still stands. Try again." : '');
      } else if (removed) {
        renderTxRules(drawnTxRules.filter((r) => !sameTxRule(r, rule)));
        setDappPermsError(errorKey, "That contract rule was removed, but the list couldn't be read again.");
      } else {
        setDappPermsError(errorKey, "Couldn't remove that contract rule: it may still stand. Try again.");
      }
      updateConnectionBanner(origin);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    dappPermsTxList.appendChild(row);
  }
}

// A contract rule's call, as one value: its destination, selector and chain.
const txRuleKey = (rule) => `${String(rule.to).toLowerCase()} ${String(rule.selector).toLowerCase()} ${Number(rule.chainId)}`;
const sameTxRule = (a, b) => txRuleKey(a) === txRuleKey(b);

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

// Each Swarm control's failure, by control (a publisher's Remove, a
// capability's Ask each time, a switch turned off but not saved,
// Disconnect): shown together, each cleared only by its own control's
// outcome; the screen's own reading failure (`setSwarmPermsError`) by each
// reading; all reset with each opening (#1599).
function setSwarmControlError(control, message) {
  if (message) swarmErrors.set(control, message);
  else swarmErrors.delete(control);
  showErrors(swarmPermsError, swarmErrors);
}

// Each Swarm switch's own outcome note, its title while it stands: said by
// that switch's own outcome, kept through every other control's change and
// every read, reset with each opening (#1599).
const swarmSwitchNotes = new Map();

// What each status of a feed or signing rule says on its row
// (`swarmRuleStatus`), or null for none; and whether it offers Remove. A
// feed rule saved for another identity doesn't come back by switching to it
// in Permissions, which clears feed auto-approval (feed-store.js
// `switchingSigner`); a signing rule does.
const RULE_REASONS = {
  feeds: {
    'no-publisher': {
      text: 'Saved with no publisher identity, so it applies to none and this site asks each time. “Always allow” on its next feed request turns it on for the selected identity.',
      remove: true,
    },
    'other-publisher': {
      text: 'Saved for another publisher identity, so this site asks each time. Switching identities here clears feed auto-approval; “Always allow” on a feed request allows the selected identity again.',
      remove: true,
    },
    unconfirmed: {
      text: 'Unconfirmed: unlock your vault to check that it covers this site’s publisher identity.',
      remove: false,
    },
  },
  signing: {
    'no-publisher': {
      text: 'Saved with no publisher identity, so it applies to none and this site asks each time. “Always allow” on its next signing request turns it on for the selected identity.',
      remove: true,
    },
    'other-publisher': {
      text: 'Saved for another publisher identity, so this site asks each time. It applies again if that identity becomes this site’s active one.',
      remove: true,
    },
    unconfirmed: {
      text: 'Unconfirmed: unlock your vault to check that it covers this site’s publisher identity.',
      remove: false,
    },
  },
};

/** A feed or signing rule's reason row for `status`, tied to its switch. */
function renderRuleReason(type, toggle, status) {
  const reason = swarmRuleReasons[type];
  if (!reason?.row) return;
  const said = RULE_REASONS[type]?.[status] ?? null;
  reason.row.classList.toggle('hidden', !said);
  if (reason.text) reason.text.textContent = said ? said.text : '';
  reason.remove?.classList.toggle('hidden', !said?.remove);
  if (toggle?.setAttribute) {
    if (said) toggle.setAttribute('aria-describedby', `swarm-perms-${type}-reason-text`);
    else toggle.removeAttribute?.('aria-describedby');
  }
}

function setSwarmSwitchNote(toggle, note) {
  if (!toggle) return;
  if (note) swarmSwitchNotes.set(toggle, note);
  else swarmSwitchNotes.delete(toggle);
}

function resetDappErrors() {
  dappErrors.clear();
  showErrors(dappPermsError, dappErrors);
}

function resetSwarmErrors() {
  swarmErrors.clear();
  swarmSwitchNotes.clear();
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

/**
 * Whether a Manage screen's Disconnect answer is still its screen's to show
 * (#1599): the sidebar's turn unchanged, or moved with no screen taking
 * over (a site payment's read that took the turn and failed), its visit
 * still up and showing. A screen that took over, or a child screen up over
 * it (creating a publisher identity), keeps the sidebar.
 */
function disconnectAnswerIsOurs(turn, current, screenEl) {
  if (turn === currentSidebarTurn()) return true;
  return current() && Boolean(screenEl) && !screenEl.classList.contains('hidden');
}

async function handleDappDisconnect() {
  if (!dappPermsKey) return;
  // A screen that took the sidebar while the disconnect ran keeps it: the
  // home isn't put back over it (#1599).
  const turn = currentSidebarTurn();
  const current = dappVisitOf(dappPermsKey);
  const disconnected = await disconnectDapp(dappPermsKey);
  if (!disconnectAnswerIsOurs(turn, current, dappPermsScreen)) return;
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
  const opening = ++swarmOpenings;
  // Read first: a newer request, a dismissal or a screen that took the
  // sidebar meanwhile (its own unlock prompt aside) wins (#1599).
  const turn = startNavigation();

  // A site the core holds no connection for has nothing to manage. One the
  // core can't be asked about still opens: the screen says so, and so does
  // the site's banner (#1599). Held through this read and the vault's
  // status, up to its unlock prompt, which takes the sidebar itself: a
  // request a signature held back waits for it (#1599).
  const releaseRead = holdSidebar();
  let unlockedTurn;
  try {
    let permission;
    let read = true;
    try {
      permission = await window.swarmPermissions.getPermission(permissionKey);
    } catch (err) {
      read = false;
      console.error('[PermissionManage] Reading the Swarm permission failed:', err);
    }
    // Said on the site's banner only for the latest opening still on its
    // turn: one a newer opening, the user leaving or anything that took the
    // turn (an account change) superseded neither sets nor clears its
    // warning (#1599).
    if (opening !== swarmOpenings || turn !== currentSidebarTurn()) return;
    noteSwarmManageRead(permissionKey, read);
    if (permission === null) return;

    const latest = () => opening === swarmOpenings;
    unlockedTurn = await ensurePublisherIdentityUnlocked(permissionKey, latest, turn);
    if (!latest()) return;
  } finally {
    releaseRead();
  }
  if (unlockedTurn === null || unlockedTurn !== currentSidebarTurn()) return;

  if (signatureInFlightBlocks('swarm permissions')) return;
  hideAllSubscreens();
  // Claimed before the rest loads, so no screen starts from the home
  // meanwhile; one that takes the sidebar anyway keeps it (#1599).
  if (!takeSidebar()) return;
  const claim = currentSidebarTurn();
  const releaseHold = holdSidebar();
  // An identity change's note, when its screen opens again to read the
  // identities it couldn't (the identity section's Retry), is said anew
  // from this opening's readings.
  const identityNote = options.identityNote ?? null;
  const view = {
    key: permissionKey,
    opening,
    // Until it shows, this opening renders and makes nothing once its claim
    // on the sidebar has gone (`swarmViewLive`, #1599).
    loading: () => claim === currentSidebarTurn(),
    generation: 0,
    // Each change's outcome still to be said, by control (#1599).
    changes: new Map(),
    // The publishers as last drawn (#1599).
    actRows: [],
    // Each identity change the user made, numbered from its click (#1599).
    identityActions: 0,
    identityState: null,
    identityNote,
    identityUnread: null,
    feedsRead: undefined,
  };
  let shown = false;
  try {
    swarmView = view;
    const showing = () => swarmViewShowing(view) && swarmViewLive(view);
    if (swarmPermsSite) swarmPermsSite.textContent = permissionKey;
    // The switches show once a reading of this site has set them, read again
    // now the screen opens (the unlock may have taken a while).
    clearSwarmSiteRows();

    await refreshSwarmPermissionControls(view);
    if (!showing()) return;
    // The opener's claim checked after each of its waits, before any
    // identity is made for the site (#1599).
    await refreshSwarmIdentitySection(view, identityNote, showing);
    if (!showing() || isSignatureInFlight()) return;

    // The home went with `takeSidebar` above (#1599).
    swarmPermsScreen?.classList.remove('hidden');
    shown = true;
    view.loading = null;
    openSidebarPanel();

    if (options.focusIdentity) {
      document.getElementById('swarm-perms-identity-section')?.scrollIntoView({ block: 'nearest' });
    }
  } finally {
    releaseHold();
    if (!shown) {
      const claimed = claim === currentSidebarTurn();
      // Its turn lost: this opening's view goes, so none of its reads or
      // controls acts later; the screen, never shown for it, stays hidden,
      // and a newer opening, still reading or with a view of its own, goes
      // on (#1599).
      if (!claimed && swarmViewIs(view)) retireSwarmView();
      // Not shown, its claim still standing: back to the home rather than
      // an empty sidebar. Its turn lost to something that took no screen
      // (an account change, a request that failed): the home again too. A
      // screen that took over keeps it (#1599).
      if (!isSignatureInFlight()) {
        if (!claimed) showHomeIfUnowned();
        else if (swarmViewIs(view)) closeSwarmPerms();
      }
    }
  }
}

// An opening that lost the sidebar before it showed: its view is no longer
// the screen's, and its rows go; the opening count stays, so a newer
// opening goes on, and the home is the opener's to give back (#1599).
function retireSwarmView() {
  swarmView = null;
  clearSwarmSiteRows();
}

/**
 * The publishers this site may open ACT shares from without asking (#648),
 * each with its own Remove: the rule is per publisher, so is its revocation.
 * Only the site's own ACT prompt allows one; here one only goes.
 */
// `permission`: the screen's confirmed reading of the site, the one its
// switches come from.
function renderActGrants(view, permission) {
  drawActRows(view, actRowsOf(permission));
}

// The publishers `permission` allows, from that confirmed record alone:
// its `act` field's, none when it has none, never main's mirror
// (getActGrants), which can differ from the record between two reads. Each
// one's address is main's normalization of the same record (`actGrants` on
// swarm:get-permission's answer), empty if it names none (#1599).
function actRowsOf(permission) {
  const act = permission?.act && typeof permission.act === 'object' ? permission.act : {};
  const named = Array.isArray(permission?.actGrants) ? permission.actGrants : [];
  return Object.keys(act).map((publicKey) => ({
    publicKey,
    address: named.find((grant) => grant?.publicKey === publicKey)?.address ?? '',
  }));
}

function drawActRows(view, grants) {
  if (!swarmPermsActList) return;
  view.actRows = grants;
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
      // A row of an opening the screen no longer shows is no removal asked
      // for. Once sent, it goes to main whatever the screen shows by then.
      if (!swarmViewIs(view)) return;
      const change = beginSwarmChange(view, `act ${grant.publicKey}`, (removed, read) =>
        sayActOutcome(view, grant.publicKey, removed, read)
      );
      let removed = false;
      try {
        removed = (await window.swarmPermissions.revokeAct(view.key, grant.publicKey)) === true;
      } catch (err) {
        console.error('[PermissionManage] Removing the ACT rule failed:', err);
      }
      answerSwarmChange(change, removed);
      if (!swarmViewIs(view)) return;
      await refreshSwarmPermissionControls(view);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    swarmPermsActList.appendChild(row);
  }
}

/**
 * What came of removing `publicKey` (`removed`: main confirmed it), from
 * `read`, the newest read begun after main answered: still in a confirmed
 * record, it stands; read and gone, it went, whatever main answered. A read
 * that failed says what main answered: a removal it confirmed drops just
 * that row, the rest staying as drawn; one it didn't keeps the row, its
 * Remove there to try again. Its own error, by the publisher (#1599).
 */
function sayActOutcome(view, publicKey, removed, read) {
  const errorKey = `act ${publicKey}`;
  if (read.permissionRead) {
    const stands = actRowsOf(read.permission).some((row) => row.publicKey === publicKey);
    setSwarmControlError(errorKey, stands ? "Couldn't remove that publisher: it is still allowed. Try again." : '');
  } else if (removed) {
    drawActRows(view, view.actRows.filter((row) => row.publicKey !== publicKey));
    setSwarmControlError(errorKey, "That publisher was removed, but the list couldn't be read again.");
  } else {
    setSwarmControlError(errorKey, "Couldn't remove that publisher: it may still be allowed. Try again.");
  }
}

/**
 * A change the user asked for on `view` (a switch, a publisher's Remove, a
 * capability's Ask each time): the next generation, so no read begun before
 * it renders, and its outcome, by `control`, pending until main answers
 * (`answerSwarmChange`) and then until the first read begun after that
 * answer renders (`refreshSwarmPermissionControls`), whichever change that
 * read was for. `say(answer, read)` says it from main's answer and that
 * read. A newer press of the same control replaces it unsaid (#1599).
 */
function beginSwarmChange(view, control, say) {
  const change = { answered: false, answer: undefined, say };
  view.changes.set(control, change);
  view.generation += 1;
  return change;
}

function answerSwarmChange(change, answer) {
  change.answer = answer;
  change.answered = true;
}

// The changes `settled` (each answered as a read began) said from that
// read, now it renders: each still its control's latest (#1599).
function sayAnsweredSwarmChanges(view, settled, read) {
  for (const [control, change] of settled) {
    if (view.changes.get(control) !== change) continue;
    view.changes.delete(control);
    change.say(change.answer, read);
  }
}

// Each capability a manifest declares, and what lets the site use it
// without a prompt, as main's readings have it: each piece is a projection
// the manifest may manage, its name in a sentence, whether the readings
// (the permission, the identities) have it on, and the access it goes
// with, if any. A rule alone answers publishes; feed writes and signing
// need the feed grant too, sends and storage requests their access grant
// (page-swarm.js). The core clears a send or storage rule with its access.
const MANIFEST_STANDING_ALLOWS = {
  publish: [['autoApprove.publish', '“Always allow”', (permission) => permission?.autoApprove?.publish === true]],
  feeds: [
    ['feedGrant', 'feed access', (_permission, identities) => identities?.feedGranted === true],
    ['autoApprove.feeds', '“Always allow”', (permission) => SWARM_SWITCHES.feeds.on(permission)],
  ],
  signing: [
    ['feedGrant', 'feed access', (_permission, identities) => identities?.feedGranted === true],
    ['autoApprove.signing', '“Always allow”', (permission) => SWARM_SWITCHES.signing.on(permission)],
  ],
  messaging: [
    ['messagingGrant', 'messaging access', (permission) => Boolean(permission?.messaging)],
    ['autoApprove.messaging', '“Always allow” for sends', (permission) => permission?.autoApprove?.messaging === true, 'messagingGrant'],
  ],
  storage: [
    ['storageGrant', 'storage access', (permission) => Boolean(permission?.storage?.grantedAt)],
    ['autoApprove.storage', '“Always allow” for storage', (permission) => permission?.autoApprove?.storage === true, 'storageGrant'],
  ],
};

/**
 * What of `capability`'s standing allow is the user's own, from `record`
 * and `reading` (`{ permission, identities }`, or null when the permission
 * couldn't be read): `{ own, all }`, `own` naming each piece that is on
 * and that no manifest capability manages (the user turned it on after
 * turning off the manifest's, which detached it, or had it before the
 * manifest), less a rule whose access the manifest holds, which goes with
 * it; `all` whether every piece the site needs is one of them, so its
 * requests don't prompt with the manifest's allow gone. Null when the
 * reading is unknown.
 * Releasing the manifest (main's `useIndividual`) leaves each own piece on:
 * only its switch turns it off.
 */
function ownStandingAllow(capability, record, reading) {
  if (!reading) return null;
  const pieces = MANIFEST_STANDING_ALLOWS[capability] || [];
  const held = (projection) => record?.managed?.[projection]?.length > 0;
  const own = pieces
    .filter(([projection, , on, access]) => on(reading.permission, reading.identities) && !held(projection) && !(access && held(access)))
    .map(([, name]) => name);
  return { own, all: pieces.length > 0 && own.length === pieces.length };
}

/**
 * The manifest's rows from `record`, read with `reading` (`{ permission,
 * identities }`, or null when the permission read failed): what each capability the
 * site declared is (allowed by the manifest, or approved individually),
 * and beside it "always allowed by you" when the site's own allow alone
 * answers its requests (`ownStandingAllow`). A managed row's button hands
 * the capability back to individual approvals (main's `useIndividual`):
 * "Ask each time" when nothing of the user's own stays on after, else
 * "Remove manifest allow", saying what stays. Each button is bound to its
 * opening: one the screen no longer shows sends nothing.
 */
function renderManifestGrant(view, record, reading, unknown = null) {
  if (!swarmPermsManifestSection || !swarmPermsManifestList) return;
  // A record read now is the opening's own: what a later failed reread
  // draws from, every decision known again (#1599).
  if (!unknown) {
    view.manifestRecord = record;
    view.manifestUnknown = new Set();
  }
  const entries = Object.entries(record?.acknowledged || {});
  swarmPermsManifestSection.classList.toggle('hidden', entries.length === 0);
  swarmPermsManifestList.innerHTML = '';
  for (const [capability, decision] of entries) {
    // A decision main changed since the record was read, the reread
    // failing: not known, so not claimed; its button stays to try again
    // (#1599).
    const changed = Boolean(unknown?.has(capability));
    const managed = changed || decision.decision === 'managed';
    // The user's own allow from the reading now, so a rule since confirmed
    // off isn't claimed (#1599).
    const yours = ownStandingAllow(capability, record, reading);
    const row = document.createElement('div');
    row.className = 'perms-toggle-row';
    const label = document.createElement('span');
    label.className = 'perms-label';
    label.textContent = [
      capability,
      changed ? 'manifest decision unknown' : managed ? 'allowed by manifest' : 'individual approvals',
      ...(yours?.all ? ['always allowed by you'] : []),
    ].join(' · ');
    row.appendChild(label);
    if (managed) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'perms-tx-remove';
      const asksEachTime = Boolean(yours && yours.own.length === 0);
      if (asksEachTime) {
        button.textContent = 'Ask each time';
      } else {
        button.textContent = 'Remove manifest allow';
        button.title = yours
          ? `Removes only the manifest's allow. Your own stays on: ${yours.own.join(', ')}.`
          : "Removes only the manifest's allow: anything you allowed yourself stays on.";
      }
      button.addEventListener('click', async () => {
        // A row of an opening the screen no longer shows is no choice made.
        // Once sent, it goes to main whatever the screen shows by then.
        if (!swarmViewIs(view)) return;
        let why = null;
        const change = beginSwarmChange(view, `manifest ${capability}`, (done, read) =>
          sayManifestOutcome(capability, asksEachTime, done, read, why)
        );
        let done = false;
        try {
          done = (await window.swarmManifest.useIndividual(view.key, capability)) !== false;
        } catch (err) {
          console.error('[PermissionManage] Asking each time failed:', err);
          why = refusedWhy(err);
        }
        answerSwarmChange(change, done);
        if (!swarmViewIs(view)) return;
        // Main says the manifest no longer has it: until a read says what it
        // holds, its decision isn't claimed (#1599).
        if (done) (view.manifestUnknown ??= new Set()).add(capability);
        await refreshSwarmPermissionControls(view);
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

/**
 * What came of handing `capability` back to individual approvals (`done`:
 * main answered it went), from `read`, the newest read begun after main
 * answered: the manifest still managing it says so; read and not managing
 * it, it went, whatever main answered. A record that can't be read says
 * what main answered. Said only of the manifest's allow: an allow of the
 * user's own (a switch above) stays on, so it never says the site now asks
 * each time unless its row's button said so (`asksEachTime`). A row's
 * button stays to try again: a failed read leaves the rows as drawn
 * (`refreshSwarmPermissionControls`). Its own error, by the capability
 * (#1599).
 */
function sayManifestOutcome(capability, asksEachTime, done, read, why = null) {
  const errorKey = `manifest ${capability}`;
  const action = asksEachTime ? `switch ${capability} to asking each time` : `remove the manifest's allow for ${capability}`;
  if (read.manifestRead) {
    const still = read.manifest?.acknowledged?.[capability]?.decision === 'managed';
    setSwarmControlError(errorKey, still ? couldntSay(action, why, `Couldn't ${action}: the manifest still allows it. Try again.`) : '');
  } else {
    setSwarmControlError(
      errorKey,
      done
        ? `The manifest no longer allows ${capability}, but its decisions couldn't be read again.`
        : couldntSay(action, why, `Couldn't ${action}: the manifest may still allow it. Try again.`)
    );
  }
}

// Each Swarm switch: what it's called on the screen's error line, and
// whether a reading of the site has it on, as main reads each: a rule from
// `autoApprove`, messaging from its grant, storage from its grant's time. A
// feed or signing rule that covers no active signer shows off: it answers
// nothing.
const SWARM_SWITCHES = {
  publish: { name: 'Publish auto-approve', on: (permission) => permission?.autoApprove?.publish === true },
  feeds: { name: 'Feed auto-approve', on: (permission) => swarmRuleAnswers(permission, 'feeds') },
  signing: { name: 'Signing auto-approve', on: (permission) => swarmRuleAnswers(permission, 'signing') },
  messaging: { name: 'Messaging access', on: (permission) => Boolean(permission?.messaging) },
  storage: { name: 'Storage access', on: (permission) => Boolean(permission?.storage?.grantedAt) },
};

// Main's words for a turn-off the core applied but couldn't save
// (swarm-permissions.js `RULE_NOT_SAVED`, which setAutoApprove,
// revokeMessaging and revokeStorage reject with): off until a restart
// brings it back. Looked for only in these five switches' own rejections,
// inside Electron's IPC wrapper around main's message (#1599).
const RULE_NOT_SAVED = "turned off, but the change couldn't be saved: it would come back at the next start";
const turnedOffUnsaved = (err) => String(err?.message ?? err ?? '').includes(RULE_NOT_SAVED);

// Main's words for a change the core refused (core/grants.js
// `SWARM_STARTING`, `STORE_UNREAD`, `CHANGE_WAITS`; cored 0.48.0): Swarm
// still starting, a store it can't read, or a change Swarm couldn't apply
// yet, from the grants' replies and the Swarm ops' own alike. Told apart on
// the error lines, inside Electron's IPC wrapper too.
const SWARM_STARTING_WORDS = 'Swarm is still starting';
const STORE_UNREAD_WORDS = "Freedom can't read the permission files right now";
const CHANGE_WAITS_WORDS = "Swarm couldn't apply this change yet";
function refusedWhy(err) {
  const message = String(err?.message ?? err ?? '');
  if (message.includes(SWARM_STARTING_WORDS)) return 'starting';
  if (message.includes(STORE_UNREAD_WORDS)) return 'unread';
  if (message.includes(CHANGE_WAITS_WORDS)) return 'waits';
  return null;
}

/** "Couldn't `action`", with why where main said (`refusedWhy`), else `fallback`. */
function couldntSay(action, why, fallback) {
  if (why === 'starting') return `Couldn't ${action}: Swarm is still starting. Try again in a moment.`;
  if (why === 'unread') return `Couldn't ${action}: Freedom can't read the permission files right now. Try again in a moment.`;
  if (why === 'waits') return `Couldn't ${action}: Swarm couldn't apply the change yet. Check the site's permissions and try again.`;
  return fallback;
}

// A switch's own outcome note (its title), by what came of turning it off.
const SWITCH_STILL_ON = "Couldn't turn this off: it is still on. Try again.";
const SWITCH_MAY_BE_ON = "Couldn't turn this off: it may still be on. Try again.";
const SWITCH_NOT_SAVED = 'Turned off, but not saved: it may come back after a restart.';

/**
 * A Swarm switch turned off (a rule, messaging, storage): main's
 * `turnOff(origin)` (true once the core has it off), sent whatever the
 * screen shows by then, then main's confirmed reading of the site, which
 * every change on the screen ends with (#1629). Until it lands the switch
 * shows off when main turned it off (saved or not) and else goes back on,
 * so it never shows off what may still answer. Main's answer is `off`,
 * `refused` (false), `unsaved` (applied, not saved: `RULE_NOT_SAVED`) or
 * `failed`; the read that lands says what came of it (`saySwitchOutcome`).
 * An opening the user has left shows nothing of it.
 */
async function turnSwarmSwitchOff(view, toggle, turnOff, type, sync) {
  if (!swarmViewIs(view)) return;
  let why = null;
  const change = beginSwarmChange(view, `switch ${type}`, (answer, read) => saySwitchOutcome(view, toggle, type, answer, read, sync, why));
  let answer = 'refused';
  try {
    if ((await turnOff(view.key)) === true) answer = 'off';
  } catch (err) {
    console.error(`[WalletUI] Turning off Swarm ${type} failed:`, err);
    answer = turnedOffUnsaved(err) ? 'unsaved' : 'failed';
    why = refusedWhy(err);
  }
  answerSwarmChange(change, answer);
  if (!swarmViewIs(view)) return;
  if (toggle) toggle.checked = answer !== 'off' && answer !== 'unsaved';
  sync();
  await refreshSwarmPermissionControls(view);
}

/**
 * What came of turning switch `type` off, from main's `answer` and `read`,
 * the newest read begun after it: the switch shows main's confirmed value
 * (#1629), or, unread, what main answered; beside it, its own note. On in a
 * confirmed reading, it couldn't be turned off; off, nothing to say, unless
 * main turned it off without saving it, which comes back at a restart:
 * that the screen's error line says too, for an off switch can't be tried
 * again. Kept till the switch's own next outcome (#1599).
 */
function saySwitchOutcome(view, toggle, type, answer, read, sync, why = null) {
  if (!toggle) return;
  const turnedOff = answer === 'off' || answer === 'unsaved';
  const on = read.permissionRead ? SWARM_SWITCHES[type].on(read.permission) : !turnedOff;
  if (!read.permissionRead) toggle.checked = on;
  // The identity note's feed sentence follows the feed switch: unread, it
  // says the rule off once main turned it off (saved or not), and nothing
  // of it otherwise, never an earlier reading's "on" beside an off switch
  // (#1599).
  if (type === 'feeds' && !read.permissionRead) {
    view.feedsRead = turnedOff ? false : undefined;
    setIdentityNote(identityNoteText(view));
  }
  let note = null;
  if (on) note = read.permissionRead ? SWITCH_STILL_ON : SWITCH_MAY_BE_ON;
  else if (answer === 'unsaved') note = SWITCH_NOT_SAVED;
  setSwarmSwitchNote(toggle, note);
  // On the error line too: a turn-off not saved, and one a confirmed read
  // shows still on. While the read failed, the screen's unreadable message
  // says it, and the switch's note alone stands (#1599).
  let error = '';
  if (note === SWITCH_NOT_SAVED) error = `${SWARM_SWITCHES[type].name} was turned off, but not saved: it may come back after a restart.`;
  else if (note === SWITCH_STILL_ON) error = stillOnError(SWARM_SWITCHES[type].name, why);
  setSwarmControlError(`switch ${type}`, error);
  sync();
}

/**
 * The error line for a switch a confirmed read shows still on, saying why
 * where main said (`refusedWhy`): Swarm still starting, the permission
 * files unreadable, or a change Swarm couldn't apply yet; else that it is
 * still on.
 */
function stillOnError(name, why) {
  return couldntSay(`turn off ${name}`, why, `Couldn't turn off ${name}: it is still on. Try again.`);
}

/**
 * The site's controls from main's confirmed reading of its permission
 * (swarm:get-permission, read under the site's lock after every change
 * queued before it): the five switches from that one reading, and, read
 * with it, the site's identities (swarm:get-origin-identities, never making
 * one), so the selector and an identity change's note follow the same
 * moment as the switches (another tab's feed prompt may have switched the
 * signer meanwhile), and its manifest record, whose rows say which allows
 * are the user's own by the same switches; then its ACT rules (from the
 * same reading, #1599) and banner. All are applied only while this read is
 * the newest of the screen's opening, through its last wait, and, while
 * the opening loads, its claim on the sidebar stands (`swarmViewLive`).
 * Each change whose write had answered when this read began is then said
 * from it (`sayAnsweredSwarmChanges`, #1599), whichever change the read
 * was for. An identities read that fails (the vault locked meanwhile)
 * claims no identity active and offers the way to read them again
 * (`identitiesUnreadable`). Resolves `{ permission }` once shown (null
 * permission: the core holds no connection, every switch off), or null
 * when nothing was shown: `view` isn't the screen's opening (then it
 * doesn't even take a generation), a later change or read of the same
 * opening began after this one, or the permission read failed, which keeps
 * what the screen shows and says so (the manifest rows still show a good
 * record of the site's own). A manifest record that can't be read leaves
 * its rows as drawn, each button there to try again (#1599).
 */
async function refreshSwarmPermissionControls(view) {
  if (!swarmViewLive(view)) return null;
  const generation = ++view.generation;
  const settled = [...view.changes].filter(([, change]) => change.answered);
  const newest = () => swarmViewLive(view) && generation === view.generation;
  const [permissionRead, identitiesRead, manifestRead] = await Promise.allSettled([
    window.swarmPermissions.getPermission(view.key),
    Promise.resolve(window.swarmFeedStore?.getOriginIdentities?.(view.key)),
    Promise.resolve(window.swarmManifest?.get?.(view.key)),
  ]);
  if (permissionRead.status === 'rejected') {
    console.error('[PermissionManage] Reading the Swarm permission failed:', permissionRead.reason);
    if (!newest()) return null;
    setSwarmPermsError(SWARM_UNREADABLE);
    // The site's manifest rows, as read, with nothing claimed of its own
    // allows.
    if (manifestRead.status === 'fulfilled') renderManifestGrant(view, manifestRead.value, null);
    // Shown, the permission unread: a change's outcome says what each read
    // could tell (#1599).
    const read = {
      permissionRead: false,
      manifestRead: manifestRead.status === 'fulfilled',
      manifest: manifestRead.status === 'fulfilled' ? manifestRead.value : undefined,
    };
    sayAnsweredSwarmChanges(view, settled, read);
    noteNewestSwarmRead(view, false);
    return read;
  }
  let identitiesFailed = null;
  if (identitiesRead.status === 'rejected') {
    console.error('[PermissionManage] Reading the Swarm identities failed:', identitiesRead.reason);
    identitiesFailed = await identitiesReadFailure();
  }
  if (!newest()) return null;
  const permission = permissionRead.value;
  setSwarmPermsError('');
  renderSwarmSwitches(permission);
  // An identity change's note says what the latest reading shows, as the
  // feed switch does: a rule on for another signer is off.
  view.feedsRead = SWARM_SWITCHES.feeds.on(permission);
  if (identitiesFailed) {
    identitiesUnreadable(view, identitiesFailed);
    renderSwarmIdentitySection(view);
  } else if (identitiesRead.value !== undefined) {
    view.identityState = identitiesRead.value;
    view.identityUnread = null;
    renderSwarmIdentitySection(view);
  } else if (view.identityNote) {
    setIdentityNote(identityNoteText(view));
  }
  if (manifestRead.status === 'rejected') {
    // The screen still shows the rest, saying it couldn't read the site. The
    // rows this opening drew stay, each button a way to try again; one that
    // never read the record shows none (#1599).
    console.error('[PermissionManage] Reading the Swarm manifest record failed:', manifestRead.reason);
    setSwarmPermsError(SWARM_UNREADABLE);
    // Drawn again from the record this opening read, with nothing claimed
    // that main's answer or this permission reading contradicts (#1599).
    if (view.manifestRecord) {
      renderManifestGrant(
        view,
        view.manifestRecord,
        { permission, identities: identitiesRead.status === 'fulfilled' ? identitiesRead.value : undefined },
        view.manifestUnknown ?? new Set()
      );
    }
  } else {
    renderManifestGrant(view, manifestRead.value, {
      permission,
      identities: identitiesRead.status === 'fulfilled' ? identitiesRead.value : undefined,
    });
  }
  renderActGrants(view, permission);
  const read = {
    permissionRead: true,
    permission: permission || null,
    // The manifest record as read with it, for a change's outcome (#1599).
    manifestRead: manifestRead.status === 'fulfilled',
    manifest: manifestRead.status === 'fulfilled' ? manifestRead.value : undefined,
  };
  sayAnsweredSwarmChanges(view, settled, read);
  updateSwarmConnectionBanner(view.key);
  noteNewestSwarmRead(view, true);
  return read;
}

// The screen's reading of the site failed, or read again (#1629): one
// error among the controls' own (#1599).
function setSwarmPermsError(message) {
  setSwarmControlError('read', message);
}

// Whether Manage could read the site, for its banner, as the latest
// opening's newest read found: a read of an opening a newer one replaced
// says nothing (#1599).
function noteNewestSwarmRead(view, read) {
  if (swarmViewShowing(view)) noteSwarmManageRead(view.key, read);
}

/**
 * The five switches from one reading of the site's permission, as main
 * reads each: a rule from `autoApprove`, messaging from its grant, storage
 * from its grant's time. Separate reads could straddle another change that
 * hides the grant while the core writes it.
 */
function renderSwarmSwitches(permission) {
  swarmPermsSwitches?.classList.remove('hidden');
  renderRuleReason('feeds', swarmPermsFeedsToggle, swarmRuleStatus(permission, 'feeds'));
  renderRuleReason('signing', swarmPermsSigningToggle, swarmRuleStatus(permission, 'signing'));
  // A switch this confirmed reading shows off, as the user asked: a note
  // that it couldn't be turned off no longer holds (another tab turned it
  // off, say), and goes with its error. Not saved stays: that off can come
  // back after a restart (#1599).
  for (const [type, toggle] of [
    ['publish', swarmPermsPublishToggle],
    ['feeds', swarmPermsFeedsToggle],
    ['signing', swarmPermsSigningToggle],
    ['messaging', swarmPermsMessagingToggle],
    ['storage', swarmPermsStorageToggle],
  ]) {
    const note = toggle ? swarmSwitchNotes.get(toggle) : null;
    if ((note === SWITCH_STILL_ON || note === SWITCH_MAY_BE_ON) && !SWARM_SWITCHES[type].on(permission)) {
      setSwarmSwitchNote(toggle, null);
      setSwarmControlError(`switch ${type}`, '');
    }
  }
  if (swarmPermsPublishToggle) swarmPermsPublishToggle.checked = SWARM_SWITCHES.publish.on(permission);
  if (swarmPermsFeedsToggle) swarmPermsFeedsToggle.checked = SWARM_SWITCHES.feeds.on(permission);
  if (swarmPermsSigningToggle) swarmPermsSigningToggle.checked = SWARM_SWITCHES.signing.on(permission);
  syncSwarmRuleToggles();
  if (swarmPermsMessagingToggle) swarmPermsMessagingToggle.checked = SWARM_SWITCHES.messaging.on(permission);
  syncSwarmMessagingToggle();
  if (swarmPermsStorageToggle) swarmPermsStorageToggle.checked = SWARM_SWITCHES.storage.on(permission);
  syncSwarmStorageToggle();
}

// Off can't be turned on here: only from a storage prompt. Each switch's
// title is its own outcome note while one stands (`swarmSwitchNotes`,
// #1599), else, off, how it is turned on.
function syncSwarmStorageToggle() {
  if (!swarmPermsStorageToggle) return;
  swarmPermsStorageToggle.disabled = !swarmPermsStorageToggle.checked;
  swarmPermsStorageToggle.title =
    swarmSwitchNotes.get(swarmPermsStorageToggle) ??
    (swarmPermsStorageToggle.checked ? '' : 'This site asks for storage access when it first adds storage or signs you in');
}

// Off can't be turned on here: only from a messaging prompt.
function syncSwarmMessagingToggle() {
  if (!swarmPermsMessagingToggle) return;
  swarmPermsMessagingToggle.disabled = !swarmPermsMessagingToggle.checked;
  swarmPermsMessagingToggle.title =
    swarmSwitchNotes.get(swarmPermsMessagingToggle) ??
    (swarmPermsMessagingToggle.checked ? '' : 'This site asks for messaging access when it first sends or receives a message');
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
    toggle.title =
      swarmSwitchNotes.get(toggle) ?? (toggle.checked ? '' : `Turn this on with “Always allow” on a ${request} request from this site`);
  }
}

// The user leaves the screen (Back, Disconnect, the sidebar closed): an
// opening still on its way is dropped too, so neither its unlock prompt
// nor the screen opens the sidebar again.
export function closeSwarmPerms() {
  swarmOpenings += 1;
  closeSwarmScreen();
}

function closeSwarmScreen() {
  swarmPermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  swarmView = null;
  clearSwarmSiteRows();
}

// Nothing of a site left on the screen: its switches hidden till a reading
// sets them, its rows and selector gone, so no control of one site shows
// on another's screen.
function clearSwarmSiteRows() {
  resetSwarmErrors();
  swarmPermsSwitches?.classList.add('hidden');
  if (swarmPermsActList) swarmPermsActList.innerHTML = '';
  swarmPermsManifestSection?.classList.add('hidden');
  if (swarmPermsManifestList) swarmPermsManifestList.innerHTML = '';
  if (swarmPermsIdentitySelector) swarmPermsIdentitySelector.innerHTML = '';
  setIdentityNote('');
  setIdentityUnread(null);
}

async function handleSwarmDisconnect() {
  const view = swarmView;
  if (!view) return;
  const turn = currentSidebarTurn();
  const disconnected = await disconnectSwarmApp(view.key);
  // A screen that took over closed this one (its hider), and keeps the
  // sidebar (#1629's view check). A child screen up over it (creating a
  // publisher identity) took a turn of its own and hid this one without
  // closing it: it keeps the sidebar too, so the home never shows under its
  // form. A card's read that took the turn and failed left it up, and the
  // answer is still its own (#1599).
  if (!swarmViewIs(view) || !disconnectAnswerIsOurs(turn, () => swarmViewIs(view), swarmPermsScreen)) return;
  // What main said came of it beyond yes or no (cored 0.48.0): why it is
  // still connected, that it couldn't tell, or that it was disconnected
  // with the rest unfinished or not saved.
  const note = swarmDisconnectNote(view.key);
  if (!disconnected) {
    // Not confirmed: the site may still be connected; its screen stays, and
    // says so (#1599).
    setSwarmControlError('disconnect', note ?? "Couldn't disconnect this site: it may still be connected. Try again.");
    return;
  }
  if (note) {
    // Disconnected, not all of it done: the screen stays to say so, its
    // controls read again.
    setSwarmControlError('disconnect', note);
    await refreshSwarmPermissionControls(view);
    return;
  }
  closeSwarmPerms();
}

/**
 * Unlock the vault for `permissionKey` if it is locked: no unlock prompt
 * for an opening a later one has replaced (`current`), nor once another
 * screen took the sidebar. Resolves the sidebar turn to compare against
 * afterwards: `turn` when no prompt was needed, the unlock prompt's own
 * when one was shown; null when it wasn't unlocked (#1599).
 */
async function ensurePublisherIdentityUnlocked(permissionKey, current, turn) {
  try {
    const status = await window.identity.getStatus();
    if (status.isUnlocked) return turn;
    if (!current() || turn !== currentSidebarTurn()) return null;
    const unlocking = showVaultUnlock(permissionKey);
    const promptTurn = currentSidebarTurn();
    await unlocking;
    return promptTurn;
  } catch {
    return null;
  }
}

/**
 * The site's identities as main has them now, and `note`, an identity
 * change's (`{ said, changed }`) or none. Asking main for an identity
 * because the site had none may switch its signer, and main takes the feed
 * rule off first, whatever comes of the ask: the switches are read again
 * after any ask, made or refused. A read that fails asks for nothing
 * (`identitiesUnreadable`). `isCurrent`: whether this lookup is still its
 * caller's to show, checked after each wait and before any identity is
 * made: the opener's claim on the sidebar while the screen loads, an
 * identity change's being the latest (#1599); by default, the screen's
 * opening.
 */
async function refreshSwarmIdentitySection(view, note = null, isCurrent = () => swarmViewLive(view)) {
  if (!isCurrent()) return;
  let listed;
  try {
    listed = await window.swarmFeedStore.getOriginIdentities(view.key);
  } catch (err) {
    console.error('[PermissionManage] Failed to load Swarm identities:', err);
    const failure = await identitiesReadFailure();
    if (!isCurrent()) return;
    identitiesUnreadable(view, failure);
    view.identityNote = note;
    renderSwarmIdentitySection(view);
    return;
  }
  if (!isCurrent()) return;
  let state = null;
  let asked = false;
  if (listed?.activeIdentityId) {
    state = listed;
  } else if (swarmViewShowing(view)) {
    // Made only for the opening the user is on, and only if the site
    // still has none when main reads it again under the lock
    // (`ifNoIdentity`), so a signer chosen meanwhile stays.
    asked = true;
    try {
      state = await window.swarmFeedStore.createAppScopedIdentity(view.key, { ifNoIdentity: true });
    } catch (err) {
      console.error('[PermissionManage] Failed to make a Swarm identity:', err);
    }
  }
  if (!isCurrent()) return;
  view.identityState = state;
  view.identityUnread = null;
  if (asked) {
    await refreshSwarmPermissionControls(view);
    if (!isCurrent()) return;
  }
  view.identityNote = note;
  renderSwarmIdentitySection(view);
}

function renderSwarmIdentitySection(view) {
  renderPublisherIdentitySelector(swarmPermsIdentitySelector, view.identityState, {
    onSelect: (identity) => activateSwarmIdentity(view, identity),
    onCreateAppScoped: () => createSwarmAppScopedIdentity(view),
  });
  setIdentityNote(identityNoteText(view));
  setIdentityUnread(view.identityUnread);
}

// Why the site's identities couldn't be read, and the way to read them
// again: the identity section's Retry opens the screen anew, which unlocks
// the vault first if it's locked (`ensurePublisherIdentityUnlocked`).
const IDENTITIES_UNREAD = {
  locked: {
    text: "The vault is locked, so this site's publisher identity can't be read. No identity is shown as active.",
    action: 'Unlock',
  },
  failed: {
    text: "Couldn't read this site's publisher identity. No identity is shown as active.",
    action: 'Retry',
  },
};

// A failed identities read: whether the vault is locked now, as main says.
async function identitiesReadFailure() {
  try {
    return (await window.identity.getStatus())?.isUnlocked === false ? 'locked' : 'failed';
  } catch {
    return 'failed';
  }
}

/**
 * The site's identities couldn't be read (`failure`: 'locked' or
 * 'failed'): another tab may have switched the signer since the last
 * reading, so no identity is shown as active, nor said so in the note. The
 * list last read stays to pick from, and a pick goes to main
 * (`activateSwarmIdentity`). The section offers the way to read them again.
 */
function identitiesUnreadable(view, failure) {
  view.identityUnread = failure;
  if (view.identityState) view.identityState = { ...view.identityState, activeIdentityId: null };
}

function setIdentityUnread(failure) {
  const unread = IDENTITIES_UNREAD[failure] || null;
  swarmPermsIdentityUnread?.classList.toggle('hidden', !unread);
  if (swarmPermsIdentityUnreadText) swarmPermsIdentityUnreadText.textContent = unread?.text ?? '';
  if (swarmPermsIdentityRetry) swarmPermsIdentityRetry.textContent = unread?.action ?? 'Retry';
}

function setIdentityNote(note) {
  if (!swarmPermsIdentityNote) return;
  swarmPermsIdentityNote.textContent = note;
  swarmPermsIdentityNote.classList.toggle('hidden', !note);
}

/**
 * An identity change's note (`view.identityNote`): what came of it (`said`:
 * an identity made, a refusal, a failure), then what the screen reads of
 * the site, from its latest reads only (never the change's answer): the
 * active identity (none while the identities are unread), "now" after a
 * change that went through (`changed`), and the feed rule once a reading
 * of it landed (`view.feedsRead`), said again at each later reading.
 */
function identityNoteText(view) {
  const note = view.identityNote;
  if (!note) return '';
  const parts = note.said ? [note.said] : [];
  const active = getActivePublisherIdentity(view.identityState);
  if (active) parts.push(`${identityLabel(active)} is ${note.changed ? 'now ' : ''}active.`);
  if (view.feedsRead !== undefined) parts.push(`Feed auto-approve is ${view.feedsRead ? 'on' : 'off'}.`);
  return parts.join(' ');
}

/**
 * After an identity change the user made, whatever its outcome: the whole
 * screen as main now reads it, every switch and the identities, with the
 * change's note built from those reads (`identityNoteText`), or none
 * (`quiet`). Main took the site's feed auto-approve off, saved and
 * confirmed, before the signer could change (feed-store.js
 * `switchingSigner`); a refused or failed change says why. Rendering only,
 * so nothing for an opening the user has left: main made the change and
 * its feed write whatever the screen showed. `action`: the change's number
 * (`view.identityActions`), taken at its click; one an identity change
 * begun after it replaced says nothing of its own, from that click through
 * its final lookup (#1599).
 */
async function showIdentityOutcome(view, action, { said = '', changed = false, feedsOff = false, quiet = false } = {}) {
  if (!swarmViewIs(view)) return;
  const latest = () => swarmViewIs(view) && view.identityActions === action;
  // Main confirmed the rule off: so the switch shows, if no reading lands.
  // That was the feed rule's outcome, so the feed switch's own note goes
  // with it (#1599).
  if (feedsOff && swarmPermsFeedsToggle) {
    swarmPermsFeedsToggle.checked = false;
    setSwarmSwitchNote(swarmPermsFeedsToggle, null);
    setSwarmControlError('switch feeds', '');
    syncSwarmRuleToggles();
  }
  // Nothing read yet since the latest change: no claim on the feed rule
  // till then.
  if (latest()) {
    view.feedsRead = undefined;
    view.identityNote = null;
  }
  await refreshSwarmPermissionControls(view);
  if (!latest()) return;
  await refreshSwarmIdentitySection(view, quiet ? null : { said, changed }, latest);
}

async function activateSwarmIdentity(view, identity) {
  // A pick in a selector of an opening the screen no longer shows is no
  // pick.
  if (!identity || !swarmViewIs(view)) return;
  // The active identity as last read: picking it changes nothing. While
  // the identities are unread, none is known active, so any pick is sent:
  // main reads the site's signer itself, and switches (its feed rule off
  // first) only to another identity, or refuses while it can't read it.
  if (!view.identityUnread && identity.id === view.identityState?.activeIdentityId) return;
  // Numbered from the click: a pick made after it is the one the note
  // says, whichever answers last (#1599).
  const action = ++view.identityActions;
  // The user's pick goes to main whatever the screen shows by then.
  let outcome;
  try {
    const state =
      identity.id === BEE_WALLET_IDENTITY_ID
        ? await window.swarmFeedStore.ensureAntWalletIdentity(view.key, { activate: true })
        : await window.swarmFeedStore.activateFeedIdentity(view.key, identity.id);
    // Main says `feedAutoApprove: 'off'` for a switch it made; the signer
    // the site had already comes back without it, its rule as it was.
    const switched = state?.feedAutoApprove === 'off';
    outcome = { changed: switched, feedsOff: switched };
  } catch (err) {
    outcome = { said: identityChangeFailedNote(err) };
  }
  await showIdentityOutcome(view, action, outcome);
}

async function createSwarmAppScopedIdentity(view) {
  // The create prompt opens only for the opening the user is on. Its save
  // goes to main; whatever comes of it, the screen shows main's reading.
  if (!swarmViewShowing(view)) return;
  swarmPermsScreen?.classList.add('hidden');
  const creating = showPublisherIdentityCreate(view.key);
  // The creation screen's turn: one after it is another screen's, which
  // keeps the sidebar whether the creation ends saved or dismissed (#1599).
  const turn = currentSidebarTurn();
  let state;
  try {
    state = await creating;
  } catch (err) {
    console.error('[PermissionManage] Publisher identity creation dismissed:', err);
    if (swarmViewIs(view)) closeSwarmPerms();
    return;
  }
  if (!swarmViewIs(view)) return;
  // Back only on the creation screen's own turn: one that went to something
  // that took no screen (an account change) gives the home back (#1599).
  if (turn !== currentSidebarTurn() || !takeSidebar()) {
    closeSwarmPerms();
    showHomeIfUnowned();
    return;
  }
  swarmPermsScreen?.classList.remove('hidden');
  if (!state) {
    // Nothing answered (Back during Save): main's reading, with no note. It
    // changed nothing, so it takes no number, and an identity change begun
    // after it is the one the note says (#1599).
    await showIdentityOutcome(view, view.identityActions, { quiet: true });
    return;
  }
  // The dialog's Save, numbered as it returns: the first the screen hears of
  // it, and no pick can be made while the dialog is up (#1599).
  const action = ++view.identityActions;
  const made = identityLabel(getActivePublisherIdentity(state));
  await showIdentityOutcome(view, action, { said: `${made} was created.`, changed: true, feedsOff: state.feedAutoApprove === 'off' });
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
    // Nothing drawn on an earlier visit is shown on this one, the same
    // site's included: the list is what this visit's read finds (#1599).
    if (x402PermsList) x402PermsList.innerHTML = '';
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
// A read that can't be made shows only that: "Couldn't read", with Try
// again. No rows or "no caps" drawn by an earlier read stay, and no field
// keeps a value the user typed (#1599). Only the latest read draws: an
// earlier one (an edit's refresh, a retry) answering after it draws nothing.
async function renderX402Permissions(isCurrent = null) {
  const origin = x402PermsKey;
  if (!x402PermsList || !origin) return;
  const visit = isCurrent || (() => x402PermsKey === origin);
  if (!visit()) return;
  const read = ++x402ListReads;
  const current = () => read === x402ListReads && visit();

  let answer = null;
  try {
    answer = await window.electronAPI.x402ReadPermissions?.(origin);
  } catch (err) {
    console.error('[PermissionManage] Reading the caps failed:', err);
  }
  if (!current()) return;
  if (answer?.read !== true) {
    renderX402Unknown();
    return;
  }
  const perms = answer.permissions || [];
  if (perms.length === 0) {
    x402PermsList.innerHTML = '<div class="perms-empty">No active auto-pay caps for this site</div>';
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
}

// One more for each list read; only the latest draws (#1599).
let x402ListReads = 0;

// The list for a site whose caps can't be read: said so, with Try again.
// The retry reads for the Manage visit it is drawn on, not the opener's
// turn: a card's read taking the turn and failing without a screen leaves
// it working (#1599).
function renderX402Unknown() {
  const visit = x402VisitOf(x402PermsKey);
  x402PermsList.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'perms-empty';
  note.textContent = "Couldn't read this site's auto-pay allowances.";
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'perms-tx-remove';
  retry.textContent = 'Try again';
  retry.addEventListener('click', () => {
    if (visit()) void renderX402Permissions(visit);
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
  block.appendChild(buildCapField(perm, decimals, symbol, asset));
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

// `asset`: the token the field's amounts are in, as the list read it. A new
// cap names it (chain, address, decimals, symbol), and main lowers the cap
// only while that is still the wallet's token: one computed with decimals
// that changed since is refused, and the list read again (freedom-core
// #784; Codex on freedom-browser #1663, B5).
function buildCapField(perm, decimals, symbol, asset = {}) {
  const capField = document.createElement('div');
  capField.className = 'x402-perm-field';
  const capLabel = document.createElement('label');
  capLabel.textContent = 'Spend cap';
  const capWrap = document.createElement('div');
  capWrap.className = 'x402-perm-input-wrap';
  const capInput = document.createElement('input');
  // Text, not number: the value read here is exactly the text on screen.
  capInput.type = 'text';
  capInput.inputMode = 'decimal';
  capInput.autocomplete = 'off';
  capInput.spellcheck = false;
  capInput.className = 'x402-perm-input';
  // Exact, so a 0.02 cap shows as 0.02 (#1589). A text field has no
  // `max`: a larger amount is refused on change, below.
  capInput.value = formatTokenAmountExact(perm.capAmount, decimals);
  capInput.addEventListener('change', async () => {
    // An invalid entry is never replaced or saved: the stored cap stays
    // as it was and the field says why.
    const result = validateSpendCap(capInput.value, decimals, { symbol });
    if (result.error) {
      setX402PermsError(`${result.error} The cap was not changed.`);
      return;
    }
    // The cap can only be lowered here; another amount puts the stored cap
    // back in the field, exactly.
    if (BigInt(result.capAmount) >= BigInt(perm.capAmount)) {
      capInput.value = formatTokenAmountExact(perm.capAmount, decimals);
      setX402PermsError(NARROW_ONLY);
      return;
    }
    await saveX402Patch(perm, {
      capAmount: result.capAmount,
      token: { chainId: asset.chainId ?? perm.chainId, address: asset.address ?? perm.asset, decimals, symbol },
    });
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
  // What this visit drew goes with it (#1599).
  if (x402PermsList) x402PermsList.innerHTML = '';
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
  if (!disconnectAnswerIsOurs(turn, current, x402PermsScreen)) return;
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

/**
 * Permission Management Subscreens
 *
 * Per-site permission management for wallet and Swarm connections.
 * Accessible by clicking the connection banner info area.
 */

import { walletState, hideAllSubscreens, registerScreenHider } from './wallet-state.js';
import { isSignatureInFlight } from './signature-flight.js';
import { open as openSidebarPanel } from '../sidebar.js';
import { updateConnectionBanner, disconnectDapp } from './dapp-connect.js';
import { updateSwarmConnectionBanner, disconnectSwarmApp } from './swarm-connect.js';
import { showVaultUnlock } from './vault-unlock.js';
import { showPublisherIdentityCreate } from './publisher-identity-create.js';
import {
  BEE_WALLET_IDENTITY_ID,
  getActivePublisherIdentity,
  identityChangeFailedNote,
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
// generation, identityState, identityNote, identityUnread, feedsRead }`, a
// new one each time it opens, null while closed. Every async step in this
// section captures the opening it began for and, after each await, renders
// only while that opening is still the screen's (`swarmViewIs`). The guard
// skips showing, never a write once made: a change the user asked for (a
// switch, "Ask each time", an ACT rule removed, an identity picked) goes
// to main whatever the screen shows by then, and so does the feed rule
// main turns off before any signer switch (feed-store.js). A click is a
// change asked for only while its control's opening is the screen's: each
// row and pick is bound to its opening, and one of an opening the screen
// no longer shows sends nothing; closing and each opening clear the site's
// rows besides. Only what the user would no longer see begin is skipped
// for an opening that is no longer the latest (`swarmViewShowing`): an
// unlock prompt, the create prompt, an identity made because the site had
// none. Within an opening, each change and each read of the site takes the
// next `generation`: only the newest read renders, and every change ends
// with a read, so the last one repaints every switch.
let swarmView = null;
// Each call to show the screen, and each time the user leaves it (Back,
// Disconnect, the sidebar closed): only the latest opening goes on.
let swarmOpenings = 0;
const swarmViewIs = (view) => view !== null && view === swarmView;
const swarmViewShowing = (view) => swarmViewIs(view) && view.opening === swarmOpenings;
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

  dappPermsBack?.addEventListener('click', closeDappPerms);
  dappPermsDisconnect?.addEventListener('click', handleDappDisconnect);
  registerScreenHider(() => closeDappPerms());
  // Signing auto-approve is turned on only from a signing prompt main shows
  // (freedom-core design 0011, PRQ-5a): here it can only be turned off.
  dappPermsSigningToggle?.addEventListener('change', async () => {
    if (!dappPermsKey) return;
    if (dappPermsSigningToggle.checked) {
      dappPermsSigningToggle.checked = false;
      dappPermsSigningToggle.disabled = true;
      return;
    }
    try {
      await window.dappPermissions.setSigningAutoApprove(dappPermsKey, false);
    } catch (err) {
      console.error('[WalletUI] Turning signing auto-approve off failed:', err);
    }
    dappPermsSigningToggle.disabled = true;
    updateConnectionBanner(dappPermsKey);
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
        `${type} auto-approve`,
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

  const permission = await window.dappPermissions.getPermission(permissionKey);
  if (!permission) return;

  if (signatureInFlightBlocks('dapp permissions')) return;
  hideAllSubscreens();
  dappPermsKey = permissionKey;
  if (dappPermsSite) dappPermsSite.textContent = permissionKey;

  if (dappPermsSigningToggle) {
    dappPermsSigningToggle.checked = signingRuleOf(permission);
    // Off can't be turned on here: only from a signing prompt.
    dappPermsSigningToggle.disabled = !dappPermsSigningToggle.checked;
    dappPermsSigningToggle.title = dappPermsSigningToggle.checked
      ? ''
      : 'Turn this on with “Always allow” on a signing request from this site';
  }

  renderTxRules(txRulesOf(permission));

  walletState.identityView?.classList.add('hidden');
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

function renderTxRules(rules) {
  if (!dappPermsTxList) return;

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
    removeBtn.addEventListener('click', async () => {
      await window.dappPermissions.removeTransactionAutoApprove(
        dappPermsKey, rule.to, rule.selector, rule.chainId
      );
      const updated = await window.dappPermissions.getPermission(dappPermsKey);
      renderTxRules(txRulesOf(updated));
      updateConnectionBanner(dappPermsKey);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    dappPermsTxList.appendChild(row);
  }
}

export function closeDappPerms() {
  dappPermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  dappPermsKey = null;
}

async function handleDappDisconnect() {
  if (!dappPermsKey) return;
  await disconnectDapp(dappPermsKey);
  closeDappPerms();
}

export async function showSwarmPermissions(permissionKey, options = {}) {
  if (signatureInFlightBlocks('swarm permissions')) return;
  const opening = ++swarmOpenings;

  // A site the core holds no connection for has nothing to manage. One the
  // core can't be asked about still opens: the screen says so.
  let permission;
  try {
    permission = await window.swarmPermissions.getPermission(permissionKey);
  } catch (err) {
    console.error('[PermissionManage] Reading the Swarm permission failed:', err);
  }
  if (opening !== swarmOpenings || permission === null) return;

  const latest = () => opening === swarmOpenings;
  const unlocked = await ensurePublisherIdentityUnlocked(permissionKey, latest);
  if (!latest() || !unlocked) return;

  if (signatureInFlightBlocks('swarm permissions')) return;
  hideAllSubscreens();
  // An identity change's note, when its screen opens again to read the
  // identities it couldn't (the identity section's Retry), is said anew
  // from this opening's readings.
  const identityNote = options.identityNote ?? null;
  const view = {
    key: permissionKey,
    opening,
    generation: 0,
    identityState: null,
    identityNote,
    identityUnread: null,
    feedsRead: undefined,
  };
  swarmView = view;
  const showing = () => swarmViewShowing(view);
  if (swarmPermsSite) swarmPermsSite.textContent = permissionKey;
  // The switches show once a reading of this site has set them, read again
  // now the screen opens (the unlock may have taken a while).
  clearSwarmSiteRows();

  await refreshSwarmPermissionControls(view);
  if (!showing()) return;
  await refreshSwarmIdentitySection(view, identityNote);
  if (!showing()) return;

  walletState.identityView?.classList.add('hidden');
  swarmPermsScreen?.classList.remove('hidden');
  openSidebarPanel();

  if (options.focusIdentity) {
    document.getElementById('swarm-perms-identity-section')?.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * The publishers this site may open ACT shares from without asking (#648),
 * each with its own Remove: the rule is per publisher, so is its revocation.
 * Only the site's own ACT prompt allows one; here one only goes.
 */
async function renderActGrants(view) {
  if (!swarmPermsActList) return;
  let grants = [];
  try {
    grants = (await window.swarmPermissions.getActGrants(view.key)) || [];
  } catch (err) {
    console.error('[PermissionManage] Failed to load ACT rules:', err);
  }
  if (!swarmViewIs(view)) return;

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
      view.generation += 1;
      try {
        await window.swarmPermissions.revokeAct(view.key, grant.publicKey);
      } catch (err) {
        console.error('[PermissionManage] Removing the ACT rule failed:', err);
      }
      if (!swarmViewIs(view)) return;
      await refreshSwarmPermissionControls(view);
    });

    row.appendChild(info);
    row.appendChild(removeBtn);
    swarmPermsActList.appendChild(row);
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
    ['autoApprove.feeds', '“Always allow”', (permission) => permission?.autoApprove?.feeds === true],
  ],
  signing: [
    ['feedGrant', 'feed access', (_permission, identities) => identities?.feedGranted === true],
    ['autoApprove.signing', '“Always allow”', (permission) => permission?.autoApprove?.signing === true],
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
function renderManifestGrant(view, record, reading) {
  if (!swarmPermsManifestSection || !swarmPermsManifestList) return;
  const entries = Object.entries(record?.acknowledged || {});
  swarmPermsManifestSection.classList.toggle('hidden', entries.length === 0);
  swarmPermsManifestList.innerHTML = '';
  for (const [capability, decision] of entries) {
    const managed = decision.decision === 'managed';
    const yours = ownStandingAllow(capability, record, reading);
    const row = document.createElement('div');
    row.className = 'perms-toggle-row';
    const label = document.createElement('span');
    label.className = 'perms-label';
    label.textContent = [
      capability,
      managed ? 'allowed by manifest' : 'individual approvals',
      ...(yours?.all ? ['always allowed by you'] : []),
    ].join(' · ');
    row.appendChild(label);
    if (managed) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'perms-tx-remove';
      if (yours && yours.own.length === 0) {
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
        view.generation += 1;
        try {
          await window.swarmManifest.useIndividual(view.key, capability);
        } catch (err) {
          console.error('[PermissionManage] Asking each time failed:', err);
        }
        if (!swarmViewIs(view)) return;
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
 * A Swarm switch turned off (a rule, messaging, storage): main's
 * `turnOff(origin)` (true once the core has it off), sent whatever the
 * screen shows by then, then main's confirmed reading of the site, which
 * every change on the screen ends with. Until it lands the switch shows off
 * when main turned it off and else goes back on, so it never shows off what
 * may still answer. An opening the user has left shows nothing of it.
 */
async function turnSwarmSwitchOff(view, toggle, turnOff, what, sync) {
  if (swarmViewIs(view)) view.generation += 1;
  let off = false;
  try {
    off = (await turnOff(view.key)) === true;
  } catch (err) {
    console.error(`[WalletUI] Turning off Swarm ${what} failed:`, err);
  }
  if (!swarmViewIs(view)) return;
  if (toggle) toggle.checked = !off;
  sync();
  await refreshSwarmPermissionControls(view);
}

/**
 * The site's controls from main's confirmed reading of its permission
 * (swarm:get-permission, read under the site's lock after every change
 * queued before it): the five switches from that one reading, and, read
 * with it, the site's identities (swarm:get-origin-identities, never making
 * one), so the selector and an identity change's note follow the same
 * moment as the switches (another tab's feed prompt may have switched the
 * signer meanwhile), and its manifest record, whose rows say which allows
 * are the user's own by the same switches; then its ACT rules and banner.
 * All are applied only while this read is the newest of the screen's
 * opening. An identities read that fails (the vault locked meanwhile)
 * claims no identity active and offers the way to read them again
 * (`identitiesUnreadable`). Resolves `{ permission }` once shown (null
 * permission: the core holds no connection, every switch off), or null
 * when nothing was shown: `view` isn't the screen's opening (then it
 * doesn't even take a generation), a later change or read of the same
 * opening began after this one, or the permission read failed, which keeps
 * what the screen shows and says so (the manifest rows still show a good
 * record of the site's own).
 */
async function refreshSwarmPermissionControls(view) {
  if (!swarmViewIs(view)) return null;
  const generation = ++view.generation;
  const newest = () => swarmViewIs(view) && generation === view.generation;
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
    return null;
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
  // An identity change's note says what the latest reading shows.
  view.feedsRead = permission?.autoApprove?.feeds === true;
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
    // The screen still shows the rest, saying it couldn't read the site.
    console.error('[PermissionManage] Reading the Swarm manifest record failed:', manifestRead.reason);
    swarmPermsManifestSection?.classList.add('hidden');
    setSwarmPermsError(SWARM_UNREADABLE);
  } else {
    renderManifestGrant(view, manifestRead.value, {
      permission,
      identities: identitiesRead.status === 'fulfilled' ? identitiesRead.value : undefined,
    });
  }
  await renderActGrants(view);
  if (!swarmViewIs(view)) return null;
  updateSwarmConnectionBanner(view.key);
  return { permission: permission || null };
}

function setSwarmPermsError(message) {
  if (!swarmPermsError) return;
  swarmPermsError.textContent = message;
  swarmPermsError.classList.toggle('hidden', !message);
}

/**
 * The five switches from one reading of the site's permission, as main
 * reads each: a rule from `autoApprove`, messaging from its grant, storage
 * from its grant's time. Separate reads could straddle another change that
 * hides the grant while the core writes it.
 */
function renderSwarmSwitches(permission) {
  swarmPermsSwitches?.classList.remove('hidden');
  if (swarmPermsPublishToggle) swarmPermsPublishToggle.checked = permission?.autoApprove?.publish === true;
  if (swarmPermsFeedsToggle) swarmPermsFeedsToggle.checked = permission?.autoApprove?.feeds === true;
  if (swarmPermsSigningToggle) swarmPermsSigningToggle.checked = permission?.autoApprove?.signing === true;
  syncSwarmRuleToggles();
  if (swarmPermsMessagingToggle) swarmPermsMessagingToggle.checked = Boolean(permission?.messaging);
  syncSwarmMessagingToggle();
  if (swarmPermsStorageToggle) swarmPermsStorageToggle.checked = Boolean(permission?.storage?.grantedAt);
  syncSwarmStorageToggle();
}

// Off can't be turned on here: only from a storage prompt.
function syncSwarmStorageToggle() {
  if (!swarmPermsStorageToggle) return;
  swarmPermsStorageToggle.disabled = !swarmPermsStorageToggle.checked;
  swarmPermsStorageToggle.title = swarmPermsStorageToggle.checked
    ? ''
    : 'This site asks for storage access when it first adds storage or signs you in';
}

// Off can't be turned on here: only from a messaging prompt.
function syncSwarmMessagingToggle() {
  if (!swarmPermsMessagingToggle) return;
  swarmPermsMessagingToggle.disabled = !swarmPermsMessagingToggle.checked;
  swarmPermsMessagingToggle.title = swarmPermsMessagingToggle.checked
    ? ''
    : 'This site asks for messaging access when it first sends or receives a message';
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
    toggle.title = toggle.checked ? '' : `Turn this on with “Always allow” on a ${request} request from this site`;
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
  setSwarmPermsError('');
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
  await disconnectSwarmApp(view.key);
  if (swarmViewIs(view)) closeSwarmPerms();
}

// No unlock prompt for an opening a later one has replaced (`current`).
async function ensurePublisherIdentityUnlocked(permissionKey, current) {
  try {
    const status = await window.identity.getStatus();
    if (status.isUnlocked) return true;
    if (!current()) return false;
    await showVaultUnlock(permissionKey);
    return true;
  } catch {
    return false;
  }
}

/**
 * The site's identities as main has them now, and `note`, an identity
 * change's (`{ said, changed }`) or none. Asking main for an identity
 * because the site had none may switch its signer, and main takes the feed
 * rule off first, whatever comes of the ask: the switches are read again
 * after any ask, made or refused. A read that fails asks for nothing
 * (`identitiesUnreadable`).
 */
async function refreshSwarmIdentitySection(view, note = null) {
  if (!swarmViewIs(view)) return;
  let listed;
  try {
    listed = await window.swarmFeedStore.getOriginIdentities(view.key);
  } catch (err) {
    console.error('[PermissionManage] Failed to load Swarm identities:', err);
    const failure = await identitiesReadFailure();
    if (!swarmViewIs(view)) return;
    identitiesUnreadable(view, failure);
    view.identityNote = note;
    renderSwarmIdentitySection(view);
    return;
  }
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
  if (!swarmViewIs(view)) return;
  view.identityState = state;
  view.identityUnread = null;
  if (asked) {
    await refreshSwarmPermissionControls(view);
    if (!swarmViewIs(view)) return;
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
 * its feed write whatever the screen showed.
 */
async function showIdentityOutcome(view, { said = '', changed = false, feedsOff = false, quiet = false } = {}) {
  if (!swarmViewIs(view)) return;
  // Main confirmed the rule off: so the switch shows, if no reading lands.
  if (feedsOff && swarmPermsFeedsToggle) {
    swarmPermsFeedsToggle.checked = false;
    syncSwarmRuleToggles();
  }
  // Nothing read yet since the change: no claim on the feed rule till then.
  view.feedsRead = undefined;
  view.identityNote = null;
  await refreshSwarmPermissionControls(view);
  if (!swarmViewIs(view)) return;
  await refreshSwarmIdentitySection(view, quiet ? null : { said, changed });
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
  await showIdentityOutcome(view, outcome);
}

async function createSwarmAppScopedIdentity(view) {
  // The create prompt opens only for the opening the user is on. Its save
  // goes to main; whatever comes of it, the screen shows main's reading.
  if (!swarmViewShowing(view)) return;
  swarmPermsScreen?.classList.add('hidden');
  let state;
  try {
    state = await showPublisherIdentityCreate(view.key);
  } catch (err) {
    console.error('[PermissionManage] Publisher identity creation dismissed:', err);
    if (swarmViewIs(view)) closeSwarmPerms();
    return;
  }
  if (!swarmViewIs(view)) return;
  swarmPermsScreen?.classList.remove('hidden');
  if (!state) {
    // Nothing answered (Back during Save): main's reading, with no note.
    await showIdentityOutcome(view, { quiet: true });
    return;
  }
  const made = identityLabel(getActivePublisherIdentity(state));
  await showIdentityOutcome(view, { said: `${made} was created.`, changed: true, feedsOff: state.feedAutoApprove === 'off' });
}

export async function showX402Permissions(originKey) {
  if (signatureInFlightBlocks('x402 permissions')) return;

  hideAllSubscreens();

  x402PermsKey = originKey;
  if (x402PermsSite) x402PermsSite.textContent = originKey;
  setX402PermsError('');

  await renderX402Permissions();

  walletState.identityView?.classList.add('hidden');
  x402PermsScreen?.classList.remove('hidden');
  openSidebarPanel();
}

async function renderX402Permissions() {
  if (!x402PermsList || !x402PermsKey) return;

  const result = await window.electronAPI.x402GetAllPermissions();
  const perms = (result?.permissions || []).filter((p) => p.origin === x402PermsKey);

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

  x402PermsList.innerHTML = '';
  for (const block of blocks) x402PermsList.appendChild(block);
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
    setX402PermsError(message);
    await refreshX402PermissionViews();
    return false;
  }
  // The detail subscreen and the wallet-tab banner both need a refreshed
  // view; fire them concurrently rather than awaiting sequentially.
  await refreshX402PermissionViews();
  return true;
}

async function refreshX402PermissionViews() {
  await Promise.all([
    renderX402Permissions(),
    updateX402ConnectionBanner(x402PermsKey),
  ]);
}

function setX402PermsError(message) {
  if (!x402PermsError) return;
  x402PermsError.textContent = message || '';
  x402PermsError.classList.toggle('hidden', !message);
}

export function closeX402Perms() {
  x402PermsScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  x402PermsKey = null;
}

async function handleX402RevokeAll() {
  if (!x402PermsKey) return;
  await disconnectX402(x402PermsKey);
  closeX402Perms();
}

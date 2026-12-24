/**
 * Radicle provider consent prompts — sidebar subscreens.
 *
 * One parametrized subscreen (#sidebar-radicle-consent in index.html)
 * covers the three consent moments of the window.radicle provider:
 *  - connect: origin wants access to the user's Radicle node
 *  - seed: origin asks the node to seed a repository (disk + bandwidth)
 *  - signing: origin wants to act as the user's Radicle identity
 *
 * Renders in the same right-hand sidebar as the wallet/swarm prompts for
 * a unified consent UX, but stays functionally independent of the
 * identity-wallet feature: it opens the panel via sidebar.openForConsent()
 * (which honors the Radicle flag) and never touches vault or wallet state.
 */

import { registerScreenHider, hideAllSubscreens, walletState } from './wallet/wallet-state.js';
import {
  openForConsent as openSidebarForConsent,
  close as closeSidebar,
  isVisible as isSidebarVisible,
} from './sidebar.js';

// DOM references
let screen;
let titleEl;
let siteEl;
let wantsEl;
let allowsEl;
let warningEl;
let alwaysRow;
let alwaysInput;
let alwaysLabel;
let approveBtn;
let rejectBtn;
let backBtn;

// { resolve, reject, sidebarWasOpen, owner } while a prompt is showing.
// `owner` is an opaque token (the requesting webview) identifying which
// document the prompt belongs to, so it can be dismissed when that
// document navigates away or its tab closes.
let pending = null;

export function initRadicleConsent() {
  screen = document.getElementById('sidebar-radicle-consent');
  titleEl = document.getElementById('radicle-consent-title');
  siteEl = document.getElementById('radicle-consent-site');
  wantsEl = document.getElementById('radicle-consent-wants');
  allowsEl = document.getElementById('radicle-consent-allows');
  warningEl = document.getElementById('radicle-consent-warning');
  alwaysRow = document.getElementById('radicle-consent-always-row');
  alwaysInput = document.getElementById('radicle-consent-always');
  alwaysLabel = document.getElementById('radicle-consent-always-label');
  approveBtn = document.getElementById('radicle-consent-approve');
  rejectBtn = document.getElementById('radicle-consent-reject');
  backBtn = document.getElementById('radicle-consent-back');

  if (!screen) {
    console.error('[RadicleConsent] Sidebar subscreen not found');
    return;
  }

  approveBtn?.addEventListener('click', () => finish(true));
  rejectBtn?.addEventListener('click', () => finish(false));
  backBtn?.addEventListener('click', () => finish(false));
  // Closing the panel (X button, toggle, Cmd+Shift+W) rejects the request.
  document.addEventListener('sidebar-closed', () => {
    if (pending) finish(false, { keepSidebar: true });
  });

  // Another screen taking the sidebar (a Swarm or wallet prompt from any
  // tab, a vault unlock, the user opening Send) ends a prompt on screen:
  // nothing brings it back, and the page waits on its consent methods with
  // no deadline (#1622), so it is answered now. Otherwise the request never
  // settles and every later Radicle prompt is refused as "already open".
  // The sidebar is left to the screen taking it over. `prompt()` itself
  // calls hideAllSubscreens() before it shows its screen, so a hidden
  // screen means a prompt still being opened, not one being replaced.
  registerScreenHider(() => {
    const wasShowing = !screen.classList.contains('hidden');
    screen.classList.add('hidden');
    if (wasShowing && pending) finish(false, { replaced: true });
  });

  console.log('[RadicleConsent] Initialized');
}

function finish(approved, { keepSidebar = false, replaced = false } = {}) {
  if (!pending) return;
  const { resolve, reject, sidebarWasOpen, offersAlways } = pending;
  pending = null;
  const alwaysAllow = offersAlways ? alwaysInput?.checked === true : undefined;
  alwaysRow?.classList.add('hidden');

  screen.classList.add('hidden');
  if (!replaced) {
    walletState.identityView?.classList.remove('hidden');
    // If the panel was opened just for this prompt, close it again rather
    // than leaving the wallet view behind (which may not even be enabled).
    if (!keepSidebar && !sidebarWasOpen) closeSidebar();
  }

  if (approved) {
    resolve(offersAlways ? { alwaysAllow } : undefined);
    return;
  }
  // The checkbox state goes back with a rejection too: unchecking the rule
  // and rejecting is how the user stops a site without publishing the
  // write in front of them. It rides on the rejection object only; the
  // provider passes code/message/data on to the page, never this field.
  // Replaced by another screen, the user decided nothing: the answer says
  // so, and carries no checkbox state (a rule is only revoked on purpose).
  const rejection = replaced
    ? { code: 4001, message: 'Request cancelled: another prompt took its place' }
    : { code: 4001, message: 'User rejected the request' };
  if (offersAlways && !replaced) rejection.alwaysAllow = alwaysAllow;
  reject(rejection);
}

/**
 * Show a consent prompt. Resolves on approve, rejects {code:4001} on
 * cancel/back/panel-close. Only one prompt can be active; a second request
 * while one is showing is rejected immediately (prevents prompt-queue
 * confusion from spammy pages).
 *
 * With `always: { label, checked }` the prompt also shows that checkbox,
 * and resolves to `{ alwaysAllow }`, its state when approved; a rejection
 * then also carries `alwaysAllow`, the box's state when rejected.
 */
function prompt({ title, origin, wants, allows, warning, approveLabel, owner, always = null }) {
  return new Promise((resolve, reject) => {
    if (!screen) {
      reject({ code: -32603, message: 'Consent UI unavailable' });
      return;
    }
    if (pending) {
      reject({ code: 4001, message: 'Another consent prompt is already open' });
      return;
    }

    titleEl.textContent = title;
    siteEl.textContent = origin;
    wantsEl.textContent = wants;
    allowsEl.replaceChildren(
      ...allows.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    warningEl.textContent = warning;
    approveBtn.textContent = approveLabel;
    const offersAlways = Boolean(always && alwaysRow && alwaysInput);
    if (offersAlways) {
      if (alwaysLabel) alwaysLabel.textContent = always.label;
      alwaysInput.checked = always.checked === true;
      alwaysRow.classList.remove('hidden');
    } else {
      alwaysRow?.classList.add('hidden');
    }

    // Taken over before `pending` is set: hideAllSubscreens() refuses (throws)
    // while a device signature is in flight, and a request left pending with
    // its screen never shown would lock out every later prompt.
    const sidebarWasOpen = isSidebarVisible();
    hideAllSubscreens();
    pending = { resolve, reject, sidebarWasOpen, owner, offersAlways };

    walletState.identityView?.classList.add('hidden');
    screen.classList.remove('hidden');
    openSidebarForConsent();
  });
}

/**
 * Dismiss (reject) the pending prompt if it belongs to `owner` — called by
 * the provider when the requesting document navigates away or its webview
 * is destroyed, so a moot prompt can't be approved on behalf of a document
 * that no longer exists. A no-op when the pending prompt has another owner.
 */
export function dismissRadicleConsent(owner) {
  if (pending && pending.owner === owner) finish(false);
}

export function showRadicleConnect(permissionKey, owner) {
  return prompt({
    owner,
    title: 'Connect Radicle node?',
    origin: permissionKey,
    wants: 'wants to interact with your Radicle node',
    allows: [
      'See node status and your seeded repositories',
      'Ask to seed or sync repositories (with approval)',
    ],
    warning:
      'This site cannot write anything as you without a separate approval for your Radicle identity.',
    approveLabel: 'Connect',
  });
}

export function showRadicleSeedApproval(permissionKey, rid, owner) {
  return prompt({
    owner,
    title: 'Seed this repository?',
    origin: permissionKey,
    wants: `asks your node to seed ${rid}`,
    allows: [
      'Download the repository to your node',
      'Share it with the Radicle network from your node',
    ],
    warning: 'Seeding uses disk space and bandwidth until you unseed the repository.',
    approveLabel: 'Seed repository',
  });
}

export function showRadicleUnseedApproval(permissionKey, rid, owner) {
  return prompt({
    owner,
    title: 'Stop seeding this repository?',
    origin: permissionKey,
    wants: `asks your node to stop seeding ${rid}`,
    allows: [
      'Remove the seeding policy for this repository',
      'Cancel any fetch of it still in progress',
    ],
    warning:
      'Your node stops sharing this repository with the Radicle network until you seed it again.',
    approveLabel: 'Stop seeding',
  });
}

export function showRadicleSigningApproval(permissionKey, owner) {
  return prompt({
    owner,
    title: 'Act as your Radicle identity?',
    origin: permissionKey,
    wants: 'wants to author content as your Radicle identity',
    allows: [
      'Know your Radicle DID and alias',
      'Ask to open issues, comment, and change issue states as you. You approve each one.',
    ],
    warning:
      'Everything it writes is signed with your Radicle identity, published to the Radicle network, and cannot be unpublished.',
    approveLabel: 'Allow',
  });
}

// What one signed write does, in the prompt's own words. Every parameter
// main signs with is shown — a parameter the prompt leaves out (a patch
// revision, a reply target, labels) is one the page could steer unseen.
// Page-supplied text only ever lands in textContent.
const shown = (value) => (value === undefined || value === null ? '' : String(value));

function describeSignedWrite(method, params = {}) {
  const rid = shown(params.rid);
  switch (method) {
    case 'radicle_createIssue': {
      const allows = [`Title: ${shown(params.title)}`, `Description: ${shown(params.description)}`];
      if (params.labels !== undefined) {
        const labels = Array.isArray(params.labels) ? params.labels : [params.labels];
        for (const label of labels) allows.push(`Label: ${shown(label)}`);
      }
      return {
        title: 'Open this issue as you?',
        wants: `asks to open an issue in ${rid}`,
        allows,
        approveLabel: 'Open issue',
      };
    }
    case 'radicle_commentIssue': {
      const allows = [`Comment: ${shown(params.body)}`];
      if (params.replyTo !== undefined) allows.push(`In reply to comment ${shown(params.replyTo)}`);
      return {
        title: 'Post this comment as you?',
        wants: `asks to comment on issue ${shown(params.issueId)} in ${rid}`,
        allows,
        approveLabel: 'Post comment',
      };
    }
    case 'radicle_editIssueState':
      return {
        title: 'Change this issue as you?',
        wants: `asks to change issue ${shown(params.issueId)} in ${rid}`,
        allows: [`Set its state to ${shown(params.state)}`],
        approveLabel: 'Change state',
      };
    case 'radicle_commentPatch': {
      // Main signs against revisionId when one is given, not patchId, so
      // the prompt names the revision that actually receives the comment.
      const target =
        params.revisionId !== undefined && params.revisionId !== params.patchId
          ? `revision ${shown(params.revisionId)} (the page says it belongs to patch ${shown(params.patchId)})`
          : `patch ${shown(params.patchId)}`;
      return {
        title: 'Post this comment as you?',
        wants: `asks to comment on ${target} in ${rid}`,
        allows: [`Comment: ${shown(params.body)}`],
        approveLabel: 'Post comment',
      };
    }
    default: {
      // A signed write this prompt has no wording for still shows every
      // parameter rather than borrowing another method's summary.
      let detail;
      try {
        detail = JSON.stringify(params);
      } catch {
        detail = '(unreadable parameters)';
      }
      return {
        title: 'Sign this as you?',
        wants: `asks to sign ${shown(method)} in ${rid}`,
        allows: [`Parameters: ${detail}`],
        approveLabel: 'Sign',
      };
    }
  }
}

// Mirrors LIMITS in src/main/radicle/auto-write-limiter.js (main-only).
const AUTO_WRITE_LIMIT_NOTICE =
  'This site has reached its limit of automatic writes (5 in a row, then one every 30 seconds, at most 50 a day), so this one needs your approval.';

const SIGNED_WRITE_WARNING =
  'This is signed with your Radicle identity and published to the Radicle network. It is public and permanent: it cannot be edited away or unpublished.';

/**
 * Per-write prompt: the user sees and approves the exact content before it
 * is signed (R-6). Outside Agent custody it also offers the site's "always
 * allow writes" rule, checked when the rule is already on (the prompt then
 * shows because main's rate limit stopped an automatic write), and resolves
 * to `{ alwaysAllow }`. With `limited` (that rate-limit fallback) the
 * warning says so, so a user whose rule is on knows why they are asked.
 */
export function showRadicleSignedWriteApproval(
  permissionKey,
  method,
  params,
  owner,
  { agentHeld = false, alwaysAllow = false, limited = false } = {}
) {
  let warning = SIGNED_WRITE_WARNING;
  if (limited && !agentHeld) warning = `${AUTO_WRITE_LIMIT_NOTICE} ${warning}`;
  if (agentHeld) warning = `Freedom Agent is using this tab. ${warning}`;
  return prompt({
    owner,
    origin: permissionKey,
    ...describeSignedWrite(method, params),
    warning,
    always: agentHeld
      ? null
      : {
          label: 'Always allow this site to write as you without asking (at most 50 writes a day)',
          checked: alwaysAllow,
        },
  });
}

/**
 * Feed Metadata Store, the core's (freedom-core design 0015, D3, D7 and D8;
 * the SWM-6 to SWM-9 plan's PR 6.2 and row 9.3).
 *
 * Per-origin feed identity and feed state: the publisher identities an
 * origin may sign feed updates with, the active one, the feed grant and the
 * feeds. It lives in the identity core's `swarm.identities` store: main
 * opens no swarm-feeds.json, no backup and no temporary file of it, and has
 * no writer of its own to fall back to.
 * - the chrome's handlers (`registerFeedStoreIpc`) relay each request to
 *   the core's `swarm.identities` op named by its channel, as `chrome`;
 * - the feed prompt's ops (page/page-swarm.js) and the account removal's
 *   references (identity-manager.js, D8: the core's order) are `coreOps`,
 *   main's own `swarm.identities` ops, as `shell`.
 *
 * The store survives permission revocation: revoking Swarm connection does
 * not forget publisher identities. Switching identity is an explicit user
 * action: before anything that switches the site's signer, read live, main
 * takes the site's feed auto-approve off and confirms it off
 * (`switchingSigner`).
 */

const { ipcMain } = require('electron');
const IPC = require('../../shared/ipc-channels');
const { normalizeOrigin } = require('../../shared/origin-utils');
const { withOriginLock } = require('./origin-mutation-lock');
const log = require('electron-log');

/**
 * The core's `swarm.identities` op `op`, for the chrome's request. Its
 * site (`origin`) goes as its permission key (`normalizeOrigin`): the core
 * keys the store by the keys main gives it and normalizes none again
 * (fc-swarm-provider's `stores`).
 */
function chromeOp(op, members = {}) {
  const sent = Object.hasOwn(members, 'origin')
    ? { ...members, origin: normalizeOrigin(members.origin) }
    : members;
  return require('../core/swarm-stores').identities(op, sent, { caller: 'chrome' });
}

// The Ant wallet's identity (the core's `BEE_WALLET`).
const ANT_WALLET_IDENTITY_ID = 'bee-wallet';

/**
 * A change of the chrome's that can switch the site's signer: activating an
 * identity, or creating one or ensuring the Ant wallet's, which the core
 * activates by default and whenever the site has no active identity. In the
 * caller's one task under the site's lock, the site's identities are read
 * live first (`get-origin-identities`, which needs the vault unlocked for
 * the owners), and `plan(live)` says what the change does with them:
 * `{ answer }`, nothing to send; or `{ change, switches }`. A change that
 * switches the signer (another identity than the live active one, or a new
 * one) takes the site's feed auto-approve off and confirms it off first
 * (swarm-permissions.js `feedRuleOffFirst`), so no rule the user chose for
 * the old signer can answer for the new one, and only then is sent; one
 * that leaves the signer as it is (the active identity picked again) is
 * sent with the rule left as it is. Identities that can't be read refuse
 * the change, unsent, nothing revoked: the screens offer to unlock. A rule
 * that can't be confirmed off refuses the change, unsent, saying why. A
 * change that fails after the rule went off leaves it off, the safe side,
 * and its error says so (the core may have switched the signer before
 * failing: an identity op can write the new identity and its detach before
 * it derives the owners its answer lists, which a vault locked meanwhile
 * fails; read the identities again before trying it again). A switch answers the core's state with `feedAutoApprove:
 * 'off'`; a change that kept the signer, the core's state alone.
 */
async function switchingSigner(origin, plan) {
  let live;
  try {
    live = await chromeOp('get-origin-identities', { origin });
  } catch (err) {
    throw Object.assign(
      new Error(`The identity was not changed: this site's identities couldn't be read (${err?.message ?? err}).`, {
        cause: err,
      }),
      { code: 'identities_unread' }
    );
  }
  const step = plan(live);
  if (Object.hasOwn(step, 'answer')) return step.answer;
  if (!step.switches) return step.change();
  let turnedOff;
  try {
    turnedOff = await require('./swarm-permissions').feedRuleOffFirst(origin);
  } catch (err) {
    // After the revoke went out, the rule may be off already: say so.
    const maybeOff = err?.revoked ? ' Feed auto-approve may already be off.' : '';
    throw new Error(
      `The identity was not changed: feed auto-approve couldn't be confirmed off first (${err.message}).${maybeOff}`,
      { cause: err }
    );
  }
  let state;
  try {
    state = await step.change();
  } catch (err) {
    if (!turnedOff) throw err;
    const noted = new Error(`${err?.message ?? err} Feed auto-approve was turned off first, and stays off.`, {
      cause: err,
    });
    if (err?.code !== undefined) noted.code = err.code;
    throw noted;
  }
  return { ...state, feedAutoApprove: 'off' };
}

/** The core's `swarm.identities` op `op`, main's own (D7). */
function shellOp(op, members) {
  return require('../core/swarm-stores').identities(op, members);
}

/**
 * A change of site `key`'s feed identities or grant, `op()`, in the
 * caller's task under the site's lock, sent once: the core may replay the
 * site's manifest journal first, so a change it refuses for its stores, or
 * whose store fails, may have changed the site's Swarm grant all the same
 * (freedom-core #701, #704). Its grant is read back before the error goes
 * on (swarm-permissions.js `readBackAfterRefusal`); a change refused on its
 * own checks (a label too long) wrote nothing, and reads nothing back.
 */
function siteChange(key, op) {
  return require('./swarm-permissions').readBackAfterRefusal(key, op);
}

/**
 * Main's own ops on the core's feed store (design 0015, D7 and D8):
 * `swarm.identities`' shell ops, each named by what it does. Each resolves
 * with the core's answer, or rejects with the core's error (its class,
 * message and code, `identity_taken` among them), or with the protocol's
 * (core/swarm-stores.js). None takes a `source`: the core always reads it
 * as `'user'`, since the feed prompt's choices are the user's.
 * `getEthereumWalletIdentityReferences` answers in the core's order (D8's
 * ICU root collation), which main keeps.
 */
const coreOps = Object.freeze({
  getOriginIdentityStateWithOwners: (key) => shellOp('getOriginIdentityStateWithOwners', { key }),
  previewAppScopedIdentity: (key, options) =>
    shellOp('previewAppScopedIdentity', { key, options }),
  // The changes (`siteChange`): each can replay the site's manifest journal
  // first, and its Swarm grant is read back if it fails.
  createAppScopedIdentityAt: (key, index, options) =>
    siteChange(key, () => shellOp('createAppScopedIdentityAt', { key, index, options })),
  ensureAntWalletIdentity: (key, options) => siteChange(key, () => shellOp('ensureAntWalletIdentity', { key, options })),
  activateIdentity: (key, identityId) =>
    siteChange(key, () => shellOp('activateIdentity', { key, identity_id: identityId })),
  grantFeedAccess: (key) => siteChange(key, () => shellOp('grantFeedAccess', { key })),
  hasFeedGrant: (key) => shellOp('hasFeedGrant', { key }),
  assertFeedGrantable: (key) => shellOp('assertFeedGrantable', { key }),
  getEthereumWalletIdentityReferences: (walletIndex) =>
    shellOp('getEthereumWalletIdentityReferences', { wallet_index: walletIndex }),
  // `{ identityId, owner }` a write of feed `name` signs with (owner null
  // where that identity can't sign), or null for no such feed (#756).
  getFeedSigningIdentity: (key, name) => shellOp('getFeedSigningIdentity', { key, name }),
});

/**
 * Register IPC handlers for the feed store.
 *
 * Each handler relays the chrome's request to the core's op named by its
 * channel, as `chrome` (design 0015, D7), and answers what the core answers,
 * or its error. The core runs a change and the state it answers with
 * together, `source` always `'user'`. A change still takes main's lock on
 * the site, so it keeps its order with main's other writes under that lock
 * (the Swarm grants, the feed prompt's choice); the core's own keeper
 * serializes it there. A change that switches the site's signer, read live
 * in the same task, first takes its feed auto-approve off, confirmed
 * (`switchingSigner`). Each change, the feed revoke among them, has the
 * site's Swarm grant read back if it fails (`siteChange`).
 */
function registerFeedStoreIpc() {
  ipcMain.handle(IPC.SWARM_GET_ALL_ORIGINS, () => chromeOp('get-all-origins'));

  ipcMain.handle(IPC.SWARM_HAS_FEED_IDENTITY, (_event, origin) =>
    chromeOp('has-feed-identity', { origin })
  );

  ipcMain.handle(IPC.SWARM_GET_IDENTITY_MODE, (_event, origin) =>
    chromeOp('get-identity-mode', { origin })
  );

  // Under the site's lock, so a screen's read after an identity change (the
  // create dialog's Save among them) answers once that change is done.
  ipcMain.handle(IPC.SWARM_GET_ORIGIN_IDENTITIES, (_event, origin) =>
    withOriginLock(origin, () => chromeOp('get-origin-identities', { origin }))
  );

  // Everything arriving over IPC is a user action by definition: the core's
  // ops take no `source` from the chrome, so a renderer cannot mutate an
  // origin's identity as a manifest's projection would.
  // Each can switch the signer: creating and ensuring activate by default,
  // and whenever the site has no active identity; whether it does is read
  // live, under the lock (`switchingSigner`). `ifNoIdentity` (main's, not
  // the core's) is the screens' own identity for a site with none: made
  // only if the site still has none, read under the lock, so a signer
  // chosen meanwhile stays.
  ipcMain.handle(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, (_event, origin, options = {}) =>
    withOriginLock(origin, () => {
      const { ifNoIdentity = false, ...forwarded } = options || {};
      return switchingSigner(origin, (live) =>
        ifNoIdentity && live?.activeIdentityId
          ? { answer: live }
          : {
              // A new identity: the signer, unless asked not to while the
              // site has one.
              switches: forwarded.activate !== false || !live?.activeIdentityId,
              change: () => siteChange(origin, () => chromeOp('create-app-scoped-identity', { origin, options: forwarded })),
            }
      );
    })
  );

  ipcMain.handle(IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY, (_event, origin, options = {}) =>
    withOriginLock(origin, () =>
      switchingSigner(origin, (live) => ({
        switches:
          live?.activeIdentityId !== ANT_WALLET_IDENTITY_ID &&
          (options?.activate === true || !live?.activeIdentityId),
        change: () => siteChange(origin, () => chromeOp('ensure-ant-wallet-identity', { origin, options })),
      }))
    )
  );

  ipcMain.handle(IPC.SWARM_ACTIVATE_FEED_IDENTITY, (_event, origin, identityId) =>
    withOriginLock(origin, () =>
      switchingSigner(origin, (live) => ({
        switches: live?.activeIdentityId !== identityId,
        change: () => siteChange(origin, () => chromeOp('activate-feed-identity', { origin, identity_id: identityId })),
      }))
    )
  );

  // Refused for every site by the core, with nothing read (freedom-core
  // design 0011, "Grants"; PRQ-7d): main grants feed access itself, for the
  // key it attested, from the user's decision on its own feed prompt
  // (page/page-swarm.js), with the identity picked there. Revoking
  // (swarm:revoke-feed-access) stays open: it only narrows.
  ipcMain.handle(IPC.SWARM_SET_FEED_IDENTITY, () => chromeOp('set-feed-identity'));

  ipcMain.handle(IPC.SWARM_REVOKE_FEED_ACCESS, (_event, origin) =>
    withOriginLock(origin, () => siteChange(origin, () => chromeOp('revoke-feed-access', { origin })))
  );

  log.info('[FeedStore] IPC handlers registered');
}

module.exports = {
  registerFeedStoreIpc,
  coreOps,
};

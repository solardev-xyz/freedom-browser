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
 * action, and a switch of the site's signer takes the site's feed
 * auto-approve off with it, in main (`switchingSigner`).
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

/**
 * The chrome's change of a site's identity, then, when it makes another
 * identity the site's signer (`switches`), the write that goes with it: the
 * site's feed auto-approve off, as the chrome's switch turns it off
 * (swarm-permissions.js `setAutoApprove`, which asks the core first), so no
 * rule the user chose for the old signer answers for the new one. Both run
 * in the caller's one task under the site's lock, in main, so no renderer
 * can drop the second, whatever the screen shows by then. Answers the
 * core's state with `feedAutoApprove`: 'off' once a confirmed reading of
 * the site (`confirmPermission`) shows the rule off, else 'unconfirmed',
 * never off. A change that fails rejects, with nothing more written.
 */
async function switchingSigner(origin, switches, change) {
  const state = await change();
  if (!switches) return state;
  const permissions = require('./swarm-permissions');
  let feedAutoApprove = 'unconfirmed';
  try {
    await permissions.setAutoApprove(origin, 'feeds', false);
    const record = await permissions.confirmPermission(origin);
    if (record?.autoApprove?.feeds !== true) feedAutoApprove = 'off';
  } catch (err) {
    log.warn('[FeedStore] Feed auto-approve could not be confirmed off after an identity change:', err.message);
  }
  return { ...state, feedAutoApprove };
}

/** The core's `swarm.identities` op `op`, main's own (D7). */
function shellOp(op, members) {
  return require('../core/swarm-stores').identities(op, members);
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
  createAppScopedIdentityAt: (key, index, options) =>
    shellOp('createAppScopedIdentityAt', { key, index, options }),
  ensureAntWalletIdentity: (key, options) => shellOp('ensureAntWalletIdentity', { key, options }),
  activateIdentity: (key, identityId) =>
    shellOp('activateIdentity', { key, identity_id: identityId }),
  grantFeedAccess: (key) => shellOp('grantFeedAccess', { key }),
  hasFeedGrant: (key) => shellOp('hasFeedGrant', { key }),
  assertFeedGrantable: (key) => shellOp('assertFeedGrantable', { key }),
  getEthereumWalletIdentityReferences: (walletIndex) =>
    shellOp('getEthereumWalletIdentityReferences', { wallet_index: walletIndex }),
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
 * serializes it there. A change that switches the site's signer also takes
 * its feed auto-approve off, in the same task (`switchingSigner`), and
 * answers what main confirmed of it (`feedAutoApprove`).
 */
function registerFeedStoreIpc() {
  ipcMain.handle(IPC.SWARM_GET_ALL_ORIGINS, () => chromeOp('get-all-origins'));

  ipcMain.handle(IPC.SWARM_HAS_FEED_IDENTITY, (_event, origin) =>
    chromeOp('has-feed-identity', { origin })
  );

  ipcMain.handle(IPC.SWARM_GET_IDENTITY_MODE, (_event, origin) =>
    chromeOp('get-identity-mode', { origin })
  );

  ipcMain.handle(IPC.SWARM_GET_ORIGIN_IDENTITIES, (_event, origin) =>
    chromeOp('get-origin-identities', { origin })
  );

  // Everything arriving over IPC is a user action by definition: the core's
  // ops take no `source` from the chrome, so a renderer cannot mutate an
  // origin's identity as a manifest's projection would.
  // Creating or ensuring an identity switches the signer only when asked to
  // activate it; activating one always does.
  ipcMain.handle(IPC.SWARM_CREATE_APP_SCOPED_IDENTITY, (_event, origin, options = {}) =>
    withOriginLock(origin, () =>
      switchingSigner(origin, options?.activate === true, () =>
        chromeOp('create-app-scoped-identity', { origin, options })
      )
    )
  );

  ipcMain.handle(IPC.SWARM_ENSURE_ANT_WALLET_IDENTITY, (_event, origin, options = {}) =>
    withOriginLock(origin, () =>
      switchingSigner(origin, options?.activate === true, () =>
        chromeOp('ensure-ant-wallet-identity', { origin, options })
      )
    )
  );

  ipcMain.handle(IPC.SWARM_ACTIVATE_FEED_IDENTITY, (_event, origin, identityId) =>
    withOriginLock(origin, () =>
      switchingSigner(origin, true, () =>
        chromeOp('activate-feed-identity', { origin, identity_id: identityId })
      )
    )
  );

  // Refused for every site by the core, with nothing read (freedom-core
  // design 0011, "Grants"; PRQ-7d): main grants feed access itself, for the
  // key it attested, from the user's decision on its own feed prompt
  // (page/page-swarm.js), with the identity picked there. Revoking
  // (swarm:revoke-feed-access) stays open: it only narrows.
  ipcMain.handle(IPC.SWARM_SET_FEED_IDENTITY, () => chromeOp('set-feed-identity'));

  ipcMain.handle(IPC.SWARM_REVOKE_FEED_ACCESS, (_event, origin) =>
    withOriginLock(origin, () => chromeOp('revoke-feed-access', { origin }))
  );

  log.info('[FeedStore] IPC handlers registered');
}

module.exports = {
  registerFeedStoreIpc,
  coreOps,
};

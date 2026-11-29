/**
 * Publish History, the core's (freedom-core design 0015, D3, D7 and D10; the
 * SWM-6 to SWM-9 plan's PR 6.4 and row 9.3).
 *
 * The history is the identity core's `swarm.history` store: main opens no
 * publish-history.sqlite, no `-wal` or `-shm` file and no legacy
 * publish-history.json (whose one-shot import is the core's, D10), and has
 * no writer of its own to fall back to.
 * - the chrome's handlers (`registerPublishHistoryIpc`) relay to the core's
 *   `swarm.history` `list` and `clear`, as `chrome`, and keep their
 *   `{ success }` wrap around its answer or its error;
 * - main's own calls are `coreOps`, the core's `add`, `update`, `list`,
 *   `clear` and `remove`, as `shell`: the rows publish-service.js's
 *   freedom://publish handlers keep around an upload, and the agent's
 *   publication controller's (`freedom://agent`, written before the
 *   upload).
 */

const log = require('../logger');
const { ipcMain } = require('electron');
const { normalizeOrigin } = require('../../shared/origin-utils');

/**
 * The core's `swarm.history` op `op` with `members`, main's own (`shell`)
 * or the chrome's request main relays (`chrome`): the op's answer, or what
 * it threw (core/swarm-stores.js).
 */
function historyOp(op, members = {}, caller = 'shell') {
  return require('../core/swarm-stores').history(op, members, { caller });
}

/**
 * `entry` with its site (`origin`) as its permission key
 * (`normalizeOrigin`), as main gives every site to the core's stores, which
 * normalize none again (fc-swarm-provider's `stores`). The core stores the
 * row's origin as given, as the reference does; main's own rows carry
 * `freedom://publish` and `freedom://agent`, each its own key, so their
 * rows are the reference's.
 */
function withSiteKey(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.origin !== 'string') {
    return entry;
  }
  return { ...entry, origin: normalizeOrigin(entry.origin) };
}

/**
 * Main's own calls on the core's history (design 0015, "Methods main
 * calls": `swarm.history`; core PR K1's `add` and `update`): each the
 * core's `shell` op. `addEntry` resolves with the row it added,
 * `updateEntry` with the updated row or `null`, `getEntries` with the rows,
 * `removeEntry` with whether a row went; each rejects with
 * the core's error or the protocol's (core/swarm-stores.js). The core takes
 * each row's times from its own clock.
 */
const coreOps = Object.freeze({
  addEntry: (entry) => historyOp('add', { entry: withSiteKey(entry) }),
  updateEntry: (id, updates) => historyOp('update', { id, updates }),
  getEntries: () => historyOp('list'),
  clearEntries: () => historyOp('clear'),
  removeEntry: (id) => historyOp('remove', { id }),
});

/**
 * The chrome's request relayed to the core's `op`, as `chrome`, in the
 * handler's own wrap: `wrap(answer)`, or `{ success: false, error }` for
 * what the op threw or the protocol's error.
 */
async function chromeRelay(op, wrap, what) {
  try {
    return wrap(await historyOp(op, {}, 'chrome'));
  } catch (err) {
    log.error(`[PublishHistory] Failed to ${what} history:`, err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Register IPC handlers for the publish history: each relays the chrome's
 * request to the core's op, as `chrome` (design 0015, D7), in its
 * `{ success }` wrap.
 */
function registerPublishHistoryIpc() {
  ipcMain.handle('swarm:get-publish-history', () =>
    chromeRelay('list', (entries) => ({ success: true, entries }), 'get')
  );

  ipcMain.handle('swarm:clear-publish-history', () =>
    chromeRelay('clear', () => ({ success: true }), 'clear')
  );

  log.info('[PublishHistory] IPC handlers registered');
}

module.exports = {
  registerPublishHistoryIpc,
  coreOps,
};

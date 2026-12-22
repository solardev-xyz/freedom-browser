/**
 * The quit's wind-down, bounded by a watchdog, and the Swarm payment
 * records' last save on either way out of it (#1571).
 *
 * The wind-down stops the node and closes its chain bridge, which waits for
 * the answers its router still owes (a broadcast refused or never sent hands
 * its payment back): the save after it sees each one. A watchdog that gives
 * up on the wind-down saves what it has before the app quits. A save that
 * fails is logged; the next start lists what was saved before.
 */

function savePaymentsAtQuit(flushPayments, log) {
  try {
    if (flushPayments() === false) {
      log.warn(
        '[App] Could not save the Swarm payment records at quit: the next start lists those saved before'
      );
    }
  } catch (err) {
    log.warn('[App] Could not save the Swarm payment records:', err?.message || err);
  }
}

/**
 * Run `windDown`, then save the payment records and drain the log. Past
 * `watchdogMs` the watchdog saves them, writes the log at once and calls
 * `onWatchdog` (which quits), whatever the wind-down is still doing.
 */
async function runQuitWindDown({
  windDown,
  flushPayments,
  drainLog,
  flushLogSync,
  onWatchdog,
  watchdogMs,
  log,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const watchdog = setTimer(() => {
    log.warn('[App] Shutdown watchdog fired; quitting with the wind-down unfinished');
    savePaymentsAtQuit(flushPayments, log);
    flushLogSync();
    onWatchdog();
  }, watchdogMs);
  try {
    await windDown();
  } catch (err) {
    // A manager that rejects must not strand the app in a half-quit state.
    log.error('[App] Wind-down failed:', err);
  } finally {
    savePaymentsAtQuit(flushPayments, log);
    // The log file is written asynchronously (#511): write everything still
    // pending, in order, and make the quit handlers' lines land at once.
    await drainLog();
    clearTimer(watchdog);
  }
}

module.exports = { runQuitWindDown, savePaymentsAtQuit };

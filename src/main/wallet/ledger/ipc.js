/**
 * Ledger IPC handlers.
 *
 * Device discovery for the "Connect hardware wallet" flow. Adding the
 * chosen account to the wallet list goes through identity-manager's
 * `wallet:add-ledger-wallet` handler, next to the other wallet-list
 * mutations.
 *
 * Discovery is the core's `ledger.accounts` (core-accounts.js; freedom-core
 * design 0016, LDG-3), which also checks the unmatched Ledger records and
 * keeps each result itself.
 *
 * The chrome's report and Cancel for the hash-only warning over a tab
 * (hash-only-warning.js; freedom-core design 0016, Q23; LDG-3's PR 11) are
 * registered here too.
 */

const { ipcMain } = require('electron');
const { registerHashOnlyIpc } = require('./hash-only-warning');

/** The Ledger records no device has matched, with their checks, to compare. */
function uncheckedRecords() {
  const { getLedgerRecordsToCheck } = require('../../identity-manager');
  return JSON.stringify(
    getLedgerRecordsToCheck().map(({ index, addressCheck }) => [index, addressCheck])
  );
}

function registerLedgerIpc() {
  registerHashOnlyIpc(ipcMain);

  // Requires an attached, unlocked device with the Ethereum app open;
  // errors carry a stable LEDGER_* code the renderer turns into
  // instructions ("plug it in", "open the app", …). The connect screen
  // polls this while waiting for the user to get the device ready.
  //
  // The connected device also checks the Ledger records no device has
  // matched yet (#1065); the ones it doesn't hold come back as
  // `mismatched`, for the chrome to tell the user, and `updated` says
  // whether any record's check changed (a match included), so the chrome
  // reloads its wallet list. A failed check leaves them as they were and
  // doesn't fail discovery. Each account comes with the scheme and index
  // the chrome adds it by (`ledger.add`).
  ipcMain.handle('ledger:get-accounts', async (_event, options = {}) => {
    try {
      const { discoverAccounts } = require('./core-accounts');
      const before = uncheckedRecords();
      const { accounts, mismatched } = await discoverAccounts(options);
      return { success: true, accounts, mismatched, updated: uncheckedRecords() !== before };
    } catch (err) {
      console.error('[LedgerIPC] Account discovery failed:', err.message);
      return { success: false, error: err.message, code: err.code };
    }
  });
}

module.exports = { registerLedgerIpc };

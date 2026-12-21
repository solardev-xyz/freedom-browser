'use strict';

/**
 * What of account `record` the intent journal still holds, for the removal's
 * panel to say (Codex round 4 on #1563): its payments still in Payments
 * waiting (it signed them), and for a Safe its activation and its
 * executions, recorded whether or not any was sent yet. None of
 * it blocks the removal, and none of it goes with it: Held payments still
 * sends each again by its bytes, and replaces a payment once its account is
 * added again (intent-ipc.js `replacementAccountOf`, by its address). A journal
 * that can't answer throws.
 */
async function heldWorkOf(record) {
  const store = require('./intent-store').getIntentStore();
  await store.ready;
  // Payments waiting's own rule (intent-ipc.js `waitingIntents`): a payment
  // a receipt shows mined no longer waits (Codex round 5 on #1563).
  const waiting = new Set(((await require('./intent-ipc').waitingIntents()) || []).map((intent) => intent.intentId));
  const held = ((await store.held()) || []).filter((intent) => waiting.has(intent?.intentId));
  if (record.type !== 'safe') {
    // A vault account whose signing key isn't known now (locked, or a path
    // the vault refuses): its payments can't be told apart, so their count
    // is unknown (null), never the stored address's (Codex's ninth look at
    // #1566).
    if (record.signsKnown === false) return { payments: null, activation: false, executions: 0 };
    return { payments: held.filter((intent) => sameAddress(intent?.sender, record.address)).length, activation: false, executions: 0 };
  }
  const { deployIntentKey, DEPLOY_CHAIN_ID } = require('./safe/core-accounts');
  const deploy = deployIntentKey(DEPLOY_CHAIN_ID, record.address);
  return {
    payments: 0,
    activation: held.some((intent) => intent?.context?.key === deploy),
    executions: held.filter((intent) => /^safe-exec:/.test(intent?.context?.key ?? '') && sameAddress(intent?.fields?.to, record.address)).length,
  };
}

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

module.exports = { heldWorkOf };

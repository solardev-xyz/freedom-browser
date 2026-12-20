'use strict';

/**
 * What of account `record` the intent journal still holds, for the removal's
 * panel to say (Codex round 4 on #1563): its payments not yet through (it
 * signed them), and for a Safe its activation and its executions. None of
 * it blocks the removal, and none of it goes with it: Held payments still
 * sends each again by its bytes, and replaces a payment once its account is
 * added again (intent-ipc.js `signerIndexOf`, by its address). A journal
 * that can't answer throws.
 */
async function heldWorkOf(record) {
  const store = require('./intent-store').getIntentStore();
  await store.ready;
  const held = (await store.held()) || [];
  if (record.type !== 'safe') {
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

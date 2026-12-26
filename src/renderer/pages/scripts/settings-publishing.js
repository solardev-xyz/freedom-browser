/**
 * Settings → Swarm publishing: the row that says where a storage purchase
 * stands, and which screen its button opens. Loaded before settings.js,
 * which renders it as it is; exported when `module` exists (Jest).
 *
 * One decision for the text and the action (Codex round 27 on #1571): a
 * purchase under way, or one that may have paid, comes first; then main's
 * readiness, whose `action` says whether Storage or the setup is the place
 * to go. Only a figure main asks the user for now (`payable`) is a wait for
 * their payment; a payment main holds back says why (`withheld`, #1571).
 */

/**
 * Where main's readiness sends the user when it can't publish: 'storage'
 * for storage that exists (ready, a batch not usable yet, or one that can't
 * take uploads: its `action`), 'setup' otherwise. One decision for Settings
 * and the Publish page (Codex round 28); loaded before both scripts.
 */
function publishingRoute(readiness) {
  return readiness?.ok || readiness?.key === 'storage-pending' || readiness?.action === 'storage' || readiness?.action === 'unresolved' ? 'storage' : 'setup';
}

function describePublishingRow(setupState) {
  const readiness = setupState?.readiness || {};
  const op = setupState?.operation;
  const setup = (text) => ({ text, action: 'setup' });
  if (op?.phase === 'approving') return setup('Waiting for you to approve the purchase in the approvals panel.');
  if (op?.withheld) return setup(op.notice || "Freedom is still setting up this node's wallet.");
  if (op?.phase === 'awaiting-funds' && op.payable === true) return setup('Waiting for your payment to the Swarm node.');
  // A purchase still being priced says so, never readiness in its place.
  if (op?.phase === 'quoting' || op?.phase === 'awaiting-funds') return setup('Freedom is getting a price for the purchase.');
  if (op?.phase === 'executing') return setup({ deposit: 'Topping up the deposit…', extend: 'Extending storage…' }[op.request?.kind] ?? 'Buying storage…');
  if (op?.phase === 'confirming') return setup('Freedom is checking the storage your node bought.');
  if ((op?.phase === 'failed' || op?.phase === 'cancelled') && op.outcome !== 'nothing-sent') {
    return setup('A payment of the last purchase may have gone out. Publishing setup shows what Freedom recorded of it.');
  }
  // Bought on the node's answer, not usable now: its batch is Storage's to
  // show, never a plan's (Codex round 28).
  if (op?.phase === 'done' && op.request?.kind === 'buy' && op.result?.batchId && !readiness.ok) {
    // Its own words: readiness's may still be from before it (round 29).
    return { text: 'Your node answered that it bought storage. Storage shows the batch as your node lists it.', action: 'storage' };
  }
  // Readiness: storage that works, or a batch that exists, is Storage's.
  if (publishingRoute(readiness) === 'storage') return { text: readiness.message, action: 'storage' };
  return setup(readiness.message || 'Publishing is not set up.');
}

/** The row's text alone. */
function describePublishingStatus(setupState) {
  return describePublishingRow(setupState).text;
}

if (typeof module === 'object' && module.exports) {
  module.exports = { describePublishingRow, describePublishingStatus, publishingRoute };
}

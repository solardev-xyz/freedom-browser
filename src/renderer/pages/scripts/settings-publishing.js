/**
 * Settings → Swarm publishing: the line that says where a storage purchase
 * stands. Loaded before settings.js, which uses it; exported when `module`
 * exists (Jest).
 *
 * Only a figure main asks the user for now (`payable`) is a wait for their
 * payment; a payment main holds back says why (`withheld`, #1571).
 */

function describePublishingStatus(setupState) {
  const readiness = setupState?.readiness || {};
  const op = setupState?.operation;
  if (op?.phase === 'approving') return 'Waiting for you to approve the purchase in the approvals panel.';
  if (op?.withheld) return op.notice || "Freedom is still setting up this node's wallet.";
  if (op?.phase === 'awaiting-funds' && op.payable === true) return 'Waiting for your payment to the Swarm node.';
  if (op?.phase === 'executing') return 'Buying storage…';
  if (op?.phase === 'confirming') return 'Your storage is bought. The Swarm network is confirming it.';
  return readiness.message || 'Publishing is not set up.';
}

if (typeof module === 'object' && module.exports) {
  module.exports = { describePublishingStatus };
}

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
  if (op?.phase === 'executing') return { deposit: 'Topping up the deposit…', extend: 'Extending storage…' }[op.request?.kind] ?? 'Buying storage…';
  if (op?.phase === 'confirming') return 'Your storage is bought. The Swarm network is confirming it.';
  if ((op?.phase === 'failed' || op?.phase === 'cancelled') && op.outcome !== 'nothing-sent') {
    return 'A payment of the last purchase may have gone out. Publishing setup says where to check.';
  }
  return readiness.message || 'Publishing is not set up.';
}

/**
 * Whether the purchase main shows outranks readiness on this row: one under
 * way, or one that ended after a payment may have gone out (#1571).
 */
function publishingOperationFirst(setupState) {
  const op = setupState?.operation;
  if (!op) return false;
  if (['quoting', 'awaiting-funds', 'approving', 'executing', 'confirming'].includes(op.phase)) return true;
  return (op.phase === 'failed' || op.phase === 'cancelled') && op.outcome !== 'nothing-sent';
}

if (typeof module === 'object' && module.exports) {
  module.exports = { describePublishingStatus, publishingOperationFirst };
}

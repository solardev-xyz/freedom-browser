/**
 * An uncertain failure whose swap may still land, within its check time
 * (publish-setup-service.js `checkUntil`): the user checks the node wallet's
 * balances before paying again, and the screens offer no top-up meanwhile.
 */
export function swapCheckPending(op, at = Date.now()) {
  return (
    op?.phase === 'failed' &&
    op.uncertain === true &&
    op.check === 'wallet' &&
    Number.isFinite(op.checkUntil) &&
    at < op.checkUntil
  );
}

/**
 * A swap of xDAI for xBZZ from the node's wallet that may still land
 * (publish-setup-service.js `pendingSwap`, kept by wallet and across a
 * restart): until it shows in the balances, or its hold ends, the user checks
 * the node wallet before paying again, and no top-up is offered.
 */
export function swapHeld(state, at = Date.now()) {
  const pending = state?.pendingSwap;
  // Main holds through `until` itself (its age <= the hold).
  return Boolean(pending) && Number.isFinite(pending.until) && at <= pending.until;
}

/**
 * A top-up that may still land, still within its hold: main's flag, or its
 * end time passed on a quiet node before the next state arrives.
 */
export function topUpHeld(pendingDeposit, at = Date.now()) {
  if (!pendingDeposit) return false;
  // Confirmed landed, and the balance shown was read before that: it can't
  // show it, so nothing is offered from it, past any deadline.
  if (pendingDeposit.landed && pendingDeposit.awaitingRead) return true;
  if (pendingDeposit.expired) return false;
  return !Number.isFinite(pendingDeposit.until) || at <= pendingDeposit.until;
}

/** When the screen should look again: the earliest hold end ahead, or null. */
export function nextHoldEnd(state, at = Date.now()) {
  const ends = [state?.pendingSwap?.until, state?.pendingDeposit?.expired ? null : state?.pendingDeposit?.until]
    .filter((end) => Number.isFinite(end) && end >= at);
  return ends.length ? Math.min(...ends) : null;
}

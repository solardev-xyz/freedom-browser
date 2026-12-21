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
  // Main's latest hold end of every record on the chequebook (another record
  // may hold past the one that speaks): Top Up waits for it.
  if (pendingDeposit.holdUntil !== undefined) {
    return Number.isFinite(pendingDeposit.holdUntil) && at <= pendingDeposit.holdUntil;
  }
  // Within its hour. Past it, a confirmed top-up whose balance can't show
  // it holds nothing back: the deposit screen says what is known beside a
  // deliberate new top-up.
  if (pendingDeposit.expired) return false;
  return !Number.isFinite(pendingDeposit.until) || at <= pendingDeposit.until;
}

/** When the screen should look again: the earliest hold end ahead, or null. */
export function nextHoldEnd(state, at = Date.now()) {
  const deposit = state?.pendingDeposit;
  const ends = [state?.pendingSwap?.until, deposit?.expired ? null : deposit?.until, deposit?.holdUntil]
    .filter((end) => Number.isFinite(end) && end >= at);
  return ends.length ? Math.min(...ends) : null;
}

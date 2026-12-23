'use strict';

/**
 * How a storage purchase ended, in one of three outcomes, for every screen
 * and the Agent alike (publish-setup-service.js `outcome`, #1571):
 *
 * - 'done': the purchase's own answer confirmed it;
 * - 'nothing-sent': it failed, and the evidence shows that Freedom's chain
 *   bridge let no transfer, swap or batch payment of it out;
 * - 'may-have-gone-out': it failed in any other way. One sentence says so,
 *   with no counts and no account of each attempt: the payment list on
 *   Check Deposit shows each payment and whether it landed.
 */
const NOTHING_SENT = 'Nothing was sent for this purchase.';
const MAY_HAVE_GONE_OUT =
  'A payment for this purchase may have gone out. Check Deposit shows each payment and whether it landed.';

/** The sentence an ended purchase's outcome adds to its reason, or ''. */
function describeOutcome(outcome) {
  if (outcome === 'nothing-sent') return NOTHING_SENT;
  if (outcome === 'may-have-gone-out') return MAY_HAVE_GONE_OUT;
  return '';
}

module.exports = { NOTHING_SENT, MAY_HAVE_GONE_OUT, describeOutcome };

'use strict';

/**
 * How a storage purchase ended, in one of three outcomes, for every screen
 * and the Agent alike (publish-setup-service.js `outcome`, #1571):
 *
 * - 'done': the purchase's own answer confirmed it;
 * - 'nothing-sent': it failed, and the evidence shows that Freedom's chain
 *   bridge let no transfer, swap or batch payment of it out;
 * - 'may-have-gone-out': it failed (or was cancelled) in any other way. One
 *   sentence says so, with no counts and no account of each attempt, and
 *   points to where each kind of payment shows: Check Deposit lists top-ups
 *   and swaps, and Storage shows storage the node bought.
 */
const NOTHING_SENT = 'Nothing was sent for this purchase.';
const MAY_HAVE_GONE_OUT =
  'A payment for this purchase may have gone out: Check Deposit lists top-ups and swaps, and Storage shows storage you bought.';

module.exports = { NOTHING_SENT, MAY_HAVE_GONE_OUT };

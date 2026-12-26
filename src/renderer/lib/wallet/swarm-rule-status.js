/**
 * A site's Swarm rule as a reading of its permission shows it
 * (freedom-cored 0.49.0, freedom-core #753: the feed and signing rules cover
 * only the publisher identity each was turned on for), one status for every
 * screen that shows a rule: the permission screen's switches and reasons,
 * its identity notes, and the connection banner's badge.
 *
 * - `off`, or `on`;
 * - for a feed or signing rule that is on: `unconfirmed` where the core
 *   can't tell now (`feedsSignerMatches` or `signingSignerMatches` omitted:
 *   the vault locked), `no-publisher` where it covers none (saved with no
 *   publisher recorded), or `other-publisher` where it covers one the site
 *   doesn't sign with now. The last two answer nothing, so the site asks.
 */
export function swarmRuleStatus(permission, type) {
  if (permission?.autoApprove?.[type] !== true) return 'off';
  if (type !== 'feeds' && type !== 'signing') return 'on';
  const matches = permission[`${type}SignerMatches`];
  if (matches === true) return 'on';
  if (matches === false) return typeof permission[`${type}Signer`] === 'string' ? 'other-publisher' : 'no-publisher';
  return 'unconfirmed';
}

/** Whether a rule may answer for the site: on, or on for a publisher the core can't check now. */
export function swarmRuleAnswers(permission, type) {
  const status = swarmRuleStatus(permission, type);
  return status === 'on' || status === 'unconfirmed';
}

'use strict';

/**
 * What a storage purchase is known to have spent, in words, from main's
 * evidence on the operation (publish-setup-service.js `spend`), for every
 * screen's and the Agent's message alike (#1571):
 *
 * - 'swapped': a swap of it verified on Gnosis Chain;
 * - 'maybe': a write of it reached the node (or is on its way), with
 *   nothing verified: it may have paid network fees or swapped;
 * - 'none': it was never sent to the node.
 */
function describeSpend(spend) {
  if (spend === 'swapped') {
    return 'A swap of xDAI for xBZZ for this purchase is verified on Gnosis Chain; its xBZZ went to your node wallet.';
  }
  if (spend === 'none') return 'Nothing was spent.';
  return "An attempt of this purchase may have reached your Swarm node, which may then have paid network fees or swapped xDAI for xBZZ: check the node wallet's History and Check Deposit before buying again.";
}

module.exports = { describeSpend };

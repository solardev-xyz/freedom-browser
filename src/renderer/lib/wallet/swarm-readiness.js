/**
 * Swarm publishing: view helpers for the setup state.
 *
 * The main process owns readiness and the storage purchase
 * (src/main/swarm/publish-setup-service.js) and pushes its state to the
 * chrome. These pure functions turn that state into what the node card, the
 * setup screen and the storage screen show, so every surface words the same
 * state the same way.
 */

import { formatXbzz } from './browsing-credit.js';

const FUND_ETHSWARM_URL = 'https://fund.ethswarm.org/';
const GNOSIS_CHAIN_ID = 100;

export function formatSwarmMode(mode) {
  switch (mode) {
    case 'full':
      return 'Full';
    case 'light':
      return 'Light';
    case 'ultraLight':
      return 'Ultra-light';
    default:
      return null;
  }
}

/** Storage sizes are decimal, like Swarm's effective-volume table: 1 GB = 1e9 bytes. */
export function formatStorageSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '--';
  if (bytes >= 1e12) return `${Number((bytes / 1e12).toFixed(1))} TB`;
  if (bytes >= 1e11) return `${Math.round(bytes / 1e9)} GB`;
  if (bytes >= 1e9) return `${Number((bytes / 1e9).toFixed(1))} GB`;
  // Below a megabyte, step down rather than round to "0 MB": the smallest
  // batch a site can add (depth 17) holds 44,700 bytes. The thresholds sit at
  // the rounding point so nothing reads "1000 kB" or "1000 B".
  if (bytes >= 999_500) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 999.5) return `${Math.round(bytes / 1e3)} kB`;
  return `${Math.round(bytes)} B`;
}

export function formatDays(days) {
  if (!Number.isInteger(days) || days <= 0) return '--';
  if (days % 365 === 0) return days === 365 ? '1 year' : `${days / 365} years`;
  if (days >= 60 && days % 30 === 0) return `${days / 30} months`;
  if (days === 30) return '1 month';
  return days === 1 ? '1 day' : `${days} days`;
}

export function describePlan(plan) {
  return `Up to ${formatStorageSize(plan.usableBytes)} for ${formatDays(plan.days)}`;
}

/** One entry of the custom size picker (#1257): the depth, then what it holds. */
export function describeSize(size) {
  return `Depth ${size.depth} · up to ${formatStorageSize(size.usableBytes)}`;
}

// What a batch of this depth holds: the setup state's size list covers the
// custom range, the plans their own depths.
function usableBytesFor(depth, { plans = [], sizes = [] }) {
  return (
    sizes.find((s) => s.depth === depth)?.usableBytes ??
    plans.find((p) => p.depth === depth)?.usableBytes ??
    null
  );
}

/**
 * What the armed operation buys, in one line for the pay step. `state` is
 * the setup state (its `plans` and `sizes`).
 */
export function describeOperationTarget(operation, state = {}) {
  const request = operation?.request || {};
  const plans = state?.plans || [];
  const sizes = state?.sizes || [];
  if (request.kind === 'buy') {
    if (request.planId == null && Number.isInteger(request.depth)) {
      const bytes = usableBytesFor(request.depth, { plans, sizes });
      return bytes
        ? `Custom: up to ${formatStorageSize(bytes)} for ${formatDays(request.days)}`
        : 'Custom storage';
    }
    const plan = plans.find((p) => p.id === request.planId);
    return plan
      ? `${plan.title}: up to ${formatStorageSize(plan.usableBytes)} for ${formatDays(plan.days)}`
      : 'Storage plan';
  }
  if (request.kind === 'extend') {
    const bytes = Number.isInteger(request.depth)
      ? usableBytesFor(request.depth, { plans, sizes })
      : null;
    if (bytes && request.days) {
      return `Grow to ${formatStorageSize(bytes)} and add ${formatDays(request.days)}`;
    }
    if (bytes) return `Grow your storage to ${formatStorageSize(bytes)}`;
    return `Keep your storage ${formatDays(request.days)} longer`;
  }
  if (request.kind === 'deposit') {
    const amount = request.amountPlur ? formatXbzz(request.amountPlur) : null;
    return amount
      ? `Add ${amount} xBZZ to the chequebook deposit`
      : 'Top up the chequebook deposit';
  }
  return '';
}

export function describeOperationTitle(operation) {
  switch (operation?.request?.kind) {
    case 'extend':
      return 'Extend Storage';
    case 'deposit':
      return 'Chequebook Deposit';
    default:
      return 'Publish Setup';
  }
}

export function describeExecuting(operation) {
  // Main asks the approvals panel before the node pays for anything
  // (publish-setup-service.js): the decision is there, not here.
  if (operation?.phase === 'approving') {
    return {
      title: 'Approve the Purchase',
      text: 'Approve it in the approvals panel of the window where you chose it. Your Swarm node pays nothing more for it until you do; rejecting it there, or Cancel here, cancels it.',
    };
  }
  if (operation?.phase === 'confirming') {
    return {
      title: 'Almost Ready',
      text: 'Your storage is bought. The Swarm network is confirming it, which takes a moment. You can close this screen.',
    };
  }
  switch (operation?.request?.kind) {
    case 'extend':
      return {
        title: 'Extending Your Storage',
        text: 'Your Swarm node is paying for the extension on Gnosis Chain. This takes about a minute. You can close this screen.',
      };
    case 'deposit':
      return {
        title: 'Topping Up the Deposit',
        text: 'Your Swarm node is moving xBZZ into its chequebook on Gnosis Chain. This takes about a minute. You can close this screen.',
      };
    default:
      return {
        title: 'Activating Your Storage',
        text: 'Your Swarm node is swapping the xDAI for xBZZ and buying your storage on Gnosis Chain. This takes about a minute. You can close this screen.',
      };
  }
}

export function describeDone(operation) {
  const kind = operation?.request?.kind;
  // A Try Again whose earlier attempt proved to have gone through: that
  // attempt is the result, and nothing of this one was sent (#1571).
  if (operation?.result?.supersededBy != null) {
    // Which attempt verified, and that this retry stopped: never that no
    // other payment went out (another attempt may still have paid).
    // All composed by main from the facts as read: which attempt, how many
    // payments are verified, any other that may still land, and what this
    // retry itself spent (its own verified swap, say).
    const result = operation.result;
    const what = kind === 'deposit' ? 'top-up' : 'purchase';
    const which = result.verifiedPayments >= 2
      ? `${result.verifiedPayments} payments of this ${what} are verified on Gnosis Chain`
      : `${result.first === true ? 'The first attempt' : 'An earlier attempt'} of this ${what} is verified on Gnosis Chain`;
    const others = result.othersMayHavePaid === true
      ? ' Another attempt of it may still have paid: Check Deposit lists any payments that may still land.'
      : '';
    const own = typeof operation.spendNote === 'string' && operation.spendNote ? ` ${operation.spendNote}` : '';
    return `${which}, so Freedom stopped this retry.${others}${own}`;
  }
  if (kind === 'deposit') {
    if (operation?.result?.alreadyFull) return 'The chequebook deposit is already full.';
    // The node answered without a transfer of its own (#1571): nothing was
    // added by this request. Whether the deposit already had enough is
    // nothing this says (only a target read, alreadyFull, establishes that).
    if (operation?.result?.nothingSent) {
      return 'The node sent no transfer for this top-up, so it added nothing to the chequebook deposit. Any swap it made first is listed on Check Deposit until Freedom confirms it.';
    }
    const amount = operation?.request?.amountPlur ? formatXbzz(operation.request.amountPlur) : null;
    // A Try Again whose own payment landed beside an earlier verified one:
    // both are said (main counts distinct verified transfers).
    const twice = operation?.result?.verifiedPayments >= 2
      ? ` ${operation.result.verifiedPayments} payments of this top-up are verified on Gnosis Chain, so the deposit got more than one: check it.`
      : '';
    // The node says it sent it, but no verified receipt says so yet (#1571):
    // never "added" before that proof.
    if (operation?.result?.pending) {
      return `Your node started the top-up${amount ? ` of ${amount} xBZZ` : ''}, and it may have been sent, but Freedom hasn't confirmed it on Gnosis Chain yet. Check Deposit lists it while it waits for confirmation.`;
    }
    return (amount
      ? `Added ${amount} xBZZ to the chequebook deposit. It pays for faster downloads and for uploads.`
      : 'The chequebook deposit is topped up. Uploads and faster downloads can pay for bandwidth again.') + twice;
  }
  if (kind === 'extend') return 'Your storage is extended.';
  if (operation?.result?.slow) {
    return 'Your storage is bought, but the Swarm network is still catching up. Publishing may fail for a few more minutes.';
  }
  return 'Your storage is ready. You can publish on Swarm now.';
}

/**
 * The payment request as an EIP-681 URI for wallets that scan it: a plain
 * xDAI transfer of `wei` to `address` on Gnosis Chain.
 */
export function buildPaymentUri(address, wei) {
  return `ethereum:${address}@${GNOSIS_CHAIN_ID}?value=${wei}`;
}

/** fund.ethswarm.org, pre-filled to deliver `xdai` xDAI (and no xBZZ) to `address`. */
export function buildFundUrl(address, xdai) {
  const params = new URLSearchParams({ destination: address, dai: String(xdai), bzz: '0' });
  return `${FUND_ETHSWARM_URL}?${params}`;
}

/**
 * The node card's publishing button: `{ visible, disabled, label, hint,
 * target }`, where `target` is the screen it opens ('setup' or 'storage').
 *
 * @param state  the publish setup state
 * @param credit  browsingCredit.getState() result, if read (#488). Readiness
 *   itself does not block on the `swap-enable` switch, since a small upload
 *   still fits in the peers' free allowance; the ready CTA warns instead.
 */
// Why a payment is held back, as main says it (`withheld`).
const WITHHELD_HINTS = Object.freeze({
  locked: 'Unlock your wallet to go on',
  'setting-up': "Setting up this node's wallet",
  unavailable: "Freedom couldn't read your wallet's address",
});

export function describePublishCta(state, credit = null) {
  const hidden = { visible: false, disabled: true, label: '', hint: '', target: null };
  if (!state) return hidden;
  const mode = state.node?.registryMode;
  if (mode === 'disabled') return hidden;
  const status = state.node?.status;
  if (status !== 'running' && status !== 'error') return hidden;

  const cta = (label, hint, target = 'setup', disabled = false) => ({
    visible: true,
    disabled,
    label,
    hint,
    target,
  });
  // A node Freedom doesn't run (external, or found running on port 1633) is
  // someone else's to fund (#1571): its storage is there to look at only.
  if (mode === 'reused' || mode === 'external') {
    return status === 'running' ? cta('View Storage', "Freedom doesn't run this node: buy storage where it runs", 'storage') : hidden;
  }
  const op = state.operation;
  if (op?.phase === 'approving')
    return cta('Approve the Purchase', 'Waiting for you in the approvals panel');
  if (op?.phase === 'executing') return cta('Buying Storage…', 'This takes about a minute');
  if (op?.phase === 'confirming') {
    return cta('Confirming Storage…', 'The network is confirming your storage');
  }
  // The same rule as the pay step (publish-setup.js `payableQuote`): only a
  // figure main asks for now (`payable`), the wallet short of it.
  if (op?.phase === 'awaiting-funds' && op.payable === true && op.quote?.sufficientFunds === false && /^[1-9]\d*$/.test(String(op.quote.xdaiToSendWei ?? ''))) {
    // The card beside it shows another wallet's balances (the account read
    // since): no figure next to that address; Setup says whom to pay.
    const shown = typeof state.account?.walletAddress === 'string' ? state.account.walletAddress.toLowerCase() : null;
    if (shown !== null && shown !== String(op.quote.walletAddress ?? '').toLowerCase()) {
      return cta('Waiting for Payment', 'Open Setup to pay');
    }
    return cta('Waiting for Payment', `Send ${op.quote.send.display} xDAI to your node`);
  }
  // Held back: why, and no amount (main's `withheld`, #1571).
  if (op?.withheld) {
    return cta('Publishing Setup', WITHHELD_HINTS[op.withheld] ?? WITHHELD_HINTS.unavailable);
  }
  // Storage that works outranks an earlier attempt that did not finish.
  if (op?.phase === 'failed' && state.readiness?.key !== 'ready') {
    return cta('Publishing Setup', 'The last purchase did not finish');
  }

  switch (state.readiness?.key) {
    case 'ready':
      if (credit?.support === 'supported' && credit.swapEnable === false) {
        return cta('Manage Storage', 'Paying peers is off, so large uploads can stall', 'storage');
      }
      return cta('Manage Storage', 'View and extend your storage', 'storage');
    case 'storage-pending':
      return cta('Manage Storage', 'New storage is reaching the network', 'storage');
    case 'needs-storage':
      return cta('Set Up Publishing', 'Buy storage to publish on Swarm');
    case 'checking': {
      // Ant is still looking for storage this wallet bought before (#510,
      // /health.walletScan). That can take minutes, so the card opens setup,
      // where the full message lives, and shows the progress Ant reports.
      const { rediscovery, progress } = state.readiness;
      const done = Number.isInteger(progress) ? ` ${progress}%` : '';
      if (rediscovery === 'retrying') {
        return cta('Publishing Setup', `Looking for your existing storage…${done} (retrying)`);
      }
      if (rediscovery === 'running') {
        return cta('Publishing Setup', `Looking for your existing storage…${done}`);
      }
      return cta('Checking Node Status…', '', 'setup', true);
    }
    case 'chain-syncing':
      return cta('Publishing Setup', 'Connecting to Gnosis Chain…');
    case 'connecting':
      return cta('Publishing Setup', 'Connecting to peers…');
    case 'error':
      return cta('Publishing Setup', 'The Swarm node reported an error');
    default:
      return cta('Publishing Setup', '');
  }
}

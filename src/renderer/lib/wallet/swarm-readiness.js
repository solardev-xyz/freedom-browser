/**
 * Swarm publishing: view helpers for the setup state.
 *
 * The main process owns readiness and the storage purchase
 * (src/main/swarm/publish-setup-service.js) and pushes its state to the
 * chrome. These pure functions turn that state into what the node card, the
 * setup screen and the storage screen show, so every surface words the same
 * state the same way.
 */

import { formatXbzz, creditTier } from './browsing-credit.js';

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

/**
 * How long a postage batch has left, from its TTL in seconds (> 0). Every
 * unit is rounded down, so it never reads as more time than is left; under a
 * week the hours stand next to the days, so a 2-day batch bought a minute
 * ago reads "1 day 23 hours", not "1 day" (#1609).
 */
export function formatTimeLeft(seconds) {
  const count = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const days = Math.floor(seconds / 86_400);
  if (days >= 7) return count(days, 'day');
  const hours = Math.floor((seconds % 86_400) / 3_600);
  if (days > 0) return hours > 0 ? `${count(days, 'day')} ${count(hours, 'hour')}` : count(days, 'day');
  if (hours > 0) return count(hours, 'hour');
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? count(minutes, 'minute') : 'less than a minute';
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

// What the node last said of a batch it bought (main's `result.seen`), while
// Freedom checks it and once it stopped: the node's report, never a
// diagnosis.
const SEEN_WHILE_CHECKING = Object.freeze({
  unlisted: "your node doesn't list it yet",
  pending: 'your node lists it as not usable yet',
  unreadable: "Freedom couldn't read your node's storage just now",
});
const SEEN_AT_END = Object.freeze({
  usable: 'your node reported it usable',
  full: 'your node reports it has no room left',
  'not-propagating': "your node reports it isn't propagating it",
  unlisted: "your node didn't list it when Freedom last checked",
  pending: 'your node listed it as not usable yet when Freedom last checked',
  unreadable: "Freedom couldn't read your node's storage when it last checked",
});

export function describeExecuting(operation) {
  // Main asks the approvals panel before the node pays for anything
  // (publish-setup-service.js): the decision is there, not here.
  if (operation?.phase === 'approving') {
    return {
      title: 'Review the Purchase',
      text: 'Review it in the approvals panel of the window where you chose it. Your Swarm node pays nothing more for it unless you approve it there; rejecting it there, or Cancel here, cancels it.',
    };
  }
  if (operation?.phase === 'confirming') {
    // Freedom checks the batch with the node and says what it saw last,
    // nothing before a read (Codex round 27).
    const seen = SEEN_WHILE_CHECKING[operation.result?.seen] ?? 'nothing read yet';
    return {
      title: 'Checking Your Storage',
      text: `Your node answered that it bought this storage. Freedom is checking it with your node: ${seen}. You can close this screen.`,
    };
  }
  // Main checks the node and its payer before it sends anything: nothing
  // here says a payment is under way.
  switch (operation?.request?.kind) {
    case 'extend':
      return {
        title: 'Extending Your Storage',
        text: 'Freedom is checking your Swarm node and sending it the extension. This takes about a minute. You can close this screen.',
      };
    case 'deposit':
      return {
        title: 'Topping Up the Deposit',
        text: 'Freedom is checking your Swarm node and sending it the top-up. This takes about a minute. You can close this screen.',
      };
    default:
      return {
        title: 'Activating Your Storage',
        text: 'Freedom is checking your Swarm node and sending it the purchase. This takes about a minute. You can close this screen.',
      };
  }
}

// A purchase its own answer confirmed (#1571): main composes what that
// answer and the payment list say now (publish-setup-service.js).
// A buy's chequebook deposit that Freedom didn't let through, and why.
const SETTLEMENT_AT_END = {
  withheld: "Freedom didn't let its chequebook deposit through: what the purchase was approved for changed.",
  unconfirmed: "Freedom didn't let its chequebook deposit through: it couldn't confirm the deposit was still due.",
};

export function describeDone(operation, state = null) {
  const kind = operation?.request?.kind;
  if (kind === 'deposit') {
    if (operation?.result?.alreadyFull) return "Your node's figures show the chequebook deposit at its target.";
    // No transfer went through Freedom's bridge for it: that, and where any
    // other payment of it shows. Whether the deposit already had enough is
    // nothing this says (only a target read, alreadyFull, establishes that).
    if (operation?.result?.noTransfer) {
      return 'Your node answered the top-up without a transfer through Freedom.';
    }
    const amount = operation?.request?.amountPlur ? formatXbzz(operation.request.amountPlur) : null;
    // The node's answer, with no verified receipt yet: never "added". Its
    // transfer is listed with the result (describeTransactions).
    if (operation?.result?.pending) {
      return `Your node answered the top-up${amount ? ` of ${amount} xBZZ` : ''}. Freedom hasn't verified its transfer yet.`;
    }
    // A verified credit, and only that: whether the deposit is at its target,
    // or peers are paid, is for the figures and settings that say so.
    return amount
      ? `Freedom verified a credit of ${amount} xBZZ to the chequebook deposit.`
      : "Freedom verified the top-up's credit to the chequebook deposit. Check Deposit shows the balance of the account read now: match its chequebook with this result's.";
  }
  if (kind === 'extend') return 'Your storage is extended.';
  // Bought on its own answer: what the node last reported of it, or that
  // Freedom couldn't confirm it (#1571, Codex round 27). Never a failure to
  // buy again on.
  const seen = SEEN_AT_END[operation?.result?.seen] ?? "Freedom couldn't confirm it is usable";
  // What to do now comes from readiness now, not from that report.
  const now = state?.readiness?.key === 'ready' ? 'You can publish on Swarm now.' : 'Storage shows whether it can be used.';
  // Its chequebook deposit, when Freedom let none through (Codex round 38).
  const settlement = SETTLEMENT_AT_END[operation?.result?.settlement] ?? null;
  return [`Your storage is bought; ${seen}.`, settlement, now].filter(Boolean).join(' ');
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
    return status === 'running' ? cta('View Storage', "Freedom doesn't buy storage for a node it doesn't run", 'storage') : hidden;
  }
  const op = state.operation;
  if (op?.phase === 'approving')
    return cta('Review the Purchase', 'Waiting for you in the approvals panel');
  if (op?.phase === 'executing') {
    const doing = { deposit: 'Topping Up the Deposit…', extend: 'Extending Storage…' }[op.request?.kind] ?? 'Buying Storage…';
    return cta(doing, 'This takes about a minute');
  }
  if (op?.phase === 'confirming') {
    return cta('Checking Storage…', 'Freedom is checking your new storage');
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
    return cta('Waiting for Payment', `Send ${op.quote.send.display} xDAI to your node (rounded up to the cent)`);
  }
  // Held back: why, and no amount (main's `withheld`, #1571).
  if (op?.withheld) {
    return cta('Publishing Setup', WITHHELD_HINTS[op.withheld] ?? WITHHELD_HINTS.unavailable);
  }
  // A purchase still being priced says so, never a fresh buy hint in its
  // place (Codex round 28).
  if (op?.phase === 'quoting' || op?.phase === 'awaiting-funds') {
    return cta('Publishing Setup', 'Freedom is getting a price for the purchase');
  }
  // An ended purchase that may have sent a payment says so, whatever else
  // is ready; one that sent nothing gives way to storage that works.
  if ((op?.phase === 'failed' || op?.phase === 'cancelled') && op.outcome !== 'nothing-sent') {
    return cta('Publishing Setup', 'A payment of the last purchase may have gone out');
  }
  if (op?.phase === 'failed' && state.readiness?.key !== 'ready') {
    return cta('Publishing Setup', 'The last purchase failed; nothing was sent');
  }
  // Bought on its own answer, and readiness now says it can't publish: no
  // new plan offered for it, and nothing said of it but where to look.
  if (op?.phase === 'done' && op.request?.kind === 'buy' && op.result?.batchId && !state.readiness?.ok) {
    return cta('Manage Storage', 'Storage shows your new batch as your node lists it', 'storage');
  }

  switch (state.readiness?.key) {
    case 'ready': {
      // The credit's tier as the card decides it (creditTier), never the
      // raw switch: a switch still changing says nothing yet, and one that
      // reads off beside a paying report is no tier (Codex round 28).
      const tier = credit && !credit.toggle?.inProgress ? creditTier(credit, { level: 'none', balanceCurrent: false }) : null;
      if (tier?.reason === 'switch-off') {
        return cta('Manage Storage', 'Paying peers is off, so large uploads can stall', 'storage');
      }
      return cta('Manage Storage', 'View and extend your storage', 'storage');
    }
    case 'storage-pending':
      // The node's report: a batch still propagating takes uploads (ok); one
      // without the flag may be new or rejected, so neither is said.
      return state.readiness.ok
        ? cta('Manage Storage', 'Uploads wait until your new batch is usable', 'storage')
        : cta('Manage Storage', "A batch isn't usable yet", 'storage');
    case 'needs-storage':
      // Where it opens, as main decided it once (`action`): a batch that
      // exists is Storage's; the rest open the setup. The hints state what
      // was observed, never that the user needs to, or needn't, pay (Codex
      // rounds 29, 30, 35).
      if (state.readiness.action === 'storage') return cta('Manage Storage', 'None of your storage can be used now', 'storage');
      if (state.readiness.action === 'check-scan') return cta('Publishing Setup', "The node couldn't finish looking for storage this wallet owns");
      if (state.readiness.action === 'unresolved') return cta('Manage Storage', "A purchase may have been paid: Freedom can't confirm a batch", 'storage');
      return cta('Set Up Publishing', 'Your node lists no storage now');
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

/**
 * Publish Setup Service
 *
 * The main process's single source of truth for Swarm publishing: whether
 * this profile's node can publish right now, and, when it cannot, the one
 * purchase that gets it there. It replaces the Bee-era renderer checklist
 * (fund xDAI, switch to light mode, wait for the chequebook, swap for xBZZ,
 * buy stamps), which each window ran separately, inferring progress from
 * Bee-shaped signals.
 *
 * Funding is node-side, as in AntDrive: the user sends plain xDAI to the node
 * wallet, and the node quotes, swaps xDAI for xBZZ, buys and registers the
 * batch, and funds its chequebook (see ant-storage-api.js). Freedom's part:
 *
 *   - Readiness, from `/health.chainReady`, `/health.walletScan`, `/node`,
 *     `/readiness` and usable `/stamps`, plus the settlement deposit and
 *     node wallet balances while a surface that shows them is on screen.
 *   - The armed operation: a buy, an extend or a deposit top-up the user
 *     chose. A top-up refills the deposit to the node's target or, on Ant
 *     releases with freedom-hq/ant#126, adds an amount the user picked.
 *     While it waits for funds it re-quotes every few seconds, and the
 *     first quote with `sufficientFunds` fires the write route exactly once.
 *     It lives here rather than in a window, so closing the screen does not
 *     drop it.
 *   - The approval of what it spends. The sidebar only chooses the
 *     operation: the node is told to pay only once the user approves it in
 *     the approvals panel of the window that chose it (freedom-core design
 *     0011; wallet-approvals.js `confirmStorage`), with main's record of
 *     the purchase from the node's first price. A later price that would
 *     take more xDAI or xBZZ than was approved asks again; a rejection drops
 *     the operation, and nothing is spent.
 *   - The node restart the user can ask for to recover a failed or stuck
 *     node: one restart, from main, instead of one per chrome window.
 *
 * The setup screen, the node card, the settings row, freedom://publish and
 * the swarm provider all read this state. Renderers get it pushed on
 * `swarm:setup-state`.
 */

const { ipcMain } = require('electron');
const log = require('../logger');
const IPC = require('../../shared/ipc-channels');
const antStorageApi = require('./ant-storage-api');
const { usableBytesForDepth } = require('./batch-sizes');
const {
  parseWalletScan,
  isWalletScanFinished,
  walletScanPercent,
  mayRediscoverUnreported,
} = require('./ant-wallet-scan');
const {
  isUsableStamp,
  isPendingStamp,
  isPropagatingStamp,
  isFullImmutableStamp,
} = require('./swarm-service');

// A batch uploads can stamp: usable, and not an immutable one that is full
// (the core's batch choice skips those, so counting them would say "ready"
// while every publish fails for want of a batch).
function hasRoom(batch) {
  return isUsableStamp(batch) && !isFullImmutableStamp(batch);
}

const GNOSIS_CHAIN_ID = 100;

// AntDrive's tiers (nodes/ant examples/ios-drive, DriveModels.swift), sized
// by Swarm's own effective volume for each depth (batch-sizes.js, #1257)
// rather than AntDrive's rounder 100 MB / 1 GB / 5 GB.
const definePlan = (id, title, depth, days) =>
  Object.freeze({ id, title, depth, days, usableBytes: usableBytesForDepth(depth) });
const PLANS = Object.freeze([
  definePlan('starter', 'Starter', 20, 30),
  definePlan('advanced', 'Advanced', 21, 180),
  definePlan('plus', 'Plus', 22, 365),
]);
const EXTEND_DAYS = Object.freeze([30, 90, 180, 365]);
// The sizes a batch can be bought at or grown to outside the plans (#1257):
// depth 19 (about 112 MB) to 28 (about 1 TB). Below 19 a batch holds a few
// megabytes at most; each step up doubles the price.
const MIN_SIZE_DEPTH = 19;
const MAX_SIZE_DEPTH = 28;
const SIZES = Object.freeze(
  Array.from({ length: MAX_SIZE_DEPTH - MIN_SIZE_DEPTH + 1 }, (_, i) => {
    const depth = MIN_SIZE_DEPTH + i;
    return Object.freeze({ depth, usableBytes: usableBytesForDepth(depth) });
  })
);

const REQUOTE_MS = 6_000;
const WATCH_REFRESH_MS = 15_000;
const STARTUP_REFRESH_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;
const READINESS_MAX_AGE_MS = 2_000;
const STATE_MAX_AGE_MS = 5_000;
const FUNDING_TX_POLL_MS = 4_000;
// After a buy, how often and how long to wait for the node to call the new
// batch usable: storer peers only accept its stamps once they have synced
// its creation.
const CONFIRM_POLL_MS = 3_000;
const CONFIRM_TIMEOUT_MS = 10 * 60_000;
const FUNDING_TX_TIMEOUT_MS = 15 * 60_000;
// antd's chain init has no timeout of its own. After this long the setup
// screen suggests checking the Gnosis RPC or restarting the node.
const CHAIN_INIT_SLOW_MS = 3 * 60_000;
// The longest a purchase or an extension may run, in days.
const MAX_STORAGE_DAYS = 3650;
// Ant's background batch rediscovery (#510, ant-wallet-scan.js): while it
// runs, an empty `/stamps` does not mean the wallet owns no storage. A node
// that reports `/health.walletScan` (Ant v0.5.59+) is held until it says
// `done` or `confirming`, however long a scan that moves takes (one that
// stops moving is bounded by SCAN_STALL_MAX_MS). A node that may be
// rediscovering without reporting it (Ant v0.5.58, or a `walletScan` state
// this release does not know) is held for at most this long after the node
// started, and only if Freedom spawned it: an external node's start time is
// unknown here, and it may have finished long ago. Neither holds a wallet
// that never sent a transaction, which owns nothing to rediscover. Before #484, the first scan of a wallet
// with history took 15-25 minutes behind a range-capped RPC; past this the
// fallback stops guessing rather than keep the user from buying for good.
const REDISCOVERY_MAX_WAIT_MS = 30 * 60_000;
// After this long the fallback's message says the first check can take a while.
const REDISCOVERY_SLOW_MS = 2 * 60_000;
// A reported scan that keeps failing (`retrying`, with no block read since)
// for this long is not going to finish on its own: a Gnosis RPC set short of
// a quorum, or a dead logs endpoint. antd's own retry backs off to 5
// minutes, so this is several failed attempts. Past it the hold is released,
// with a message saying the check did not finish, rather than keep the user
// from storage plans for the whole session. The clock starts when Freedom
// first sees the scan failing, not when antd started retrying: `/health`
// carries no timestamp for that, and the service only probes while a
// surface (publish setup, storage, the node card) is watching. A scan that failed
// unwatched for hours therefore still holds for up to this long once a
// surface opens; the bound is a ceiling on what Freedom has seen, not on
// the scan's own age.
const SCAN_STALL_MAX_MS = 30 * 60_000;

const QUOTING_PHASES = new Set(['quoting', 'awaiting-funds']);
// While the approvals panel asks the user to approve what the next write
// spends: no quotes run, and nothing is written.
const APPROVING_PHASE = 'approving';
// The phases a payment from the Freedom wallet can be followed in.
const TRACKING_PHASES = new Set([...QUOTING_PHASES, APPROVING_PHASE]);
// The surface name the chrome's setup screen watches under (publish-setup.js).
const SETUP_SCREEN_SURFACE = 'publish-setup';

// An RPC's refusal of a send, before anything went out.
// A receipt that says the transaction failed: status 0x0, in any of Ant
// v0.5.81's reverted_message forms (tx.rs). Ant counts any status but 0x1
// as reverted, and writes one the RPC left out as "" ("transaction
// reverted: "), which proves nothing.
const MINED_FAILED_BODY = String.raw`(?:rpc: )?transaction (?:reverted: 0x0+\b|(?:ran out of gas|reverted after using)\b[^(]*\(receipt status 0x0+\))`;
const MINED_FAILED = new RegExp(`(?:^|: )${MINED_FAILED_BODY}`, 'i');
/** Mined and failed at that step itself. */
function minedFailureAt(message, step) {
  return new RegExp(`(?:^|: )${step}: ${MINED_FAILED_BODY}`, 'i').test(message);
}
// A step that only reads: a refusal phrase in its error is no send refused.
const READ_STEP = /^(?:read|verify|check) /;
// "already known" is not one: the transaction is pending already, as
// freedom-core's broadcast.rs classifies it (ambiguous).
const SEND_REFUSED =
  /insufficient funds|nonce too low|replacement transaction underpriced|intrinsic gas too low|gas required exceeds|exceeds block gas limit/i;
// Ant v0.5.81's own pre-write refusals, word for word, each in the shape
// its json_error writes (`{ code: <status>, message }`): ant-gateway
// chain.rs busy() and the chequebook catch-up answer, error.rs
// chain_initializing(). Nothing else counts, so a gateway's own message
// that happens to read alike can't send a write again.
const ANT_PRE_WRITE_REFUSALS = Object.freeze({
  409: ['another on-chain operation of this node is in progress; retry when it finishes'],
  503: [
    'chain init in progress; retry shortly',
    "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes",
  ],
});
function isAntPreWriteRefusal(res) {
  const known = ANT_PRE_WRITE_REFUSALS[res?.status];
  return Boolean(known) && res.data?.code === res.status && known.includes(res.data?.message);
}
const SWAP_PENDING_MESSAGE =
  "A swap of xDAI for xBZZ your node started may still be on its way, and unchanged balances can still mean it is pending. A purchase or top-up that needs another swap can start once Freedom confirms the first, or 15 minutes after it started.";
const TRANSFER_REVERTED_PLAIN_MESSAGE = "The top-up's transfer reverted on Gnosis Chain, so it added nothing.";
const TRANSFER_REVERTED_MESSAGE =
  'The top-up\'s transfer reverted on Gnosis Chain, so it added nothing; the balance that seemed to show it came from elsewhere.';
const LANDED_DEPOSIT_MESSAGE =
  "Your last top-up landed, and Freedom is reading the chequebook balance again to show it. Another top-up can start once the balance shows it, or within the hour if it doesn't.";
const PENDING_DEPOSIT_MESSAGE =
  'Your last top-up may still be on its way. Check the chequebook deposit: another top-up is possible once Freedom confirms the first, or after 15 minutes.';
// Try Again on a top-up repeats it (its `retryOf`): these say how the attempt
// it repeats stands.
const RETRY_EARLIER_PENDING_NOTE =
  'The earlier top-up you retried may still land: check the chequebook deposit before you try again.';
const RETRY_EARLIER_LANDED_UNCERTAIN_MESSAGE =
  "The earlier top-up you retried has landed. Whether this retry went through too isn't known yet: check the chequebook deposit before you add more.";
const RETRY_EARLIER_LANDED_MESSAGE =
  'The top-up you are retrying has landed, so there is nothing to try again. The balance may take a moment to show it.';
const RETRY_NOT_SENT_EARLIER_PENDING_MESSAGE =
  "This retry wasn't sent. An earlier top-up it repeats may still land: check the chequebook deposit before you try again.";
const RETRY_EARLIER_UNDONE_MESSAGE =
  "The earlier top-up you retried turned out to add nothing, and this retry wasn't sent either. Try again to top up.";
const TRANSFER_REPORTED_REVERTED_MESSAGE =
  "Your Swarm node says the top-up's transfer reverted on Gnosis Chain, but Freedom couldn't verify that, so it may still have landed. Check the chequebook deposit before you top up again.";
const PENDING_AND_LANDED_MESSAGE =
  "Your last top-up may still be on its way, and an earlier one landed that the balance doesn't show yet. Check the chequebook deposit: another top-up can start once the balance shows them, or within the hour if it doesn't.";
const DEPOSIT_AMBIGUOUS_MESSAGE =
  "Freedom couldn't tell whether the top-up went through. Check the chequebook deposit before you top it up again.";
const RESIZE_FAILED_AFTER_TOPUP_MESSAGE =
  "The top-up went through, but making the storage bigger failed, so its size didn't change. Check the batch in Storage before paying again.";
const RESIZE_UNCONFIRMED_MESSAGE =
  "The top-up went through. Making the storage bigger may still go through, but it wasn't confirmed. Storage may show the old size for a while, even after a restart: check the batch again later before paying again.";
const REGISTRATION_FAILED_MESSAGE =
  "The payment went through, but your Swarm node couldn't save the new storage. Restart the node and let it find your storage before you buy again.";
const UNCERTAIN_MESSAGE =
  "Gnosis Chain didn't confirm the payment, so it may still go through. Your Swarm node may not list it by itself, and an empty list while it is pending proves nothing: restart the node and let it finish looking for your storage before you buy again.";

const APPROVAL_LIMITED_MESSAGE =
  'Too many approvals are waiting in the approvals panel. Answer them, then try again.';
const APPROVAL_FAILED_MESSAGE = 'Freedom could not ask you to approve this purchase. Try again.';
const NOT_APPROVED_MESSAGE = 'Freedom has no approval for this purchase. Try again.';
const UNREADABLE_PRICE_MESSAGE = 'The Swarm node returned a price Freedom could not read.';
const OWNER_GONE_MESSAGE =
  'The window where you chose this purchase closed before Freedom sent it. Nothing was spent.';
const OWNER_GONE_AFTER_WRITE_MESSAGE =
  'The window where you chose this purchase closed while Freedom was trying it again, so it stopped. The first attempt may already have swapped xDAI for xBZZ or paid network fees: check your Swarm node wallet before buying again.';
/** Why a purchase stopped when its window closed: nothing sent, or a retry stopped after a write. */
function ownerGoneMessage(op) {
  return op?.dispatched ? OWNER_GONE_AFTER_WRITE_MESSAGE : OWNER_GONE_MESSAGE;
}
const BRIDGE_UNCERTAIN = /Broadcast outcome uncertain; reconcile the signed transaction/;
const BRIDGE_UNCERTAIN_STORAGE_MESSAGE =
  "The payment may have gone through, but it wasn't confirmed, and your Swarm node doesn't list storage from an unconfirmed payment by itself. Restart the node and let it finish looking for your storage before you buy again.";
const DEPOSIT_UNCONFIRMED_MESSAGE =
  "Freedom couldn't confirm the top-up: a transfer of that amount may have reached your chequebook. Check its deposit before topping up again.";
const BATCH_CHANGED_MESSAGE =
  "This storage is no longer one of your Swarm node's batches as it was, so Freedom didn't pay for it.";
const LIST_UNREADABLE_MESSAGE =
  "Freedom couldn't read your Swarm node's storage right before paying, so it didn't pay.";
/** `message`, and what an earlier attempt of the same purchase may have spent, or that nothing was. */
function withEarlierAttempt(op, message) {
  return op?.dispatched
    ? `${message} An earlier attempt may already have swapped xDAI for xBZZ or paid network fees: check your Swarm node wallet before buying again.`
    : `${message} Nothing was spent.`;
}
const LEGACY_NODE_MESSAGE =
  "This Swarm node can't hold a purchase to the price you approve. Freedom buys storage and tops up the deposit only on Ant 0.5.80 or newer.";
const PAYER_CHANGED_MESSAGE =
  'The Swarm node or its wallet changed since you approved this purchase, so Freedom stopped it.';
const VERSION_UNREADABLE_MESSAGE =
  "Freedom couldn't reach your Swarm node right before sending, so it stopped.";
const PAYER_UNREADABLE_MESSAGE =
  "Freedom couldn't confirm which wallet would pay right before sending, so it stopped.";

/** Whether a node's `/health` version holds a write to the swap cap Freedom passes (Ant v0.5.80+, freedom-hq/ant#332). */
function supportsCappedSpends(version) {
  const match = typeof version === 'string' ? /^antd\/v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 0 || minor > 5 || (minor === 5 && patch >= 80);
}

function noWindowMessage(priceRose) {
  return priceRose
    ? 'The price went up, and the window you chose this purchase in has closed, so nobody can approve the new price. Choose it again.'
    : 'The window you chose this purchase in has closed, so nobody can approve it. Choose it again.';
}

const REJECTED_BATCH_MESSAGE =
  'Your storage was bought, but the Swarm network did not accept it, so it cannot be used to publish. Restarting the node can help; otherwise pick a plan again.';

// A write whose connection to Gnosis Chain dropped before anything that
// moves value was sent is tried again on its own (#992), up to this often,
// this long apart.
const TRANSIENT_RETRY_MS = 15_000;
// How long a finished buy's approved deposit stays open to Ant's settlement,
// which it schedules apart from the buy's answer.
const SETTLEMENT_GRACE_MS = 120_000;
// How long before a top-up was chosen a refill of Ant's own may still be on
// its way (its receipt wait), and so explain the deposit's growth.
const RECENT_REFILL_MS = 10 * 60_000;
// How long a top-up whose transfer may still be pending holds back the
// deposit screen's Top Up: Gnosis Chain mines a sent transfer within
// seconds, so one not seen by then most likely never went out.
const PENDING_DEPOSIT_MS = 15 * 60_000;
// A kept time this far ahead of the clock is a clock set back, or a bad
// entry: it counts from now.
const CLOCK_SLACK_MS = 60_000;
// How long a top-up whose verified receipt says it landed holds back another
// while no balance read shows it yet (a balance source behind the receipt's).
const LANDED_HOLD_MS = 60 * 60_000;
// How long an attempt's admission time and end are kept for a late answer:
// past the longest a write can wait (ant-storage-api.js), with room.
const LATE_ANSWER_KEEP_MS = 2 * 60 * 60_000;
// The most pending top-up records kept: the oldest past their hold go first.
const MAX_PENDING_RECORDS = 16;
// The most top-ups of this run whose results a retry can be linked to.
const MAX_DEPOSIT_LEDGER = 32;
// The most transactions past their first hour whose receipts one pass asks.
const MAX_OLD_LOOKUPS = 4;
const MAX_TRANSIENT_RETRIES = 2;

// antd names the funding step that failed, then why: `<step>: <cause>`
// (freedom-hq/ant crates/ant-chain/src/funding.rs, and ant-gateway's
// chainreader.rs for `read batch`). These are the steps each operation runs
// before anything that moves value is sent, as of Ant v0.5.80: reads, and
// the approval, which only sets an allowance. The approval comes after the
// swap, though: on the bundled node the chain bridge counts a swap already
// sent against the same budget, so a retry can't swap twice; an external
// node isn't seen, so a drop at the approval there is not retried. A read can also come after the payment: a deposit reads its
// chequebook and the swap price again once it has transferred, so neither
// is listed for it. `check the capped swap` (freedom-hq/ant#332, v0.5.80) is
// the dry run of a swap capped at the quote, after the swap helper's deploy
// has been mined and before the swap is sent.
const STEPS_BEFORE_PAYMENT = Object.freeze({
  buy: [
    'read xBZZ balance',
    'read xDAI balance',
    'read swap price',
    'check the capped swap',
    'authorise payment',
  ],
  extend: [
    'read batch',
    'read xBZZ balance',
    'read xDAI balance',
    'read swap price',
    'check the capped swap',
    'authorise payment',
  ],
  deposit: [
    'read xBZZ balance',
    'read xDAI balance',
    'verify the chequebook before depositing into it',
    'check the capped swap',
  ],
});
// A step antd wraps around steps of its own, `<step>: <inner step>: <cause>`:
// a deposit's top-up (FundingError::Deposit around chequebook_store.rs's
// top_up_chequebook) re-reads the chequebook and the wallet, then sends the
// transfer (`deposit into chequebook: deposit transfer: rpc: http: …`). Its
// inner steps are classed like the outer ones; these are the inner reads that
// come before the transfer.
const WRAPPED_STEPS_BEFORE_PAYMENT = Object.freeze({
  'deposit into chequebook': ['read chequebook deposit', 'read wallet xBZZ'],
});
// The swap and the one-time deployment of its helper. A failed one may
// still be pending, and antd reads only the mined balance, so trying again
// at once could swap twice. Its xBZZ stays in the node wallet.
const SWAP_STEPS = Object.freeze(['prepare swap', 'swap xDAI for xBZZ']);
// Where a swap stands by the step Ant names (funding.rs): the steps before
// it (reads, the capped swap's dry run), and those after it, which antd
// reaches only once the swap's receipt said it was mined. A step it doesn't
// name, or names none (a gateway's own 502, a lost answer), places nothing.
const BEFORE_SWAP_STEPS = Object.freeze([
  'read xBZZ balance',
  'read xDAI balance',
  'read swap price',
  'check the capped swap',
  'read batch',
  'verify the chequebook before depositing into it',
]);
const AFTER_SWAP_STEPS = Object.freeze([
  'authorise payment',
  'buy storage',
  'create batch',
  'extend storage',
  'resize storage',
  'deposit into chequebook',
  'deposit transfer',
  'read chequebook deposit',
  'read wallet xBZZ',
  'read settlement deposit',
  'batch registration failed',
  'storage purchase receipt had no batch',
]);
// The swap helper the bridge's swaps go to, and the xBZZ token a top-up's
// transfer is sent to (node-spend-policy.js).
const SWAP_HELPER = require('./node-spend-policy').CONTRACTS.SWAP_HELPER;
const BZZ_TOKEN = require('./node-spend-policy').CONTRACTS.BZZ;

/**
 * What a write's `502` (a chain step failed) says about the money (#992):
 *
 *   - `retry`: the connection to Gnosis Chain dropped (`http:` for a read,
 *     `rpc: http:` for a transaction) in a step before anything that moves
 *     value; trying again is safe.
 *   - `swap`: the swap, or its setup, lost its connection or was never seen
 *     mined. It may still go through, so the user waits before trying again.
 *   - `uncertain`: the connection dropped in the payment, a step after it, or
 *     a step that cannot be placed. antd had usually sent the transaction
 *     already (it gives up while waiting for the receipt), so it may still go
 *     through, and the node does not register a batch it lost track of until
 *     it restarts.
 *   - `unmined`: the same steps, but antd sent the transaction and gave up
 *     waiting for it to be mined; it too may still go through.
 *   - `failed`: anything else, such as a revert, a refused send (`rpc: rpc:
 *     insufficient funds`, `nonce too low`) or a receipt without a batch.
 *     Its reason is shown, as before #992. On an external node, and for a
 *     top-up whose transfer the bridge let out, the write's handler counts
 *     such a failure at or after a payment step as `unmined` instead, unless
 *     it was mined and failed or the send was refused.
 */
// antd sent the transaction but cannot say it was mined (ant-chain's
// TxError): it may still go through.
const SENT_NOT_CONFIRMED = Object.freeze([
  // Freedom's chain bridge: a broadcast that may have been sent
  // (ant-chain-bridge.js BROADCAST_UNCERTAIN), which Ant v0.5.81 passes on
  // in a 502 without polling for its receipt.
  /Broadcast outcome uncertain; reconcile the signed transaction/,
  // TxError::Timeout up to Ant v0.5.79.
  /^(?:rpc: )?transaction never mined\b/,
  // TxError::Timeout since v0.5.80 (freedom-hq/ant#343), which also counts a
  // send that timed out or dropped as sent: "transaction 0x… was sent but no
  // receipt arrived within 70s; it may still be mined".
  /^(?:rpc: )?transaction 0x[0-9a-f]+ was sent but no receipt arrived\b/i,
  // TxError::HashMismatch since v0.5.80 (freedom-hq/ant#317): the receipt the
  // RPC answered names another transaction, so this one's fate is unknown.
  /, not the signed transaction 0x[0-9a-f]+$/i,
]);

// Where a write failed: its step (the inner one, for a wrapped step), the
// cause, and whether that step comes before anything that moves value.
function failedStep(message, kind) {
  const split = message.indexOf(': ');
  let step = split === -1 ? message : message.slice(0, split);
  let cause = split === -1 ? '' : message.slice(split + 2);
  let beforePayment = STEPS_BEFORE_PAYMENT[kind];
  if (Object.hasOwn(WRAPPED_STEPS_BEFORE_PAYMENT, step)) {
    beforePayment = WRAPPED_STEPS_BEFORE_PAYMENT[step];
    const inner = cause.indexOf(': ');
    step = inner === -1 ? cause : cause.slice(0, inner);
    cause = inner === -1 ? '' : cause.slice(inner + 2);
  }
  return { step, cause, early: Boolean(beforePayment?.includes(step)) };
}

function classifyChainFailure(res, kind) {
  if (res?.status !== 502 || typeof res.message !== 'string') return 'failed';
  const { message } = res;
  // Mined and failed: nothing it would have done happened. Since Ant v0.5.81
  // (freedom-hq/ant#364) a receipt that used its whole gas limit reads
  // "transaction ran out of gas: …", and one within 1/64 of it "transaction
  // reverted after using …".
  if (MINED_FAILED.test(message)) return 'failed';
  const { step, cause, early } = failedStep(message, kind);
  const dropped = /^(?:rpc: )?http: /.test(cause);
  if (early) return dropped ? 'retry' : 'failed';
  const unmined = SENT_NOT_CONFIRMED.some((re) => re.test(cause));
  if (!dropped && !unmined) return 'failed';
  if (SWAP_STEPS.includes(step)) return 'swap';
  return dropped ? 'uncertain' : 'unmined';
}

function droppedBeforePaymentMessage(label) {
  return `${label} failed: the connection to Gnosis Chain dropped. Your funds are still in your node wallet, and trying again only pays for what is still missing.`;
}

// A drop after the swap step (the payment's approval, or a top-up's own
// reads): any swap it needed had already been mined, since antd waits for
// its receipt before going on, so its xBZZ is in the wallet and a new price
// counts it.
function droppedAfterSwapMessage(label) {
  return `${label} failed: the connection to Gnosis Chain dropped after your Swarm node swapped any xDAI it needed for xBZZ. That xBZZ is in your node wallet, and trying again only swaps what is still missing.`;
}

// The swap failed on an external node in a way that doesn't say whether it
// was sent: it may still land. Waiting is no proof, so the user checks.
function swapUnclearMessage(label) {
  return `${label} failed while your Swarm node was swapping xDAI for xBZZ, and Freedom couldn't tell whether the swap went through. Unchanged balances can still mean it is pending, and a change alone may be unrelated. A purchase or top-up that needs another swap can start once Freedom sees this swap land, or after 15 minutes; any xBZZ it got stays in the node wallet.`;
}

function droppedAfterPaymentMessage(kind) {
  const check =
    kind === 'deposit'
      ? 'check the chequebook deposit before you top it up again'
      : 'check your storage before you try again';
  return `The connection to Gnosis Chain dropped after your Swarm node sent the payment, so it may still go through. Restart the node so it sees the result, then ${check}.`;
}

const WEI_PER_CENT = 10n ** 16n;
const PLUR_PER_BZZ = 10n ** 16n;
// What a "Top Up Credit" amount may be (freedom-hq/ant#126's
// `POST /v0/settlement/deposit?amount=`): from the node's own default deposit
// (0.001 xBZZ) to 10 xBZZ (about 17 GB of fully paid download), so a typo
// cannot swap the node's whole xDAI balance. The renderer offers the same
// range (browsing-credit.js).
const MIN_DEPOSIT_AMOUNT_PLUR = PLUR_PER_BZZ / 1000n;
const MAX_DEPOSIT_AMOUNT_PLUR = 10n * PLUR_PER_BZZ;



function toBigInt(value) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    return null;
  }
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * Round a wei amount up to the next whole cent (0.01 xDAI), as AntDrive does:
 * the user sends a clean figure that is never below what the quote asks for.
 */
function roundUpToCent(weiValue) {
  const wei = toBigInt(weiValue);
  if (wei === null || wei < 0n) return null;
  const cents = (wei + WEI_PER_CENT - 1n) / WEI_PER_CENT;
  return {
    wei: (cents * WEI_PER_CENT).toString(),
    display: `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`,
  };
}

/** A decimal string with up to `maxDecimals` places, trailing zeros trimmed. */
function formatUnits(value, decimals, maxDecimals = 4) {
  const raw = toBigInt(value);
  if (raw === null || raw < 0n) return null;
  const unit = 10n ** BigInt(decimals);
  const fraction = (raw % unit)
    .toString()
    .padStart(decimals, '0')
    .slice(0, maxDecimals)
    .replace(/0+$/, '');
  return fraction ? `${raw / unit}.${fraction}` : `${raw / unit}`;
}

function isAddress(value) {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function isZeroAddress(value) {
  return !isAddress(value) || /^0x0{40}$/.test(value);
}

function normalizeBatchId(value) {
  if (typeof value !== 'string') return null;
  const hex = value.trim().replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

function normalizeSwarmMode(mode) {
  if (typeof mode !== 'string') return null;
  const normalized = mode.trim().toLowerCase().replace(/[-_]/g, '');
  if (normalized === 'ultralight') return 'ultraLight';
  if (normalized === 'light') return 'light';
  if (normalized === 'full' || normalized === 'fullnode') return 'full';
  return null;
}

/**
 * The quote fields the UI shows and the write routes need. `send` is what the
 * user is asked to pay, `price` the all-in cost at the node's current
 * balances; both rounded up to the cent. Returns null for a malformed body.
 */
function normalizeQuote(data, kind, { depositPlur: chosenDepositPlur = null } = {}) {
  if (!data || typeof data !== 'object' || typeof data.sufficientFunds !== 'boolean') return null;
  if (!isAddress(data.walletAddress)) return null;
  const send = roundUpToCent(data.xdaiToSendWei);
  const price = roundUpToCent(data.xdaiRequiredWei);
  if (!send || !price) return null;
  if (
    kind !== 'deposit' &&
    (typeof data.amountPerChunk !== 'string' || toBigInt(data.amountPerChunk) === null)
  ) {
    return null;
  }
  // The write's `maxXdaiWei` (freedom-hq/ant#332, Ant v0.5.80+): the most
  // xDAI the node may swap for this quote. A release without the cap sends
  // none and ignores it on the write.
  // Every figure the approval binds, read strictly: missing is not zero,
  // and the swap plus the gas reserve must make the total.
  const swapInputWei = readSwapInputWei(data);
  if (swapInputWei === undefined || swapInputWei === null) return null;
  const amount = (value) => (typeof value === 'string' && /^\d{1,78}$/.test(value) ? value : null);
  const gasReserveWei = amount(data.gasReserveWei);
  const xdaiRequiredWei = amount(data.xdaiRequiredWei);
  if (gasReserveWei === null || xdaiRequiredWei === null) return null;
  if (BigInt(swapInputWei) + BigInt(gasReserveWei) !== BigInt(xdaiRequiredWei)) return null;
  // A chosen-amount deposit (freedom-hq/ant#126, priced for that amount by
  // Ant v0.5.80+'s `?amount=` read) deposits the amount chosen; a target
  // top-up deposits the node's shortfall.
  const depositPlur =
    chosenDepositPlur ?? amount(kind === 'deposit' ? data.shortfallPlur : data.settlementDepositPlur);
  if (depositPlur === null) return null;
  const planCostPlur = kind === 'deposit' ? null : amount(data.planCostPlur);
  if (kind !== 'deposit' && (planCostPlur === null || BigInt(planCostPlur) === 0n)) return null;
  return {
    depth: Number.isInteger(data.depth) ? data.depth : null,
    days: Number.isInteger(data.days) ? data.days : null,
    amountPerChunk: kind === 'deposit' ? null : data.amountPerChunk,
    walletAddress: data.walletAddress.toLowerCase(),
    walletXdai: formatUnits(data.walletXdaiWei, 18),
    xdaiToSendWei: String(data.xdaiToSendWei),
    swapInputWei,
    send,
    price,
    depositXbzz: toBigInt(depositPlur) > 0n ? formatUnits(depositPlur, 16) : null,
    // Raw, for the approval's record and the chain bridge's budget: what the
    // storage itself costs in xBZZ (Ant's `planCostPlur`), the chequebook
    // deposit it adds, the swap's cap and the gas reserve (their sum is
    // `xdaiRequiredWei`).
    planCostPlur,
    depositPlur,
    gasReserveWei,
    xdaiRequiredWei,
    sufficientFunds: data.sufficientFunds,
  };
}

/**
 * A quote's `swapInputWei` (freedom-hq/ant#332): the write's `maxXdaiWei`.
 * `null` from a release that has none; `undefined` for a malformed one.
 */
function readSwapInputWei(data) {
  if (data?.swapInputWei === undefined) return null;
  const value = data.swapInputWei;
  return typeof value === 'string' && /^\d{1,78}$/.test(value) ? value : undefined;
}

/**
 * Classify publish readiness from the node's status and the latest probe.
 * `reason` is the swarm provider's wire value (`window.swarm` apps see it in
 * `swarm_getCapabilities` and in 4900 errors), so it keeps its four values.
 */
function classifyReadiness({
  node,
  probe,
  runningSince = null,
  rediscovery = null,
  scanStalled = false,
  now = Date.now(),
}) {
  const registryMode = node?.registryMode || 'none';
  const external = registryMode === 'reused' || registryMode === 'external';
  const result = (key, reason, message, extra = {}) => ({
    ok: key === 'ready',
    key,
    reason,
    message,
    slow: false,
    ...extra,
  });

  if (registryMode === 'disabled') {
    return result('disabled', 'node-stopped', 'The Swarm node is turned off for this profile.');
  }
  switch (node?.status) {
    case 'running':
      break;
    case 'starting':
      return result('starting', 'node-stopped', 'The Swarm node is starting…');
    case 'stopping':
      return result('stopping', 'node-stopped', 'The Swarm node is stopping…');
    case 'error':
      return result(
        'error',
        'node-stopped',
        node.error ? `The Swarm node failed: ${node.error}` : 'The Swarm node failed.'
      );
    default:
      return result('stopped', 'node-stopped', 'The Swarm node is not running.');
  }

  if (!probe) return result('checking', 'node-not-ready', 'Checking the Swarm node…');
  if (probe.unreachable) {
    return result('unreachable', 'node-stopped', 'Cannot reach the Swarm node.');
  }
  if (probe.chainReady === false) {
    const slow = runningSince !== null && now - runningSince > CHAIN_INIT_SLOW_MS;
    return result(
      'chain-syncing',
      'node-not-ready',
      slow
        ? 'The Swarm node is still connecting to Gnosis Chain. Check the Gnosis RPC in Settings, or restart the node.'
        : 'The Swarm node is connecting to Gnosis Chain…',
      { slow }
    );
  }
  if (probe.nodeMode === 'ultraLight') {
    return result(
      'ultra-light',
      'ultra-light-mode',
      external
        ? 'This Swarm node runs in ultra-light mode, which cannot publish. Change its mode where the node is managed.'
        : 'The Swarm node has no Gnosis Chain connection, so it cannot publish.'
    );
  }
  if (probe.peersReady === false) {
    return result('connecting', 'node-not-ready', 'The Swarm node is connecting to peers…');
  }
  if (!probe.stamps?.known) return result('checking', 'node-not-ready', 'Checking your storage…');
  if (probe.stamps.usable === 0 && probe.stamps.propagating > 0) {
    // Ant takes uploads with a propagating batch and holds each push until
    // the network knows it, so publishing need not wait for the batch.
    return result(
      'storage-pending',
      null,
      'Your new storage is reaching the Swarm network. Uploads you start now finish once it arrives.',
      { ok: true }
    );
  }
  if (probe.stamps.usable === 0 && probe.stamps.pending > 0) {
    // A node without the flag refuses uploads until the batch is usable.
    return result(
      'storage-pending',
      'node-not-ready',
      'Your new storage is reaching the Swarm network. Publishing works in a moment.'
    );
  }
  if (probe.stamps.usable === 0 && rediscovery) {
    // The node is still looking for batches this wallet bought before
    // (rediscoveryHold): offering a plan now invites buying one it owns.
    // Never `slow`: that offers a restart, which starts the scan over.
    const progress = Number.isInteger(rediscovery.percent) ? rediscovery.percent : null;
    const done = progress === null ? '' : ` ${progress}% checked.`;
    if (rediscovery.state === 'retrying') {
      return result(
        'checking',
        'node-not-ready',
        `Looking for your existing storage…${done} Gnosis Chain did not answer, so the Swarm node is trying again. If this lasts, check the Gnosis RPC in Settings.`,
        { rediscovery: 'retrying', progress }
      );
    }
    if (rediscovery.state === 'unreported') {
      return result(
        'checking',
        'node-not-ready',
        rediscovery.slow
          ? 'Still looking for your existing storage. This Swarm node does not report its progress, and the first check of a wallet on a device can take several minutes.'
          : 'Looking for your existing storage…',
        { rediscovery: 'running', progress: null }
      );
    }
    // The setup screen shows plans once the search ends empty; other
    // surfaces (the Storage screen) show `scanMessage`, which promises none.
    const searching = `Looking for your existing storage…${done}`;
    return result(
      'checking',
      'node-not-ready',
      `${searching} Storage plans appear if this wallet has none.`,
      {
        rediscovery: 'running',
        progress,
        scanMessage: `${searching} Storage this wallet already owns is listed here once found.`,
      }
    );
  }
  if (probe.stamps.usable === 0) {
    return result(
      'needs-storage',
      'no-usable-stamps',
      scanStalled
        ? 'The Swarm node could not finish looking for storage this wallet already owns: Gnosis Chain keeps failing. Check the Gnosis RPC in Settings before buying, or you may pay for storage you already have.'
        : probe.stamps.full > 0
          ? 'Your storage is full. Buy a storage plan to keep publishing.'
          : probe.stamps.total > 0
            ? 'None of your storage can be used anymore. Buy a storage plan to publish.'
            : 'Publishing needs storage. Pick a storage plan to start.',
      scanStalled ? { scanStalled: true } : {}
    );
  }
  const count = probe.stamps.usable;
  return result(
    'ready',
    null,
    `Ready to publish. ${count} storage batch${count === 1 ? '' : 'es'} available.`
  );
}

function actionLabel(kind) {
  if (kind === 'extend') return 'Extending storage';
  if (kind === 'deposit') return 'Topping up the deposit';
  return 'Buying storage';
}

function isShortOfXdai(res) {
  return res?.status === 400 && /(not enough|insufficient) xDAI/i.test(res.message || '');
}

/** A deposit amount from the renderer: a PLUR integer string within range. */
function parseDepositAmount(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,30}$/.test(value)) return null;
  const plur = BigInt(value);
  if (plur < MIN_DEPOSIT_AMOUNT_PLUR || plur > MAX_DEPOSIT_AMOUNT_PLUR) return null;
  return plur.toString();
}

function parseRequest(request) {
  const kind = request?.kind;
  if (kind === 'buy') {
    if (request.planId == null) return parseCustomBuy(request);
    const plan = PLANS.find((p) => p.id === request.planId);
    if (!plan) return { error: 'Unknown storage plan.' };
    return {
      kind,
      request: { kind, planId: plan.id },
      params: { depth: plan.depth, days: plan.days, immutable: true },
    };
  }
  if (kind === 'extend') {
    const batchId = normalizeBatchId(request.batchId);
    if (!batchId) return { error: 'Invalid storage batch.' };
    const days = request.days == null ? 0 : request.days;
    if (!Number.isInteger(days) || days < 0 || days > MAX_STORAGE_DAYS) {
      return { error: 'Invalid duration.' };
    }
    const depth = request.depth == null ? null : request.depth;
    // A resize only to a size Freedom offers (SIZES), so the panel can say
    // what it becomes.
    if (depth !== null && !SIZES.some((size) => size.depth === depth)) {
      return { error: 'Choose a size from the list.' };
    }
    if (days === 0 && depth === null) return { error: 'Choose how long or how big to make it.' };
    return { kind, request: { kind, batchId, days, depth }, params: { batchId, days, depth } };
  }
  if (kind === 'deposit') {
    if (request.amountPlur == null) return { kind, request: { kind }, params: {} };
    const amountPlur = parseDepositAmount(request.amountPlur);
    if (!amountPlur) return { error: 'Choose an amount between 0.001 and 10 xBZZ.' };
    return { kind, request: { kind, amountPlur }, params: { amountPlur } };
  }
  return { error: 'Unknown operation.' };
}

// A size and duration the user picked instead of a plan (#1257).
function parseCustomBuy(request) {
  const { depth, days } = request;
  if (!SIZES.some((size) => size.depth === depth)) return { error: 'Choose a size from the list.' };
  if (!Number.isInteger(days) || days < 1 || days > MAX_STORAGE_DAYS) {
    return { error: `Choose a whole number of days from 1 to ${MAX_STORAGE_DAYS}.` };
  }
  return {
    kind: 'buy',
    request: { kind: 'buy', depth, days },
    params: { depth, days, immutable: true },
  };
}

/** Pending top-ups kept only for this process (tests, and the default). */
function createMemoryPendingStore(initial = []) {
  let entries = initial;
  return {
    load: () => entries,
    save(next) {
      entries = next;
      return true;
    },
  };
}

/**
 * Pending top-ups as the `antPendingTopUps` setting: in settings.json, which
 * moves with the profile, so a restart of Freedom still holds back a second
 * top-up into a chequebook whose first one may still land.
 */
function createPendingTopUpSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = (patch) => require('../settings-store').saveSettings(patch),
} = {}) {
  return {
    load() {
      const entries = loadSettings()?.antPendingTopUps;
      return Array.isArray(entries) ? entries : [];
    },
    save(entries) {
      return saveSettings({ antPendingTopUps: entries }) !== false;
    },
  };
}

/** Swaps that may still land, as the `antPendingSwaps` setting (as above). */
function createPendingSwapSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = (patch) => require('../settings-store').saveSettings(patch),
} = {}) {
  return {
    load() {
      const entries = loadSettings()?.antPendingSwaps;
      return Array.isArray(entries) ? entries : [];
    },
    save(entries) {
      return saveSettings({ antPendingSwaps: entries }) !== false;
    },
  };
}

function createPublishSetupService({
  api = antStorageApi,
  getNodeStatus,
  getRegistryMode,
  restartNode,
  getTransactionStatus,
  // The node wallet's Gnosis Chain transaction count, or null if unknown.
  getWalletTxCount = null,
  // When the node Freedom spawned started (ms), or null: what the fallback
  // hold is measured from, so a service constructed late does not stretch it.
  getNodeStartedAt = null,
  publish = () => {},
  now = () => Date.now(),
  // Asks the approvals panel to approve what a write spends
  // (wallet-approvals.js `confirmStorage`): `{ approved: true }` only on
  // the user's approval there.
  askSpend = (request) =>
    require('../approvals/wallet-approvals').getWalletApprovals().confirmStorage(request),
  // The chain bridge's budgets (node-spend-policy.js): what an approved
  // operation may broadcast from the bundled node's wallet.
  spendPolicy = { open: () => {}, pause: () => {}, close: () => {} },
  // Where top-ups that may still land are kept: `{ load() -> entries,
  // save(entries) -> boolean }`. The app keeps them in the profile's settings
  // (createPendingTopUpSettingsStore); by default only in memory.
  pendingStore = createMemoryPendingStore(),
  // Where swaps that may still land are kept, the same way
  // (createPendingSwapSettingsStore in the app).
  pendingSwapStore = createMemoryPendingStore(),
  // A swap's receipt, raw, `{ receipt, verified }` (the app reads it through
  // the core's chain data); null: no lookups.
  getSwapReceipt = null,
  // Tests only: the returned service carries `testHooks`. The app never sets it.
  exposeTestHooks = false,
} = {}) {
  let node = readNode();
  let runningSince = node.status === 'running' ? now() : null;
  // Bumped each time the node comes up: what was learned about one run of
  // the node (maybe with another key) does not carry over to the next.
  let nodeRun = node.status === 'running' ? 1 : 0;
  let probe = null;
  let account = null;
  // When the last account read failed (a 5xx or a timeout keeps the previous
  // snapshot): the screen then shows that snapshot as last known, not current.
  let accountFailedAt = null;
  let operation = null;
  let restart = { inProgress: false, error: null };
  let opSeq = 0;
  const watchers = new Set();
  // Windows (watch-key prefixes) that have left the current finished result.
  let dismissal = { opId: null, viewers: new Set() };
  let watchTimer = null;
  let quoteTimer = null;
  let txTimer = null;
  let confirmTimer = null;
  let probeInflight = null;
  let accountInflight = null;
  // Account reads in the order they were asked: an answer applies only if no
  // newer read has answered, and none since a fresh read was asked
  // (accountFloor): a slow read started before a payment landed can't show
  // its old balance as current.
  let accountSeq = 0;
  let accountFloor = 0;
  let accountApplied = 0;
  // Top-ups whose transfer may still be pending (they failed uncertain), by
  // wallet and chequebook, until a read of that chequebook shows them.
  // This run of the service: with an operation id it names the attempt that
  // owns a record (`owner`), kept with the record, so a record restored from
  // another run is never taken for an attempt of this one.
  const runId = require('crypto').randomUUID();
  const ownerOf = (opId) => `${runId}:${opId}`;
  const pendingDeposits = loadPendingDeposits();
  // Swaps that may still land, by node wallet.
  const pendingSwaps = loadPendingSwaps();
  // For this process: when the bridge let each swap or transfer out (a late
  // answer keeps that time), and which have ended (verified, expired, given
  // back, proved): a late answer never brings one of those back.
  // Both keyed by the attempt (`attemptKey`: the operation and the hash): a
  // new operation that sends a transaction with the same hash (an earlier
  // attempt never sent, re-signed the same) is a new attempt with its own
  // hold, while a late answer for the earlier one still brings nothing back.
  const admittedAt = new Map();
  // Ended attempt keys, with when they ended (kept long enough for a late
  // answer: a write's wait is bounded well inside LATE_ANSWER_KEEP_MS).
  const endedHashes = new Map();
  const attemptKey = (opId, hash) => `${opId ?? 'restored'}:${hash}`;
  // Each top-up transfer the bridge let out, by attempt: its operation,
  // wallet, chequebook and amount, whether its send went out only
  // uncertainly, and what its verified receipt said ('pending', 'landed',
  // 'reverted'). It outlives its pending record and its operation, so its
  // receipt is still looked up, and still finishes the operation, after a
  // balance has cleared the record or the operation has failed.
  const transferAttempts = new Map();
  // The attempts whose receipts a lookup is asking for right now.
  const lookingUp = new Set();
  // When each transfer's receipt was last asked for, by hash: an old
  // unresolved record's is asked again at most once per LANDED_HOLD_MS.
  const lastLookup = new Map();
  // Top-ups reported done on a balance, not a receipt (a later verified
  // revert of their transfer undoes that), by operation, with when: kept
  // only while a receipt can still correct the result (pruneAttempts).
  const balanceLanded = new Map();
  // Each top-up operation of this run, by id: the operation its Try Again
  // repeats (`retryOf`), and what is known of its own result: 'open' until
  // it ends, then 'unresolved' (its transfer may still land), 'landed' or
  // 'none' (it added nothing). Kept apart from any hold, record, screen or
  // recorded outcome, so a retry is reconciled with the attempt it repeats
  // whenever either resolves (reconcileRetries), a credit having cleared a
  // record or not.
  const deposits = new Map();
  // When the next held record's hold ends: the screens are told then which
  // warning applies.
  let holdTimer = null;
  // The bridge tells of each swap it lets out, before Ant answers.
  const stopSwapEvents = typeof spendPolicy.subscribeSwaps === 'function' ? spendPolicy.subscribeSwaps((event) => handleSwapEvent(event)) : null;
  let lastPublished = null;
  let disposed = false;
  // Whether the node wallet has sent a transaction, per node run.
  // Rediscovery only finds batches the node wallet paid for itself, so a
  // wallet that never sent a transaction owns nothing for it to find, and
  // need not wait for a scan of the whole chain (about 70 minutes for a new
  // wallet through the chain bridge's range-capped quorum, measured
  // 2026-10-05; #529 tracks a faster first scan).
  let walletHistory = { run: null, hasHistory: null };
  let historyInflight = null;
  // Since when a reported scan has been failing without reading a block
  // (SCAN_STALL_MAX_MS), per node run. `through` is the progress it stalled
  // at: antd flips between `retrying` and `scanning` on each attempt, so only
  // a block actually read counts as the scan moving again.
  let scanStall = { run: null, since: null, through: null };
  // The earliest `from` seen for the scan in progress, for its percentage:
  // antd resets `from` to its resume point on every retry and restart, so
  // the progress shown would drop to ~0% after a failure (see
  // walletScanPercent). Kept across a node restart for the same wallet;
  // cleared when the scan finishes or the wallet changes. An app restart
  // loses it (antd reports only the resume point), so a scan resumed then
  // shows progress from where it resumed.
  let scanOrigin = null;

  function readNode() {
    const { status = 'stopped', error = null } = getNodeStatus?.() || {};
    return { status, error: error || null, registryMode: getRegistryMode?.() || 'none' };
  }

  function canBuy() {
    const mode = node.registryMode;
    return mode !== 'reused' && mode !== 'disabled' && account?.storage !== 'missing';
  }

  function publicOperation(op) {
    return {
      id: op.id,
      kind: op.kind,
      request: { ...op.request },
      phase: op.phase,
      // What an uncertain failure asks the user to check: 'wallet' (the node
      // wallet's balances, for a swap that may be pending), else null.
      check: op.check ?? null,
      quote: op.quote,
      notice: op.notice,
      error: op.error,
      uncertain: op.uncertain,
      result: op.result,
      fundingTx: op.fundingTx ? { ...op.fundingTx } : null,
      // A top-up's Try Again: the operation it repeats, and how that one
      // stands ('unconfirmed' puts Check Deposit first), or null.
      retryOf: op.retryOf ?? null,
      earlier: op.kind === 'deposit' ? earlierView(op.id) : null,
    };
  }

  // A top-up whose transfer may still be pending, for the deposit screen:
  // it offers no second top-up meanwhile. Gone once a read of the same
  // wallet's chequebook shows it, or after PENDING_DEPOSIT_MS.
  // ---------------------------------------------------------------------------
  // Top-ups that may still land: one record per wallet and chequebook, kept
  // with the profile (pendingStore) so a restart of Freedom keeps them.
  // ---------------------------------------------------------------------------

  function pendingKey(wallet, chequebook) {
    return `${wallet}|${chequebook}`;
  }

  // One record per top-up attempt (its transfer's hash; an external node's,
  // with none, by its operation and time), several per wallet and
  // chequebook: a confirmation awaiting its credit and a later attempt still
  // unresolved live side by side, and one ending never removes another.
  // Fixed when the record is first keyed: a time corrected later (a clock
  // set back, clampFuture) never moves it.
  // Keyed by its transfer's hash (or, hashless, its time) and the attempt
  // that owns it: the same signed transaction under two attempts (a re-send)
  // makes two records, kept and restored apart.
  function recordKey(record) {
    if (!record.key) {
      const id = record.transferHash ?? `op:${record.at}`;
      record.key = `${pendingKey(record.wallet, record.chequebook)}|${id}|${record.owner ?? 'restored'}`;
    }
    return record.key;
  }

  // The records of one wallet and chequebook, oldest first.
  function recordsFor(wallet, chequebook) {
    if (!wallet || !chequebook) return [];
    const key = pendingKey(wallet.toLowerCase(), chequebook.toLowerCase());
    return [...pendingDeposits.values()]
      .filter((record) => pendingKey(record.wallet, record.chequebook) === key)
      .sort((a, b) => a.at - b.at);
  }

  // The record of one attempt of this run: only the one it owns (by hash,
  // or an external node's hashless one). Never a record restored from another
  // run, nor another attempt's: replacing or giving one back touches only its
  // own.
  function attemptRecord(wallet, chequebook, hash, opId) {
    if (opId == null) return null;
    const owner = ownerOf(opId);
    return recordsFor(wallet, chequebook).find((record) => record.owner === owner && (hash ? record.transferHash === hash : !record.transferHash)) ?? null;
  }

  // Every record of one signed transaction on a chequebook: one chain
  // transaction, one fate, one credit, whichever attempts sent it.
  function transactionRecords(wallet, chequebook, hash) {
    if (!hash) return [];
    return recordsFor(wallet, chequebook).filter((record) => record.transferHash === hash);
  }

  function dropRecord(record) {
    if (!record) return;
    const key = recordKey(record);
    if (pendingDeposits.get(key) === record) pendingDeposits.delete(key);
  }

  function loadPendingDeposits() {
    const loaded = new Map();
    let entries;
    try {
      entries = pendingStore.load();
    } catch {
      entries = null;
    }
    let changed = false;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const record = pendingFromStored(entry);
      // A time ahead of the clock (a clock set back, or a bad entry) counts
      // from now, kept so, so a restart can't renew the hold.
      if (record && clampFuture(record)) changed = true;
      // Kept however old: only its proof or its credit removes it.
      if (record) {
        loaded.set(recordKey(record), record);
      } else {
        changed = true;
      }
    }
    if (changed) queueMicrotask(() => savePendingDeposits());
    return loaded;
  }

  // A record's time ahead of the clock: from now instead. True if moved.
  function clampFuture(record) {
    let moved = false;
    if (record.at > now() + CLOCK_SLACK_MS) {
      record.at = now();
      moved = true;
    }
    if (Number.isFinite(record.landedAt) && record.landedAt > now() + CLOCK_SLACK_MS) {
      record.landedAt = now();
      moved = true;
    }
    return moved;
  }

  function pendingFromStored(entry) {
    if (!entry || typeof entry !== 'object') return null;
    if (!isAddress(entry.wallet) || !isAddress(entry.chequebook) || !Number.isFinite(entry.at)) return null;
    const plur = (value) => (value === null || value === undefined ? null : toBigInt(value));
    const proof = ['growth', 'none'].includes(entry.proof) ? entry.proof : 'none';
    const requiredPlur = proof === 'none' ? null : plur(entry.requiredPlur);
    return {
      wallet: entry.wallet.toLowerCase(),
      chequebook: entry.chequebook.toLowerCase(),
      amountPlur: plur(entry.amountPlur),
      beforePlur: plur(entry.beforePlur),
      requiredPlur,
      proof: requiredPlur === null ? 'none' : proof,
      at: entry.at,
      transferHash: typeof entry.transferHash === 'string' && /^0x[0-9a-f]{64}$/i.test(entry.transferHash) ? entry.transferHash : null,
      // Its send went out only uncertainly: no balance ever settles it.
      uncertain: entry.uncertain === true,
      // Its verified receipt said it landed (when): held until a read shows it.
      landed: entry.landed === true,
      landedAt: Number.isFinite(entry.landedAt) ? entry.landedAt : null,
      // Every read of this process starts after it.
      afterSeq: 0,
      // The attempt that owned it, in its own run: never one of this run.
      owner: typeof entry.owner === 'string' && entry.owner.length <= 128 ? entry.owner : null,
      opId: null,
    };
  }

  // The persisted list is the source of truth for every top-up whose
  // payment is not shown yet: an unresolved one goes only on its own proof (a
  // verified receipt, a give-back) or a balance read since it showing its
  // expected credit, and a confirmed one only once a read shows its credit.
  // Age ends only a hold. Neither is pruned by age, or by a newer attempt.
  // Beyond MAX_PENDING_RECORDS the cap gives way only on other wallets' or
  // chequebooks' confirmations, oldest first, and never takes the only
  // record a chequebook has; on the node's own chequebook (or with it not
  // known yet) nothing goes. What remains is kept: each record is a payment
  // the user approved and Freedom can't show yet, so they are few. True if
  // any went.
  function prunePendingDeposits() {
    if (pendingDeposits.size <= MAX_PENDING_RECORDS) return false;
    const wallet = typeof account?.walletAddress === 'string' ? account.walletAddress.toLowerCase() : null;
    const book = typeof account?.chequebook?.address === 'string' ? account.chequebook.address.toLowerCase() : null;
    if (!wallet || !book) return false;
    const own = pendingKey(wallet, book);
    // Confirmations per chequebook: a record that can still revert is no
    // evidence for a confirmation, so only other confirmations count.
    const counts = new Map();
    for (const record of pendingDeposits.values()) {
      if (!record.landed) continue;
      const key = pendingKey(record.wallet, record.chequebook);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const spare = [...pendingDeposits.values()]
      .filter((record) => record.landed && !holdActive(record) && pendingKey(record.wallet, record.chequebook) !== own)
      .sort((a, b) => a.at - b.at);
    let changed = false;
    for (const record of spare) {
      if (pendingDeposits.size <= MAX_PENDING_RECORDS) break;
      const key = pendingKey(record.wallet, record.chequebook);
      if (counts.get(key) <= 1) continue;
      // A later record whose growth counts past this one's credit
      // (attributedBase) still needs it: that credit must not settle the
      // later one, so it stays.
      if (dependedOn(record)) continue;
      dropRecord(record);
      counts.set(key, counts.get(key) - 1);
      changed = true;
    }
    return changed;
  }

  // Whether a later record of `record`'s chequebook can't include its credit
  // in its own baseline yet: its growth is attributed past this one.
  function dependedOn(record) {
    if (record.amountPlur === null || record.beforePlur === null) return true;
    const past = record.beforePlur + record.amountPlur;
    const records = recordsFor(record.wallet, record.chequebook);
    return records
      .slice(records.indexOf(record) + 1)
      .some((later) => later.transferHash !== record.transferHash && (later.beforePlur === null || later.beforePlur < past));
  }

  function savePendingDeposits() {
    prunePendingDeposits();
    const text = (value) => (value === null ? null : value.toString());
    const entries = [...pendingDeposits.values()].map((record) => ({
      wallet: record.wallet,
      chequebook: record.chequebook,
      amountPlur: text(record.amountPlur),
      beforePlur: text(record.beforePlur),
      requiredPlur: text(record.requiredPlur),
      proof: record.proof,
      at: record.at,
      transferHash: record.transferHash ?? null,
      uncertain: record.uncertain === true,
      landed: record.landed === true,
      landedAt: record.landedAt ?? null,
      owner: record.owner ?? null,
    }));
    try {
      if (pendingStore.save(entries) === false) log.warn('[PublishSetup] could not keep the pending top-up record');
    } catch (err) {
      log.warn(`[PublishSetup] could not keep the pending top-up record: ${err.message}`);
    }
  }

  function isActive(record) {
    if (clampFuture(record)) savePendingDeposits();
    return holdActive(record);
  }

  // When a record's hold ends.
  function holdEnd(record) {
    return record.landed ? (record.landedAt ?? record.at) + LANDED_HOLD_MS : record.at + PENDING_DEPOSIT_MS;
  }

  // Whether a record still holds, as kept (no correction, no save).
  function holdActive(record) {
    return now() <= holdEnd(record);
  }

  // ---------------------------------------------------------------------------
  // A swap that may still land, by node wallet (pendingSwapStore), kept from
  // the moment the chain bridge lets it out: until evidence shows it ended
  // (notePendingSwap), or PENDING_DEPOSIT_MS from when it was recorded, a
  // purchase or top-up that needs a swap from that wallet waits. Independent
  // of the operation that recorded it, which a restart, a node stop, a
  // dismissal or a new request replaces.
  // ---------------------------------------------------------------------------

  function loadPendingSwaps() {
    const loaded = new Map();
    let entries;
    try {
      entries = pendingSwapStore.load();
    } catch {
      entries = null;
    }
    let changed = false;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || !isAddress(entry.wallet) || !Number.isFinite(entry.at)) {
        changed = true;
        continue;
      }
      const record = {
        wallet: entry.wallet.toLowerCase(),
        at: entry.at,
        xdaiWei: entry.xdaiWei == null ? null : toBigInt(entry.xdaiWei),
        bzzPlur: entry.bzzPlur == null ? null : toBigInt(entry.bzzPlur),
        swapXdaiWei: entry.swapXdaiWei == null ? null : toBigInt(entry.swapXdaiWei),
        requiredBzzPlur: entry.requiredBzzPlur == null ? null : toBigInt(entry.requiredBzzPlur),
        swapHash: typeof entry.swapHash === 'string' && /^0x[0-9a-f]{64}$/i.test(entry.swapHash) ? entry.swapHash : null,
        afterSeq: 0,
      };
      if (clampFuture(record)) changed = true;
      if (now() - record.at <= PENDING_DEPOSIT_MS) loaded.set(record.wallet, record);
      else changed = true;
    }
    if (changed) queueMicrotask(() => savePendingSwaps());
    return loaded;
  }

  function savePendingSwaps() {
    const text = (value) => (value === null ? null : value.toString());
    const entries = [...pendingSwaps.values()].map((record) => ({
      wallet: record.wallet,
      at: record.at,
      xdaiWei: text(record.xdaiWei),
      bzzPlur: text(record.bzzPlur),
      swapXdaiWei: text(record.swapXdaiWei),
      requiredBzzPlur: text(record.requiredBzzPlur),
      swapHash: record.swapHash,
    }));
    try {
      if (pendingSwapStore.save(entries) === false) log.warn('[PublishSetup] could not keep the pending swap record');
    } catch (err) {
      log.warn(`[PublishSetup] could not keep the pending swap record: ${err.message}`);
    }
  }

  // Whether a swap may still land from this wallet; an expired record goes.
  function swapHolds(wallet) {
    if (!wallet) return false;
    const record = pendingSwaps.get(wallet.toLowerCase());
    if (!record) return false;
    if (clampFuture(record)) savePendingSwaps();
    if (now() - record.at <= PENDING_DEPOSIT_MS) return true;
    endSwapRecord(record);
    return false;
  }

  // A swap record ends: gone from the map and the store, and its hash marked
  // ended for this process.
  function endSwapRecord(record) {
    if (record.swapHash) endedHashes.set(attemptKey(record.opId, record.swapHash), now());
    if (pendingSwaps.get(record.wallet) === record) pendingSwaps.delete(record.wallet);
    savePendingSwaps();
  }

  // Recorded with what can end it early, as the evidence allows:
  //   - a swap whose hash the chain bridge recorded (the bundled node): only
  //     its own receipt, verified, for that hash, mined, with its status, from
  //     the node wallet to the swap helper. No balance ends it: a credit from
  //     elsewhere can't be told from the swap.
  //   - without a hash (an external node): the wallet's xBZZ grown since the
  //     price by at least what the swap was to bring (its minimum output),
  //     with no refill of Ant's own recorded since. An unrelated credit of
  //     that size still can't be told from the swap.
  // Otherwise it holds its 15 minutes.
  function notePendingSwap(current, swapHash = null) {
    const wallet = current?.approval?.wallet ?? null;
    if (!isAddress(wallet)) return;
    let hash = swapHash;
    if (!hash) {
      try {
        hash = spendPolicy.swapHashes?.(current.id)?.at(-1) ?? [...(current.swapHashesSeen ?? [])].at(-1) ?? null;
      } catch {
        hash = [...(current.swapHashesSeen ?? [])].at(-1) ?? null;
      }
    }
    // Every swap this operation let out was given back (refused, or never
    // sent): none can land, so no hold, hashless or not.
    if (!hash && (current.releasedHashes?.size ?? 0) > 0) return;
    const key = hash ? attemptKey(current.id, hash) : null;
    const existing = pendingSwaps.get(wallet);
    // The same swap again (its admission first, then Ant's answer): its
    // original time and evidence stay.
    if (existing && existing.swapHash && existing.swapHash === hash) return;
    // A late answer for a swap that has ended (verified, expired, proved)
    // brings nothing back, and never starts its 15 minutes afresh.
    if (key && endedHashes.has(key)) return;
    const at = (key && admittedAt.get(key)) ?? now();
    if (now() - at > PENDING_DEPOSIT_MS) {
      if (key) endedHashes.set(key, now());
      return;
    }
    pendingSwaps.set(wallet, {
      wallet,
      opId: current.id ?? null,
      at,
      xdaiWei: current.walletBefore?.xdaiWei ?? null,
      bzzPlur: current.walletBefore?.bzzPlur ?? null,
      swapXdaiWei: toBigInt(current.quote?.swapInputWei),
      requiredBzzPlur: current.swapNeedPlur ?? null,
      swapHash: hash,
      afterSeq: accountSeq,
    });
    savePendingSwaps();
  }

  // The bridge let a swap out (or gave one back): kept from that moment, so
  // a quit or a node stop before Ant answers can't lose it.
  function handleSwapEvent(event) {
    // Also while shutting down: still kept, so the next start holds it.
    const wallet = typeof event?.wallet === 'string' ? event.wallet.toLowerCase() : null;
    if (!isAddress(wallet) || typeof event.hash !== 'string') return;
    if (event.kind === 'transfer') {
      handleTransferEvent(event, wallet);
      return;
    }
    if (event.type === 'admitted') {
      admittedAt.set(attemptKey(event.opId, event.hash), now());
      const current = operation && operation.id === event.opId ? operation : null;
      if (current) (current.swapHashesSeen ||= new Set()).add(event.hash);
      notePendingSwap(
        current ?? { id: event.opId, approval: { wallet }, quote: { swapInputWei: String(event.xdaiWei ?? '') } },
        event.hash
      );
      emit();
    } else if (event.type === 'released') {
      // Refused, or nothing sent: no transaction went out, so its hold goes.
      // Not marked ended: the same transaction may be sent again by a new
      // attempt, which gets its own hold. This attempt keeps it as given
      // back, so its own late answer brings nothing back.
      if (operation && operation.id === event.opId) {
        operation.swapHashesSeen?.delete(event.hash);
        (operation.releasedHashes ||= new Set()).add(event.hash);
      }
      const record = pendingSwaps.get(wallet);
      if (record?.swapHash === event.hash && (record.opId ?? null) === (event.opId ?? null)) {
        pendingSwaps.delete(wallet);
        savePendingSwaps();
        emit();
      }
    }
  }

  // A top-up's transfer let out: its chequebook is held from that moment
  // (a quit or a node stop before Ant answers can't lose it), with the
  // transfer's hash. Given back (refused or unsent): the hold goes.
  function handleTransferEvent(event, wallet) {
    if (event.type === 'admitted') {
      const current = operation && operation.id === event.opId && operation.kind === 'deposit' ? operation : null;
      if (!current) return;
      admittedAt.set(attemptKey(event.opId, event.hash), now());
      transferAttempts.set(attemptKey(event.opId, event.hash), {
        opId: event.opId,
        hash: event.hash,
        wallet,
        chequebook: current.chequebook ?? null,
        amountPlur: current.params.amountPlur ? BigInt(current.params.amountPlur) : null,
        beforePlur: current.depositBefore ?? null,
        at: now(),
        status: 'pending',
        // Until the bridge says the chain took it, its send's outcome is
        // unknown (a stop or a timeout can cut the broadcast short).
        sent: false,
        uncertain: false,
      });
      current.transferHashSeen = event.hash;
      const entry = deposits.get(event.opId);
      if (entry) {
        entry.admitted.add(event.hash);
        entry.admittedAt ??= now();
        entry.wallet ??= wallet;
        entry.chequebook ??= current.chequebook ?? null;
      }
      // Provisional until Ant answers: no balance settles it yet (another
      // transfer could explain growth before the send's outcome is known).
      notePendingDeposit(current, event.hash, { provisional: true });
      emit();
    } else if (event.type === 'sent') {
      const attempt = transferAttempts.get(attemptKey(event.opId, event.hash));
      if (attempt) attempt.sent = true;
    } else if (event.type === 'uncertain') {
      // The send's outcome is unknown: no balance can ever settle it. Kept
      // on the attempt and the record (persisted), so neither the budget
      // closing on a stop nor a restart loses it.
      const attempt = transferAttempts.get(attemptKey(event.opId, event.hash));
      if (attempt) attempt.uncertain = true;
      for (const record of pendingDeposits.values()) {
        if (record.wallet === wallet && record.transferHash === event.hash && event.opId != null && record.owner === ownerOf(event.opId)) {
          record.requiredPlur = null;
          record.proof = 'none';
          record.uncertain = true;
          savePendingDeposits();
        }
      }
    } else if (event.type === 'released') {
      transferAttempts.delete(attemptKey(event.opId, event.hash));
      // Given back: that transfer never went out.
      deposits.get(event.opId)?.admitted.delete(event.hash);
      // Not sent: the hold goes, but the hash isn't ended (a new attempt may
      // send the same transaction).
      if (operation && operation.id === event.opId) {
        operation.transferHashSeen = null;
        (operation.releasedHashes ||= new Set()).add(event.hash);
      }
      // Only the record of the attempt given back: never one restored, or another attempt's.
      for (const record of [...pendingDeposits.values()]) {
        if (record.wallet === wallet && record.transferHash === event.hash && event.opId != null && record.owner === ownerOf(event.opId)) {
          dropRecord(record);
          savePendingDeposits();
          emit();
        }
      }
    }
  }

  // Ant says this operation's swap ended (the write went through, a later
  // step was reached, or its own receipt said it reverted). Ant's receipts
  // come unverified through the bridge, so the hold goes only once the
  // swap's own receipt is verified (confirmPendingSwaps), looked up now.
  function verifySwapHold(current) {
    if ((current?.swapHashesSeen?.size ?? 0) === 0) return;
    void confirmPendingSwaps({ again: true });
  }

  function settlePendingSwap(data, seq) {
    if (pendingSwaps.size === 0 || typeof data?.walletAddress !== 'string') return;
    const record = pendingSwaps.get(data.walletAddress.toLowerCase());
    if (!record || seq <= record.afterSeq) return;
    // A recorded hash waits for its own receipt.
    if (record.swapHash) return;
    let refilled;
    try {
      refilled = typeof spendPolicy.refilledSince === 'function' ? spendPolicy.refilledSince(record.at) : 0n;
    } catch {
      refilled = null;
    }
    if (refilled !== 0n) return;
    const bzz = toBigInt(data.walletBzzPlur);
    const proved =
      record.bzzPlur !== null &&
      record.requiredBzzPlur !== null &&
      record.requiredBzzPlur > 0n &&
      bzz !== null &&
      bzz - record.bzzPlur >= record.requiredBzzPlur;
    if (proved) {
      pendingSwaps.delete(record.wallet);
      savePendingSwaps();
    }
  }

  // A transaction's own receipt, read raw: it ends a hold only if it is that
  // transaction's (its hash), complete (mined in a block, with a status of
  // 0x1 or 0x0), from the node wallet to the contract it was sent to, and
  // verified (Colibri or the RPC quorum, transaction-service.js). Anything
  // else is unknown.
  function receiptEnds(answer, { hash, from, to }) {
    const receipt = answer?.receipt;
    if (!answer?.verified || !receipt || typeof receipt !== 'object') return false;
    const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
    return (
      same(receipt.transactionHash, hash) &&
      typeof receipt.blockNumber === 'string' &&
      /^0x[0-9a-f]+$/i.test(receipt.blockNumber) &&
      (receipt.status === '0x1' || receipt.status === '0x0') &&
      same(receipt.from, from) &&
      same(receipt.to, to)
    );
  }

  // Looks up the receipts of the held swaps and transfers with a hash. One
  // asked while a check runs (`again`) runs once more after it.
  let swapReceiptCheck = null;
  let checkAgain = false;
  function confirmPendingSwaps({ again = false } = {}) {
    if (typeof getSwapReceipt !== 'function') return null;
    if (swapReceiptCheck) {
      if (again) checkAgain = true;
      return swapReceiptCheck;
    }
    const swaps = [...pendingSwaps.values()].filter((record) => record.swapHash);
    // Every transfer attempt still unresolved, and any restored record (from
    // a previous run) with a hash and no attempt in this one.
    // Each is looked up on every pass within LANDED_HOLD_MS of its
    // admission; after that, as the record is kept until its proof, at most
    // once per LANDED_HOLD_MS (lookupDue): an old caution's hash isn't looked
    // up on every pass, but its verified receipt can still settle it.
    // A record with no attempt of its transaction in this run (restored)
    // gets one, under no operation: one per transaction.
    for (const record of pendingDeposits.values()) {
      if (
        record.transferHash &&
        !record.landed &&
        ![...transferAttempts.values()].some((attempt) => attempt.hash === record.transferHash)
      ) {
        transferAttempts.set(attemptKey(record.opId, record.transferHash), {
          opId: record.opId ?? null,
          hash: record.transferHash,
          wallet: record.wallet,
          chequebook: record.chequebook,
          amountPlur: record.amountPlur ?? null,
          beforePlur: record.beforePlur ?? null,
          // Its latest send: a transaction re-sent recently is asked about as
          // a recent one.
          at: Math.max(...transactionRecords(record.wallet, record.chequebook, record.transferHash).map((twin) => twin.at)),
          status: 'pending',
          sent: true,
          uncertain: record.uncertain === true,
        });
      }
    }
    pruneAttempts();
    // Each transaction is asked once a pass, however many attempts sent it;
    // those within their first hour first, then at most MAX_OLD_LOOKUPS older
    // ones, so old cautions never hold up a fresh receipt for long.
    const due = [...transferAttempts.values()].filter((attempt) => attempt.status === 'pending' && lookupDue(attempt));
    const young = (attempt) => now() - (attempt.at ?? now()) <= LANDED_HOLD_MS;
    const hashes = [...new Set([...due.filter(young), ...due.filter((attempt) => !young(attempt))].map((attempt) => attempt.hash))];
    const fresh = hashes.filter((hash) => due.some((attempt) => attempt.hash === hash && young(attempt)));
    const lookedUp = [...fresh, ...hashes.filter((hash) => !fresh.includes(hash)).slice(0, MAX_OLD_LOOKUPS)];
    const transfers = due.filter((attempt) => lookedUp.includes(attempt.hash));
    if (swaps.length === 0 && transfers.length === 0) return null;
    // Every transfer this pass will ask about is kept, and counted as due,
    // from now until its own answer is handled (one queued behind a slow
    // swap lookup included).
    for (const attempt of transfers) lookingUp.add(attempt);
    swapReceiptCheck = (async () => {
      const look = async (hash) => {
        try {
          return await getSwapReceipt(hash);
        } catch {
          return null;
        }
      };
      for (const record of swaps) {
        const answer = await look(record.swapHash);
        if (receiptEnds(answer, { hash: record.swapHash, from: record.wallet, to: SWAP_HELPER }) && pendingSwaps.get(record.wallet) === record) {
          endSwapRecord(record);
          emit();
        }
      }
      for (const hash of lookedUp) {
        const group = transfers.filter((attempt) => attempt.hash === hash);
        let answer;
        try {
          lastLookup.set(hash, now());
          answer = await look(hash);
        } finally {
          for (const attempt of group) lookingUp.delete(attempt);
        }
        // Every live attempt of this transaction, the ones the throttle left
        // out of this pass included: one transaction, one answer.
        const open = [...new Set([...group, ...transferAttempts.values()])].filter(
          (attempt) => attempt.hash === hash && attempt.status === 'pending'
        );
        if (open.length === 0 || !receiptEnds(answer, { hash, from: open[0].wallet, to: BZZ_TOKEN })) continue;
        const first = open[0];
        const records = first.chequebook ? transactionRecords(first.wallet, first.chequebook, hash) : [];
        if (answer.receipt.status === '0x0') {
          // Reverted: that transaction never will land. Its records go, for
          // every attempt that sent it; other transactions keep theirs.
          for (const attempt of open) {
            endedHashes.set(attemptKey(attempt.opId, hash), now());
            attempt.status = 'reverted';
          }
          for (const record of records) dropRecord(record);
          if (records.length > 0) savePendingDeposits();
          for (const attempt of open) operationReverted(attempt.opId, hash);
        } else {
          // Mined: the deposit landed once. It confirms the attempts that
          // sent it (a restored one included), on their own records only: an
          // attempt the bridge let out but never said was sent (one that may
          // still be given back) keeps its own record and its own fate. One
          // confirmation carries the one credit: an existing one, else the
          // senders' oldest record, else a new one for the first sender.
          // Possibly sent: the bridge said sent, or that the send's outcome
          // is uncertain (it says one or the other, never both), or a
          // restored attempt. Only an admission with neither (one a give-back
          // can still end) is not.
          const possiblySent = (attempt) => attempt.sent === true || attempt.uncertain === true || attempt.opId == null;
          const senders = open.filter(possiblySent);
          if (senders.length === 0) {
            // Only admissions that may still be given back: the transaction
            // is verified mined all the same. Its confirmation is kept in a
            // record of its own, which no give-back removes.
            const confirmation = transactionRecords(first.wallet, first.chequebook, hash).find((record) => record.landed);
            for (const attempt of open) {
              endedHashes.set(attemptKey(attempt.opId, hash), now());
              attempt.status = 'landed';
            }
            if (!confirmation) transferLanded({ ...first, opId: null }, null);
            for (const attempt of open) operationLanded(attempt.opId);
            emit();
            continue;
          }
          const owners = new Set(senders.map((attempt) => (attempt.opId != null ? ownerOf(attempt.opId) : null)));
          const restoredSender = senders.some((attempt) => attempt.opId == null);
          const theirs = records.filter(
            (record) => record.landed || owners.has(record.owner) || (restoredSender && !String(record.owner ?? '').startsWith(`${runId}:`))
          );
          const keep = theirs.find((record) => record.landed) ?? theirs[0] ?? null;
          const twins = theirs.filter((record) => record !== keep);
          for (const record of twins) dropRecord(record);
          // Saved now: the confirmation keeping its time saves nothing itself.
          if (twins.length > 0) savePendingDeposits();
          for (const attempt of senders) {
            endedHashes.set(attemptKey(attempt.opId, hash), now());
            attempt.status = 'landed';
          }
          const sender = (keep && senders.find((attempt) => attempt.opId != null && ownerOf(attempt.opId) === keep.owner)) ?? senders[0];
          transferLanded(sender, keep);
          for (const attempt of senders) if (attempt !== sender) operationLanded(attempt.opId);
        }
        emit();
      }
      pruneAttempts();
    })().finally(() => {
      for (const attempt of transfers) lookingUp.delete(attempt);
      swapReceiptCheck = null;
      if (checkAgain) {
        checkAgain = false;
        void confirmPendingSwaps();
      }
    });
    return swapReceiptCheck;
  }

  // Whether a pending transfer's receipt is to be asked for on this pass.
  function lookupDue(attempt) {
    if (now() - (attempt.at ?? now()) <= LANDED_HOLD_MS) return true;
    const last = lastLookup.get(attempt.hash);
    return last === undefined || now() - last >= LANDED_HOLD_MS;
  }

  function publicPendingSwap() {
    const wallet = account?.walletAddress ?? null;
    if (!swapHolds(wallet)) return null;
    const record = pendingSwaps.get(wallet);
    return { since: record.at, until: record.at + PENDING_DEPOSIT_MS };
  }

  // A held top-up for the node's own wallet and chequebook that a balance
  // read can still settle or show: worth reading in any cadence.
  function balanceNeeded() {
    const wallet = account?.walletAddress ?? null;
    const book = account?.chequebook?.address ?? null;
    if (!wallet || !book) return pendingDeposits.size > 0;
    return recordsFor(wallet, book).some((record) => isActive(record) || (record.landed && snapshotBefore(account, record)));
  }

  // Whether account snapshot `acc` was read at or before `record`'s
  // confirmation: by the read's place in the order, not its time.
  function snapshotBefore(acc, record) {
    return Boolean(record?.landed) && (acc?.seq ?? 0) <= (record.afterSeq ?? 0);
  }

  // Whether account snapshot `acc` was read before any top-up into its
  // wallet's chequebook was confirmed landed.
  function readBeforeConfirmation(acc) {
    const wallet = acc?.walletAddress ?? null;
    const book = acc?.chequebook?.address ?? null;
    return recordsFor(wallet, book).some((record) => snapshotBefore(acc, record));
  }

  // Why a top-up is held, from the chequebook's whole list (any active
  // record without a known book): one that may still be on its way, or else
  // a confirmed one being read again.
  function holdMessage(wallet = account?.walletAddress ?? null, book = account?.chequebook?.address ?? null) {
    return holdMessageFor(wallet && book ? recordsFor(wallet, book) : [...pendingDeposits.values()]);
  }

  // The refusal for records still holding: one that may still be on its way,
  // a confirmed one being read again, or both (the confirmation then holds
  // past the other's 15 minutes, so the 15 minutes aren't promised).
  function holdMessageFor(records) {
    const held = records.filter(isActive);
    const pending = held.some((record) => !record.landed) || held.length === 0;
    const landed = held.some((record) => record.landed);
    if (pending && landed) return PENDING_AND_LANDED_MESSAGE;
    return pending ? PENDING_DEPOSIT_MESSAGE : LANDED_DEPOSIT_MESSAGE;
  }

  // The record that speaks for the node's wallet and chequebook, from the
  // whole list: an attempt still unresolved within its hold first (its
  // warning), then a confirmation within its hour, then the newest past its
  // hold. An older confirmation never hides a newer caution, even when no
  // read since it has answered: it is published beside it (`confirmed`,
  // with `awaitingRead`).
  function currentPending() {
    const records = recordsFor(account?.walletAddress ?? null, account?.chequebook?.address ?? null);
    if (records.length === 0) return null;
    const newest = (list) => list.at(-1) ?? null;
    return (
      newest(records.filter((record) => !record.landed && isActive(record))) ??
      newest(records.filter((record) => record.landed && isActive(record))) ??
      newest(records)
    );
  }

  // The latest hold end of the node's chequebook's records still held, or
  // null: a screen's own timer never offers a top-up another record holds.
  function latestHoldEnd() {
    const ends = recordsFor(account?.walletAddress ?? null, account?.chequebook?.address ?? null)
      .filter(holdActive)
      .map(holdEnd);
    return ends.length ? Math.max(...ends) : null;
  }

  // Each held record's hold end tells the screens again which warning
  // applies (the speaking record changes then), on a quiet node too.
  function armHoldTimer() {
    clearTimeout(holdTimer);
    holdTimer = null;
    if (disposed) return;
    const ends = [...pendingDeposits.values()].filter(holdActive).map(holdEnd);
    if (ends.length === 0) return;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      emit();
    }, Math.max(0, Math.min(...ends) - now()) + 1);
    holdTimer.unref?.();
  }

  // After PENDING_DEPOSIT_MS it holds nothing back but stays, expired, as a
  // caution: Freedom couldn't confirm it, and a new top-up adds to it if it
  // still lands.
  function publicPendingDeposit() {
    const record = currentPending();
    if (!record) return publicLedgerCaution();
    return {
      amountPlur: record.amountPlur === null ? null : record.amountPlur.toString(),
      since: record.at,
      // When the hold ends: a screen open on a quiet node looks again then.
      until: holdEnd(record),
      expired: !isActive(record),
      // When the last record still held on this chequebook stops holding
      // (null: none holds): Top Up waits for it, whichever record speaks.
      holdUntil: latestHoldEnd(),
      // Its verified receipt says it landed; the balance is being read again.
      landed: record.landed === true,
      confirmedAt: record.landed ? (record.landedAt ?? null) : null,
      // The balance shown was read before that confirmation: it can't show it.
      awaitingRead: record.landed === true && snapshotBefore(account, record),
      // When the balance shown was last read (for a caution beside it).
      readAt: account?.at ?? null,
      // Beside a newer caution that speaks: a top-up Freedom confirmed landed
      // that no balance read since has shown yet. While it is listed, no
      // screen calls the book used up, and a deliberate top-up names it.
      confirmed: record.landed ? null : publicConfirmation(),
    };
  }

  // With no record left on the chequebook (pruned, or a later attempt's
  // give-back), a top-up still unconfirmed in the ledger stays said, as an
  // expired caution: it holds nothing back, and a new top-up adds to it.
  function publicLedgerCaution() {
    // Not the top-up still running (its own screen speaks for it).
    const running = operation && !['done', 'failed'].includes(operation.phase) ? operation.id : null;
    const entry = ledgerCaution(account?.walletAddress ?? null, account?.chequebook?.address ?? null, running);
    if (!entry) return null;
    const since = entry.admittedAt ?? entry.at;
    return {
      amountPlur: entry.amountPlur ?? null,
      since,
      until: since + PENDING_DEPOSIT_MS,
      expired: true,
      landed: false,
      confirmedAt: null,
      awaitingRead: false,
      readAt: account?.at ?? null,
      holdUntil: null,
      confirmed: null,
    };
  }

  // The newest top-up into the node's chequebook confirmed landed and not yet
  // shown by a read newer than its confirmation (a read that shows it drops
  // its record), or null.
  function publicConfirmation() {
    const record = recordsFor(account?.walletAddress ?? null, account?.chequebook?.address ?? null)
      .filter((entry) => entry.landed)
      .at(-1);
    if (!record) return null;
    return {
      amountPlur: record.amountPlur === null ? null : record.amountPlur.toString(),
      since: record.at,
      confirmedAt: record.landedAt ?? null,
      awaitingRead: snapshotBefore(account, record),
    };
  }

  // Held back: a top-up into a chequebook any of whose records is active.
  // With no account read yet, any active record holds (it may be this node's).
  function pendingHolds(wallet = account?.walletAddress ?? null, book = account?.chequebook?.address ?? null) {
    if (wallet && book) return recordsFor(wallet, book).some(isActive);
    return [...pendingDeposits.values()].some(isActive);
  }

  // The evidence is read here, before the operation's budget closes:
  //   - 'growth': the book must grow by the amount (the shortfall, for a top-up
  //     to the target), plus any refill of Ant's own that could explain it;
  //   - 'none': another transfer could explain any growth (an uncertain send,
  //     or a refill record that can't be read), so no balance settles it.
  //   - while the send's outcome isn't known yet (the record written at the
  //     bridge's admission, `provisional`), no balance settles it either.
  // A record that once had no balance proof never gains one.
  function notePendingDeposit(current, transferHash = null, { provisional = false } = {}) {
    const wallet = current.approval?.wallet ?? null;
    const chequebook = current.chequebook ?? null;
    if (!isAddress(wallet) || !isAddress(chequebook)) return;
    const hash = transferHash ?? current.transferHashSeen ?? null;
    // Every transfer this operation let out was given back: nothing can land.
    if (!hash && (current.releasedHashes?.size ?? 0) > 0) return;
    const key = hash ? attemptKey(current.id, hash) : null;
    // A late answer for a transfer that has ended brings nothing back.
    if (key && endedHashes.has(key)) return;
    // This attempt's own record, if there is one; other attempts' records on
    // the chequebook are left as they are.
    const existing = attemptRecord(wallet, chequebook, hash, current.id ?? null);
    const sameAttempt = Boolean(existing) && (existing.opId ?? null) === (current.id ?? null);
    const amountPlur = current.params.amountPlur ? BigInt(current.params.amountPlur) : null;
    let refilled;
    let uncertainSend = false;
    try {
      uncertainSend = spendPolicy.depositUncertain?.(current.id) === true;
      refilled = typeof spendPolicy.refilledSince === 'function' ? spendPolicy.refilledSince(current.armedAt - RECENT_REFILL_MS) : 0n;
    } catch {
      refilled = null;
    }
    // An uncertain send, once known, is final for this attempt, whatever the
    // budget says now (a stop closes it) and across a restart.
    // A transfer the bridge let out but never said was sent (a broadcast cut
    // short by a stop or a timeout) counts as uncertain too.
    const unsent = [...transferAttempts.values()].some((attempt) => attempt.opId === current.id && attempt.hash === hash && !attempt.sent);
    const uncertainKnown = (sameAttempt && existing.uncertain === true) || attemptUncertain(current) || (!provisional && unsent);
    const proof =
      provisional || uncertainKnown || (sameAttempt && existing.proof === 'none' && !existing.provisional)
        ? { kind: 'none' }
        : current.pendingProof ?? (uncertainSend || refilled === null ? { kind: 'none' } : { kind: 'growth', refilledPlur: refilled });
    const base = amountPlur ?? (current.shortfallBefore > 0n ? current.shortfallBefore : 1n);
    const requiredPlur = proof.kind === 'none' ? null : base + (proof.refilledPlur ?? 0n);
    if (existing) dropRecord(existing);
    const next = {
      wallet,
      chequebook,
      opId: current.id ?? null,
      amountPlur,
      beforePlur: current.depositBefore ?? null,
      requiredPlur,
      proof: requiredPlur === null ? 'none' : 'growth',
      provisional,
      // The same transfer (its admission first, then Ant's answer): its
      // first time stays.
      at: sameAttempt ? existing.at : ((key && admittedAt.get(key)) ?? now()),
      transferHash: hash,
      uncertain: uncertainKnown,
      landed: sameAttempt ? existing.landed === true : false,
      landedAt: sameAttempt ? existing.landedAt ?? null : null,
      // Only a read started after this one was recorded can settle it.
      afterSeq: sameAttempt ? existing.afterSeq : accountSeq,
      // Its own key (owner and hash): a re-send of another attempt's
      // transaction is kept beside that one's record, never over it.
      owner: ownerOf(current.id),
    };
    pendingDeposits.set(recordKey(next), next);
    savePendingDeposits();
  }

  // A top-up's transfer whose verified receipt says it mined: the deposit
  // landed. Reads started before may still show the old balance, so the hold
  // stays until a read started after this (settlePendingDeposit), and none
  // started before counts; the result that offered Try Again is done.
  function transferLanded(attempt, record) {
    // Kept as a confirmation even when a balance had already cleared its hold
    // (a balance source can go back to an older answer), in its own record
    // beside any other attempt on the chequebook: held until a read started
    // after this shows the credit, within LANDED_HOLD_MS, and after that kept
    // to say so beside any balance that still doesn't show it.
    let confirmed = record;
    if (!confirmed && attempt.chequebook && isAddress(attempt.wallet)) {
      confirmed = {
        wallet: attempt.wallet,
        chequebook: attempt.chequebook,
        opId: attempt.opId,
        amountPlur: attempt.amountPlur ?? null,
        beforePlur: attempt.beforePlur ?? null,
        requiredPlur: null,
        proof: 'none',
        provisional: false,
        uncertain: attempt.uncertain === true,
        at: attempt.at ?? now(),
        transferHash: attempt.hash,
        owner: attempt.opId != null ? ownerOf(attempt.opId) : `${runId}:restored`,
      };
      pendingDeposits.set(recordKey(confirmed), confirmed);
    }
    // A confirmation already made keeps its time (its hour isn't renewed).
    if (confirmed && !confirmed.landed) {
      confirmed.landed = true;
      confirmed.landedAt = now();
      confirmed.afterSeq = accountSeq;
      savePendingDeposits();
    }
    // No read started before this confirmation shows as current.
    accountFloor = accountSeq;
    operationLanded(attempt.opId);
    void refresh({ withAccount: true, freshAccount: true });
  }

  // The top-up operation `opId` landed (its verified receipt, or a balance
  // accepted as proof): done, whatever its phase. One still running finishes
  // as done when its answer comes (failOperation reads `landed`); one no
  // longer on screen has its recorded outcome made done.
  function operationLanded(opId, { byBalance = false } = {}) {
    if (opId == null) return;
    const entry = deposits.get(opId);
    if (entry) entry.fate = 'landed';
    const op = operation && operation.id === opId ? operation : null;
    if (op && op.kind === 'deposit') {
      op.landed = true;
      // Done on a balance, not its receipt: its own verified revert undoes it.
      if (byBalance) balanceLanded.set(opId, now());
      else balanceLanded.delete(opId);
      // Failed, or done only because an earlier attempt landed: its own
      // transfer landed too.
      if (op.phase === 'failed' || (op.phase === 'done' && op.result?.earlierLanded)) {
        op.phase = 'done';
        op.result = { deposit: true, confirmedLater: true };
        op.error = null;
        op.notice = null;
        op.uncertain = false;
        op.check = null;
        recordOutcome(op);
      }
      reconcileRetries(opId);
      return;
    }
    if (byBalance) balanceLanded.set(opId, now());
    else balanceLanded.delete(opId);
    const ended = outcomes.get(opId);
    if (ended && ended.kind === 'deposit' && (ended.phase === 'failed' || (ended.phase === 'done' && ended.result?.earlierLanded))) {
      correctOutcome(opId, { phase: 'done', result: { deposit: true, confirmedLater: true }, error: null, notice: null, uncertain: false, check: null });
    }
    reconcileRetries(opId);
  }

  // A recorded outcome corrected, and every end listener told.
  function correctOutcome(opId, changes) {
    const ended = outcomes.get(opId);
    if (!ended) return;
    const next = { ...ended, ...changes };
    next.earlier = earlierView(opId);
    if (JSON.stringify(next) === JSON.stringify(ended)) return;
    outcomes.set(opId, next);
    for (const listener of endListeners) {
      try {
        listener({ ...next });
      } catch (err) {
        log.warn(`[PublishSetup] an operation's end listener failed: ${err?.message || err}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Try Again on a top-up is a linked retry: it carries the id of the
  // operation it repeats, and the ledger (`deposits`) keeps that link and each
  // attempt's own result. Whenever either attempt resolves, the retry is
  // reconciled with it: withdrawn before it is sent once the earlier attempt
  // is confirmed landed, done as "the earlier top-up landed" if it added
  // nothing, and never put back to Try Again while the earlier attempt is
  // unresolved or confirmed. A top-up chosen afresh has no link.
  // ---------------------------------------------------------------------------

  // `retryOf` is the operation the retry repeats, past any that definitely
  // spent nothing (it ended adding nothing, and no write of it reached the
  // node: a price that failed, a rejection, a withdrawal): those add no link.
  // `lineage` is every attempt it repeats, kept whole with the entry, so how
  // they stand is read without walking a chain of any length.
  function noteDeposit(op, requested) {
    const retryOf = linkTarget(requested);
    // The attempt it repeats, and of the attempts that one repeats only those
    // that can still matter: a long run of attempts that are known to have
    // added nothing for good costs nothing per entry.
    const lineage = retryOf == null ? [] : [...new Set([retryOf, ...(deposits.get(retryOf)?.lineage ?? []).filter(stillMatters)])];
    op.retryOf = retryOf;
    deposits.set(op.id, {
      id: op.id,
      retryOf,
      lineage,
      amountPlur: op.params.amountPlur ?? null,
      fate: 'open',
      // What its own failure said, before any word about the earlier attempt.
      baseError: null,
      // Whether a write of it reached the node.
      dispatched: false,
      // The transfers the chain bridge let out for it and never gave back
      // (refused or unsent): evidence that it may have gone out.
      admitted: new Set(),
      // Of those, the ones whose own verified receipt said they reverted:
      // only these make "nothing" definite. Kept here, apart from the
      // attempts and records that pruning removes.
      reverted: new Set(),
      // Whether it was written to the bundled node, whose transfers the
      // bridge sees: only there does no admission prove nothing went out.
      bundled: null,
      // The wallet and chequebook it was priced for, and when the bridge
      // first let a transfer of it out: what Check Deposit and a fresh
      // top-up's approval say of it while it is unconfirmed.
      wallet: null,
      chequebook: null,
      admittedAt: null,
      at: now(),
    });
  }

  // The attempt a retry of `id` links to: `id`, or past it while it spent
  // nothing for certain.
  function linkTarget(id) {
    const seen = new Set();
    while (id != null && !seen.has(id)) {
      seen.add(id);
      const entry = deposits.get(id);
      if (!entry || !spentNothing(entry) || entry.retryOf == null) return id;
      id = entry.retryOf;
    }
    return id ?? null;
  }

  // Ended adding nothing, with no write of it at the node, and nothing let
  // out for it: a retry links past it.
  function spentNothing(entry) {
    return entry.fate === 'none' && !entry.dispatched && wentNowhere(entry);
  }

  // Positive evidence that an attempt never went out: no transfer of it the
  // bridge let out and kept (none admitted, or every one given back), where
  // the bridge sees every transfer (not written, or written to the bundled
  // node), and no receipt of it due or being looked up. A result of
  // "nothing" alone is no such evidence: a transfer let out may still land.
  function wentNowhere(entry) {
    if (entry.admitted.size > 0) return false;
    if (entry.dispatched && entry.bundled !== true) return false;
    return !receiptDue(entry.id);
  }

  // A transfer of it the bridge let out whose own verified receipt never
  // said it reverted: its "nothing" (Ant's word, or no answer before the
  // lookups stopped) stays unconfirmed for good.
  function unproven(entry) {
    for (const hash of entry.admitted) if (!entry.reverted.has(hash)) return true;
    return false;
  }

  // The newest top-up of this run into `wallet`'s `chequebook`, other than
  // `except`, that the bridge let a transfer of out and that is still
  // unconfirmed (unknown, or "nothing" without a verified revert), or null:
  // kept in the ledger whatever the pending list holds.
  function ledgerCaution(wallet, chequebook, except = null) {
    if (!wallet || !chequebook) return null;
    let found = null;
    for (const entry of deposits.values()) {
      if (entry.id === except || entry.admitted.size === 0) continue;
      if (entry.wallet !== wallet.toLowerCase() || entry.chequebook !== chequebook.toLowerCase()) continue;
      if (entry.fate !== 'unresolved' && !(entry.fate === 'none' && unproven(entry))) continue;
      if (!found || (entry.admittedAt ?? entry.at) > (found.admittedAt ?? found.at)) found = entry;
    }
    return found;
  }

  // Added nothing for good: nothing went out, or every transfer let out was
  // verified reverted, and no receipt is due.
  function definitelyNothing(entry) {
    if (entry.fate !== 'none' || unproven(entry) || receiptDue(entry.id)) return false;
    return entry.admitted.size > 0 || wentNowhere(entry);
  }

  // A receipt of operation `id`'s transfer still to look up, or being looked up.
  function receiptDue(id) {
    for (const attempt of transferAttempts.values()) if (attempt.opId === id && attempt.status === 'pending') return true;
    for (const attempt of lookingUp) if (attempt.opId === id) return true;
    return false;
  }

  // An ancestor whose standing can still change, or say something: no
  // longer known (it counts as unresolved), still open or unresolved,
  // landed, or "nothing" without proof it never went out. Only one that
  // positively never went out can go from a lineage.
  function stillMatters(id) {
    const entry = deposits.get(id);
    return !entry || !definitelyNothing(entry);
  }

  // How attempts `ids` stand: 'landed' if any is confirmed landed, else
  // 'unresolved' if any may still land (its receipt still due, whatever its
  // result said) or is no longer known (never 'none' on missing evidence),
  // else 'none'. Null for none at all.
  function lineageState(ids) {
    if (!ids || ids.length === 0) return null;
    let unresolved = false;
    for (const id of ids) {
      const entry = deposits.get(id);
      if (!entry) {
        unresolved = true;
        continue;
      }
      if (entry.fate === 'landed') return 'landed';
      if (entry.fate === 'unresolved' || entry.fate === 'open') unresolved = true;
      // "Nothing" with a transfer let out that no verified receipt said
      // reverted, or whose receipt is still due: it may yet have landed.
      if (entry.fate === 'none' && (unproven(entry) || receiptDue(entry.id))) unresolved = true;
    }
    return unresolved ? 'unresolved' : 'none';
  }

  // How the attempts a retry of `id` would repeat stand.
  function linkState(id) {
    const target = linkTarget(id);
    if (target == null) return null;
    return lineageState([target, ...(deposits.get(target)?.lineage ?? [])]);
  }

  // How the attempts top-up `id` repeats stand.
  function chainState(id) {
    return lineageState(deposits.get(id)?.lineage);
  }

  // The screens' word for it: 'landed', 'unconfirmed' or 'nothing', or null.
  function earlierView(id) {
    const state = chainState(id);
    return state === 'landed' ? 'landed' : state === 'unresolved' ? 'unconfirmed' : state === 'none' ? 'nothing' : null;
  }

  // How a retry that ended stands, from its own result and the earlier
  // attempt's; null leaves it as it is.
  //   - its own transfer may still land: its uncertainty stays until that
  //     resolves (an earlier attempt confirmed meanwhile is said);
  //   - it added nothing, and the earlier attempt landed: done, no Try Again;
  //   - it added nothing, and the earlier attempt may still land: failed,
  //     with Check Deposit first (`earlier: 'unconfirmed'`), never Try Again;
  //   - neither added anything: its own failure, and Try Again.
  function linkedEnding(entry, view) {
    if (!entry || entry.retryOf == null || entry.fate === 'landed' || entry.fate === 'open') return null;
    // A swap that may still be pending is checked on the wallet first.
    if (view.check === 'wallet') return null;
    const earlier = chainState(entry.id);
    if (entry.fate === 'unresolved') {
      return {
        phase: 'failed',
        result: null,
        error: earlier === 'landed' ? RETRY_EARLIER_LANDED_UNCERTAIN_MESSAGE : entry.baseError ?? view.error,
        uncertain: true,
      };
    }
    if (earlier === 'landed') {
      return {
        phase: 'done',
        result: { deposit: true, earlierLanded: true, ...(entry.withdrawn || !entry.dispatched ? { withdrawn: true } : {}) },
        error: null,
        notice: null,
        uncertain: false,
        check: null,
      };
    }
    // A retry never sent has no failure of its own to report.
    const base = entry.baseError ?? (earlier === 'unresolved' ? null : RETRY_EARLIER_UNDONE_MESSAGE);
    return {
      phase: 'failed',
      result: null,
      error: earlier !== 'unresolved' ? base : base ? `${base} ${RETRY_EARLIER_PENDING_NOTE}` : RETRY_NOT_SENT_EARLIER_PENDING_MESSAGE,
      notice: null,
      uncertain: false,
      check: null,
    };
  }

  // Applies linkedEnding to retry `id`, on screen or recorded; true if it
  // changed. One not yet sent whose earlier attempt landed is withdrawn.
  function applyLink(id) {
    const entry = deposits.get(id);
    if (!entry || entry.retryOf == null) return false;
    const op = operation && operation.id === id && operation.kind === 'deposit' ? operation : null;
    if (op) {
      if (chainState(id) === 'landed' && unsent(op)) {
        withdrawRetry(op);
        return true;
      }
      if (op.phase !== 'failed' && !(op.phase === 'done' && op.result?.earlierLanded)) return false;
      const next = linkedEnding(entry, op);
      if (!next || Object.keys(next).every((key) => JSON.stringify(op[key] ?? null) === JSON.stringify(next[key] ?? null))) return false;
      Object.assign(op, next);
      recordOutcome(op);
      emit();
      return true;
    }
    const ended = outcomes.get(id);
    if (!ended || ended.kind !== 'deposit') return false;
    if (ended.phase !== 'failed' && !(ended.phase === 'done' && ended.result?.earlierLanded)) {
      correctOutcome(id, {});
      return false;
    }
    const next = linkedEnding(entry, ended);
    correctOutcome(id, next ?? {});
    return Boolean(next);
  }

  // A top-up not yet sent, and with nothing of it on its way: still being
  // priced or asked about, waiting for funds, or between tries.
  function unsent(op) {
    return QUOTING_PHASES.has(op.phase) || op.phase === APPROVING_PHASE || (op.phase === 'executing' && !op.executed);
  }

  // A retry whose earlier attempt landed, stopped before it is sent: its ask
  // withdrawn, its budget closed, and done with why.
  function withdrawRetry(op) {
    log.info('[PublishSetup] a retried top-up landed: its retry is not sent');
    withdrawAsk(op);
    const entry = deposits.get(op.id);
    if (entry) Object.assign(entry, { fate: 'none', withdrawn: true });
    finishOperation(op, { deposit: true, earlierLanded: true, withdrawn: true });
  }

  // Attempt `changedId`'s result changed: it and every retry that repeats
  // it (its lineage), on screen or recorded, are reconciled.
  function reconcileRetries(changedId) {
    if (changedId == null) return;
    for (const entry of [...deposits.values()]) {
      if (entry.id === changedId || entry.lineage.includes(changedId)) applyLink(entry.id);
    }
  }

  // The ledger keeps what a retry on screen or recorded can still reach (it
  // and its whole lineage), and otherwise only recent entries, within
  // MAX_DEPOSIT_LEDGER.
  function pruneDeposits() {
    const reachable = new Set();
    const roots = [operation?.id, ...outcomes.keys()].filter((id) => id != null);
    for (const root of roots) {
      reachable.add(root);
      for (const id of deposits.get(root)?.lineage ?? []) reachable.add(id);
    }
    for (const [id, entry] of deposits) {
      if (!reachable.has(id) && now() - entry.at > LATE_ANSWER_KEEP_MS) deposits.delete(id);
    }
    for (const id of [...deposits.keys()]) {
      if (deposits.size <= MAX_DEPOSIT_LEDGER) break;
      if (!reachable.has(id)) deposits.delete(id);
    }
  }

  // Operation `current`'s transfer record goes: it is known to have landed.
  function dropTransferRecord(current) {
    const hash = current.transferHashSeen;
    if (!hash) return;
    const record = attemptRecord(current.approval?.wallet ?? null, current.chequebook ?? null, hash, current.id);
    if (record && !record.landed) {
      dropRecord(record);
      savePendingDeposits();
    }
  }

  // Attempts that can still matter: unresolved ones with a hold, an operation
  // on screen or a recorded outcome to correct, within LANDED_HOLD_MS of
  // their admission. Resolved ones stay while their operation is current
  // (failOperation reads them).
  function pruneAttempts() {
    // Last lookups only for transfers still tracked.
    for (const hash of [...lastLookup.keys()]) {
      if (![...transferAttempts.values()].some((attempt) => attempt.hash === hash)) lastLookup.delete(hash);
    }
    // Admission times and ended keys only as long as a late answer can come.
    for (const [key, at] of admittedAt) if (now() - at > LATE_ANSWER_KEEP_MS) admittedAt.delete(key);
    for (const [key, at] of endedHashes) if (now() - at > LATE_ANSWER_KEEP_MS) endedHashes.delete(key);
    // Done on a balance: kept only while a receipt can still correct it.
    for (const [opId, at] of balanceLanded) {
      if (now() - at > LATE_ANSWER_KEEP_MS && ![...transferAttempts.values()].some((attempt) => attempt.opId === opId)) {
        balanceLanded.delete(opId);
      }
    }
    pruneDeposits();
    for (const [key, attempt] of transferAttempts) {
      // Its receipt is being looked up: it stays until the answer is handled.
      if (lookingUp.has(attempt)) continue;
      const current = operation?.id === attempt.opId;
      const held = [...pendingDeposits.values()].some((record) => record.transferHash === attempt.hash);
      const recorded = outcomes.has(attempt.opId);
      const old = now() - (attempt.at ?? now()) > LANDED_HOLD_MS;
      // A pending one stays while a record holds it (the record is kept until
      // its proof); otherwise while it can still matter, within the hour.
      if (attempt.status !== 'pending' ? !current : !held && (old || (!current && !recorded))) transferAttempts.delete(key);
    }
  }

  // A top-up whose transfer's verified receipt says it reverted: it added
  // nothing. One done on a balance is a failure after all (the balance came
  // from elsewhere), and one whose uncertain failure was on screen, or
  // recorded, is told plainly. A linked retry is then reconciled with the
  // attempt it repeats: never Try Again while that one is unresolved or
  // confirmed.
  function operationReverted(opId, hash = null) {
    const entry = deposits.get(opId);
    if (entry && hash) entry.reverted.add(hash);
    const op = operation && operation.id === opId ? operation : null;
    if (op && op.kind === 'deposit') {
      op.landed = false;
      const wasBalance = balanceLanded.delete(opId);
      if ((op.phase === 'done' && wasBalance) || (op.phase === 'failed' && op.uncertain && op.check !== 'wallet')) {
        const message = wasBalance ? TRANSFER_REVERTED_MESSAGE : TRANSFER_REVERTED_PLAIN_MESSAGE;
        if (entry) Object.assign(entry, { fate: 'none', baseError: message, dispatched: true });
        Object.assign(op, { phase: 'failed', result: null, error: message, uncertain: false, check: null });
        Object.assign(op, linkedEnding(entry, op) ?? {});
        recordOutcome(op);
      }
      reconcileRetries(opId);
      return;
    }
    // One no longer on screen: its recorded outcome, if a balance made it
    // done, or it failed uncertain.
    const ended = outcomes.get(opId);
    if (ended && ended.kind === 'deposit') {
      const wasBalance = ended.phase === 'done' && balanceLanded.delete(opId);
      if (wasBalance || (ended.phase === 'failed' && ended.uncertain && ended.check !== 'wallet')) {
        const message = wasBalance ? TRANSFER_REVERTED_MESSAGE : TRANSFER_REVERTED_PLAIN_MESSAGE;
        if (entry) Object.assign(entry, { fate: 'none', baseError: message, dispatched: true });
        const failed = { phase: 'failed', result: null, error: message, notice: null, uncertain: false, check: null };
        correctOutcome(opId, { ...failed, ...(linkedEnding(entry, { ...ended, ...failed }) ?? {}) });
      }
    } else if (entry && entry.fate === 'unresolved') {
      Object.assign(entry, { fate: 'none', dispatched: true });
    }
    reconcileRetries(opId);
  }

  // Whether the bridge let a transfer of operation `current` out and never
  // gave it back: kept apart from the budget, which a node stop closes (and
  // its counters with it) before Ant's answer may be handled.
  function transferLetOut(current) {
    for (const attempt of transferAttempts.values()) if (attempt.opId === current?.id && attempt.status !== 'reverted') return true;
    return false;
  }

  // Whether operation `current`'s transfer's verified receipt said it reverted.
  function attemptReverted(current) {
    for (const attempt of transferAttempts.values()) {
      if (attempt.opId === current?.id && attempt.status === 'reverted') return true;
    }
    return false;
  }

  // Whether operation `current`'s transfer is known to have landed.
  function attemptLanded(current) {
    if (current?.landed) return true;
    for (const attempt of transferAttempts.values()) {
      if (attempt.opId === current?.id && attempt.status === 'landed') return true;
    }
    return false;
  }

  // Whether operation `current`'s transfer went out only uncertainly.
  function attemptUncertain(current) {
    for (const attempt of transferAttempts.values()) {
      if (attempt.opId === current?.id && attempt.uncertain) return true;
    }
    return false;
  }

  // Ant answered a top-up whose transfer was admitted: its record, written
  // provisionally at admission, gets the evidence it can (a send that went
  // out only uncertainly, or a refill, may leave a balance proving nothing).
  function finalizeTransfer(current) {
    const hash = current.transferHashSeen;
    if (!hash) return;
    const record = attemptRecord(current.approval?.wallet ?? null, current.chequebook ?? null, hash, current.id);
    if (record?.provisional) notePendingDeposit(current, hash);
  }

  // What a record's growth counts from: its own baseline, plus the amount of
  // every older confirmation still listed whose credit that baseline can't
  // include yet (it was read below that confirmation's baseline plus its
  // amount). One increase is attributed once, oldest first: a confirmed top-up
  // that explains it leaves none of it to a later attempt.
  function attributedBase(record, records = recordsFor(record.wallet, record.chequebook)) {
    if (record.beforePlur === null || record.beforePlur === undefined) return null;
    let base = record.beforePlur;
    for (const older of records) {
      if (older === record) break;
      if (!older.landed || older.amountPlur === null || older.beforePlur === null) continue;
      // The same transaction as this one: one credit, not two.
      if (record.transferHash && older.transferHash === record.transferHash) continue;
      if (record.beforePlur < older.beforePlur + older.amountPlur) base += older.amountPlur;
    }
    return base;
  }

  // The other records of `settled`'s transaction (other attempts that sent
  // the same signed transaction): its one credit settles them too.
  function dropTwins(settled) {
    if (!settled.transferHash) return;
    for (const twin of transactionRecords(settled.wallet, settled.chequebook, settled.transferHash)) {
      if (twin === settled) continue;
      dropRecord(twin);
      if (!twin.landed && twin.opId != null) operationLanded(twin.opId, { byBalance: true });
    }
  }

  // What top-up `current`'s growth counts from: its priced balance, past any
  // confirmation still listed that it can't include (attributedBase).
  function operationBase(current) {
    if (current.depositBefore == null) return null;
    const records = recordsFor(current.approval?.wallet ?? null, current.chequebook ?? null).filter(
      (record) => (record.opId ?? null) !== current.id
    );
    return attributedBase({ beforePlur: current.depositBefore }, records);
  }

  // Record `cleared` was settled by a read showing its credit: every later
  // record of its chequebook whose baseline can't include that credit, and
  // the top-up on screen, count their growth from past it, so the same
  // increase can't settle them too (kept with the records, across a
  // restart).
  function creditAttributed(cleared) {
    const credit = cleared.amountPlur ?? cleared.requiredPlur ?? null;
    if (credit === null || cleared.beforePlur === null) return;
    const past = cleared.beforePlur + credit;
    const records = recordsFor(cleared.wallet, cleared.chequebook);
    const index = records.indexOf(cleared);
    if (index < 0) return;
    for (const record of records.slice(index + 1)) {
      if (record.beforePlur !== null && record.beforePlur < past) record.beforePlur += credit;
    }
    const op = operation;
    if (
      op?.kind === 'deposit' &&
      op.id !== (cleared.opId ?? null) &&
      op.armedAt >= cleared.at &&
      op.approval?.wallet === cleared.wallet &&
      op.chequebook === cleared.chequebook &&
      op.depositBefore != null &&
      op.depositBefore < past
    ) {
      op.depositBefore += credit;
    }
  }

  // A read settles a record only if it started after the record, for the
  // same wallet's same chequebook, grown since it was priced by what is
  // required. Some outcomes no balance can settle.
  function settlePendingDeposit(data, seq) {
    if (pendingDeposits.size === 0) return;
    if (typeof data?.chequebook !== 'string' || typeof data.walletAddress !== 'string') return;
    const nowPlur = toBigInt(data.depositPlur);
    let changed = prunePendingDeposits();
    // Each record of the chequebook on its own evidence, oldest first; one
    // increase settles at most one of them (attributedBase).
    for (const record of recordsFor(data.walletAddress, data.chequebook)) {
      // Settled already in this pass, with its transaction's other record.
      if (pendingDeposits.get(recordKey(record)) !== record) continue;
      if (seq <= record.afterSeq) continue;
      const base = attributedBase(record);
      // Its verified receipt said it landed: held until a read started since
      // shows the credit (a balance source can lag the receipt's).
      if (record.landed) {
        const shown = record.amountPlur ?? record.requiredPlur ?? 1n;
        if (nowPlur !== null && base !== null && nowPlur - base >= shown) {
          creditAttributed(record);
          dropRecord(record);
          dropTwins(record);
          changed = true;
        }
        continue;
      }
      if (record.requiredPlur === null || record.uncertain) continue;
      // A refill of Ant's own since the hold could explain growth: no proof.
      let refilled;
      try {
        refilled = typeof spendPolicy.refilledSince === 'function' ? spendPolicy.refilledSince(record.at) : 0n;
      } catch {
        refilled = null;
      }
      if (refilled !== 0n) continue;
      if (nowPlur === null || base === null) continue;
      if (nowPlur - base >= record.requiredPlur) {
        if (record.transferHash) endedHashes.set(attemptKey(record.opId, record.transferHash), now());
        creditAttributed(record);
        dropRecord(record);
        dropTwins(record);
        changed = true;
        // A balance accepted as proof that it landed: its operation is done too
        // (no Try Again for a top-up the balance shows).
        operationLanded(record.opId, { byBalance: true });
      }
    }
    if (changed) savePendingDeposits();
  }

  // A read that isn't one of runAccount's (a price, the check after a failed
  // top-up) still takes its place in the order: a read started before it
  // can't answer over it, and its own answer shows if nothing newer has.
  async function orderedDepositRead(args) {
    const seq = ++accountSeq;
    const at = now();
    const res = await api.getSettlementDeposit(args);
    if (res?.ok && res.data && !accountSuperseded(seq)) {
      accountApplied = seq;
      accountFailedAt = null;
      account = { ...accountFromDeposit(res.data, at), seq };
      settlePendingDeposit(res.data, seq);
      settlePendingSwap(res.data, seq);
    }
    return res;
  }

  function publicAccount(acc) {
    const cb = acc.chequebook;
    return {
      // When it was read, and whether a later read failed: the screens show
      // a stale snapshot as last known.
      readAt: acc.at ?? null,
      // Last known also when it was read before a top-up Freedom has since
      // confirmed: it can't show that top-up.
      stale: accountFailedAt !== null || readBeforeConfirmation(acc),
      storage: acc.storage,
      walletAddress: acc.walletAddress,
      xdai: formatUnits(acc.xdaiWei, 18),
      xdaiWei: toBigInt(acc.xdaiWei) === null ? null : toBigInt(acc.xdaiWei).toString(),
      bzz: formatUnits(acc.bzzPlur, 16),
      chequebook: cb
        ? {
            address: cb.address,
            deposit: formatUnits(cb.depositPlur, 16),
            target: cb.targetPlur == null ? null : formatUnits(cb.targetPlur, 16),
            needsTopUp: cb.needsTopUp,
            managed: cb.managed,
          }
        : null,
    };
  }

  /**
   * Why publish setup should not take an empty storage list at its word
   * (#510), or null: `{ state, percent, slow }`.
   *
   * A node that reports `/health.walletScan` decides: held while it reads
   * `pending`, `scanning` or `retrying`, with its progress, and released at
   * `done` or `confirming`. The probe reads `/health` before `/stamps`, so a
   * finished scan's batches are already in the list it releases with.
   *
   * The fallback, for a node that may rediscover without reporting it (see
   * mayRediscoverUnreported, or a `walletScan` state not known here): held
   * as `unreported` for at most REDISCOVERY_MAX_WAIT_MS after Freedom saw
   * the node running.
   *
   * Either way, a wallet known to have sent no transactions is not held. A
   * wallet whose history could not be read is: a wrong "checking" costs a
   * wait, a wrong "pick a plan" can cost a duplicate purchase.
   */
  function rediscoveryHold() {
    const kind = holdKind();
    if (!kind || runningSince === null) return null;
    if (walletHistory.run === nodeRun && walletHistory.hasHistory === false) return null;
    if (kind === 'reported') {
      if (isScanStalled()) return null;
      const scan = probe.walletScan;
      return {
        state: scan.state,
        percent: walletScanPercent(scan, scanOriginFrom()),
        slow: false,
      };
    }
    const startedAt = nodeStartedAt();
    if (startedAt === null) return null;
    const waited = now() - startedAt;
    if (waited > REDISCOVERY_MAX_WAIT_MS) return null;
    return { state: 'unreported', percent: null, slow: waited > REDISCOVERY_SLOW_MS };
  }

  // 'reported' while the node reports an unfinished scan, 'fallback' while
  // it may be rediscovering without saying so, else null. The fallback is
  // for the node Freedom spawned only: for an external one Freedom cannot
  // tell a scan that just started from one that finished days ago, and
  // guessing would hold the plans for the bound on every launch.
  function holdKind() {
    if (!probe || probe.unreachable) return null;
    const scan = probe.walletScan;
    if (scan && scan.state !== 'unknown') return isWalletScanFinished(scan) ? null : 'reported';
    if (node.registryMode !== 'bundled') return null;
    if (scan) return 'fallback';
    return mayRediscoverUnreported(probe.version) ? 'fallback' : null;
  }

  // When the node started: the bundled node's spawn time where known, else
  // when Freedom first saw it running.
  function nodeStartedAt() {
    const spawned = getNodeStartedAt?.();
    if (Number.isFinite(spawned) && spawned <= now()) return spawned;
    return runningSince;
  }

  function noteWalletScan(scan, at) {
    if (
      scanStall.run !== nodeRun ||
      !scan ||
      scan.state === 'unknown' ||
      isWalletScanFinished(scan)
    ) {
      scanStall = { run: nodeRun, since: null, through: null };
      if (!scan || scan.state !== 'retrying') return;
    }
    const through = scan.scannedThrough;
    if (
      scanStall.since !== null &&
      through !== null &&
      (scanStall.through === null || through > scanStall.through)
    ) {
      scanStall = { run: nodeRun, since: null, through: null };
    }
    if (scan.state === 'retrying' && scanStall.since === null) {
      scanStall = { run: nodeRun, since: at, through };
    }
  }

  function currentWallet() {
    const address = account?.walletAddress;
    return isAddress(address) ? address.toLowerCase() : null;
  }

  function noteScanOrigin(scan) {
    if (!scan || scan.state === 'unknown' || isWalletScanFinished(scan)) {
      scanOrigin = null;
      return;
    }
    if (scan.from === null) return;
    const wallet = currentWallet();
    if (scanOrigin && scanOrigin.run !== nodeRun) {
      // A restarted node: carry the origin over only once the wallet is
      // known to be the same one (account is re-read after a restart).
      if (!scanOrigin.wallet) scanOrigin = null;
      else if (!wallet) return;
      else if (wallet !== scanOrigin.wallet) scanOrigin = null;
    }
    if (scanOrigin && wallet && scanOrigin.wallet && wallet !== scanOrigin.wallet) {
      scanOrigin = null;
    }
    scanOrigin = scanOrigin
      ? {
          run: nodeRun,
          wallet: scanOrigin.wallet || wallet,
          from: Math.min(scanOrigin.from, scan.from),
        }
      : { run: nodeRun, wallet, from: scan.from };
  }

  function scanOriginFrom() {
    if (!scanOrigin) return null;
    if (scanOrigin.run === nodeRun) return scanOrigin.from;
    const wallet = currentWallet();
    return wallet && wallet === scanOrigin.wallet ? scanOrigin.from : null;
  }

  function isScanStalled() {
    return (
      scanStall.run === nodeRun &&
      scanStall.since !== null &&
      now() - scanStall.since > SCAN_STALL_MAX_MS
    );
  }

  async function readWalletHistory() {
    if (!holdKind() || typeof getWalletTxCount !== 'function') return;
    const run = nodeRun;
    if (walletHistory.run === run && walletHistory.hasHistory !== null) return;
    let address = account?.walletAddress;
    if (!isAddress(address)) {
      const res = await api.getAddresses({ timeoutMs: PROBE_TIMEOUT_MS });
      address = res.ok && isAddress(res.data?.ethereum) ? res.data.ethereum : null;
    }
    if (!address) return;
    let count = null;
    try {
      count = await getWalletTxCount(address.toLowerCase());
    } catch (err) {
      log.warn(`[PublishSetup] wallet history read failed: ${err.message}`);
    }
    // Kept under the run it was read for: a restart (maybe with a new key)
    // while the read was in flight leaves it answering for that run only.
    if (Number.isSafeInteger(count) && count >= 0) {
      walletHistory = { run, hasHistory: count > 0 };
      // Probes do not wait for this read (it is an RPC round-trip), so a
      // wallet with no history lifts the hold here.
      if (!disposed) emit();
    }
  }

  function walletHistoryOnce() {
    if (!historyInflight) {
      historyInflight = readWalletHistory()
        .catch((err) => log.warn(`[PublishSetup] wallet history check failed: ${err.message}`))
        .finally(() => {
          historyInflight = null;
        });
    }
    return historyInflight;
  }

  // Every reader of readiness (the setup state, the swarm provider's
  // pre-flight) classifies through here, so they agree on the hold.
  function currentReadiness() {
    return classifyReadiness({
      node,
      probe,
      runningSince,
      rediscovery: rediscoveryHold(),
      // The stalled-scan warning is for a wallet that may own storage.
      scanStalled:
        holdKind() === 'reported' &&
        isScanStalled() &&
        !(walletHistory.run === nodeRun && walletHistory.hasHistory === false),
      now: now(),
    });
  }

  function getState() {
    const readiness = currentReadiness();
    const mode = node.registryMode;
    return {
      node: { ...node },
      readiness,
      chainReady: probe?.chainReady ?? null,
      nodeMode: probe?.nodeMode ?? null,
      stamps: probe?.stamps
        ? {
            known: probe.stamps.known,
            usable: probe.stamps.usable,
            pending: probe.stamps.pending,
            total: probe.stamps.total,
          }
        : { known: false, usable: 0, pending: 0, total: 0 },
      account: account ? publicAccount(account) : null,
      // The last account read failed, with or without an older snapshot.
      accountError: accountFailedAt !== null,
      pendingDeposit: publicPendingDeposit(),
      // A swap from the node's wallet that may still land, or null.
      pendingSwap: publicPendingSwap(),
      canBuy: canBuy(),
      canRestart: mode !== 'reused' && mode !== 'disabled' && operation?.phase !== 'executing',
      operation: operation ? publicOperation(operation) : null,
      restart: { ...restart },
      plans: PLANS,
      sizes: SIZES,
      maxDays: MAX_STORAGE_DAYS,
    };
  }

  function emit() {
    if (disposed) return;
    armHoldTimer();
    const state = getState();
    // A read that only confirms the same account isn't news: its time rides
    // along with the next change.
    const serialized = JSON.stringify(state, (key, value) => (key === 'readAt' ? undefined : value));
    if (serialized === lastPublished) return;
    lastPublished = serialized;
    try {
      publish(state);
    } catch (err) {
      log.warn(`[PublishSetup] state broadcast failed: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Readiness and account probes
  // ---------------------------------------------------------------------------

  async function runProbe() {
    node = readNode();
    if (node.status !== 'running') {
      probe = null;
      return;
    }
    const at = now();
    const health = await api.getHealth({ timeoutMs: PROBE_TIMEOUT_MS });
    if (!health.ok) {
      probe = {
        at,
        unreachable: true,
        version: null,
        walletScan: null,
        chainReady: null,
        nodeMode: null,
        peersReady: null,
        stamps: null,
      };
      return;
    }
    // Bee and Ant releases before the flag omit it: treat a missing field as
    // ready rather than blocking a node that has no chain init to wait for.
    const chainReady = health.data?.chainReady !== false;
    const version = typeof health.data?.version === 'string' ? health.data.version : null;
    const walletScan = parseWalletScan(health.data?.walletScan);
    noteWalletScan(walletScan, at);
    noteScanOrigin(walletScan);
    if (!chainReady) {
      probe = {
        at,
        unreachable: false,
        version,
        walletScan,
        chainReady,
        nodeMode: null,
        peersReady: null,
        stamps: { known: false },
      };
      return;
    }
    const [nodeRes, readinessRes, stampsRes] = await Promise.all([
      api.getNode({ timeoutMs: PROBE_TIMEOUT_MS }),
      api.getReadiness({ timeoutMs: PROBE_TIMEOUT_MS }),
      api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS }),
    ]);
    const stamps =
      stampsRes.ok && Array.isArray(stampsRes.data?.stamps) ? stampsRes.data.stamps : null;
    probe = {
      at,
      unreachable: false,
      version,
      walletScan,
      chainReady,
      nodeMode: nodeRes.ok ? normalizeSwarmMode(nodeRes.data?.beeMode) : null,
      peersReady: readinessRes.status === 0 ? null : readinessRes.ok,
      stamps: stamps
        ? {
            known: true,
            usable: stamps.filter(hasRoom).length,
            full: stamps.filter((s) => isUsableStamp(s) && isFullImmutableStamp(s)).length,
            pending: stamps.filter(isPendingStamp).length,
            propagating: stamps.filter(isPropagatingStamp).length,
            total: stamps.length,
          }
        : { known: false },
    };
    const s = probe.stamps;
    if (s.known && s.usable === 0 && s.pending === 0 && s.propagating === 0 && holdKind()) {
      // Not awaited: readiness (and the swarm provider's pre-flight) must not
      // wait on an RPC round-trip. Until it answers the hold applies, and the
      // read emits when it lands.
      void walletHistoryOnce();
    }
  }

  function accountFromDeposit(data, at) {
    return {
      at,
      storage: 'available',
      walletAddress: isAddress(data.walletAddress) ? data.walletAddress.toLowerCase() : null,
      xdaiWei: data.walletXdaiWei,
      bzzPlur: data.walletBzzPlur,
      chequebook: isZeroAddress(data.chequebook)
        ? null
        : {
            address: data.chequebook.toLowerCase(),
            depositPlur: data.depositPlur,
            targetPlur: data.targetPlur ?? null,
            needsTopUp: data.needsTopUp === true,
            managed: data.managed !== false,
          },
    };
  }

  // Nodes without the storage routes (Bee, an older Ant) still report their
  // wallet and chequebook through the Bee API; the node card shows those.
  async function legacyAccount(at, storage) {
    const [addresses, wallet, cbAddress, cbBalance] = await Promise.all([
      api.getAddresses(),
      api.getWallet(),
      api.getChequebookAddress(),
      api.getChequebookBalance(),
    ]);
    const address = cbAddress.ok ? cbAddress.data?.chequebookAddress : null;
    const walletAddress = addresses.ok ? addresses.data?.ethereum : wallet.data?.walletAddress;
    return {
      at,
      storage,
      walletAddress: isAddress(walletAddress) ? walletAddress.toLowerCase() : null,
      xdaiWei: wallet.ok ? wallet.data?.nativeTokenBalance : null,
      bzzPlur: wallet.ok ? wallet.data?.bzzBalance : null,
      chequebook: isZeroAddress(address)
        ? null
        : {
            address: address.toLowerCase(),
            depositPlur: cbBalance.ok ? String(cbBalance.data?.availableBalance ?? '0') : null,
            targetPlur: null,
            needsTopUp: false,
            managed: null,
          },
    };
  }

  // Superseded: a fresh read was asked after this one started, or a newer
  // read has answered already.
  function accountSuperseded(seq) {
    return seq <= accountFloor || seq < accountApplied;
  }

  async function runAccount(seq) {
    if (node.status !== 'running') {
      account = null;
      return;
    }
    // When it was asked: the balance it answers is from then, not later.
    const at = now();
    const res = await api.getSettlementDeposit();
    if (accountSuperseded(seq)) return;
    accountApplied = seq;
    accountFailedAt = null;
    if (res.ok && res.data) {
      account = { ...accountFromDeposit(res.data, at), seq };
      settlePendingDeposit(res.data, seq);
      settlePendingSwap(res.data, seq);
    } else if (antStorageApi.isStorageRouteMissing(res)) {
      const legacy = await legacyAccount(at, 'missing');
      // Its own reads took a while: a newer read may have answered since.
      if (accountSuperseded(seq)) return;
      account = { ...legacy, seq };
    } else if (res.status === 501) {
      account = {
        at,
        storage: 'no-chain',
        walletAddress: null,
        xdaiWei: null,
        bzzPlur: null,
        chequebook: null,
      };
    }
    // 503 (chain init), 5xx and timeouts keep the previous snapshot, marked
    // as last known.
    else accountFailedAt = at;
  }

  function probeOnce() {
    if (!probeInflight) {
      probeInflight = runProbe()
        .catch((err) => log.warn(`[PublishSetup] readiness probe failed: ${err.message}`))
        .finally(() => {
          probeInflight = null;
        });
    }
    return probeInflight;
  }

  // fresh: a read that starts now; any read already under way (which may
  // have started before a payment landed) no longer counts.
  function accountOnce({ fresh = false } = {}) {
    if (fresh) accountFloor = accountSeq;
    else if (accountInflight) return accountInflight;
    const seq = ++accountSeq;
    const read = runAccount(seq)
      .catch((err) => {
        if (!accountSuperseded(seq)) accountFailedAt = now();
        log.warn(`[PublishSetup] account probe failed: ${err.message}`);
      })
      .finally(() => {
        if (accountInflight === read) accountInflight = null;
      });
    accountInflight = read;
    return read;
  }

  async function refresh({ withAccount = false, freshAccount = false } = {}) {
    await probeOnce();
    if (withAccount && probe?.chainReady === true) {
      void confirmPendingSwaps();
      await accountOnce({ fresh: freshAccount });
      // A fresh read another surface asked for since supersedes this one:
      // answer with it, not with the snapshot from before.
      while (freshAccount && accountInflight) await accountInflight;
    } else if (withAccount && (account || freshAccount)) {
      // Not read now (the chain isn't ready): what is kept is last known,
      // and a read already under way when a fresh one was asked no longer
      // counts.
      if (freshAccount) accountFloor = accountSeq;
      accountFailedAt = now();
    }
    emit();
  }

  async function ensureFresh(maxAgeMs) {
    node = readNode();
    if (node.status !== 'running') {
      probe = null;
      emit();
      return;
    }
    if (probe && now() - probe.at <= maxAgeMs) return;
    await refresh();
  }

  // While converging the watch polls every few seconds: chain init, and a
  // reported rediscovery, so its progress moves and the plans (or the found
  // storage) show soon after it finishes.
  function isConverging() {
    if (!probe || probe.unreachable || probe.chainReady === false || !probe.stamps?.known) {
      return true;
    }
    return holdKind() === 'reported' && rediscoveryHold() !== null;
  }

  function scheduleWatch() {
    clearTimeout(watchTimer);
    watchTimer = null;
    if (disposed || watchers.size === 0 || node.status !== 'running') return;
    watchTimer = setTimeout(
      async () => {
        watchTimer = null;
        // Chain-heavy reads (the deposit route reads balances and the
        // chequebook over RPC) only in the steady cadence, or once when the
        // chain first comes up.
        // A top-up held (on its way, or confirmed and waiting for a balance
        // that shows it) is read in any cadence.
        await refresh({ withAccount: !isConverging() || !account || balanceNeeded() });
        scheduleWatch();
      },
      isConverging() ? STARTUP_REFRESH_MS : WATCH_REFRESH_MS
    );
  }

  // fresh: the surface shows nothing until the account has been read again
  // (the deposit screen); the returned promise settles after that read.
  function watch(key, on, { fresh = false } = {}) {
    const before = watchers.size;
    if (on) watchers.add(key);
    else watchers.delete(key);
    if (!on) settleDismissal();
    if ((before === 0 && watchers.size > 0) || (on && fresh)) {
      return refresh({ withAccount: true, freshAccount: on && fresh }).then(scheduleWatch);
    }
    scheduleWatch();
    return Promise.resolve();
  }

  function unwatchPrefix(prefix) {
    for (const key of [...watchers]) {
      if (key.startsWith(prefix)) watchers.delete(key);
    }
    settleDismissal();
    scheduleWatch();
  }

  function handleNodeStatus() {
    const previous = node.status;
    node = readNode();
    // Spending is approved for the node process that approved it: when that
    // process goes (stopped, exited, replaced), its spending ends whatever the
    // phase (writing, confirming, settling). A missed health check on the
    // same process changes nothing: its purchase and counters carry on.
    const spawn = currentSpawn();
    if (spawn !== lastSpawn) {
      lastSpawn = spawn;
      retireSettlements();
      if (operation && ['executing', 'confirming'].includes(operation.phase)) {
        operation.settled = true;
        spendPolicy.close(operation.id);
      }
    }
    if (node.status === 'running' && previous !== 'running') {
      runningSince = now();
      nodeRun += 1;
    }
    if (node.status !== 'running') {
      runningSince = null;
      probe = null;
      account = null;
    }
    emit();
    if (node.status === 'running' && previous !== 'running' && watchers.size > 0) {
      void refresh({ withAccount: true }).then(scheduleWatch);
      return;
    }
    scheduleWatch();
  }

  // ---------------------------------------------------------------------------
  // The armed operation
  // ---------------------------------------------------------------------------

  function clearQuoteTimer() {
    clearTimeout(quoteTimer);
    quoteTimer = null;
  }

  function stopTxPoll() {
    clearTimeout(txTimer);
    txTimer = null;
  }

  function stopConfirmPoll() {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }

  function scheduleQuote(current) {
    clearQuoteTimer();
    if (disposed || operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    quoteTimer = setTimeout(() => void requote(current), REQUOTE_MS);
  }

  function fetchQuote(op) {
    if (op.kind === 'deposit') return orderedDepositRead({ amountPlur: op.params.amountPlur });
    if (op.kind === 'extend') {
      const { batchId, days, depth } = op.params;
      return api.getStorageQuote({ batchId, days, depth: depth ?? undefined });
    }
    return api.getStorageQuote({ depth: op.params.depth, days: op.params.days });
  }

  function writeOperation(op, opts = {}) {
    const maxXdaiWei = op.quote?.swapInputWei ?? undefined;
    if (op.kind === 'deposit') {
      return api.topUpSettlementDeposit({ amountPlur: op.params.amountPlur, maxXdaiWei }, opts);
    }
    if (op.kind === 'extend') {
      return api.extendStorage({
        batchId: op.params.batchId,
        amountPerChunk: op.quote.amountPerChunk,
        depth: op.params.depth ?? undefined,
        maxXdaiWei,
      }, opts);
    }
    return api.buyStorage({
      depth: op.params.depth,
      amountPerChunk: op.quote.amountPerChunk,
      immutable: op.params.immutable,
      maxXdaiWei,
    }, opts);
  }

  function isPermanentQuoteFailure(res) {
    return (
      antStorageApi.isStorageRouteMissing(res) ||
      res.status === 400 ||
      res.status === 404 ||
      res.status === 501
    );
  }

  // How each recent operation ended, by id, for a caller that polls it
  // (agent/swarm-storage-controller.js): a result dismissed from the screen,
  // or replaced by another purchase, is not mistaken for a rejection.
  const outcomes = new Map();
  const endListeners = new Set();
  function recordOutcome(op, phase = op.phase) {
    const ended = { ...publicOperation(op), phase };
    outcomes.set(op.id, ended);
    while (outcomes.size > 16) outcomes.delete(outcomes.keys().next().value);
    for (const listener of endListeners) {
      try {
        listener({ ...ended });
      } catch (err) {
        log.warn(`[PublishSetup] an operation's end listener failed: ${err?.message || err}`);
      }
    }
  }

  /** Call `listener(outcome)` as each operation ends (done, failed, cancelled). */
  function onOperationEnd(listener) {
    endListeners.add(listener);
    return () => endListeners.delete(listener);
  }

  /** How operation `opId` ended (done, failed or cancelled), or null. */
  function outcomeOf(opId) {
    const ended = outcomes.get(opId);
    return ended ? { ...ended } : null;
  }

  function finishOperation(current, result) {
    // The operation's budget ends here. A buy's chequebook deposit is settled
    // by Ant apart from its answer (antd schedules settlement), so only what
    // is left of the approved deposit and fees stays approved, for this node
    // run and its chequebook, until it settles, expires, the node stops or
    // restarts, or Freedom shuts down (openSettlement); dismissing the result
    // or arming another purchase doesn't retire it.
    if (current.kind === 'buy') toSettlement(current);
    else spendPolicy.close(current.id);
    clearQuoteTimer();
    stopTxPoll();
    stopConfirmPoll();
    current.phase = 'done';
    current.result = result;
    current.notice = null;
    current.error = null;
    const entry = current.kind === 'deposit' ? deposits.get(current.id) : null;
    if (entry) {
      entry.fate = result?.earlierLanded || result?.alreadyFull ? 'none' : 'landed';
      entry.dispatched ||= Boolean(current.dispatched);
      entry.bundled ??= (current.approval?.registryMode ?? node.registryMode) === 'bundled';
    }
    recordOutcome(current);
    if (entry) reconcileRetries(current.id);
    emit();
    void refresh({ withAccount: true });
  }

  // The node process the bridge serves now: its spawn time, or, with no
  // spawn reported (an external node, a test), the node's running state.
  function currentSpawn() {
    const spawned = getNodeStartedAt?.() ?? null;
    if (spawned !== null) return spawned;
    // Up through a missed health check ('error'); gone when stopped.
    return node.status === 'running' || node.status === 'error' ? 'up' : null;
  }
  // The process the node ran as when this service started.
  let lastSpawn = currentSpawn();

  // Finished buys' settlement budgets, by id: retired on settlement (the
  // policy), expiry, a node stop or restart, and shutdown.
  const settlements = new Map();

  /**
   * A buy's write budget ends; what is left of its deposit and fees becomes
   * a settlement budget, once, and only for the node run that approved it
   * and while Freedom runs.
   */
  function toSettlement(op) {
    if (op.settled) return;
    op.settled = true;
    const spentSoFar = spendPolicy.spent?.(op.id) ?? null;
    spendPolicy.close(op.id);
    if (disposed || !op.approval || op.approval.depositPlur <= 0n) return;
    // Only for the process that approved it.
    if (op.approvalSpawn !== currentSpawn()) return;
    openSettlement(op, spentSoFar);
  }

  function openSettlement(op, spentSoFar) {
    if (typeof spendPolicy.openSettlement !== 'function' || !spentSoFar) return;
    const remainingDeposit = op.approval.depositPlur - (spentSoFar?.depositPlur ?? 0n);
    const remainingGas = op.approval.gasWei - (spentSoFar?.gasWei ?? 0n);
    if (remainingDeposit <= 0n || remainingGas <= 0n) return;
    const id = `settle:${op.id}`;
    const chequebook = account?.chequebook?.address && isAddress(account.chequebook.address) ? account.chequebook.address : null;
    spendPolicy.openSettlement(id, { wallet: op.approval.wallet, chequebook, depositPlur: remainingDeposit, gasWei: remainingGas });
    const timer = setTimeout(() => retireSettlement(id), SETTLEMENT_GRACE_MS);
    timer.unref?.();
    settlements.set(id, { timer, run: nodeRun });
  }

  function retireSettlement(id) {
    const entry = settlements.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    settlements.delete(id);
    spendPolicy.close(id);
  }

  /** The node stopped or restarted, or Freedom is shutting down: no settlement is approved any more. */
  function retireSettlements() {
    for (const id of [...settlements.keys()]) retireSettlement(id);
  }

  function failOperation(current, message, { uncertain = false, depositPending = uncertain } = {}) {
    // Its transfer is already known to have landed (a verified receipt, or a
    // balance accepted as proof, that came before this answer): done, not
    // failed, so no Try Again pays it again.
    if (current.kind === 'deposit' && attemptLanded(current)) {
      dropTransferRecord(current);
      finishOperation(current, { deposit: true, confirmedLater: true });
      return;
    }
    const entry = current.kind === 'deposit' ? deposits.get(current.id) : null;
    // A retry (Try Again's link) that definitely added nothing, while the
    // attempt it repeats is confirmed landed: the payment the user was
    // making went through. Done, not Try Again. A top-up chosen afresh has
    // no link, so its own failure is said whatever else landed.
    if (entry?.retryOf != null && !uncertain && chainState(current.id) === 'landed') {
      Object.assign(entry, { fate: 'none', baseError: message, dispatched: Boolean(current.dispatched), withdrawn: !current.dispatched });
      finishOperation(current, { deposit: true, earlierLanded: true, ...(current.dispatched ? {} : { withdrawn: true }) });
      return;
    }
    // Recorded before the budget closes: its evidence (an uncertain send, a
    // refill) is read from it.
    if (current.kind === 'deposit' && depositPending) notePendingDeposit(current);
    spendPolicy.close(current.id);
    clearQuoteTimer();
    stopTxPoll();
    stopConfirmPoll();
    current.phase = 'failed';
    current.error = message;
    current.notice = null;
    current.uncertain = uncertain;
    if (entry) {
      // Its own result: a send that may still land (a swap that may be
      // pending moved no deposit), else nothing added.
      Object.assign(entry, {
        fate: uncertain && current.check !== 'wallet' ? 'unresolved' : 'none',
        baseError: message,
        dispatched: Boolean(current.dispatched),
        bundled: (current.approval?.registryMode ?? node.registryMode) === 'bundled',
      });
      Object.assign(current, linkedEnding(entry, current) ?? {});
    }
    recordOutcome(current);
    emit();
    void refresh({ withAccount: true, freshAccount: current.kind === 'deposit' });
  }

  async function stampIds() {
    const res = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
    if (!res.ok || !Array.isArray(res.data?.stamps)) return null;
    return new Set(res.data.stamps.map((s) => normalizeBatchId(s?.batchID)).filter(Boolean));
  }

  async function pollConfirm(current, deadline) {
    confirmTimer = null;
    if (operation !== current || current.phase !== 'confirming') return;
    const res = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
    if (operation !== current || current.phase !== 'confirming') return;
    const batch = Array.isArray(res.data?.stamps)
      ? res.data.stamps.find((s) => normalizeBatchId(s?.batchID) === current.result.batchId)
      : null;
    if (res.ok && isUsableStamp(batch)) {
      finishOperation(current, current.result);
      return;
    }
    if (res.ok && batch && batch.propagating === false) {
      // Ant gave up on it (storer peers rejected it, or the chain says it is
      // gone): waiting out the confirm window would only hold the screen on
      // a spinner and refuse a new plan. Fail so the user can act.
      log.warn(`[PublishSetup] batch ${current.result.batchId} stopped propagating`);
      failOperation(current, REJECTED_BATCH_MESSAGE);
      return;
    }
    if (now() >= deadline) {
      log.warn(
        `[PublishSetup] batch ${current.result.batchId} not usable after the confirm window`
      );
      finishOperation(current, { ...current.result, slow: true });
      return;
    }
    confirmTimer = setTimeout(() => void pollConfirm(current, deadline), CONFIRM_POLL_MS);
  }

  /**
   * A bought batch is paid for and registered, but storer peers accept its
   * stamps only once they have synced its creation from the chain; until then
   * an upload fails with "not found on-chain". Stay in `confirming` until the
   * node reports the batch usable, so "done" means "you can publish now".
   */
  function confirmBatch(current, batchId) {
    current.phase = 'confirming';
    current.result = { batchId };
    current.notice = null;
    emit();
    void pollConfirm(current, now() + CONFIRM_TIMEOUT_MS);
  }

  // ---------------------------------------------------------------------------
  // The approval of what a write spends
  // ---------------------------------------------------------------------------

  /**
   * What the operation's next write may spend, from main's last price, as
   * separate ceilings the approval binds and the chain bridge enforces
   * (node-spend-policy.js): the swap's xDAI cap (`swapXdaiWei`), the gas
   * reserve (`gasWei`), the storage's xBZZ (`storagePlur`), the deposit's
   * xBZZ (`depositPlur`) and, for a batch, the per-chunk balance; `xdaiWei`
   * is the swap plus the reserve, as shown. It names who pays and where:
   * the node wallet, the chain, the node run and registry, the chequebook.
   * Raw wei and PLUR throughout. Null while main has no full price.
   */
  function spendRecord(op) {
    const identity = { chainId: GNOSIS_CHAIN_ID, nodeRun, registryMode: node.registryMode };
    const quote = op.quote;
    if (!quote || quote.xdaiRequiredWei == null || quote.gasReserveWei == null || !isAddress(quote.walletAddress)) return null;
    return {
      ...identity,
      wallet: quote.walletAddress.toLowerCase(),
      chequebook: op.kind === 'deposit' ? (op.chequebook ?? null) : null,
      xdaiWei: BigInt(quote.xdaiRequiredWei),
      swapXdaiWei: BigInt(quote.swapInputWei),
      gasWei: BigInt(quote.gasReserveWei),
      storagePlur: quote.planCostPlur == null ? 0n : BigInt(quote.planCostPlur),
      depositPlur: BigInt(quote.depositPlur),
      amountPerChunk: quote.amountPerChunk == null ? null : BigInt(quote.amountPerChunk),
    };
  }

  const CEILINGS = ['swapXdaiWei', 'gasWei', 'storagePlur', 'depositPlur'];
  const IDENTITY = ['wallet', 'chainId', 'nodeRun', 'registryMode', 'chequebook'];

  /**
   * Whether `approval` covers `record`: the same payer, chain, node run and
   * destination, and no component above its own approved ceiling.
   */
  function covers(approval, record) {
    if (!approval || !record) return false;
    if (IDENTITY.some((name) => approval[name] !== record[name])) return false;
    if (CEILINGS.some((name) => record[name] > approval[name])) return false;
    if (record.amountPerChunk !== null) {
      if (approval.amountPerChunk === null || record.amountPerChunk > approval.amountPerChunk) return false;
    }
    return true;
  }

  /** The chain bridge's budget for an approved record (node-spend-policy.js `open`). */
  function budgetOf(op, record) {
    const batch =
      op.kind === 'buy'
        ? { action: 'buy', depth: op.params.depth, newDepth: null, perChunk: record.amountPerChunk, batchId: null, immutable: op.params.immutable }
        : op.kind === 'extend'
          ? {
              action: 'extend',
              depth: op.batchDepth,
              newDepth: op.params.depth ?? null,
              perChunk: record.amountPerChunk,
              batchId: op.params.batchId,
              immutable: null,
            }
          : null;
    const { wallet, chequebook, swapXdaiWei, gasWei, storagePlur, depositPlur } = record;
    // A chosen amount is deposited as one transfer of exactly that amount
    // (Ant adds it whatever the target): the bridge lets no other transfer
    // take that budget, Ant's own refill of a different amount included. A
    // refill of the same amount can't be told apart; the outcome then needs
    // the deposit's own growth to count as added.
    const exactDeposit = op.kind === 'deposit' && Boolean(op.params.amountPlur);
    return { wallet, chequebook, swapXdaiWei, gasWei, storagePlur, depositPlur, batch, exactDeposit };
  }

  /** A batch's usable size at `depth`, in bytes, or null. */
  function sizeOf(depth) {
    if (depth == null) return null;
    const bytes = usableBytesForDepth(depth);
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
  }

  /** The approval's view, wallet-approvals.js `confirmStorage`'s request. */
  function spendRequest(op, record) {
    const { kind, params, quote } = op;
    let toSend = null;
    // A payment on its way isn't money still needed.
    if (op.fundingTx?.status !== 'pending' && quote && !quote.sufficientFunds && toBigInt(quote.xdaiToSendWei) > 0n) {
      toSend = toBigInt(quote.xdaiToSendWei).toString();
    }
    const depth = kind === 'buy' ? params.depth : kind === 'extend' ? params.depth : null;
    return {
      action: kind,
      wallet: quote.walletAddress,
      chainId: GNOSIS_CHAIN_ID,
      cost: record.swapXdaiWei.toString(),
      reserve: record.gasWei.toString(),
      toSend,
      price: kind === 'deposit' ? null : (quote?.planCostPlur ?? null),
      deposit: record.depositPlur > 0n ? record.depositPlur.toString() : null,
      size: sizeOf(depth),
      days: kind === 'deposit' || !params.days ? null : params.days,
      immutable: kind === 'buy' ? params.immutable : null,
      batch: kind === 'extend' ? params.batchId : null,
      // A retry names the attempt it repeats, and how that one stands.
      earlier: earlierAsk(op),
    };
  }

  // For the panel: the top-up a retry repeats, its amount and whether it may
  // still land ('unconfirmed') or added nothing ('nothing'); null otherwise.
  function earlierAsk(op) {
    if (op.kind !== 'deposit') return null;
    const view = earlierView(op.id);
    // Withdrawn before it is asked.
    if (view === 'landed') return null;
    const linkAmount = deposits.get(deposits.get(op.id)?.retryOf)?.amountPlur ?? null;
    if (view === 'unconfirmed') return { state: 'unconfirmed', deposit: linkAmount };
    // Everything a fresh top-up into the same chequebook would be told comes
    // first: an earlier top-up still unconfirmed, in the ledger or the
    // pending list, outweighs a retry's "added nothing".
    const wallet = typeof op.quote?.walletAddress === 'string' ? op.quote.walletAddress.toLowerCase() : null;
    const other = unconfirmedBeside(op, wallet);
    if (other !== undefined) return { state: 'unconfirmed', deposit: other };
    if (view === 'nothing') return { state: 'nothing', deposit: linkAmount };
    return null;
  }

  // The amount (or null, as a string or null) of the newest top-up into the
  // chequebook op is priced for, other than op, still unconfirmed in the
  // ledger or the pending list; undefined when there is none.
  function unconfirmedBeside(op, wallet) {
    const entry = ledgerCaution(wallet, op.chequebook ?? null, op.id);
    if (entry) return entry.amountPlur ?? null;
    const record = recordsFor(wallet, op.chequebook ?? null)
      .filter((candidate) => !candidate.landed && candidate.owner !== ownerOf(op.id))
      .at(-1);
    if (!record) return undefined;
    return record.amountPlur === null ? null : record.amountPlur.toString();
  }

  // Cancelled or replaced before anything of it was sent: recorded so, and a
  // top-up's own result is that it added nothing.
  function cancelledUnsent(op) {
    const entry = op.kind === 'deposit' ? deposits.get(op.id) : null;
    if (entry && entry.fate === 'open') entry.fate = 'none';
    recordOutcome(op, 'cancelled');
  }

  /** The panel's ask for `op`, if one is open, withdrawn. */
  function withdrawAsk(op) {
    if (!op?.asking) return;
    op.asking.abort();
    op.asking = null;
  }

  /**
   * Ask the approvals panel of the window that chose the operation to
   * approve `record`, what its next write may spend, and on the approval
   * go on with `next`. Nothing is quoted or written while it asks. A
   * rejection drops the operation; a window that has closed, a full panel
   * or a failure to ask fail it. Nothing is spent either way.
   */
  /**
   * The node's `/health` version: the last probe's, or read now. `fresh`
   * always reads it now (right before a write: the node may have changed
   * release since the probe), and a failed read is no version.
   */
  async function nodeVersion({ fresh = false } = {}) {
    if (!fresh && typeof probe?.version === 'string') return probe.version;
    const res = await api.getHealth({ timeoutMs: PROBE_TIMEOUT_MS });
    return res?.ok && typeof res?.data?.version === 'string' ? res.data.version : null;
  }

  async function askApproval(current, record, next) {
    // Which node this is before anything is asked: one that holds the cap.
    const epoch = current.fundingEpoch;
    const version = await nodeVersion();
    if (disposed || operation !== current || current.revoked) return;
    // A payment confirmed while the version was read: this ask's price is
    // superseded; the read the confirmation started asks instead.
    if (current.fundingEpoch !== epoch || !QUOTING_PHASES.has(current.phase)) return;
    if (!supportsCappedSpends(version)) {
      failOperation(current, LEGACY_NODE_MESSAGE);
      return;
    }
    if (current.revoked) return;
    clearQuoteTimer();
    const controller = new AbortController();
    current.asking = controller;
    current.phase = APPROVING_PHASE;
    current.notice = null;
    emit();
    let answer = null;
    try {
      answer = await askSpend({
        sender: current.sender,
        signal: controller.signal,
        ...spendRequest(current, record),
      });
    } catch (err) {
      log.warn(
        `[PublishSetup] could not ask to approve ${actionLabel(current.kind).toLowerCase()}: ${err?.message || err}`
      );
    } finally {
      if (current.asking === controller) current.asking = null;
    }
    if (disposed || operation !== current || controller.signal.aborted || current.revoked) return;
    if (answer?.approved === true) {
      const priceRose = Boolean(current.approval);
      // The chain bridge's budget opens only for the write itself (execute),
      // so nothing Ant does on its own while this waits can spend it.
      current.approval = record;
      current.approvalSpawn = currentSpawn();
      log.info(
        `[PublishSetup] ${actionLabel(current.kind)} approved${priceRose ? ' at a higher price' : ''}`
      );
      next();
      return;
    }
    if (answer?.code === 'USER_REJECTED') {
      log.info(`[PublishSetup] ${actionLabel(current.kind)} rejected in the approvals panel`);
      cancel(current.id);
      return;
    }
    if (answer?.code === 'NO_WINDOW') {
      failOperation(current, noWindowMessage(Boolean(current.approval)));
      return;
    }
    failOperation(
      current,
      answer?.code === 'LIMIT_EXCEEDED' ? APPROVAL_LIMITED_MESSAGE : APPROVAL_FAILED_MESSAGE
    );
  }

  /** Quote again at once, after an approval: the price shown may have aged while the user read it. */
  function quoteAgain(current) {
    current.phase = 'quoting';
    emit();
    void requote(current);
  }

  /**
   * Whether the approval covers what the next write may spend now. When it
   * doesn't, asks (askApproval, then `next`) and answers false; so does a
   * price main can't read, which is quoted again.
   */
  async function approvedNow(current, next) {
    const record = spendRecord(current);
    if (covers(current.approval, record)) return true;
    if (!record) {
      current.notice = UNREADABLE_PRICE_MESSAGE;
      emit();
      scheduleQuote(current);
      return false;
    }
    await askApproval(current, record, next);
    return false;
  }

  async function execute(current) {
    // Exactly once per quote that said the funds are there: a second quote
    // landing while this one runs finds `executed` set and leaves.
    if (current.executed) return;
    // Ended meanwhile (a retry withdrawn because its earlier attempt landed).
    if (operation !== current || current.phase === 'done' || current.phase === 'failed') return;
    // Never without the panel's approval of what this write spends. The
    // paths here ask first (approvedNow), so this only refuses a bug.
    if (!covers(current.approval, spendRecord(current))) {
      failOperation(current, NOT_APPROVED_MESSAGE);
      return;
    }
    current.executed = true;
    // The node this write is checked against, and must go to: a node
    // switched or restarted during the reads below gets nothing.
    const checkedRun = nodeRun;
    const checkedUrl = typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : undefined;
    // A payment still being tracked stays tracked: if this write goes back
    // to a new price (a 409), its confirmation still reveals what is missing.
    clearQuoteTimer();
    current.phase = 'executing';
    current.notice = null;
    current.error = null;
    current.uncertain = false;
    emit();

    const before = current.kind === 'buy' ? await stampIds() : null;
    // Shutting down while the stamps were read: send nothing.
    if (disposed || operation !== current) return;
    // Right before the write: the node that will pay is the one approved,
    // and its wallet the approved payer, on a node that holds the cap.
    const payer = await api.getAddresses({ timeoutMs: PROBE_TIMEOUT_MS });
    const version = await nodeVersion({ fresh: true });
    if (disposed || operation !== current) return;
    if (current.revoked) {
      failOperation(current, ownerGoneMessage(current));
      return;
    }
    const payerWallet =
      typeof payer?.data?.ethereum === 'string' ? payer.data.ethereum.toLowerCase() : null;
    // A node that didn't answer is not an old release: each says what it
    // is, and what an earlier attempt of the purchase may have spent.
    if (version === null) {
      failOperation(current, withEarlierAttempt(current, VERSION_UNREADABLE_MESSAGE));
      return;
    }
    if (!supportsCappedSpends(version)) {
      failOperation(current, current.dispatched ? withEarlierAttempt(current, LEGACY_NODE_MESSAGE) : LEGACY_NODE_MESSAGE);
      return;
    }
    // A failed read is not a changed payer; either way, what an earlier
    // attempt of this purchase may have spent is said, never "nothing".
    if (!payer?.ok || !payerWallet) {
      failOperation(current, withEarlierAttempt(current, PAYER_UNREADABLE_MESSAGE));
      return;
    }
    if (payerWallet !== current.approval.wallet || !covers(current.approval, spendRecord(current))) {
      failOperation(current, withEarlierAttempt(current, PAYER_CHANGED_MESSAGE));
      return;
    }
    // An extension pays only for the batch the paying node lists now, at the
    // depth the bridge checks it at.
    if (current.kind === 'extend') {
      const listed = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
      if (disposed || operation !== current) return;
      const batch = Array.isArray(listed?.data?.stamps)
        ? listed.data.stamps.find((stamp) => normalizeBatchId(stamp?.batchID) === current.params.batchId)
        : null;
      if (current.revoked) {
        failOperation(current, ownerGoneMessage(current));
        return;
      }
      if (!listed?.ok) {
        failOperation(current, withEarlierAttempt(current, LIST_UNREADABLE_MESSAGE));
        return;
      }
      if (!batch || batch.depth !== current.batchDepth) {
        failOperation(current, withEarlierAttempt(current, BATCH_CHANGED_MESSAGE));
        return;
      }
    }
    if (current.revoked) {
      failOperation(current, ownerGoneMessage(current));
      return;
    }
    if (nodeRun !== checkedRun || (checkedUrl !== undefined && api.currentNodeUrl() !== checkedUrl)) {
      failOperation(current, withEarlierAttempt(current, PAYER_CHANGED_MESSAGE));
      return;
    }
    // After the last read, right before the write: whatever the price saw,
    // a hold or a confirmation that appeared since stops it.
    if (heldAtDispatch(current)) return;
    spendPolicy.open(current.id, budgetOf(current, current.approval));
    // A write reopened after a late 409 or 503 settles afresh.
    current.settled = false;
    log.info(`[PublishSetup] ${actionLabel(current.kind)} (${JSON.stringify(current.request)})`);
    const res = await writeOperation(current, {
      signal: current.ownerStop.signal,
      ...(checkedUrl !== undefined ? { expectUrl: checkedUrl } : {}),
    });
    if (operation !== current) return;
    // Stopped before it reached the node: its window closed (a remote write
    // the transport didn't dial says `refused`), or another node answers.
    if (res?.notSent || (res?.refused === true && current.revoked)) {
      // Stopped before it reached the node: its window closed, or another
      // node answers now than the one checked.
      spendPolicy.pause(current.id);
      failOperation(current, current.revoked ? ownerGoneMessage(current) : withEarlierAttempt(current, PAYER_CHANGED_MESSAGE));
      return;
    }
    current.dispatched = true;

    if (res.ok) {
      const batchId = normalizeBatchId(res.data?.batchID);
      log.info(
        `[PublishSetup] ${actionLabel(current.kind)} succeeded${batchId ? `: batch ${batchId}` : ''}`
      );
      // Done, in Ant's word: any swap it made, and its transfer, are looked
      // up by their verified receipts; the transfer's record gets its
      // balance evidence meanwhile.
      verifySwapHold(current);
      if (current.kind === 'deposit') finalizeTransfer(current);
      if (current.kind === 'buy' && batchId) {
        // Answered: the full write budget goes, and only what is left of its
        // deposit and fees stays, for this node run, while the batch
        // propagates and Ant settles.
        toSettlement(current);
        confirmBatch(current, batchId);
      } else {
        finishOperation(current, current.kind === 'deposit' ? { deposit: true } : { batchId });
      }
      return;
    }

    const label = actionLabel(current.kind);
    // Every transfer of it the bridge let out was verified reverted: it added
    // nothing, whatever the transport says (a lost answer, a closed budget).
    if (current.kind === 'deposit' && attemptReverted(current) && !transferLetOut(current)) {
      failOperation(current, TRANSFER_REVERTED_PLAIN_MESSAGE);
      return;
    }
    // A transfer that was admitted keeps its provisional record (no balance
    // settles it) until failOperation records what this failure shows.
    // The node as it was approved (its mode then), not as it may be now.
    const mode = current.approval?.registryMode ?? node.registryMode;
    // A step after the swap: the swap was mined (antd waits for its receipt);
    // the swap's own step with a receipt of status 0x0: it reverted. Either
    // way it can't land later: its hold goes.
    {
      const failedMessage = res.message || '';
      const { step } = failedStep(failedMessage, current.kind);
      const afterSwap =
        res.status === 502 &&
        (AFTER_SWAP_STEPS.includes(step) || /node loop (?:is no longer accepting commands|dropped the batch registration request)/.test(failedMessage));
      const swapReverted = res.status === 502 && SWAP_STEPS.includes(step) && MINED_FAILED.test(failedMessage);
      if (afterSwap || swapReverted) verifySwapHold(current);
    }
    // A chosen amount whose one transfer landed though the write failed: Ant's
    // own refill of the same amount, admitted first while this write waited
    // for the node's lock, took the approved budget, and the write's own
    // transfer was refused. The chequebook holds the amount either way: say
    // so, instead of a failure a retry would deposit again.
    // Only a confirmed outcome says it was added: the deposit read again
    // has grown by the amount since the price was read. A transfer that
    // went out but can't be confirmed is reported as unknown, never as done
    // and never retried blindly. (The bridge counts only a transfer that
    // wasn't refused or left unsent.)
    if (
      current.kind === 'deposit' &&
      current.params.amountPlur &&
      (spendPolicy.spent?.(current.id)?.depositPlur === BigInt(current.params.amountPlur) || transferLetOut(current))
    ) {
      // Mined and reverted (or out of gas): the transfer itself failed,
      // whatever the balance says now. Its gas stays counted.
      if (minedFailureAt(res.message || '', 'deposit transfer')) {
        // Its own verified receipt said so: it added nothing.
        if (attemptReverted(current)) {
          failOperation(current, TRANSFER_REVERTED_PLAIN_MESSAGE);
          return;
        }
        // Ant's word only, from its own unverified receipt: unknown until the
        // verified receipt says so, and no balance settles it meanwhile.
        log.warn(`[PublishSetup] ${label}: the node reports its transfer reverted, unverified: ${res.message}`);
        current.pendingProof = { kind: 'none' };
        failOperation(current, TRANSFER_REPORTED_REVERTED_MESSAGE, { uncertain: true });
        return;
      }
      const amount = BigInt(current.params.amountPlur);
      const readRun = nodeRun;
      const readUrl = typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : undefined;
      const after = await orderedDepositRead({ amountPlur: current.params.amountPlur });
      if (disposed || operation !== current) return;
      // The read must be the same node's, as it ran.
      const sameNode = nodeRun === readRun && (readUrl === undefined || api.currentNodeUrl() === readUrl);
      // Growth counts only from the approved wallet's approved chequebook,
      // read as a number, with no refill of Ant's own admitted since the
      // purchase was chosen (one could explain the growth instead).
      const data = after?.ok ? after.data : null;
      const matched =
        sameNode &&
        data &&
        typeof data.walletAddress === 'string' &&
        data.walletAddress.toLowerCase() === current.approval?.wallet &&
        typeof data.chequebook === 'string' &&
        data.chequebook.toLowerCase() === current.chequebook;
      const nowPlur = matched ? toBigInt(data.depositPlur) : null;
      // A refill of Ant's own still on its way when it was chosen counts too:
      // admitted up to a while before, it may have landed since.
      // A record that can't be read is unknown, not empty.
      const refilled = typeof spendPolicy.refilledSince === 'function' ? spendPolicy.refilledSince(current.armedAt - RECENT_REFILL_MS) : 0n;
      // A transfer that went out only uncertainly is never confirmed by a
      // balance: another transfer could explain it.
      // Its own verified receipt said it reverted: whatever the book shows, it
      // added nothing.
      if (attemptReverted(current)) {
        failOperation(current, TRANSFER_REVERTED_PLAIN_MESSAGE);
        return;
      }
      const uncertainSend =
        spendPolicy.depositUncertain?.(current.id) === true ||
        attemptUncertain(current) ||
        [...transferAttempts.values()].some((attempt) => attempt.opId === current.id && !attempt.sent);
      // Growth a confirmed earlier top-up explains isn't this one's.
      const base = operationBase(current);
      const grown = nowPlur !== null && base !== null ? nowPlur - base : null;
      if (!uncertainSend && grown !== null && grown >= amount && refilled === 0n && refilled !== null) {
        log.warn(`[PublishSetup] ${label}: the write failed, but the chequebook holds the chosen amount more: ${res.message}`);
        // The hold and the result agree: the record written at admission goes.
        // Done on a balance: the transfer's verified revert would undo it.
        dropTransferRecord(current);
        balanceLanded.set(current.id, now());
        finishOperation(current, { deposit: true });
        return;
      }
      log.warn(`[PublishSetup] ${label}: a transfer of the chosen amount went out, unconfirmed: ${res.message}`);
      // Why the growth seen proved nothing stays with the pending record, so
      // the next read of that same balance can't settle it either.
      current.pendingProof =
        uncertainSend || refilled === null
          ? { kind: 'none' }
          : refilled > 0n
            ? { kind: 'growth-past-refill', refilledPlur: refilled }
            : { kind: 'growth' };
      failOperation(current, DEPOSIT_UNCONFIRMED_MESSAGE, { uncertain: true });
      return;
    }
    // Paid already, whatever the status says: the bridge let this purchase's
    // batch payment out (its storage debit stands), or Ant failed to register
    // a batch it paid for (its node loop stopped or dropped the request).
    // Never a new price or another POST: the payment warning.
    const storagePaid = (spendPolicy.spent?.(current.id)?.storagePlur ?? 0n) > 0n;
    // Ant failed to save a batch it paid for: its node loop stopped or
    // dropped the request, or writing the batch failed (an external node's
    // full disk, say). The payment stands either way.
    const registrationLost = /node loop (?:is no longer accepting commands|dropped the batch registration request)|batch registration failed/.test(res.message || '');
    // Make Bigger: Ant resizes only after the top-up is confirmed, so a
    // failure at "resize storage" means the top-up was paid, on any node,
    // with or without a debit here. Mined and reverted (or out of gas): the
    // size didn't change. Otherwise (no receipt, an uncertain send) the new
    // size is unconfirmed and may still come.
    if (current.kind === 'extend' && current.params.depth != null && /(?:^|: )resize storage: /.test(res.message || '')) {
      const resizeFailed = minedFailureAt(res.message || '', 'resize storage');
      if (!resizeFailed && typeof api.getChainBatch === 'function') {
        // The chain says whether the resize landed; the node's list may lag.
        const onChain = await api.getChainBatch(current.params.batchId, { timeoutMs: PROBE_TIMEOUT_MS });
        if (disposed || operation !== current) return;
        if (
          onChain?.ok &&
          normalizeBatchId(onChain.data?.batchID) === current.params.batchId &&
          Number.isInteger(onChain.data?.depth) &&
          onChain.data.depth >= current.params.depth
        ) {
          finishOperation(current, { batchId: current.params.batchId });
          return;
        }
      }
      failOperation(current, resizeFailed ? RESIZE_FAILED_AFTER_TOPUP_MESSAGE : RESIZE_UNCONFIRMED_MESSAGE, { uncertain: true });
      return;
    }
    if ((current.kind === 'buy' || current.kind === 'extend') && (registrationLost || (storagePaid && (res.status === 409 || res.status === 503)))) {
      if (current.kind === 'buy') toSettlement(current);
      failOperation(current, registrationLost ? REGISTRATION_FAILED_MESSAGE : UNCERTAIN_MESSAGE, { uncertain: true });
      return;
    }
    // Ant's own refusals before it writes anything: its 409 (another node
    // transaction runs) and its 503s (chain init, a chequebook the RPC
    // hasn't caught up with) say so in their text, as does a funds race:
    // nothing is on chain, so back to quoting and try again. A 409 or 503
    // that doesn't carry that text (a gateway's own, in front of an
    // external node) places nothing: the write may have gone through, so it
    // is ambiguous below, never sent again under the same approval.
    const antRefusedBeforeWrite = isAntPreWriteRefusal(res);
    if (antRefusedBeforeWrite || isShortOfXdai(res)) {
      spendPolicy.pause(current.id);
      current.executed = false;
      // The next price says what is missing; the funded quote that led
      // here offers nothing to pay.
      current.phase = 'quoting';
      current.notice = antStorageApi.describeAntError(res, label);
      emit();
      scheduleQuote(current);
      return;
    }

    let chainFailure = classifyChainFailure(res, current.kind);
    // Placed by its step, whatever the cause: a failure at a step before
    // anything that moves value is a plain one, said neutrally. At or after
    // a payment, an error, an incomplete answer or a read that couldn't be
    // decoded proves nothing failed (the payment may have mined): only a
    // mined failure or a send the RPC refused is definite. That holds on an
    // external node, where no bridge record says what went out, and for a
    // top-up whose transfer the bundled node's bridge let out.
    const message = res.message || '';
    const placed = failedStep(message, current.kind);
    // A bare transaction error names no step: it is its own cause.
    const bareTx = /^(?:rpc: )?transaction /.test(message);
    const failedAt = bareTx ? '' : placed.step;
    const ownCause = bareTx ? message : placed.cause;
    const { early } = placed;
    // Definite only with evidence at the step that sent the transaction: its
    // receipt with status 0x0, or the RPC refusing the send. A read whose
    // error happens to say either proves nothing about a transfer.
    const sendingStep = !READ_STEP.test(failedAt);
    const minedFailed = sendingStep && MINED_FAILED.test(ownCause);
    const definite = minedFailed || (sendingStep && SEND_REFUSED.test(ownCause || message));
    const spentHere = spendPolicy.spent?.(current.id) ?? null;
    // A transfer still counted or still tracked, unless its own verified
    // receipt said it reverted.
    const depositSent =
      current.kind === 'deposit' && (transferLetOut(current) || ((spentHere?.depositPlur ?? 0n) > 0n && !attemptReverted(current)));
    // The top-up's transfer let out, that Ant says reverted on its own
    // unverified receipt: unknown until the verified receipt says so (as for
    // a swap), with no balance proof.
    if (current.kind === 'deposit' && depositSent && minedFailureAt(message, 'deposit transfer')) {
      log.warn(`[PublishSetup] ${label}: the node reports its transfer reverted, unverified: ${message}`);
      current.pendingProof = { kind: 'none' };
      failOperation(current, TRANSFER_REPORTED_REVERTED_MESSAGE, { uncertain: true });
      return;
    }
    // The bridge let the swap out: its receipt not read is no failure.
    const swapSent = (spentHere?.swapXdaiWei ?? 0n) > 0n;
    if (chainFailure === 'failed' && res.status === 502 && !early && !definite) {
      if (SWAP_STEPS.includes(failedAt)) {
        if (mode !== 'bundled' || swapSent) chainFailure = 'swap-unclear';
      } else if (mode !== 'bundled' || depositSent) {
        chainFailure = 'unmined';
        current.ambiguousAnswer = true;
      }
    }
    // A 409, or a server error (500, 503 and the like), that isn't Ant's
    // refusal (above), after the write went out: unknown, like a lost
    // answer. A gateway in front of an external node answers these when it
    // loses Ant's reply. (501 is Ant's "can't fund storage": definite.)
    if (chainFailure === 'failed' && (res.status === 409 || (res.status >= 500 && res.status !== 501 && res.status !== 502))) {
      chainFailure = 'unmined';
      current.ambiguousAnswer = true;
    }
    // A swap the bridge let out that Ant says reverted, on its own unverified
    // receipt: unknown until the swap's verified receipt says so.
    if (SWAP_STEPS.includes(failedAt) && minedFailed && (current.swapHashesSeen?.size ?? 0) > 0) {
      chainFailure = 'swap-unclear';
    }
    // The bridge let this purchase's batch payment out (its storage debit
    // stands, so it wasn't refused or left unsent): unless it was mined and
    // reverted, it may have been paid, whatever Ant's error says.
    if (
      (current.kind === 'buy' || current.kind === 'extend') &&
      chainFailure === 'failed' &&
      (spendPolicy.spent?.(current.id)?.storagePlur ?? 0n) > 0n &&
      !(minedFailed && !/(?:^|: )resize storage: /.test(res.message || ''))
    ) {
      chainFailure = 'unmined';
    }
    // The allowance is set after the swap: on a node whose transactions the
    // chain bridge doesn't see (external), a swap that already went out
    // can't be counted, so a retry could swap again under the same cap.
    if (
      chainFailure === 'retry' &&
      mode !== 'bundled' &&
      (/(?:^|: )authorise payment: /.test(res.message) || /^deposit into chequebook: /.test(res.message))
    ) {
      log.warn(`[PublishSetup] ${label}: lost Gnosis Chain after a possible swap on an external node: ${res.message}`);
      failOperation(current, droppedAfterSwapMessage(label));
      return;
    }
    if (chainFailure === 'retry') {
      log.warn(`[PublishSetup] ${label}: lost Gnosis Chain before paying: ${res.message}`);
      scheduleTransientRetry(current, label);
      return;
    }

    // The swap may still be pending: unknown, not failed, so no second swap
    // before the first is checked (Ant prices from the mined balance, so one
    // still pending would be paid again; its xBZZ would stay in the wallet).
    // No transfer came after it, so no top-up is pending.
    if (chainFailure === 'swap' || chainFailure === 'swap-unclear') {
      // What to check is the node wallet's balances (the Nodes card), not
      // the storage or the deposit; the screens hold back a top-up for as
      // long as a pending top-up is held.
      current.check = 'wallet';
      notePendingSwap(current);
      log.warn(`[PublishSetup] ${label}: the swap's outcome is unknown: ${res.message}`);
      failOperation(current, swapUnclearMessage(label), { uncertain: true, depositPending: false });
      return;
    }

    if (
      chainFailure === 'uncertain' ||
      chainFailure === 'unmined' ||
      antStorageApi.isUncertainWrite(res)
    ) {
      log.warn(
        `[PublishSetup] ${label}: outcome unknown (status ${res.status}${res.message ? `: ${res.message}` : ''})`
      );
      // Freedom's bridge said the payment may have gone out: Ant then
      // registers no batch for it, so a new batch counts as this one only if
      // it is linked to this payment (its depth and per-chunk balance).
      const bridgeUncertain = BRIDGE_UNCERTAIN.test(res.message || '');
      // Recorded before the stamp list is read, which can't link a batch to
      // this payment on an external node.
      // Ant's answer lost (a dropped connection, a 504): no step says how far
      // it got. A swap the bridge let out, or on an external node one the
      // write could have made (a positive swap cap), may still be pending,
      // with no later step to prove it mined: the wallet's swap is held too,
      // beside this result's own payment warning.
      const knownStep =
        BEFORE_SWAP_STEPS.includes(failedAt) || SWAP_STEPS.includes(failedAt) || AFTER_SWAP_STEPS.includes(failedAt) || registrationLost;
      const stepUnknown = !message || res.status !== 502 || !knownStep;
      const swapCap = toBigInt(current.quote?.swapInputWei) ?? 0n;
      // The bridge's evidence as it stands now, not as it was before the list
      // was read (a swap admitted meanwhile counts).
      const swapLetOut = swapSent || (spendPolicy.spent?.(current.id)?.swapXdaiWei ?? 0n) > 0n;
      if (stepUnknown && (swapLetOut || (mode !== 'bundled' && swapCap > 0n))) notePendingSwap(current);
      if (before) {
        const listed = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
        if (operation !== current) return;
        const stamps = listed?.ok && Array.isArray(listed.data?.stamps) ? listed.data.stamps : [];
        // A new batch is this payment's only if it matches it: its depth and
        // per-chunk balance (another one, discovered meanwhile, isn't).
        const added = stamps.find((stamp) => {
          const id = normalizeBatchId(stamp?.batchID);
          if (!id || before.has(id)) return false;
          return stamp.depth === current.params.depth && String(stamp.amount ?? '') === String(current.quote?.amountPerChunk ?? '');
        });
        // On the bundled node the bridge knows whether the batch payment went
        // out: with none let out, a matching batch is someone else's (found
        // meanwhile), whatever its depth and per-chunk amount.
        // On an external node nothing links a batch to this payment but its
        // plan, which another purchase can share: no batch counts as this one.
        const spentNow = spendPolicy.spent?.(current.id) ?? null;
        const paidHere = mode === 'bundled' && (spentNow === null || (spentNow.storagePlur ?? 0n) > 0n);
        if (added && paidHere) {
          toSettlement(current);
          confirmBatch(current, normalizeBatchId(added.batchID));
          return;
        }
      }
      // A buy whose payment may have gone through keeps only its settlement,
      // for this process, so Ant can still fund the chequebook it paid for.
      if (current.kind === 'buy' && (spendPolicy.spent?.(current.id)?.storagePlur ?? 0n) > 0n) toSettlement(current);
      failOperation(
        current,
        // A top-up has its own advice: check the chequebook's deposit.
        current.kind === 'deposit'
          ? current.ambiguousAnswer
            ? DEPOSIT_AMBIGUOUS_MESSAGE
            : droppedAfterPaymentMessage('deposit')
          : bridgeUncertain
            ? BRIDGE_UNCERTAIN_STORAGE_MESSAGE
            : chainFailure === 'uncertain'
              ? droppedAfterPaymentMessage(current.kind)
              : UNCERTAIN_MESSAGE,
        { uncertain: true }
      );
      return;
    }

    log.warn(`[PublishSetup] ${label} failed: ${res.status} ${res.message || ''}`);
    failOperation(current, antStorageApi.describeAntError(res, label));
  }

  // Checked right before every write, after its last await (the payer's
  // read; an automatic retry's wait): a retry whose earlier attempt is now
  // confirmed landed is withdrawn; a top-up into a chequebook another record
  // now holds, or a write that needs a swap while another may still land,
  // stops. Its own records and swap don't hold it. True if it stopped.
  function heldAtDispatch(current) {
    const wallet = current.approval?.wallet ?? null;
    if (current.kind === 'deposit') {
      if (chainState(current.id) === 'landed') {
        withdrawRetry(current);
        return true;
      }
      const others = recordsFor(wallet, current.chequebook ?? null).filter((record) => (record.opId ?? null) !== current.id);
      if (others.some(isActive)) {
        failOperation(current, withEarlierAttempt(current, holdMessageFor(others)), { depositPending: false });
        return true;
      }
    }
    const needsSwap = (toBigInt(current.quote?.swapInputWei) ?? 0n) > 0n || (current.swapNeedPlur ?? 0n) > 0n;
    if (needsSwap && swapHolds(wallet) && (pendingSwaps.get(wallet)?.opId ?? null) !== current.id) {
      failOperation(current, withEarlierAttempt(current, SWAP_PENDING_MESSAGE), { depositPending: false });
      return true;
    }
    return false;
  }

  function scheduleTransientRetry(current, label) {
    if (disposed) return;
    if (current.transientRetries >= MAX_TRANSIENT_RETRIES) {
      failOperation(current, droppedBeforePaymentMessage(label));
      return;
    }
    // Still `executing`, so the screen keeps saying the purchase is on its
    // way and nothing can arm or cancel meanwhile. The quote timer carries
    // the wait: whatever stops quoting (a result, a new arm, dispose) stops
    // it too.
    current.transientRetries += 1;
    current.executed = false;
    spendPolicy.pause(current.id);
    clearQuoteTimer();
    quoteTimer = setTimeout(() => {
      quoteTimer = null;
      if (!disposed && operation === current && current.phase === 'executing') {
        // Within what was approved: the chain bridge counts what the first
        // write already spent against the same budget (node-spend-policy.js).
        void execute(current);
      }
    }, TRANSIENT_RETRY_MS);
  }

  /**
   * An extension pays only for one of the node's own batches: anyone can top
   * up any batch on chain, so a batch id alone could pay for someone else's
   * storage. Its current depth is what the chain bridge checks the top-up
   * against (budgetOf), and a resize must make it bigger. False when the
   * operation ended or waits for the next try.
   */
  async function knowExtendedBatch(current) {
    // Read again on another node run: another node's list says nothing of this one.
    if (current.kind !== 'extend' || (current.batchDepth != null && current.batchRun === nodeRun)) return true;
    const res = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return false;
    if (!res.ok || !Array.isArray(res.data?.stamps)) {
      current.notice = antStorageApi.describeAntError(res, 'Reading your storage');
      emit();
      scheduleQuote(current);
      return false;
    }
    const batch = res.data.stamps.find((s) => normalizeBatchId(s?.batchID) === current.params.batchId);
    if (!batch || !Number.isInteger(batch.depth)) {
      failOperation(current, "This storage isn't one of your Swarm node's batches, so Freedom won't pay for it.");
      return false;
    }
    if (current.params.depth != null && current.params.depth <= batch.depth) {
      failOperation(current, 'Choose a larger size than this storage has now.');
      return false;
    }
    current.batchDepth = batch.depth;
    current.batchRun = nodeRun;
    return true;
  }

  async function requote(current) {
    quoteTimer = null;
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    if (current.revoked) {
      failOperation(current, ownerGoneMessage(current));
      return;
    }
    if (!(await knowExtendedBatch(current))) return;
    const readEpoch = current.fundingEpoch;
    const res = await fetchQuote(current);
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    // Started before a payment confirmed: superseded, never shown or asked
    // about. The read the confirmation started answers instead.
    if (readEpoch !== current.fundingEpoch) return;

    if (!res.ok) {
      if (antStorageApi.isStorageRouteMissing(res) && account) account.storage = 'missing';
      if (isPermanentQuoteFailure(res)) {
        failOperation(current, antStorageApi.describeAntError(res, actionLabel(current.kind)));
        return;
      }
      current.notice = antStorageApi.describeAntError(res, 'Getting a price');
      emit();
      scheduleQuote(current);
      return;
    }

    if (current.kind === 'deposit') {
      if (isZeroAddress(res.data?.chequebook)) {
        failOperation(
          current,
          'There is no chequebook yet. Your first storage purchase creates and funds it.'
        );
        return;
      }
      // A retry whose earlier attempt has landed meanwhile: not sent.
      if (chainState(current.id) === 'landed') {
        withdrawRetry(current);
        return;
      }
      // The deposit's destination, bound by the approval and the chain bridge.
      current.chequebook = isAddress(res.data.chequebook) ? res.data.chequebook.toLowerCase() : null;
      const priced = deposits.get(current.id);
      if (priced) {
        priced.chequebook = current.chequebook;
        priced.wallet = isAddress(res.data.walletAddress) ? res.data.walletAddress.toLowerCase() : priced.wallet;
      }
      // What it held when priced: a top-up is confirmed by its growth (by the
      // shortfall, for a top-up to the target).
      current.depositBefore = toBigInt(res.data.depositPlur);
      current.shortfallBefore = toBigInt(res.data.shortfallPlur);
      // The priced chequebook may not be the one the arm checked (the
      // account read since, or none was read): a top-up into one with a
      // pending record waits, before anything is asked.
      const pricedWallet = isAddress(res.data.walletAddress) ? res.data.walletAddress : null;
      if (pricedWallet && current.chequebook && pendingHolds(pricedWallet, current.chequebook)) {
        failOperation(current, holdMessage(pricedWallet, current.chequebook), { depositPending: false });
        return;
      }
      if (res.data.managed === false) {
        failOperation(
          current,
          'This node manages its chequebook deposit through its own configuration.'
        );
        return;
      }
      // A full deposit is no reason to skip an amount the user asked for.
      if (!current.params.amountPlur && res.data.needsTopUp !== true) {
        finishOperation(current, { deposit: true, alreadyFull: true });
        return;
      }
    }

    // The wallet as priced: what a swap that may still land is measured by.
    current.walletBefore = {
      xdaiWei: toBigInt(res.data?.walletXdaiWei),
      bzzPlur: toBigInt(res.data?.walletBzzPlur),
    };
    // What a swap is to bring: its minimum output (Ant swaps for the xBZZ
    // still missing).
    current.swapNeedPlur = toBigInt(res.data?.bzzToAcquirePlur);
    // A swap from this wallet may still land: a purchase or top-up that needs
    // another waits, before anything is asked (Ant prices from the mined
    // balance, so both swaps would go through). One that needs no swap goes on.
    const needsSwap = (toBigInt(res.data?.swapInputWei) ?? 0n) > 0n || (toBigInt(res.data?.bzzToAcquirePlur) ?? 0n) > 0n;
    if (needsSwap && swapHolds(isAddress(res.data?.walletAddress) ? res.data.walletAddress : null)) {
      failOperation(current, SWAP_PENDING_MESSAGE, { depositPending: false });
      return;
    }
    const quote = normalizeQuote(
      res.data,
      current.kind,
      current.params.amountPlur ? { depositPlur: current.params.amountPlur } : {}
    );
    if (!quote) {
      current.notice = UNREADABLE_PRICE_MESSAGE;
      emit();
      scheduleQuote(current);
      return;
    }
    current.quote = quote;
    current.notice = current.fundingTx?.status === 'failed' ? current.notice : null;
    // Asked on the first price, and again on one above what was approved.
    if (!(await approvedNow(current, () => quoteAgain(current)))) return;
    if (quote.sufficientFunds) {
      await execute(current);
      return;
    }
    // A payment still on its way, or a price read before it confirmed, asks
    // for nothing: the figure may already be paid. The next read after the
    // confirmation says what is missing.
    if (current.fundingTx?.status === 'pending') {
      current.phase = 'quoting';
      emit();
      scheduleQuote(current);
      return;
    }
    current.phase = 'awaiting-funds';
    emit();
    scheduleQuote(current);
  }

  /**
   * Start the operation `request` names, chosen in the chrome window
   * `sender`: its approvals panel is asked to approve what it spends.
   */
  function arm(request, { sender = null } = {}) {
    if (disposed) return { ok: false, error: 'Freedom is shutting down.' };
    if (operation?.phase === 'executing') {
      return { ok: false, error: 'Freedom is already buying storage. Wait for it to finish.' };
    }
    if (operation?.phase === 'confirming') {
      return {
        ok: false,
        error: 'Your new storage is still reaching the network. Wait a moment for it to finish.',
      };
    }
    if (node.registryMode === 'reused') {
      return { ok: false, error: 'This Swarm node is managed outside Freedom.' };
    }
    const parsed = parseRequest(request);
    if (parsed.error) return { ok: false, error: parsed.error };
    // Try Again on a top-up: the operation it repeats, if this run knows it
    // as a top-up. A top-up chosen afresh has none.
    const retryOf = parsed.kind === 'deposit' && Number.isSafeInteger(request?.retryOf) && deposits.has(request.retryOf) ? request.retryOf : null;
    // The payment being retried went through: nothing to try again.
    if (retryOf !== null && linkState(retryOf) === 'landed') {
      return { ok: false, error: RETRY_EARLIER_LANDED_MESSAGE };
    }
    // A top-up that may still land holds back another into the same
    // chequebook: Ant adds a chosen amount to whatever is there by then.
    if (parsed.kind === 'deposit' && pendingHolds()) {
      return { ok: false, error: holdMessage() };
    }
    // What no receipt or retry can still need goes (also without a receipt
    // provider, or while a lookup is busy).
    pruneAttempts();
    clearQuoteTimer();
    stopTxPoll();
    withdrawAsk(operation);
    if (operation) spendPolicy.close(operation.id);
    // Replaced before it ended: nothing of it was sent.
    if (operation && !['done', 'failed'].includes(operation.phase)) cancelledUnsent(operation);
    operation = {
      id: ++opSeq,
      kind: parsed.kind,
      request: parsed.request,
      params: parsed.params,
      // The chrome that chose it: its window's approvals panel asks.
      sender,
      // What the user approved it to spend (spendRecord), and the panel's
      // ask while one is open.
      approval: null,
      asking: null,
      // Its window closed before anything was sent: nothing more is asked or sent.
      revoked: false,
      // Aborted with its window: a write still on its way to the node goes no further.
      ownerStop: new AbortController(),
      // A write of it reached the node (a retry's window closing may then
      // leave a swap or fees behind).
      dispatched: false,
      // Counts confirmed payments: a price read before the latest one asks
      // for nothing.
      fundingEpoch: 0,
      // An extension's batch depth now, from the node's own list (knowExtendedBatch).
      batchDepth: null,
      phase: 'quoting',
      // When it was chosen: refills of Ant's own since then can't confirm it.
      armedAt: now(),
      quote: null,
      notice: null,
      error: null,
      uncertain: false,
      result: null,
      fundingTx: null,
      executed: false,
      // Writes tried again after a dropped connection (classifyChainFailure).
      transientRetries: 0,
      // The top-up this one repeats (Try Again), or null.
      retryOf,
    };
    if (parsed.kind === 'deposit') noteDeposit(operation, retryOf);
    const armed = operation;
    // The window that chose it closing revokes what it has not sent yet.
    // At every stage: what it has not sent stops (execute and its retry
    // check it right before each write); a write already sent is still
    // seen through.
    sender?.once?.('destroyed', () => {
      if (operation !== armed || ['confirming', 'done', 'failed'].includes(armed.phase)) return;
      armed.revoked = true;
      armed.ownerStop.abort();
      if (armed.phase !== 'executing') cancel(armed.id);
    });
    emit();
    void requote(operation);
    return { ok: true, state: getState() };
  }

  /**
   * Drop the operation. With `opId`, only that one: a screen dismissing a
   * result it showed must not cancel a newer operation armed meanwhile.
   */
  function cancel(opId = null) {
    if (!operation) return { ok: true, state: getState() };
    if (opId !== null && opId !== undefined && operation.id !== opId) {
      return { ok: true, state: getState() };
    }
    if (operation.phase === 'executing') {
      return { ok: false, error: 'The purchase is already on its way and cannot be cancelled.' };
    }
    withdrawAsk(operation);
    spendPolicy.close(operation.id);
    // Cancelled or rejected before anything was sent; a finished one keeps its outcome.
    if (!['done', 'failed'].includes(operation.phase)) cancelledUnsent(operation);
    operation = null;
    clearQuoteTimer();
    stopTxPoll();
    stopConfirmPoll();
    emit();
    return { ok: true, state: getState() };
  }

  /**
   * A window leaving a finished (done/failed) result it showed. The result is
   * shared by every window, so it is dropped only once no window that has not
   * left it still has the setup screen up: a tab switch in one window must not
   * take a failure (an uncertain one included) off the screen of another.
   * `viewer` is the leaving window's watch-key prefix. Main remembers every
   * window that left: such a window hides the result itself if it reopens the
   * screen and never sends a second dismissal, so its open screen must not
   * keep the result alive, and the last other window leaving or closing (a
   * watch going off, see settleDismissal) drops it. Never drops an operation
   * that is still running.
   */
  function dismiss(opId, viewer = '') {
    if (!operation || operation.id !== opId) return { ok: true, state: getState() };
    if (operation.phase !== 'done' && operation.phase !== 'failed') {
      return { ok: true, state: getState() };
    }
    if (dismissal.opId !== opId) dismissal = { opId, viewers: new Set() };
    if (viewer) dismissal.viewers.add(viewer);
    if (shownToUndismissedViewer()) return { ok: true, state: getState() };
    return cancel(opId);
  }

  /** Is the setup screen up in a window that has not left the result? */
  function shownToUndismissedViewer() {
    const viewers = [...dismissal.viewers];
    return [...watchers].some(
      (key) => key.endsWith(`:${SETUP_SCREEN_SURFACE}`) && !viewers.some((v) => key.startsWith(v))
    );
  }

  /**
   * After a setup screen goes away (left, or its window closed), drop a
   * finished result some window already left once no window that has not
   * left it still shows it.
   */
  function settleDismissal() {
    if (!operation || dismissal.opId !== operation.id || dismissal.viewers.size === 0) return;
    if (operation.phase !== 'done' && operation.phase !== 'failed') return;
    if (shownToUndismissedViewer()) return;
    cancel(operation.id);
  }

  async function pollFundingTx(current, tx, deadline) {
    txTimer = null;
    if (operation !== current || current.fundingTx !== tx || tx.status !== 'pending') return;
    let status;
    try {
      status = await getTransactionStatus(tx.hash, GNOSIS_CHAIN_ID);
    } catch {
      status = null;
    }
    if (operation !== current || current.fundingTx !== tx) return;
    if (status?.status === 'confirmed') {
      tx.status = 'confirmed';
      // The old figure is paid: withdraw it before anyone sees it again, and
      // let no read started before this ask for it.
      current.fundingEpoch += 1;
      if (current.phase === 'awaiting-funds') current.phase = 'quoting';
      emit();
      if (QUOTING_PHASES.has(current.phase)) {
        clearQuoteTimer();
        void requote(current);
      }
      return;
    }
    if (status?.status === 'failed') {
      tx.status = 'failed';
      current.notice =
        'Your payment failed on Gnosis Chain, so no xDAI was sent. Pay again to continue.';
      emit();
      return;
    }
    if (now() > deadline) {
      tx.status = 'unknown';
      emit();
      return;
    }
    txTimer = setTimeout(() => void pollFundingTx(current, tx, deadline), FUNDING_TX_POLL_MS);
  }

  /**
   * Follow the user's own payment from the Freedom wallet: a mined but
   * reverted transaction sends nothing, and only its receipt says so.
   */
  function trackFundingTx(hash) {
    if (!operation || !TRACKING_PHASES.has(operation.phase)) return { ok: false };
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      return { ok: false, error: 'Invalid transaction hash.' };
    }
    stopTxPoll();
    const tx = { hash: hash.toLowerCase(), status: 'pending' };
    operation.fundingTx = tx;
    operation.notice = null;
    // A payment is on its way: the old figure is no longer one to pay.
    // The next price says what, if anything, is still missing.
    if (operation.phase === 'awaiting-funds') operation.phase = 'quoting';
    emit();
    void pollFundingTx(operation, tx, now() + FUNDING_TX_TIMEOUT_MS);
    return { ok: true };
  }

  async function restartNodeAction() {
    if (restart.inProgress) return { ok: false, error: 'The Swarm node is already restarting.' };
    const mode = node.registryMode;
    if (mode === 'reused' || mode === 'disabled') {
      return { ok: false, error: 'Freedom does not manage this Swarm node.' };
    }
    if (operation?.phase === 'executing') {
      return { ok: false, error: 'Wait for the purchase to finish before restarting the node.' };
    }
    restart = { inProgress: true, error: null };
    emit();
    try {
      await restartNode();
      restart = { inProgress: false, error: null };
    } catch (err) {
      restart = { inProgress: false, error: err?.message || 'Restarting the Swarm node failed.' };
    }
    emit();
    return { ok: !restart.error, error: restart.error };
  }

  // ---------------------------------------------------------------------------
  // Quotes for the pickers
  // ---------------------------------------------------------------------------

  function attachQuote(option, res, kind) {
    if (antStorageApi.isStorageRouteMissing(res) && account) account.storage = 'missing';
    const quote = res.ok ? normalizeQuote(res.data, kind) : null;
    return {
      ...option,
      quote,
      error: quote ? null : antStorageApi.describeAntError(res, 'Getting a price'),
    };
  }

  async function getPlans() {
    const results = await Promise.all(
      PLANS.map((plan) => api.getStorageQuote({ depth: plan.depth, days: plan.days }))
    );
    const plans = PLANS.map((plan, i) => attachQuote({ ...plan }, results[i], 'buy'));
    emit();
    return { plans };
  }

  async function getExtendOptions(batchId, currentDepth) {
    const id = normalizeBatchId(batchId);
    if (!id) return { error: 'Invalid storage batch.', durations: [], sizes: [] };
    const durations = EXTEND_DAYS.map((days) => ({ days }));
    const sizes = Number.isInteger(currentDepth)
      ? SIZES.filter((size) => size.depth > currentDepth).map((size) => ({ ...size }))
      : [];
    const results = await Promise.all([
      ...durations.map(({ days }) => api.getStorageQuote({ batchId: id, days })),
      ...sizes.map(({ depth }) => api.getStorageQuote({ batchId: id, days: 0, depth })),
    ]);
    emit();
    return {
      durations: durations.map((d, i) => attachQuote(d, results[i], 'extend')),
      sizes: sizes.map((s, i) => attachQuote(s, results[durations.length + i], 'extend')),
    };
  }

  /**
   * The price of one buy or extend request, without arming it: the custom
   * size and duration pickers (#1257) price what the user typed before they
   * choose it. Validated like arm(), so the price is for exactly what arming
   * the same request would buy.
   */
  async function quote(request) {
    const parsed = parseRequest(request);
    if (parsed.error) return { request: null, quote: null, error: parsed.error };
    if (parsed.kind !== 'buy' && parsed.kind !== 'extend') {
      return { request: null, quote: null, error: 'Unknown operation.' };
    }
    const res = await fetchQuote({ kind: parsed.kind, params: parsed.params });
    const priced = attachQuote({ request: parsed.request }, res, parsed.kind);
    emit();
    return priced;
  }

  async function getPublishReadiness() {
    await ensureFresh(READINESS_MAX_AGE_MS);
    const readiness = currentReadiness();
    return { ok: readiness.ok, reason: readiness.reason, message: readiness.message };
  }

  function dispose() {
    disposed = true;
    stopSwapEvents?.();
    retireSettlements();
    withdrawAsk(operation);
    if (operation) spendPolicy.close(operation.id);
    clearTimeout(watchTimer);
    watchTimer = null;
    clearTimeout(holdTimer);
    holdTimer = null;
    clearQuoteTimer();
    stopTxPoll();
    stopConfirmPoll();
    watchers.clear();
  }

  return {
    // Tests only, when asked for (`exposeTestHooks`): what no public path
    // can reach, such as a retry's ancestor gone from the ledger.
    ...(exposeTestHooks
      ? {
          testHooks: {
            forgetDeposit: (id) => deposits.delete(id),
            lineageOf: (id) => [...(deposits.get(id)?.lineage ?? [])],
            forgetPendingRecord: (hash) => {
              for (const record of [...pendingDeposits.values()]) if (record.transferHash === hash) dropRecord(record);
            },
          },
        }
      : {}),
    getState,
    outcomeOf,
    onOperationEnd,
    ensureFresh,
    refresh,
    watch,
    unwatchPrefix,
    handleNodeStatus,
    arm,
    cancel,
    dismiss,
    trackFundingTx,
    restartNode: restartNodeAction,
    getPlans,
    getExtendOptions,
    quote,
    getPublishReadiness,
    dispose,
  };
}

// -----------------------------------------------------------------------------
// The app's instance and its IPC
// -----------------------------------------------------------------------------

let service = null;

// Setup state names the node wallet and its balances: push it to the chrome
// and Freedom's internal pages only, never to a web page's webContents.
function broadcastState(state) {
  const { webContents } = require('electron');
  const { isChromeIndexUrl, internalPageFileForUrl } = require('../ipc-sender-policy');
  for (const wc of webContents?.getAllWebContents?.() || []) {
    try {
      const url = wc.getURL();
      if (isChromeIndexUrl(url) || internalPageFileForUrl(url)) {
        wc.send(IPC.SWARM_SETUP_STATE, state);
      }
    } catch {
      // webContents may be destroyed mid-iteration
    }
  }
}

function getPublishSetupService() {
  if (!service) {
    const antManager = require('../ant-manager');
    const { getRegistry } = require('../service-registry');
    const { getTransactionStatus } = require('../wallet/transaction-service');
    service = createPublishSetupService({
      getNodeStatus: antManager.getStatus,
      getRegistryMode: () => getRegistry().ant?.mode,
      getNodeStartedAt: antManager.getSpawnedAt,
      // A restart, which the Swarm subscriptions on the bundled node wait
      // through (ant-manager's restartingUrl), and one planned
      // restart, so page calls made meanwhile wait too (#988).
      restartNode: () => antManager.restartAnt(),
      getTransactionStatus,
      getWalletTxCount: async (address) => {
        const chainData = require('../networks/chain-data');
        const { result } = await chainData.request(GNOSIS_CHAIN_ID, 'eth_getTransactionCount', [
          address,
          'latest',
        ]);
        const count = toBigInt(result);
        return count === null || count < 0n ? null : Number(count);
      },
      publish: broadcastState,
      spendPolicy: require('./node-spend-policy').getNodeSpendPolicy(),
      pendingStore: createPendingTopUpSettingsStore(),
      pendingSwapStore: createPendingSwapSettingsStore(),
      // The swap's receipt, raw, with whether the core verified it.
      getSwapReceipt: async (hash) => {
        const chainData = require('../networks/chain-data');
        const { result, verified } = await chainData.request(GNOSIS_CHAIN_ID, 'eth_getTransactionReceipt', [hash]);
        return { receipt: result ?? null, verified: verified === true };
      },
    });
    antManager.onStatusChange(() => service.handleNodeStatus());
  }
  return service;
}

/** On quit, at once: nothing more is quoted, asked or sent. */
function disposePublishSetupService() {
  service?.dispose();
}

/** The swarm provider's pre-flight: `{ ok, reason, message }`. */
function getPublishReadiness() {
  return getPublishSetupService().getPublishReadiness();
}

function registerPublishSetupIpc() {
  const svc = getPublishSetupService();
  const watchedSenders = new Set();

  ipcMain.handle(IPC.SWARM_SETUP_GET_STATE, async () => {
    await svc.ensureFresh(STATE_MAX_AGE_MS);
    return svc.getState();
  });

  // A surface that shows chain-backed data (balances, the deposit) says when
  // it is on screen; the service polls only while at least one is.
  ipcMain.handle(IPC.SWARM_SETUP_WATCH, async (event, surface, on, opts) => {
    const fresh = on === true && opts?.fresh === true;
    const sender = event.sender;
    const prefix = `${sender.id}:`;
    if (on === true && !watchedSenders.has(sender.id)) {
      watchedSenders.add(sender.id);
      sender.once('destroyed', () => {
        watchedSenders.delete(sender.id);
        svc.unwatchPrefix(prefix);
      });
    }
    // A fresh watch answers after the account was read again; any other
    // answers at once.
    const watched = svc.watch(`${prefix}${String(surface).slice(0, 64)}`, on === true, { fresh });
    if (fresh) await watched;
    return svc.getState();
  });

  ipcMain.handle(IPC.SWARM_SETUP_GET_PLANS, () => svc.getPlans());
  ipcMain.handle(IPC.SWARM_SETUP_GET_EXTEND_OPTIONS, (_event, batchId, depth) =>
    svc.getExtendOptions(batchId, depth)
  );
  ipcMain.handle(IPC.SWARM_SETUP_QUOTE, (_event, request) => svc.quote(request));
  // The window that chose the operation approves what it spends, in its
  // approvals panel.
  ipcMain.handle(IPC.SWARM_SETUP_ARM, (event, request) =>
    svc.arm(request, { sender: event.sender })
  );
  // `{ dismiss: true }`: the screen is leaving a finished result it showed,
  // which another window may still have up (dismiss() above).
  ipcMain.handle(IPC.SWARM_SETUP_CANCEL, (event, opId, options) => {
    const id = Number.isInteger(opId) ? opId : null;
    if (options?.dismiss === true) {
      if (id === null) return { ok: true, state: svc.getState() };
      return svc.dismiss(id, `${event.sender.id}:`);
    }
    return svc.cancel(id);
  });
  ipcMain.handle(IPC.SWARM_SETUP_TRACK_FUNDING_TX, (_event, hash) => svc.trackFundingTx(hash));
  ipcMain.handle(IPC.SWARM_SETUP_RESTART_NODE, () => svc.restartNode());

  log.info('[PublishSetup] IPC handlers registered');
}

module.exports = {
  createPublishSetupService,
  createMemoryPendingStore,
  createPendingTopUpSettingsStore,
  createPendingSwapSettingsStore,
  classifyReadiness,
  normalizeQuote,
  roundUpToCent,
  formatUnits,
  normalizeSwarmMode,
  parseDepositAmount,
  classifyChainFailure,
  getPublishSetupService,
  disposePublishSetupService,
  supportsCappedSpends,
  getPublishReadiness,
  registerPublishSetupIpc,
  PLANS,
  EXTEND_DAYS,
  SIZES,
  MAX_STORAGE_DAYS,
  REQUOTE_MS,
  WATCH_REFRESH_MS,
  STARTUP_REFRESH_MS,
  FUNDING_TX_POLL_MS,
  CONFIRM_POLL_MS,
  CONFIRM_TIMEOUT_MS,
  TRANSIENT_RETRY_MS,
  MAX_TRANSIENT_RETRIES,
  CHAIN_INIT_SLOW_MS,
  REDISCOVERY_MAX_WAIT_MS,
  REDISCOVERY_SLOW_MS,
  SCAN_STALL_MAX_MS,
  MIN_DEPOSIT_AMOUNT_PLUR,
  MAX_DEPOSIT_AMOUNT_PLUR,
};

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
const { describeSpend } = require('./spend-wording');
const { createPaymentBook, createMemoryPendingStore } = require('./payment-book');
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
// After a buy, how often and how long to wait for the node to call the new
// batch usable: storer peers only accept its stamps once they have synced
// its creation.
const CONFIRM_POLL_MS = 3_000;
const CONFIRM_TIMEOUT_MS = 10 * 60_000;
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
// A purchase not yet written: pricing, waiting for xDAI, or asking.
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
// its json_error writes (`{ code: <status>, message }`), with the writes
// that can answer it: ant-gateway chain.rs busy() and error.rs
// chain_initializing() for every write, and the chequebook catch-up answer
// for a deposit only (its deposit handler). Nothing else counts, so a
// gateway's own message that happens to read alike can't send a write again.
const ANY_WRITE = Object.freeze(['buy', 'extend', 'deposit']);
const ANT_PRE_WRITE_REFUSALS = Object.freeze([
  { status: 409, kinds: ANY_WRITE, message: 'another on-chain operation of this node is in progress; retry when it finishes' },
  { status: 503, kinds: ANY_WRITE, message: 'chain init in progress; retry shortly' },
  {
    status: 503,
    kinds: Object.freeze(['deposit']),
    message: "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes",
  },
]);
function isAntPreWriteRefusal(res, kind) {
  if (!isAntAnswer(res)) return false;
  return ANT_PRE_WRITE_REFUSALS.some(
    (known) => known.status === res.status && known.kinds.includes(kind) && known.message === res.data.message
  );
}
const SWAP_PENDING_MESSAGE =
  "A swap of xDAI for xBZZ your node started is waiting for confirmation, and unchanged balances can't tell whether it went through. Check the node wallet: a purchase or top-up that needs another swap waits until Freedom confirms the first, or until you say you checked.";
// Freedom spends only through the Swarm node it runs (#1571): on an
// external node, or one it found running, nothing is bought, extended or
// topped up, and nothing is sent toward it. Its transactions never pass
// Freedom's chain bridge, so nothing would bound or record what it pays.
const MANAGED_OUTSIDE_MESSAGE = "Freedom doesn't run this Swarm node. Buy storage for it where it runs.";
// The modes of a node Freedom doesn't run (a purchase not yet written ends),
// as against none decided yet (it waits).
const OUTSIDE_MODES = new Set(['external', 'reused', 'disabled']);
const BUY_ANSWER_WITHOUT_BATCH_MESSAGE =
  "Your Swarm node answered the purchase without naming its batch, so Freedom can't tell whether it went through. Check Storage before buying again.";
const CONFIRMING_NOT_CANCELLED_MESSAGE =
  'Your storage is bought and still reaching the Swarm network, so there is nothing to cancel. Freedom keeps following it.';
const RETRY_STALE_MESSAGE =
  'That result changed before Try Again reached Freedom (it may have gone through after all). Check the screen again.';
const NODE_UNDECIDED_NOTICE = 'Waiting for your Swarm node to run before getting a price…';
// After Ant's funds race: the next verified price says what is missing.
const REPRICING_NOTICE = 'The node needs a new price before it can go on. Getting one…';

// Ant's own words can tell the user to send xDAI to its account ("send N
// more xDAI to your account"). Only a price Freedom checked (its payer the
// profile's own key) may say what to send (#1571), so any node text about
// xDAI is said neutrally: on a notice, a failure, its stored outcome and the
// Agent's answer alike. Whether to retry is decided on the exact refusal,
// not on this.
const NODE_STOPPED_MESSAGE = 'Your Swarm node stopped before this attempt was sent. Try again once it runs.';
// Why a payment isn't asked for (`withheld`): the node's wallet isn't (yet)
// the vault's own Bee wallet, the vault is locked and keeps no public
// address to compare with, or the address couldn't be read.
const WALLET_SETUP_NOTICE = "Freedom is still setting up this node's wallet. The payment is asked for once it's ready.";
const WITHHELD_NOTICES = Object.freeze({
  'setting-up': WALLET_SETUP_NOTICE,
  locked: 'Unlock your wallet so Freedom can check that this node pays into your own wallet. The payment is asked for then.',
  unavailable: "Freedom couldn't read your wallet's Swarm address just now, so it can't ask for the payment yet. It tries again shortly.",
});
// What a quote says of payment: where to send and how much. Kept back
// everywhere until main asks for that payment (payableNow), so a price
// read shows a price and nothing to pay (#1571).
const PAYMENT_FIELDS = Object.freeze(['walletAddress', 'walletXdai', 'xdaiToSendWei', 'send']);
function pricingOnly(quote) {
  if (!quote) return quote ?? null;
  const priced = { ...quote };
  for (const field of PAYMENT_FIELDS) delete priced[field];
  return priced;
}
const BLOCK_CLEARED_MESSAGE =
  "The payments that stopped this are confirmed now, or past their day, so you can try again.";
const TOO_MANY_OPEN_MESSAGE =
  'More than 1024 payments from your node are waiting for confirmation. Wait until some are confirmed, or until they turn into notes after a day, before you pay again.';
const OPEN_PAYMENTS_MESSAGE =
  "A top-up your node started is waiting for confirmation, and the balance can't tell whether it went through. Check the chequebook deposit, which lists it: another top-up waits until Freedom confirms it, or until you say there that you checked.";
const TRANSFER_REVERTED_PLAIN_MESSAGE = "The top-up's transfer reverted on Gnosis Chain, so it added nothing.";
// Every transfer of it the chain bridge let out was handed back unsent.
const TRANSFER_UNSENT_MESSAGE = "The top-up's transfer was never sent, so it added nothing to the deposit.";
const TRANSFER_REPORTED_REVERTED_MESSAGE =
  "Your Swarm node says the top-up's transfer reverted on Gnosis Chain, but Freedom couldn't verify that, so it may still have landed. Check the chequebook deposit before you top up again.";
const DEPOSIT_AMBIGUOUS_MESSAGE =
  "Freedom couldn't tell whether the top-up went through. Check the chequebook deposit before you top it up again.";
// Ant's word on its own steps, which no verified receipt backs: said as the
// node's report, and what may have been paid as possible (#1571).
const RESIZE_FAILED_AFTER_TOPUP_MESSAGE =
  "Your Swarm node reports that its top-up step finished but making the storage bigger failed, so this attempt didn't change the size; the top-up may have paid for more time. Check the batch in Storage before paying again.";
const RESIZE_UNCONFIRMED_MESSAGE =
  "Your Swarm node reports that its top-up step finished; making the storage bigger may still go through, but it wasn't confirmed. Storage may show the old size for a while, even after a restart: check the batch again later before paying again.";
// A resize Gnosis Chain shows at the size asked for, after the node didn't
// confirm it: that size could come from another resize of the same batch
// (any client of the node that holds its key), and it says nothing of days
// added, so it is no proof this purchase paid for it.
const RESIZE_SIZE_SEEN_MESSAGE =
  "Your Swarm node didn't confirm the resize, but Gnosis Chain now shows the batch at least at the size you asked for. Freedom can't tell whether this purchase paid for it or added any days: check the batch in Storage before paying again.";
const EXTEND_UNNAMED_MESSAGE =
  "Your Swarm node answered the extension without naming the batch it extended, so Freedom can't tell what it paid for. Check Storage before paying again.";
const EXTEND_OTHER_BATCH_MESSAGE =
  "Your Swarm node answered the extension for another batch than the one you chose, so Freedom can't tell what it paid for. Check Storage before paying again.";
const REGISTRATION_FAILED_MESSAGE =
  "Your Swarm node reports that it paid but couldn't save the new storage, so the payment may have landed. Restart the node and let it find your storage before you buy again.";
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
  'The window where you chose this purchase closed while Freedom was trying it again, so it stopped.';
/** Why a purchase stopped when its window closed: nothing sent, or a retry stopped after a write. */
// A failure is kept as facts (its reason, and the operation's evidence
// beside it), and its words are composed from them each time they're read
// (composeFailure), so no saved sentence outlives a change of evidence.
// These name the facts of the stops whose words depend on that evidence.
function ownerGoneMessage() {
  return { fact: 'owner-gone' };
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
// A stop before this attempt's write, with what the purchase is known to
// have spent before it (spend-wording.js, composed on read).
function withEarlierAttempt(_op, message) {
  return { fact: 'earlier', text: message };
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
// The most receipt lookups one pass asks (payment-book.js keeps when each is
// due), so old payments never hold up a fresh one for long.
const MAX_LOOKUPS_PER_PASS = 6;
// The most open payments one acknowledgement covers and one approval lists,
// all of them, the newest included: far past what a day of checked
// repeats reaches. A request beside more is refused (a bound on the
// message, not a review limit).
const MAX_ACKNOWLEDGED = 1024;
// A payment list the store refused is saved again this often.
const SAVE_RETRY_MS = 30_000;
const MAX_TRANSIENT_RETRIES = 2;

// antd names the funding step that failed, then why: `<step>: <cause>`
// (freedom-hq/ant crates/ant-chain/src/funding.rs, and ant-gateway's
// chainreader.rs for `read batch`). These are the steps each operation runs
// before anything that moves value is sent, as of Ant v0.5.81, each with the
// cause a dropped connection gives there: a read's (FundingError::Read
// around RpcError::Http, `http: <reason>`), or the approval's, a transaction
// that only sets an allowance (FundingError::Tx around TxError::Rpc,
// `rpc: http: <reason>`). The approval comes after the swap, though: the
// chain bridge counts a swap already sent against the same budget, and a
// swap of this write still open ends it before any retry
// (endOnOutstandingPayment). A read can also come after the payment: a
// deposit reads its chequebook and the swap price again once it has
// transferred, so neither is listed for it. `check the capped swap`
// (freedom-hq/ant#332, v0.5.80) is the dry run of a swap capped at the
// quote, after the swap helper's deploy has been mined and before the swap
// is sent.
const READ_DROPPED = /^http: \S/;
const TX_DROPPED = /^rpc: http: \S/;
// The deposit's chequebook check reads two contracts and names each read
// before its cause (chequebook_store.rs verify_chequebook_with_factory and
// read_chequebook_issuer, through verify_for_deposit): `factory.deployedContracts
// eth_call: http: <reason>` or `chequebook.issuer eth_call: http: <reason>`.
const CHEQUEBOOK_CHECK_DROPPED = /^(?:factory\.deployedContracts|chequebook\.issuer) eth_call: http: \S/;
const STEPS_BEFORE_PAYMENT = Object.freeze({
  buy: Object.freeze({
    'read xBZZ balance': READ_DROPPED,
    'read xDAI balance': READ_DROPPED,
    'read swap price': READ_DROPPED,
    'check the capped swap': READ_DROPPED,
    'authorise payment': TX_DROPPED,
  }),
  extend: Object.freeze({
    'read batch': READ_DROPPED,
    'read xBZZ balance': READ_DROPPED,
    'read xDAI balance': READ_DROPPED,
    'read swap price': READ_DROPPED,
    'check the capped swap': READ_DROPPED,
    'authorise payment': TX_DROPPED,
  }),
  deposit: Object.freeze({
    'read xBZZ balance': READ_DROPPED,
    'read xDAI balance': READ_DROPPED,
    'verify the chequebook before depositing into it': CHEQUEBOOK_CHECK_DROPPED,
    'check the capped swap': READ_DROPPED,
  }),
});
// A step antd wraps around steps of its own, `<step>: <inner step>: <cause>`,
// and only in the write that runs it: a deposit's top-up (FundingError::Deposit
// around chequebook_store.rs's top_up_chequebook) re-reads the chequebook and
// the wallet, then sends the transfer (`deposit into chequebook: deposit
// transfer: rpc: http: …`). A buy or an extension never runs it. Its inner
// steps are classed like the outer ones; these are the inner reads that come
// before the transfer.
const WRAPPED_STEPS_BEFORE_PAYMENT = Object.freeze({
  deposit: Object.freeze({
    'deposit into chequebook': Object.freeze({
      'read chequebook deposit': READ_DROPPED,
      'read wallet xBZZ': READ_DROPPED,
    }),
  }),
});
// The swap and the one-time deployment of its helper. A failed one may
// still be pending, and antd reads only the mined balance, so trying again
// at once could swap twice. Its xBZZ stays in the node wallet.
const SWAP_STEPS = Object.freeze(['prepare swap', 'swap xDAI for xBZZ']);
// The steps after the swap, which antd reaches only once the swap's receipt
// said it was mined (funding.rs). A step it doesn't name, or names none (a
// gateway's own 502, a lost answer), places nothing.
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
// Every step name Ant writes before a chain failure's cause: the only node
// words a failure Freedom shows may name, from its own list (#1571).
const KNOWN_STEPS = new Set([
  ...Object.values(STEPS_BEFORE_PAYMENT).flatMap((steps) => Object.keys(steps)),
  ...Object.values(WRAPPED_STEPS_BEFORE_PAYMENT).flatMap((wrapped) =>
    Object.entries(wrapped).flatMap(([outer, inner]) => [outer, ...Object.keys(inner)])
  ),
  ...SWAP_STEPS,
  ...AFTER_SWAP_STEPS,
  // An extension's own top-up of the batch (Ant's FundingError).
  'top up batch',
]);
// Ant v0.5.81's own words for failures Freedom says in its own: the swap's
// cap, a batch of another node, a chequebook that failed its checks, none
// yet. Matched whole, addresses and all, and never printed.
const ANT_SWAP_CAP =
  /^the cost of the xBZZ swap changed since your quote \(the xBZZ price moved, or there is more xBZZ to buy\): the swap now needs (\d+(?:\.\d+)?) xDAI, more than the (\d+(?:\.\d+)?) xDAI you approved; nothing was sent, get a new quote and try again$/;
const ANT_NOT_OWNER = /^batch is owned by 0x[0-9a-fA-F]{40}, not this node \(0x[0-9a-fA-F]{40}\); only its owner can resize it$/;
const ANT_CHEQUEBOOK_FAILED_CHECKS =
  /^chequebook 0x[0-9a-fA-F]{40} failed its on-chain checks, so settlement is off for it; not depositing into it$/;
const ANT_NO_CHEQUEBOOK = 'this node has no chequebook yet; buying storage creates one';
// Freedom's own chain bridge refusing a transaction (ant-chain-bridge.js),
// which Ant passes on: its reasons, from node-spend-policy.js, are
// Freedom's words, and the only ones shown.
// Its reason ends at the message's end, the next step or the JSON that
// wraps an RPC error.
const BRIDGE_REFUSAL = /Freedom refused the transaction: ([^:"}\]\\]+?)\s*(?:$|: |["}\]\\])/;
const BRIDGE_REFUSAL_REASONS = new Set([
  'No purchase was approved',
  'The network fee is above what was approved',
  'The swap pays someone else',
  'The swap is above what was approved',
  'An allowance to another contract',
  'The storage payment is above what was approved',
  'No storage purchase was approved',
  'The storage would belong to someone else',
  'Not the storage that was approved',
  'The storage price is above what was approved',
  'Not the resize that was approved',
  'Not the deposit that was approved',
  'The deposit is above what was approved',
  'The deposit goes somewhere else',
  "Only the purchase's settlement deposit is still approved",
  'A transaction Freedom does not recognise',
  "Freedom couldn't record the payment, so it wasn't sent",
  'The network fee is too high',
  'The refill goes somewhere else',
  "Freedom couldn't record the refill",
  'An earlier attempt of this purchase is verified, so Freedom stopped this one',
  'No refill was approved for the chequebook',
  "Freedom can't read this week's refills",
  "The refill is above the chequebook's refill cap",
]);
const PRE_WRITE_WORDS = Object.freeze({
  'another on-chain operation of this node is in progress; retry when it finishes':
    'Your Swarm node is busy with another transaction. Try again when it finishes.',
  'chain init in progress; retry shortly': 'Your Swarm node is still connecting to Gnosis Chain. Try again shortly.',
  "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes":
    "Gnosis Chain hasn't caught up with your node's new chequebook yet. Your node reports it sent no deposit transfer this time; Freedom tries again in a few minutes.",
});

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
 *     Its reason is shown, as before #992. For a top-up whose transfer the
 *     bridge let out, the write's handler counts such a failure at or after
 *     a payment step as `unmined` instead, unless it was mined and failed or
 *     the send was refused.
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
/** An answer in Ant's own JSON error shape (`{ code: <status>, message }`). */
function isAntAnswer(res) {
  return Boolean(res) && res.data?.code === res.status && typeof res.data?.message === 'string';
}

// `early`: a step of this write before anything that moves value;
// `droppedEarly`: and its cause is the dropped connection Ant gives there.
function failedStep(message, kind) {
  const split = message.indexOf(': ');
  let step = split === -1 ? message : message.slice(0, split);
  let cause = split === -1 ? '' : message.slice(split + 2);
  let beforePayment = STEPS_BEFORE_PAYMENT[kind] ?? {};
  const wrapped = WRAPPED_STEPS_BEFORE_PAYMENT[kind] ?? {};
  if (Object.hasOwn(wrapped, step)) {
    beforePayment = wrapped[step];
    const inner = cause.indexOf(': ');
    step = inner === -1 ? cause : cause.slice(0, inner);
    cause = inner === -1 ? '' : cause.slice(inner + 2);
  }
  const dropped = Object.hasOwn(beforePayment, step) ? beforePayment[step] : null;
  return { step, cause, early: dropped !== null, droppedEarly: dropped !== null && dropped.test(cause) };
}

function classifyChainFailure(res, kind) {
  if (res?.status !== 502 || typeof res.message !== 'string') return 'failed';
  const { message } = res;
  // Mined and failed: nothing it would have done happened. Since Ant v0.5.81
  // (freedom-hq/ant#364) a receipt that used its whole gas limit reads
  // "transaction ran out of gas: …", and one within 1/64 of it "transaction
  // reverted after using …".
  if (MINED_FAILED.test(message)) return 'failed';
  const { step, cause, early, droppedEarly } = failedStep(message, kind);
  const dropped = /^(?:rpc: )?http: /.test(cause);
  // Tried again on its own only on Ant's own answer (its JSON shape), at a
  // step this write runs before paying, with the cause Ant gives there: a
  // 502 without it says nothing of where the write stopped (#1571).
  if (early) return droppedEarly && isAntAnswer(res) ? 'retry' : 'failed';
  const unmined = SENT_NOT_CONFIRMED.some((re) => re.test(cause));
  if (!dropped && !unmined) return 'failed';
  if (SWAP_STEPS.includes(step)) return 'swap';
  return dropped ? 'uncertain' : 'unmined';
}

/** A decimal xDAI figure as wei, or null. */
function decimalToWei(text) {
  const match = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(String(text ?? ''));
  if (!match) return null;
  return BigInt(match[1]) * 10n ** 18n + BigInt((match[2] ?? '').padEnd(18, '0'));
}

// After its retries: what may have been paid by then is said from the
// operation's evidence (spend-wording.js, composed on read), never assumed.
function droppedBeforePaymentMessage(label) {
  return { fact: 'dropped-before', label };
}

// The swap helper's one-time setup failed ("prepare swap"): as the node
// reports it, with what is known of the purchase's swaps (composed on read).
function helperSetupMessage(label) {
  return { fact: 'helper', label };
}

// The swap may have gone out, and nothing says whether it landed: it may
// still. Waiting is no proof, so the user checks.
function swapUnclearMessage(label) {
  return `${label} failed while your Swarm node was swapping xDAI for xBZZ, and Freedom couldn't tell whether the swap went through. Unchanged balances can still mean it is pending, and a change alone may be unrelated. A purchase or top-up that needs another swap waits until Freedom confirms this one, or until you say you checked; any xBZZ it got goes to the node wallet.`;
}

// A swap step's failure with no swap of it on record to hold anything on:
// unknown, said without a hold.
function swapUnrecordedMessage(label) {
  return `${label} failed while your Swarm node was swapping xDAI for xBZZ, and Freedom couldn't tell whether the swap went through. Check the node wallet before buying again.`;
}

function swapRevertedMessage(label) {
  return `${label} failed while your Swarm node was swapping xDAI for xBZZ: the swap reverted on Gnosis Chain, as Freedom verified, so it got no xBZZ; its network fee may have gone out.`;
}

function swapReleasedMessage(label) {
  return `${label} failed while your Swarm node was swapping xDAI for xBZZ: the swap was never sent.`;
}

// A failure whose swap was verified after it ended.
function swapLandedAfterFailureMessage(label) {
  return `${label} failed after your Swarm node's swap of xDAI for xBZZ, which is now verified on Gnosis Chain; its xBZZ went to your node wallet. Check the node wallet before buying again.`;
}

function droppedAfterPaymentMessage(kind) {
  const check =
    kind === 'deposit'
      ? 'check the chequebook deposit before you top it up again'
      : 'check your storage before you try again';
  return `The connection to Gnosis Chain dropped while your Swarm node may have been sending the payment, so it may still go through. Restart the node so it sees the result, then ${check}.`;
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
  // What to send, as the node says it (before rounding), is never more than
  // the whole price, nor more than the price less what the wallet reports
  // holding: a quote asking for more is no quote.
  const toSendWei = toBigInt(data.xdaiToSendWei);
  if (toSendWei === null || toSendWei < 0n || toSendWei > BigInt(xdaiRequiredWei)) return null;
  // A wallet figure given must be one (a number in any other form is no figure).
  if (data.walletXdaiWei !== undefined && amount(data.walletXdaiWei) === null) return null;
  const walletWei = amount(data.walletXdaiWei);
  if (walletWei !== null) {
    const missing = BigInt(xdaiRequiredWei) > BigInt(walletWei) ? BigInt(xdaiRequiredWei) - BigInt(walletWei) : 0n;
    if (toSendWei > missing) return null;
  }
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
    // One form: the decimal the bound above read (no leading zeros).
    xdaiToSendWei: toSendWei.toString(),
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
  if (probe.stamps.usable === 0 && external) {
    // Freedom buys no storage for a node it doesn't run.
    return result('needs-storage', 'no-usable-stamps', MANAGED_OUTSIDE_MESSAGE);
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

// Ant v0.5.81's own funds race (funding.rs InsufficientXdai, before it sends
// anything), word for word in its JSON shape: only that prices and writes
// again on its own. A near match proves nothing (#1571).
// Its figure is format_xdai_up's: whole xDAI, then exactly four decimals,
// rounded up from a shortfall above zero, so never 0.0000.
const ANT_SHORT_OF_XDAI = /^not enough xDAI: send ((?:0|[1-9]\d*)\.\d{4}) more xDAI to your account, then try again$/;
function isShortOfXdai(res) {
  if (res?.status !== 400 || !isAntAnswer(res)) return false;
  const figure = ANT_SHORT_OF_XDAI.exec(res.data.message)?.[1];
  return figure !== undefined && figure !== '0.0000';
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

// A settings save for payment records: true only if it is on disk for good
// (settings-store.js saveSettingsDurable). A write whose flush failed is no
// record a payment can go out on. A test's plain `saveSettings` (true or
// false) counts as durable when it says saved.
function paymentSaver({ saveSettings = null, saveSettingsDurable = null } = {}) {
  if (saveSettingsDurable) {
    return (patch) => {
      const result = saveSettingsDurable(patch);
      return result?.saved === true && result?.durable === true;
    };
  }
  if (saveSettings) return (patch) => saveSettings(patch) !== false;
  return (patch) => {
    const result = require('../settings-store').saveSettingsDurable(patch);
    return result?.saved === true && result?.durable === true;
  };
}

/**
 * Top-ups the node sent, as the `antPendingTopUps` setting (payment-book.js):
 * in settings.json, which moves with the profile, so a restart of Freedom
 * still lists one that may still land, and looks up its receipt.
 */
function createPendingTopUpSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = null,
  saveSettingsDurable = null,
} = {}) {
  const save = paymentSaver({ saveSettings, saveSettingsDurable });
  return {
    load() {
      const entries = loadSettings()?.antPendingTopUps;
      return Array.isArray(entries) ? entries : [];
    },
    save(entries) {
      return save({ antPendingTopUps: entries });
    },
  };
}

/** Swaps the node sent, as the `antPendingSwaps` setting (as above). */
function createPendingSwapSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = null,
  saveSettingsDurable = null,
} = {}) {
  const save = paymentSaver({ saveSettings, saveSettingsDurable });
  return {
    load() {
      const entries = loadSettings()?.antPendingSwaps;
      return Array.isArray(entries) ? entries : [];
    },
    save(entries) {
      return save({ antPendingSwaps: entries });
    },
  };
}

function createPublishSetupService({
  api = antStorageApi,
  getNodeStatus,
  getRegistryMode,
  // The profile's own Bee wallet (identity-manager.js getPublicBeeWallet):
  // `{ address, locked }`, or the address alone. The only wallet Freedom
  // asks the user to pay (#1571).
  readOwnNodeWallet = async () => null,
  restartNode,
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
} = {}) {
  let node = readNode();
  let runningSince = node.status === 'running' ? now() : null;
  // Bumped each time the node comes up: what was learned about one run of
  // the node (maybe with another key) does not carry over to the next.
  let nodeRun = node.status === 'running' ? 1 : 0;
  // How often the node URL changed (a picker's prices on screen are of one).
  let urlSeq = 0;
  // The node URL syncNode last saw (a probe is of it).
  let lastNodeUrl = typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : null;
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
  // This run of the service: with an operation id it names the attempt that
  // owns a payment record, so a record restored from another run is never
  // taken for an attempt of this one.
  const runId = require('crypto').randomUUID();
  // The windows whose closing revokes the operation they armed (arm).
  const watchedSenders = new WeakSet();
  // The vault's own Bee wallet, as last read (refreshOwnWallet), lowercase,
  // or null while unknown, and why it is unknown ('locked': a locked vault
  // that keeps no public address; 'setting-up': no identity yet;
  // 'unavailable': the read failed).
  let ownWallet = null;
  let ownWalletReason = 'setting-up';
  // Reads of it, in the order they started: one answering after a newer
  // one already did says nothing (a watch's and a price's reads overlap).
  // Each Try Again's chain of attempts (retryChain), by its id, for its
  // recorded outcome too.
  const retryChains = new Map();
  // Attempts known to have paid (a verified receipt, a done result) and
  // those that may have (sent, unknown): kept apart from the recent
  // outcomes, which keep only 16, for as long as any chain can be retried.
  const attemptsPaid = new Set();
  const attemptsUnknown = new Set();
  function pruneAttempts() {
    if (attemptsPaid.size + attemptsUnknown.size <= 4096) return;
    const live = new Set([...(operation?.retryChain ?? []), ...[...retryChains.values()].flat()]);
    for (const set of [attemptsPaid, attemptsUnknown]) for (const id of set) if (!live.has(id)) set.delete(id);
  }
  let walletReadSeq = 0;
  let walletAppliedSeq = 0;

  // A node failure in Freedom's own words, for a notice or a failure: a
  // known one with its specific cause, anything else in general terms. The
  // node's own text is never shown (it could name a payment Freedom hasn't
  // checked, #1571).
  function nodeErrorText(res, label, { notice = false, op = null } = {}) {
    if (!res) return `${label} failed.`;
    // What the operation is known to have spent, where a node's words would
    // otherwise claim it (spend-wording.js).
    const spent = op ? spendEvidence(op) : null;
    const evidence = spent && spent !== 'none' ? ` ${describeSpend(spent)}` : '';
    if (res.notSent) return 'The Swarm node is not running.';
    if (res.timedOut) return 'The Swarm node did not answer in time.';
    if (res.unreachable) return 'Cannot reach the Swarm node.';
    if (antStorageApi.isStorageRouteMissing(res)) {
      return 'This Swarm node cannot buy storage with xDAI. It needs a newer version of Ant.';
    }
    const said = typeof res.data?.message === 'string' ? res.data.message : typeof res.message === 'string' ? res.message : '';
    if (ANT_SHORT_OF_XDAI.test(said)) {
      return notice
        ? REPRICING_NOTICE
        : `${label} didn't go through: your Swarm node reports its wallet held less xDAI than it needed when it wrote. Freedom says what to send only with a price it has checked; try again to get one.${evidence}`;
    }
    const cap = ANT_SWAP_CAP.exec(said);
    if (cap) {
      // The node's report; the approved figure is Freedom's own.
      if (!op) return 'Your Swarm node reports that the price of the xBZZ swap moved since this price was read.';
      // Compared exactly, in wei, with this attempt's own limit; the
      // approval's, if it differs, said apart.
      const needsWei = decimalToWei(cap[1]);
      const limitWei = toBigInt(op.lastSwapCapWei);
      const approvedWei = op.approval?.swapXdaiWei ?? null;
      const over = needsWei !== null && limitWei !== null && needsWei > limitWei;
      const limit = limitWei !== null ? `${formatUnits(limitWei.toString(), 18, 8)} xDAI` : null;
      const approvedNote = approvedWei !== null && limitWei !== null && approvedWei !== limitWei ? ` (your approval allows up to ${formatUnits(approvedWei.toString(), 18, 8)} xDAI)` : '';
      const compared = over ? `, more than this attempt's limit of ${limit}${approvedNote}` : ', above the limit it says this attempt gave it';
      return `Your Swarm node reports that the xBZZ swap now needs ${cap[1]} xDAI${compared}, so it stopped before this attempt's swap; a network fee may still have gone out. Get a new quote and try again.${evidence}`;
    }
    if (ANT_NOT_OWNER.test(said)) return 'This batch belongs to another Swarm node, so only its owner can resize it.';
    if (ANT_CHEQUEBOOK_FAILED_CHECKS.test(said)) {
      return "Your node's chequebook failed its on-chain checks, so settlement is off for it, and Freedom won't deposit into it.";
    }
    if (said === ANT_NO_CHEQUEBOOK) return 'This node has no chequebook yet. Buying storage creates one.';
    // The catch-up refusal speaks of what was sent: beside it, what this
    // purchase is known to have spent before.
    if (Object.hasOwn(PRE_WRITE_WORDS, said)) return `${PRE_WRITE_WORDS[said]}${said === ANT_PRE_WRITE_REFUSALS[2].message ? evidence : ''}`;
    // An answer of success that couldn't be read (a picker's, a list's).
    if (res.status >= 200 && res.status < 300) return `${label}: the Swarm node's answer couldn't be read.`;
    switch (res.status) {
      case 501:
        return 'The Swarm node cannot send transactions: it has no Gnosis Chain connection or no wallet key.';
      case 503:
        return 'The Swarm node is still connecting to Gnosis Chain. This can take a few minutes after it starts.';
      case 504:
        // Only a write has a transaction to speak of; a price read's 504 is
        // a node that didn't answer.
        return op ? 'Gnosis Chain did not confirm the transaction in time. It may still go through.' : 'The Swarm node did not answer in time.';
      case 502:
        return chainFailureText(said, label);
      default:
        return `${label} didn't go through: your Swarm node refused it (HTTP ${res.status}).`;
    }
  }

  // A chain step's failure (a 502): the step, if Ant named one Freedom
  // knows, and the cause in Freedom's words.
  function chainFailureText(said, label) {
    // Freedom's own bridge refusing, at whatever step: its reason, as its
    // spend policy words it.
    const refused = BRIDGE_REFUSAL.exec(said)?.[1]?.trim();
    if (refused !== undefined && BRIDGE_REFUSAL_REASONS.has(refused)) {
      return `${label} didn't go through: Freedom refused the transaction (${refused}).`;
    }
    const parts = said.split(': ');
    const steps = parts.filter((part) => KNOWN_STEPS.has(part));
    if (steps.length === 0) return `${label} failed on Gnosis Chain.`;
    // Said as the node reports it: Freedom verified none of it. Its own
    // bridge's uncertain broadcast is a send that may have happened, never
    // a known one.
    const cause = BRIDGE_UNCERTAIN.test(said)
      ? "your node couldn't confirm whether it sent the transaction, so it may have gone out"
      : /ran out of gas/i.test(said) && MINED_FAILED.test(said)
        ? 'your node reports the transaction ran out of gas'
        : MINED_FAILED.test(said)
          ? 'your node reports the transaction reverted'
          : /insufficient funds for gas/i.test(said)
            ? 'the RPC refused it: insufficient funds for gas'
            : SEND_REFUSED.test(said)
              ? 'the RPC refused the transaction'
              : SENT_NOT_CONFIRMED.some((re) => re.test(said))
                ? "your node reports it sent the transaction, but it wasn't confirmed"
                : /(?:^|: )(?:rpc: )?http: /.test(said)
                  ? 'the connection to Gnosis Chain dropped'
                  : 'the node reported an error';
    return `${label} failed on Gnosis Chain at "${steps.at(-1)}": ${cause}.`;
  }

  async function refreshOwnWallet() {
    const seq = ++walletReadSeq;
    let answer;
    try {
      answer = await readOwnNodeWallet();
    } catch {
      answer = { error: true };
    }
    if (seq < walletAppliedSeq) return ownWallet;
    walletAppliedSeq = seq;
    const address = typeof answer === 'string' ? answer : answer?.address;
    const before = ownWallet;
    const beforeReason = ownWalletReason;
    ownWallet = isAddress(address) ? address.toLowerCase() : null;
    ownWalletReason = ownWallet ? null : answer?.error ? 'unavailable' : answer?.locked ? 'locked' : 'setting-up';
    // No longer the key it was: a figure or an ask for the old one goes at
    // once, and every screen hears so now.
    if (before !== null && ownWallet !== before) walletNoLongerVerified();
    else if (ownWallet !== before || ownWalletReason !== beforeReason) emit();
    // Known now (an unlock, a read that failed before): a purchase held for
    // it is priced and asked for at once, not at its next tick.
    const held = operation && operation.withheld && QUOTING_PHASES.has(operation.phase) ? operation : null;
    if (ownWallet && before === null && held && quoteTimer) {
      clearQuoteTimer();
      void requote(held);
    }
    return ownWallet;
  }

  // The profile's key changed or went (another read, a lock that keeps no
  // address): a short figure or an open ask naming the old key is withdrawn
  // and held, and the change published.
  function walletNoLongerVerified() {
    const current = operation;
    const quote = current?.quote;
    const short = quote && quote.sufficientFunds === false && (toBigInt(quote.xdaiToSendWei) ?? 0n) > 0n;
    if (current && short && TRACKING_PHASES.has(current.phase) && !walletIsOwn(quote.walletAddress)) {
      if (current.phase === APPROVING_PHASE) withdrawAsk(current);
      if (current.phase === APPROVING_PHASE || current.phase === 'awaiting-funds') current.phase = 'quoting';
      current.withheld = ownWallet === null ? ownWalletReason : 'setting-up';
      current.notice = WITHHELD_NOTICES[current.withheld];
      if (!quoteTimer) scheduleQuote(current);
    }
    emit();
  }

  // Why a short figure is not asked for now, or null (see WITHHELD_NOTICES).
  function withheldReason(op) {
    if (op.withheld) return QUOTING_PHASES.has(op.phase) ? op.withheld : null;
    const quote = op.quote;
    if (op.phase !== 'awaiting-funds' || !quote || quote.sufficientFunds !== false || !ownNodeUp()) return null;
    if (walletIsOwn(quote.walletAddress)) return null;
    return ownWallet === null ? ownWalletReason : 'setting-up';
  }

  // A node may run on a temporary identity before (or while) the vault's is
  // put in, which putting it in deletes: only the vault's own Bee wallet is
  // one to pay, and a quote naming another is withheld (#1571).
  function walletIsOwn(address) {
    return ownWallet !== null && isAddress(address) && address.toLowerCase() === ownWallet;
  }

  /**
   * A shortfall to pay now: on Freedom's node, running, to the vault's own
   * key, at the price approved.
   */
  function payableNow(op) {
    const quote = op?.quote;
    if (op?.phase !== 'awaiting-funds' || !quote || quote.sufficientFunds !== false) return false;
    if ((toBigInt(quote.xdaiToSendWei) ?? 0n) <= 0n) return false;
    return ownNodeUp() && walletIsOwn(quote.walletAddress) && covers(op.approval, spendRecord(op));
  }
  // Top-ups and swaps that may still land (payment-book.js), kept with the
  // profile.
  const deposits = createPaymentBook({ kind: 'deposit', store: pendingStore, runId, now, log });
  const swaps = createPaymentBook({ kind: 'swap', store: pendingSwapStore, runId, now, log });
  // The freshness rule: per wallet and chequebook, the latest top-up that
  // landed and the read sequence a balance read must pass to count for
  // advice (one started after its receipt was seen). Kept apart from the
  // records, whose pruning never decides whether an old read is usable.
  // A landing restored from an earlier run: every read of this run is after it.
  const landings = new Map();
  const landingKey = (wallet, chequebook) => `${(wallet ?? '').toLowerCase()}|${(chequebook ?? '').toLowerCase()}`;
  // Each top-up's transfers of this run and what is known of each ('out',
  // 'landed' or 'reverted'), by admission: the operation's own evidence, kept apart from the
  // records, whose pruning never turns a revert into success.
  const opTransfers = new Map();
  const noteTransfer = (opId, key, state) => {
    if (opId === null || opId === undefined || key === null || key === undefined) return;
    if (!opTransfers.has(opId)) opTransfers.set(opId, new Map());
    opTransfers.get(opId).set(key, state);
  };
  // Handed back (never sent): kept as that, so the operation still knows it
  // when its answer comes later (compose: a release before, during or after
  // a lost answer says the same).
  const dropTransfer = (opId, key) => {
    if (opTransfers.get(opId)?.has(key)) opTransfers.get(opId).set(key, 'released');
  };
  // Each operation's swaps of this run and what is known of each ('out',
  // 'landed', 'reverted' or 'released'), by admission: facts the words
  // about it are composed from each time they're read.
  const opSwaps = new Map();
  const noteSwap = (opId, key, state) => {
    if (opId === null || opId === undefined || key === null || key === undefined) return;
    if (!opSwaps.has(opId)) opSwaps.set(opId, new Map());
    // A settled swap stays settled: a late admission or give-back of the
    // same key doesn't undo its receipt.
    const was = opSwaps.get(opId).get(key);
    if (was === 'landed' || was === 'reverted') return;
    opSwaps.get(opId).set(key, state);
  };
  const swapsOf = (op) => [...(opSwaps.get(op?.id)?.values() ?? [])];
  for (const record of deposits.landed()) {
    landings.set(landingKey(record.wallet, record.chequebook), { amountPlur: record.amountPlur, at: record.settledAt, seq: 0 });
  }
  // The bridge tells of each swap and transfer it lets out, before Ant
  // answers, and of each it gives back, for as long as the process runs
  // (dispose stays subscribed, so a give-back during shutdown is heard).
  if (typeof spendPolicy.subscribeSwaps === 'function') spendPolicy.subscribeSwaps((event) => handleSwapEvent(event));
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

  // Only through the node Freedom runs (MANAGED_OUTSIDE_MESSAGE).
  function canBuy() {
    return node.registryMode === 'bundled' && account?.storage !== 'missing';
  }

  function publicOperation(op) {
    const payable = payableNow(op);
    const withheld = payable ? null : withheldReason(op);
    // Stopped by open payments: what still stops it, live. Once none does
    // (each settled, or past its day), it is no longer blocked, and says so.
    const stopping = op.blockedBy ? blockedList(op) : null;
    const cleared = stopping !== null && stopping.length === 0;
    // Its failure's words, composed from its facts now.
    const failed = composeFailure(op);
    const spend = spendEvidence(op);
    // A failed Try Again main would refuse: an attempt of its chain verified.
    const retryLanded = op.phase === 'failed' ? landedAttemptOf(op.retryChain) : null;
    return {
      id: op.id,
      kind: op.kind,
      request: { ...op.request },
      phase: op.phase,
      // What an uncertain failure asks the user to check: 'wallet' (the node
      // wallet's balances, for a swap that may be pending), else null.
      check: failed.check,
      // Where and how much to send only while main asks for it; a price
      // otherwise (pricingOnly).
      quote: payable ? op.quote : pricingOnly(op.quote),
      // A hold's own notice ends with the hold (a cancel, a stop); a node's
      // answer is composed again with the evidence now.
      notice: withheld && !op.notice ? WITHHELD_NOTICES[withheld] : !withheld && op.withheld && op.notice === WITHHELD_NOTICES[op.withheld] ? null : op.noticeFact && op.notice === op.noticeFact.text ? nodeErrorText(op.noticeFact.res, op.noticeFact.label, { notice: true, op }) : op.notice,
      // What is known of what it paid (spendEvidence): 'none' (never sent
      // to the node), 'swapped' (a swap of it verified on chain) or 'maybe'
      // (sent, with nothing verified: it may have paid fees or swapped).
      spend: spendEvidence(op),
      // A failed Try Again main would refuse (an earlier attempt of it
      // verified): no Try Again is offered on it.
      retryRefused: retryLanded !== null,
      // Why, from the facts now: which attempt verified (or how many
      // payments are), and any other that may still have paid.
      retryNote: retryLanded !== null ? retryLandedWords(op.retryChain, retryLanded, op.id) : null,
      // What it is known to have spent, in words, where the result itself
      // doesn't say it (a failure, a retry that stopped).
      spendNote: (op.phase === 'failed' || op.result?.supersededBy != null) && spend !== 'none' ? describeSpend(spend) : null,
      // Why a short figure is not asked for: a key in WITHHELD_NOTICES.
      withheld,
      error: cleared ? BLOCK_CLEARED_MESSAGE : failed.error,
      uncertain: failed.uncertain,
      result: composeResult(op),
      // Whether this is a figure to pay now (payableNow): every screen and
      // the Agent offer a payment only on it.
      payable,
      // Stopped by an open payment the user didn't say they checked
      // (OPEN_PAYMENTS_MESSAGE, SWAP_PENDING_MESSAGE): the screen offers to
      // check, then to go on anyway.
      blocked: op.blocked === true && !cleared,
      // The open payments that stop it now, for the Setup screen to list.
      open: stopping,
    };
  }

  // ---------------------------------------------------------------------------
  // Payments that may still land (payment-book.js, #1571): top-ups of the
  // chequebook deposit and swaps of xDAI for xBZZ, kept with the profile.
  // Only proof settles one: a verified receipt for its hash, or the chain
  // bridge handing it back unsent. A balance never does. An open one is
  // listed on the screens and holds back another of its kind for a day,
  // unless the user says they checked (`acknowledged`).
  // ---------------------------------------------------------------------------

  // The wallet and chequebook the screens speak for; null while not read,
  // so that every record counts.
  function paymentsWhere() {
    return { wallet: account?.walletAddress ?? null, chequebook: account?.chequebook?.address ?? null };
  }

  // The bridge let a swap or a top-up's transfer out, said how its send
  // went, or handed it back unsent. Also while shutting down: still kept, so
  // the next start lists it. An admission whose record couldn't be saved
  // answers false: the policy then refuses its broadcast.
  function handleSwapEvent(event) {
    const wallet = typeof event?.wallet === 'string' ? event.wallet.toLowerCase() : null;
    if (!isAddress(wallet) || typeof event.hash !== 'string') return undefined;
    const transfer = event.kind === 'transfer';
    const book = transfer ? deposits : swaps;
    // Shut down: no new payment is this service's (its budgets are closed),
    // but what the bridge says of one it recorded still reaches its record,
    // a give-back during the node's wind-down included.
    if (disposed) {
      if (event.type === 'released') book.giveBack(event.opId, event.admission ?? null, event.hash);
      else if (event.type === 'sent' || event.type === 'uncertain') book.markSent(event.opId, event.admission ?? null, event.hash, { uncertain: event.type === 'uncertain' });
      return undefined;
    }
    const current = operation && operation.id === event.opId ? operation : null;
    if (event.type === 'admitted') {
      // A transfer counts only for the top-up whose budget let it out.
      if (transfer && current?.kind !== 'deposit') return undefined;
      // A Try Again whose earlier attempt has since been verified: its
      // transfer is refused before it leaves (a write already sent to the
      // node, approved before that receipt). A swap it made stays its own.
      if (transfer && current && landedAttemptOf(current.retryChain) !== null) return 'stopped';
      const { kept } = book.admit({
        opId: event.opId,
        admission: event.admission ?? null,
        wallet,
        chequebook: transfer ? (event.chequebook ?? current.chequebook ?? null) : null,
        hash: event.hash,
        // What the bridge saw it carry: the transfer's xBZZ, the swap's xDAI.
        amountPlur: transfer ? amountString(event.bzzPlur) : null,
        amountWei: transfer ? null : amountString(event.xdaiWei),
      });
      if (!kept) {
        log.warn(`[PublishSetup] couldn't record a ${transfer ? 'transfer' : 'swap'} before it was sent: refused`);
        // The list written back without it may not have been kept either
        // (a rename that couldn't flush, then a failed rewrite): its retry
        // starts now, whatever else is quiet.
        armPaymentTimer();
        return false;
      }
      if (transfer) noteTransfer(event.opId, event.admission ?? event.hash, 'out');
      else noteSwap(event.opId, event.admission ?? event.hash, 'out');
    } else if (event.type === 'sent' || event.type === 'uncertain') {
      book.markSent(event.opId, event.admission ?? null, event.hash, { uncertain: event.type === 'uncertain' });
    } else if (event.type === 'released') {
      // Handed back after its budget retired: the bridge can't return that
      // budget's room, so the definite release is kept on the operation's
      // counters (spentOf) instead, by its own amount.
      keepReleaseAfterRetirement(book, event, transfer);
      if (!transfer) noteSwap(event.opId, event.admission ?? event.hash, 'released');
      if (book.giveBack(event.opId, event.admission ?? null, event.hash) && transfer) {
        dropTransfer(event.opId, event.admission ?? event.hash);
        // The last of its transfers may decide its result now.
        operationReleased(event.opId);
      }
    } else {
      return undefined;
    }
    emit();
    return true;
  }

  // A give-back of operation `event.opId`'s payment once its budget retired
  // (a node stop during the write): what its counters kept goes down by
  // that payment's own amount, as a live budget's would. An amount it can't
  // tell leaves them as they are (still may have paid).
  function keepReleaseAfterRetirement(book, event, transfer) {
    const op = operation && operation.id === event.opId ? operation : null;
    if (!op?.spentSnapshot || spendPolicy.spent?.(op.id)) return;
    const hash = typeof event.hash === 'string' ? event.hash.toLowerCase() : null;
    const record = book
      .ofOperation(event.opId)
      .find((entry) => book.isOpen(entry) && (event.admission != null ? entry.admission === event.admission : hash !== null && entry.hash === hash));
    const amount = toBigInt(transfer ? record?.amountPlur : record?.amountWei);
    if (amount === null) return;
    const field = transfer ? 'depositPlur' : 'swapXdaiWei';
    const left = (op.spentSnapshot[field] ?? 0n) - amount;
    op.spentSnapshot = { ...op.spentSnapshot, [field]: left > 0n ? left : 0n };
  }

  // A bigint or decimal string as a decimal string, or null.
  function amountString(value) {
    const big = toBigInt(value);
    return big === null || big < 0n ? null : big.toString();
  }

  // Ant says this operation's swap ended: its verified receipt is looked up
  // now, which alone settles it.
  function verifySwapHold(current) {
    if (swaps.ofOperation(current?.id).length === 0) return;
    void confirmPendingSwaps({ again: true });
  }

  // A transaction's own receipt, read raw: it settles a payment only if it is
  // that transaction's (its hash), complete (mined in a block, with a status
  // of 0x1 or 0x0), from the node wallet to the contract it was sent to, and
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

  // Looks up the receipts of open payments with a hash, each when its
  // backoff says (payment-book.js), at most MAX_LOOKUPS_PER_PASS a pass,
  // one per transaction. One asked while a pass runs (`again`) runs once
  // more after it.
  let receiptPass = null;
  let passAgain = false;
  function confirmPendingSwaps({ again = false } = {}) {
    if (typeof getSwapReceipt !== 'function') return null;
    if (receiptPass) {
      if (again) passAgain = true;
      return receiptPass;
    }
    const due = [
      ...deposits.due(MAX_LOOKUPS_PER_PASS).map((record) => ({ book: deposits, record })),
      ...swaps.due(MAX_LOOKUPS_PER_PASS).map((record) => ({ book: swaps, record })),
    ]
      .sort((a, b) => (a.record.nextLookupAt ?? 0) - (b.record.nextLookupAt ?? 0))
      .slice(0, MAX_LOOKUPS_PER_PASS);
    if (due.length === 0) return null;
    receiptPass = (async () => {
      for (const { book, record } of due) {
        let answer;
        try {
          answer = await getSwapReceipt(record.hash);
        } catch {
          answer = null;
        }
        if (disposed) return;
        const to = book === swaps ? SWAP_HELPER : BZZ_TOKEN;
        if (!receiptEnds(answer, { hash: record.hash, from: record.wallet, to })) {
          book.asked(record.hash);
          continue;
        }
        receiptSettles(book, record.hash, answer.receipt.status === '0x1');
      }
    })().finally(() => {
      receiptPass = null;
      if (passAgain) {
        passAgain = false;
        void confirmPendingSwaps();
      }
      armPaymentTimer();
    });
    return receiptPass;
  }

  // A verified receipt for `hash`: its records settle, its top-ups' results
  // follow it, and after a landing the screens wait for a balance read
  // started since; a price read before it is not offered.
  function receiptSettles(book, hash, landed) {
    const settledNow = book.settle(hash, landed ? 'landed' : 'reverted');
    if (settledNow.length === 0) return;
    if (book === deposits) {
      // The records settlement returns are the operations' evidence, kept
      // before anything can prune them.
      for (const record of settledNow) noteTransfer(record.opId, record.admission ?? record.hash, landed ? 'landed' : 'reverted');
      for (const record of settledNow) {
        if (record.opId !== null) {
          if (landed) operationLanded(record.opId);
          else operationReverted(record.opId);
        }
      }
      if (landed) {
        // The freshness rule: only a read started after this counts.
        const seq = accountSeq;
        for (const record of settledNow) {
          landings.set(landingKey(record.wallet, record.chequebook), { amountPlur: record.amountPlur, at: record.settledAt, seq });
        }
        accountFloor = accountSeq;
        void refresh({ withAccount: true, freshAccount: true });
      }
    }
    if (book === swaps) for (const record of settledNow) noteSwap(record.opId, record.admission ?? record.hash, landed ? 'landed' : 'reverted');
    // A price read before this landing may count what it paid as missing:
    // never shown or asked about; the next read prices afresh.
    if (landed) quoteOvertaken();
    emit();
  }

  // The operation pricing now read its price before one of its top-ups
  // landed (a verified receipt): that price is superseded.
  function quoteOvertaken() {
    const current = operation;
    if (!current || !TRACKING_PHASES.has(current.phase)) return;
    // A Try Again whose first attempt just proved to have gone through
    // stops here, before anything of it is sent.
    if (endRetryOfLanded(current)) return;
    current.fundingEpoch += 1;
    // An ask open in the panel that asks for xDAI names the old figure:
    // withdrawn, and asked again on the price the landing's read gives. One
    // asking for nothing to send stands (its approval prices again anyway).
    const asksToSend = current.quote?.sufficientFunds === false && (toBigInt(current.quote?.xdaiToSendWei) ?? 0n) > 0n;
    if (current.phase === APPROVING_PHASE && asksToSend) {
      withdrawAsk(current);
      current.phase = 'quoting';
    }
    if (current.phase === 'awaiting-funds') current.phase = 'quoting';
    if (QUOTING_PHASES.has(current.phase)) {
      clearQuoteTimer();
      void requote(current);
    }
  }

  // The landing a balance read of `wallet` and `chequebook` must come
  // after, or null.
  function landingFor(wallet, chequebook) {
    if (wallet && chequebook) return landings.get(landingKey(wallet, chequebook)) ?? null;
    // Not read yet: the latest of those that match what is known.
    let latest = null;
    for (const [key, landing] of landings) {
      const [keyWallet, keyBook] = key.split('|');
      if ((wallet && keyWallet !== wallet.toLowerCase()) || (chequebook && keyBook !== chequebook.toLowerCase())) continue;
      if (!latest || landing.at > latest.at) latest = landing;
    }
    return latest;
  }

  // The open payments, the notes and the latest landing, for the screens:
  // `open` lists what holds back another payment (each with its amount,
  // time and hash); `notes` what stopped holding after a day and isn't
  // dismissed; `landed` the latest top-up into this chequebook that landed,
  // and whether the balance read shown was started since its receipt
  // (`fresh`).
  function publicPayments() {
    const where = paymentsWhere();
    const swapWhere = { wallet: where.wallet };
    const list = (pairs) => pairs.flatMap(([book, records]) => records.map((record) => book.publicRecord(record))).sort((a, b) => a.at - b.at);
    const landing = landingFor(where.wallet, where.chequebook);
    return {
      open: list([
        [deposits, deposits.blocking(where)],
        [swaps, swaps.blocking(swapWhere)],
      ]),
      notes: list([
        [deposits, deposits.notes(where)],
        [swaps, swaps.notes(swapWhere)],
      ]),
      landed: landing ? { amountPlur: landing.amountPlur, at: landing.at, fresh: (account?.seq ?? 0) > landing.seq } : null,
    };
  }

  // Whether account snapshot `acc` was read before a top-up into its
  // chequebook was confirmed landed: it can't show it (freshness only).
  function readBeforeConfirmation(acc) {
    const landing = landingFor(acc?.walletAddress ?? null, acc?.chequebook?.address ?? null);
    return Boolean(landing) && (acc?.seq ?? 0) <= landing.seq;
  }

  // Worth reading the balance in any cadence: a payment is open, or a
  // landing isn't shown by a read since.
  function balanceNeeded() {
    const payments = publicPayments();
    return payments.open.length > 0 || (payments.landed !== null && !payments.landed.fresh);
  }

  // The open payments of the kinds asked that stop `op`: blocking ones the
  // user didn't say they checked (`op.acknowledged`, the ids shown to them),
  // its own excluded.
  function unacknowledged(op, { deposit = false, swap = false, wallet = null, chequebook = null } = {}) {
    const acknowledged = op.acknowledged ?? new Set();
    const others = (book, records) =>
      records.filter((record) => record.owner !== book.ownerOf(op.id) && !acknowledged.has(book.idOf(record)));
    return [
      ...(deposit ? others(deposits, deposits.blocking({ wallet, chequebook })) : []),
      ...(swap ? others(swaps, swaps.blocking({ wallet })) : []),
    ];
  }

  // The payments the user said they checked: the ids the screen showed them
  // (a request's `acknowledged`), those still open. Nothing else counts as
  // checked: a record that opened after they looked needs its own "I checked".
  function acknowledgedFrom(ids) {
    const checked = new Set();
    if (!Array.isArray(ids)) return checked;
    for (const id of ids.slice(0, MAX_ACKNOWLEDGED)) {
      if (typeof id !== 'string' || id.length > 256) continue;
      const record = deposits.byId(id) ?? swaps.byId(id);
      if (record && (deposits.isOpen(record) || swaps.isOpen(record))) checked.add(id);
    }
    return checked;
  }

  // The payments a request goes ahead beside, as its approval lists them:
  // exactly those the user said they checked that are still open, with
  // their amounts in their own units, times and hashes.
  function acknowledgedList(op) {
    const list = [];
    for (const id of op.acknowledged ?? []) {
      const book = deposits.byId(id) ? deposits : swaps;
      const record = book.byId(id);
      if (!record || !book.isOpen(record)) continue;
      list.push(approvalEntry(book === deposits ? 'deposit' : 'swap', record));
    }
    list.sort((a, b) => a.at - b.at);
    return list.length ? list : null;
  }

  // One payment as an approval card shows it: a top-up's xBZZ in PLUR, a
  // swap's xDAI in wei.
  function approvalEntry(kind, record) {
    return { kind, amount: kind === 'deposit' ? record.amountPlur : record.amountWei, at: record.at, hash: record.hash, sent: record.sent === true };
  }

  // When a payment stops holding (at its cutoff, exactly), a receipt is
  // due, a settled record is past keeping, or the store refused a change:
  // the screens are told, the lookup runs and the list is saved, on a quiet
  // node too. An unsaved change is retried at a fixed time from when it
  // was first refused (`saveRetryAt`): emits in between never push it back.
  let paymentTimer = null;
  let lookupTimer = null;
  let saveTimer = null;
  let saveRetryAt = null;
  let pruneTimer = null;
  function armPaymentTimer() {
    clearTimeout(paymentTimer);
    clearTimeout(lookupTimer);
    clearTimeout(pruneTimer);
    paymentTimer = null;
    lookupTimer = null;
    pruneTimer = null;
    if (disposed) return;
    const ends = [deposits.nextTransition(), swaps.nextTransition()].filter((end) => end !== null);
    if (ends.length > 0) {
      paymentTimer = setTimeout(() => {
        paymentTimer = null;
        emit();
      }, Math.max(0, Math.min(...ends) - now()));
      paymentTimer.unref?.();
    }
    const lookups = [deposits.nextLookup(), swaps.nextLookup()].filter((at) => at !== null);
    if (lookups.length > 0 && typeof getSwapReceipt === 'function') {
      lookupTimer = setTimeout(() => {
        lookupTimer = null;
        void confirmPendingSwaps();
      }, Math.max(0, Math.min(...lookups) - now()));
      lookupTimer.unref?.();
    }
    if (deposits.unsaved() || swaps.unsaved()) {
      if (saveRetryAt === null) saveRetryAt = now() + SAVE_RETRY_MS;
      if (!saveTimer) {
        saveTimer = setTimeout(() => {
          saveTimer = null;
          // The same path dispose and the final flush take.
          const kept = saveUnsaved();
          saveRetryAt = kept ? null : now() + SAVE_RETRY_MS;
          armPaymentTimer();
        }, Math.max(0, saveRetryAt - now()));
        saveTimer.unref?.();
      }
    } else {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveRetryAt = null;
    }
    const prunes = [deposits.nextPrune(), swaps.nextPrune()].filter((at) => at !== null);
    if (prunes.length > 0) {
      pruneTimer = setTimeout(() => {
        pruneTimer = null;
        deposits.pruneNow();
        swaps.pruneNow();
        emit();
        armPaymentTimer();
      }, Math.max(0, Math.min(...prunes) - now()));
      pruneTimer.unref?.();
    }
  }

  // A top-up whose transfer's verified receipt says it landed: done, on
  // screen or in its recorded outcome, also one that said it was waiting.
  function operationLanded(opId) {
    // Paid, on its verified receipt: kept for every Try Again chain.
    attemptsPaid.add(opId);
    pruneAttempts();
    const landedNow = (ended) =>
      ended.phase === 'failed'
        ? { phase: 'done', result: { deposit: true, confirmedLater: true }, error: null, notice: null, uncertain: false, check: null }
        : ended.phase === 'done' && ended.result?.pending
          ? { result: { ...ended.result, pending: false } }
          : null;
    const op = operation && operation.id === opId && operation.kind === 'deposit' ? operation : null;
    if (op) {
      op.landed = true;
      const changes = landedNow(op);
      if (changes) {
        applyChanges(op, changes);
        recordOutcome(op);
      }
      return;
    }
    const ended = endedView(opId);
    const changes = ended?.kind === 'deposit' ? landedNow(ended) : null;
    if (changes) correctOutcome(opId, changes);
    supersedeRetriesOf(opId);
  }

  // A top-up every transfer of which was verified reverted: it added nothing.
  // An uncertain failure, or a result still waiting for its proof, on screen
  // or recorded (after its dismissal too), is told so plainly. One still
  // writing ends that way when its answer comes (the success branch).
  function operationReverted(opId) {
    if (!attemptReverted({ id: opId })) return;
    const changes = { phase: 'failed', result: null, error: TRANSFER_REVERTED_PLAIN_MESSAGE, notice: null, uncertain: false, check: null };
    const waiting = (ended) => (ended.phase === 'failed' && ended.uncertain) || (ended.phase === 'done' && ended.result?.pending === true);
    const op = operation && operation.id === opId && operation.kind === 'deposit' ? operation : null;
    if (op) {
      if (waiting(publicOperation(op))) {
        applyChanges(op, changes);
        recordOutcome(op);
      }
      return;
    }
    const ended = endedView(opId);
    if (ended?.kind === 'deposit' && waiting(ended)) correctOutcome(opId, changes);
  }

  // A transfer of top-up `opId` handed back unsent: if every other one was
  // verified reverted, it added nothing; if none is left at all, nothing of
  // it went out. A result waiting for proof, on screen or recorded (after
  // its dismissal too), says so. One still writing is decided when its
  // answer comes.
  function operationReleased(opId) {
    if (attemptReverted({ id: opId })) {
      operationReverted(opId);
      return;
    }
    if (transfersOf({ id: opId }).some((state) => state !== 'released')) return;
    // None of its transfers went out. A result waiting for one had nothing
    // to wait for; a failure unsure of one is sure of it now, and unsure
    // only of a swap of it still open, if any. That proves no target was
    // met, so the failure stays one.
    const swapOpen = swaps.ofOperation(opId).some((record) => swaps.isOpen(record));
    const changesFor = (view, raw) => {
      if (view.phase === 'done' && view.result?.pending === true) return { result: { deposit: true, nothingSent: true } };
      // Its words are composed from these very facts: told again, as they are.
      if (raw.failure?.fact === 'deposit') return view.phase === 'failed' ? {} : null;
      if (view.phase !== 'failed' || view.uncertain !== true || view.blocked === true) return null;
      return swapOpen
        ? { error: swapUnclearMessage(actionLabel('deposit')), check: 'wallet', uncertain: true }
        : { error: TRANSFER_UNSENT_MESSAGE, check: null, uncertain: false };
    };
    const op = operation && operation.id === opId && operation.kind === 'deposit' ? operation : null;
    if (op) {
      const changes = changesFor(publicOperation(op), op);
      if (changes) {
        applyChanges(op, changes);
        recordOutcome(op);
      }
      return;
    }
    const raw = outcomes.get(opId);
    const changes = raw?.kind === 'deposit' ? changesFor(endedView(opId), raw) : null;
    if (changes) correctOutcome(opId, changes);
  }

  // A recorded outcome corrected (its facts), and every end listener told.
  function correctOutcome(opId, changes) {
    const raw = outcomes.get(opId);
    if (!raw) return;
    applyChanges(raw, changes);
    tellEnded(endedView(opId));
  }

  // What top-up `current`'s transfers came to (opTransfers): its own
  // evidence, siblings included, whatever the records' pruning did.
  const transfersOf = (current) => [...(opTransfers.get(current?.id)?.values() ?? [])];

  // Whether a transfer of top-up `current` is known to have landed.
  function attemptLanded(current) {
    return Boolean(current?.landed) || transfersOf(current).includes('landed');
  }

  // Whether every transfer of top-up `current` the bridge let out (at least
  // one) was verified reverted.
  function attemptReverted(current) {
    const states = transfersOf(current).filter((state) => state !== 'released');
    return states.length > 0 && states.every((state) => state === 'reverted');
  }

  // Whether every transfer of top-up `current` the bridge admitted (at
  // least one) was handed back unsent.
  function attemptReleased(current) {
    const states = transfersOf(current);
    return states.length > 0 && states.every((state) => state === 'released');
  }

  // Whether a transfer of top-up `current` may have gone out: the bridge let
  // it out and it wasn't handed back or verified reverted. Kept apart from
  // the budget, which a node stop closes (and its counters with it) before
  // Ant's answer is handled.
  function transferLetOut(current) {
    return transfersOf(current).some((state) => state === 'out' || state === 'landed');
  }

  // The open payments of `wallet` (by default the node wallet last read;
  // every wallet's while none was), as a credit card lists them
  // (wallet-approvals.js), or null for none. It asks without an
  // acknowledgement: the newest MAX_ACKNOWLEDGED, and how many older ones
  // don't fit (`openOmitted`), which the card says.
  function openPaymentsForCredit(wallet = null) {
    wallet = wallet ?? paymentsWhere().wallet;
    const all = [
      ...deposits.blocking({ wallet }).map((record) => approvalEntry('deposit', record)),
      ...swaps.blocking({ wallet }).map((record) => approvalEntry('swap', record)),
    ].sort((a, b) => a.at - b.at);
    const list = all.slice(-MAX_ACKNOWLEDGED);
    return { open: list.length ? list : null, openOmitted: all.length - list.length };
  }

  /** Dismiss a payment note (an open payment past its day). */
  function dismissPaymentNote(id) {
    const dismissed = typeof id === 'string' && (deposits.dismiss(id) || swaps.dismiss(id));
    if (dismissed) emit();
    return { ok: dismissed, state: getState() };
  }

  // A read that isn't one of runAccount's (a top-up's price) still takes its
  // place in the order: a read started before it can't answer over it, and
  // its own answer shows if nothing newer has. The caller gets it either way:
  // a price overtaken by a payment's landing is dropped by its epoch
  // (quoteOvertaken).
  async function orderedDepositRead(args) {
    const seq = ++accountSeq;
    const at = now();
    const res = await api.getSettlementDeposit(args);
    if (res?.ok && res.data && !accountSuperseded(seq)) {
      accountApplied = seq;
      accountFailedAt = null;
      account = { ...accountFromDeposit(res.data, at), seq };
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
      // `read`: which node (its run and URL) the screens' prices are of: one
      // drawn for another is read again (publish-setup.js plans).
      node: { ...node, read: `${nodeRun}:${urlSeq}` },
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
      // Top-ups and swaps that may still land, the notes past their day, and
      // the latest landing (publicPayments).
      payments: publicPayments(),
      canBuy: canBuy(),
      // The vault's own Bee wallet, as last read: the only one Freedom asks
      // the user to pay, on Setup and the Nodes card (#1571).
      ownWallet,
      // Why it isn't known, when it isn't: 'setting-up', 'locked' or
      // 'unavailable'.
      ownWalletReason: ownWallet ? null : ownWalletReason,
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
    armPaymentTimer();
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
    // The node this probe is of: one that changed meanwhile (syncNode)
    // keeps nothing of it.
    const probedOn = nodeNow();
    const health = await api.getHealth({ timeoutMs: PROBE_TIMEOUT_MS });
    if (!sameNode(probedOn)) return;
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
    if (!sameNode(probedOn)) return;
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
    // Whose wallet a top-up may go to (walletIsOwn, the Nodes card's too).
    if (withAccount) await refreshOwnWallet();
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
    // The same transition as a notice, published before any read.
    syncNode();
    if (node.status !== 'running') {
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
        // An open payment, or a landing no balance read since shows, is read
        // in any cadence.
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

  // Freedom's own node runs now: registered bundled, and up (running, or a
  // missed health check of the same process). Stopped, stopping, starting
  // or none decided, it isn't.
  function ownNodeUp() {
    return node.registryMode === 'bundled' && (node.status === 'running' || node.status === 'error');
  }

  /**
   * Read the node again and act on what changed: a status notice, the
   * registry's (a stop clears it after its status notice, #1571), or a
   * state read. Answers `{ previous, changed }`.
   */
  function syncNode() {
    const previous = node.status;
    const previousMode = node.registryMode;
    node = readNode();
    // Spending is approved for the node process that approved it: when that
    // process goes (stopped, exited, replaced), its spending ends whatever the
    // phase (writing, confirming, settling). A missed health check on the
    // same process changes nothing: its purchase and counters carry on.
    const spawn = currentSpawn();
    const respawned = spawn !== lastSpawn;
    if (respawned) {
      lastSpawn = spawn;
      retireSettlements();
      if (operation && ['executing', 'confirming'].includes(operation.phase)) {
        operation.settled = true;
        retireBudget(operation);
      }
    }
    if (node.status === 'running' && previous !== 'running') {
      runningSince = now();
      nodeRun += 1;
      // Another run, a recovery included: a probe of the one before is not
      // this one's.
      probe = null;
    }
    if (node.status !== 'running') {
      runningSince = null;
      probe = null;
    }
    // Another URL answers: nothing probed of the last one stands.
    const urlNow = typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : null;
    const urlChanged = urlNow !== lastNodeUrl;
    if (urlChanged) {
      lastNodeUrl = urlNow;
      urlSeq += 1;
      probe = null;
    }
    // Another node, or none: what was read of the last one is not this one's,
    // and a read still on its way (the account, a top-up's price) is dropped
    // with it, so neither can bring the old wallet back.
    // Another URL is another node: its account read is not this one's.
    const changed = node.registryMode !== previousMode || respawned || urlChanged || (node.status === 'running') !== (previous === 'running');
    if (node.status !== 'running' || changed) {
      account = null;
      accountFloor = accountSeq;
    }
    // Freedom's own node no longer runs (#1571): a purchase not yet written
    // asks for nothing more. Its ask is withdrawn; on a node Freedom doesn't
    // run it ends, and while Freedom's is stopped or a start still decides
    // which node runs, it waits without a price, so nothing says to pay
    // anyone. Any price or approval read still on its way is stale
    // (`readGen`). A payment the user already sent is the wallet's to follow
    // (its History).
    if (operation && !ownNodeUp() && TRACKING_PHASES.has(operation.phase)) {
      const current = operation;
      withdrawAsk(current);
      current.readGen += 1;
      if (OUTSIDE_MODES.has(node.registryMode)) {
        failOperation(current, MANAGED_OUTSIDE_MESSAGE);
      } else {
        current.quote = null;
        current.withheld = null;
        current.phase = 'quoting';
        current.notice = NODE_UNDECIDED_NOTICE;
        // A read it had on its way now answers for nothing: another is
        // always due, also when it was already waiting.
        if (!quoteTimer) scheduleQuote(current);
      }
    }
    return { previous, changed };
  }

  function handleNodeStatus() {
    const { previous, changed } = syncNode();
    emit();
    if (node.status === 'running' && (previous !== 'running' || changed) && watchers.size > 0) {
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
    // This attempt's own swap limit, for what a cap refusal says.
    op.lastSwapCapWei = maxXdaiWei ?? null;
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
  // An ended operation is kept as its facts (the operation as it ended),
  // and what it says is composed from them, with the evidence of now, each
  // time it is read (endedView).
  function recordOutcome(op, phase = op.phase) {
    const raw = { ...op, phase };
    outcomes.set(op.id, raw);
    while (outcomes.size > 16) outcomes.delete(outcomes.keys().next().value);
    const ended = endedView(op.id);
    if (ended.uncertain === true) attemptsUnknown.add(op.id);
    pruneEvidence();
    pruneAttempts();
    tellEnded(ended);
  }

  // A recorded outcome as every reader gets it: composed now. The ended
  // phase decides what it says: a cancelled or replaced figure is no
  // payment, and a hold ends with it.
  function endedView(opId) {
    const raw = outcomes.get(opId);
    return raw ? { ...publicOperation(raw), phase: raw.phase } : null;
  }

  function tellEnded(ended) {
    for (const listener of endListeners) {
      try {
        listener({ ...ended });
      } catch (err) {
        log.warn(`[PublishSetup] an operation's end listener failed: ${err?.message || err}`);
      }
    }
  }

  // An operation's evidence lives as long as something can still read it:
  // the operation on screen, a kept outcome, or a Try Again chain.
  function pruneEvidence() {
    const live = new Set([operation?.id, ...outcomes.keys(), ...(operation?.retryChain ?? []), ...[...retryChains.values()].flat()]);
    for (const map of [opTransfers, opSwaps]) {
      for (const opId of map.keys()) if (!live.has(opId)) map.delete(opId);
    }
  }

  /** Call `listener(outcome)` as each operation ends (done, failed, cancelled). */
  function onOperationEnd(listener) {
    endListeners.add(listener);
    return () => endListeners.delete(listener);
  }

  /** How operation `opId` ended (done, failed or cancelled), or null. */
  function outcomeOf(opId) {
    return endedView(opId);
  }

  function finishOperation(current, result) {
    // The operation's budget ends here. A buy's chequebook deposit is settled
    // by Ant apart from its answer (antd schedules settlement), so only what
    // is left of the approved deposit and fees stays approved, for this node
    // run and its chequebook, until it settles, expires, the node stops or
    // restarts, or Freedom shuts down (openSettlement); dismissing the result
    // or arming another purchase doesn't retire it.
    if (current.kind === 'buy') toSettlement(current);
    else retireBudget(current);
    clearQuoteTimer();
    stopConfirmPoll();
    current.phase = 'done';
    current.withheld = null;
    current.result = result;
    // Done by its own payment (not superseded, nothing sent, already full,
    // or still waiting for its proof): paid, for every Try Again chain.
    if (!result?.supersededBy && !result?.nothingSent && !result?.alreadyFull && !result?.pending) {
      attemptsPaid.add(current.id);
      pruneAttempts();
    }
    current.notice = null;
    current.error = null;
    recordOutcome(current);
    // A top-up's transfer is settled only by its verified receipt: looked up now.
    if (current.kind === 'deposit') void confirmPendingSwaps({ again: true });
    emit();
    void refresh({ withAccount: true });
  }

  // The node a read is of: its run, registry and URL as the read starts.
  function nodeNow() {
    return {
      nodeRun,
      registryMode: node.registryMode,
      url: typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : null,
    };
  }
  function sameNode(read) {
    if (!read) return false;
    const there = nodeNow();
    return read.nodeRun === there.nodeRun && read.registryMode === there.registryMode && read.url === there.url;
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
    retireBudget(op);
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

  // `blocked`: what it pays (`{ wallet, chequebook, swap }`), when open
  // payments it wasn't checked beside stopped it; every applicable one is
  // listed with its result (blockedList).
  function failOperation(current, message, { uncertain = false, blocked = null } = {}) {
    // Its transfer's verified receipt already said it landed: done, not
    // failed, so no Try Again pays it again.
    if (current.kind === 'deposit' && attemptLanded(current)) {
      finishOperation(current, { deposit: true, confirmedLater: true });
      return;
    }
    // A Try Again failing with nothing of it sent, after an attempt it
    // repeats proved to have gone through: that is the result, not a failure
    // to try again (endRetryOfLanded).
    if (!uncertain && spendEvidence(current) === 'none' && endRetryOfLanded(current)) return;
    // The bridge's own records say what went out; nothing else is added,
    // so a give-back stays final.
    retireBudget(current);
    clearQuoteTimer();
    stopConfirmPoll();
    current.phase = 'failed';
    current.withheld = null;
    // Facts, not a sentence: the reason it stopped, and whether that
    // reason leaves the outcome unknown; the words are composed on read.
    current.failure = typeof message === 'string' ? { fact: 'text', text: message, uncertain } : { ...message, uncertain: message.uncertain ?? uncertain };
    const composed = composeFailure(current);
    current.error = composed.error;
    current.notice = null;
    current.noticeFact = null;
    current.uncertain = composed.uncertain;
    current.check = composed.check;
    current.blocked = Boolean(blocked);
    // What it pays, for the list of what stops it: computed live, so a
    // payment that settles or turns into a note leaves it.
    current.blockedBy = blocked || null;
    recordOutcome(current);
    // A transfer the bridge let out is looked up now.
    if (current.kind === 'deposit' && uncertain) void confirmPendingSwaps({ again: true });
    emit();
    void refresh({ withAccount: true, freshAccount: current.kind === 'deposit' });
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
    // Only a price the node there is now gave, from the start of its read.
    if (!sameNode(op.pricedBy)) return null;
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
    // refill of the same amount can't be told apart; only the transfer's
    // verified receipt settles the outcome (#1571).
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
  function spendRequest(op, record, quote = op.quote) {
    const { kind, params } = op;
    let toSend = null;
    if (quote && !quote.sufficientFunds && toBigInt(quote.xdaiToSendWei) > 0n) {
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
      // Open payments it goes ahead beside (the user said they checked).
      open: openAsk(op),
    };
  }

  // For the panel: exactly the open payments the user said they checked
  // (the ids shown to them), each with its amount, time and hash, or null.
  function openAsk(op) {
    return acknowledgedList(op);
  }

  // Cancelled or replaced before anything of it was sent: recorded so.
  function cancelledUnsent(op) {
    recordOutcome(op, 'cancelled');
  }

  // What is known of what `op` paid, from durable evidence only: a swap of
  // it verified on chain, or a write of it sent to the node. The bridge's
  // budget counters (reservations, gas) prove nothing either way, and go
  // with its budget.
  // From the operation's facts: a swap of it verified on chain; a write of
  // it that reached the node (or is on its way: its payments can be out
  // already); or none.
  function spendEvidence(op) {
    if (op?.verifiedSwap === true || swapsOf(op).includes('landed')) return 'swapped';
    return op?.dispatched === true || op?.writing === true ? 'maybe' : 'none';
  }

  // The parts of a node's answer its words are composed from.
  function answerFacts(res) {
    if (!res || typeof res !== 'object') return res ?? null;
    return {
      ok: res.ok === true,
      status: res.status,
      message: typeof res.message === 'string' ? res.message : null,
      data: res.data && typeof res.data === 'object' ? { message: typeof res.data.message === 'string' ? res.data.message : undefined, code: res.data.code } : null,
      notSent: res.notSent === true,
      timedOut: res.timedOut === true,
      unreachable: res.unreachable === true,
    };
  }

  // A failure's words, whether it leaves the outcome unknown, and what to
  // check, composed from its facts and the operation's evidence now.
  function composeFailure(op) {
    const f = op?.failure;
    if (!f) return { error: op?.error ?? null, uncertain: op?.uncertain === true, check: op?.check ?? null };
    const spend = spendEvidence(op);
    const plain = (error, uncertain = f.uncertain === true, check = op.check ?? null) => ({ error, uncertain, check });
    switch (f.fact) {
      case 'earlier':
        return plain(`${f.text} ${describeSpend(spend)}`);
      case 'owner-gone':
        return plain(spend === 'none' ? OWNER_GONE_MESSAGE : `${OWNER_GONE_AFTER_WRITE_MESSAGE} ${describeSpend(spend)}`, false);
      case 'dropped-before':
        return plain(`${f.label} failed: the connection to Gnosis Chain dropped, and Freedom stopped trying again. ${describeSpend(spend)}`, false);
      case 'helper': {
        const verified = spend === 'swapped' ? ` ${describeSpend('swapped')}` : '';
        return plain(`${f.label} failed while your Swarm node was setting up its one-time swap helper, before this attempt's swap, as it reports; that setup's network fee may have gone out.${verified} Try again in a few minutes.`, false);
      }
      case 'node':
        return plain(nodeErrorText(f.res, f.label, { op }));
      case 'swap':
        return composeSwapFailure(op, f.label);
      case 'deposit':
        return composeDepositFailure(op, f.text);
      default:
        return plain(f.text ?? op.error ?? null);
    }
  }

  // A swap step's failure, by what is known of the operation's swaps now: a
  // hold only while one of them is still open.
  function composeSwapFailure(op, label) {
    const states = swapsOf(op);
    if (states.includes('out')) return { error: swapUnclearMessage(label), uncertain: true, check: 'wallet' };
    if (states.includes('landed')) return { error: swapLandedAfterFailureMessage(label), uncertain: false, check: 'wallet' };
    if (states.includes('reverted')) return { error: swapRevertedMessage(label), uncertain: false, check: null };
    if (states.includes('released')) return { error: swapReleasedMessage(label), uncertain: false, check: null };
    return { error: swapUnrecordedMessage(label), uncertain: true, check: 'wallet' };
  }

  // A top-up's unknown answer, by what is known of its transfers now: every
  // one handed back is a top-up never sent, every one let out verified
  // reverted added nothing, and a swap still open is what to check.
  function composeDepositFailure(op, text) {
    const swapOut = swapsOf(op).includes('out');
    if (attemptReleased(op)) {
      return swapOut
        ? { error: swapUnclearMessage(actionLabel('deposit')), uncertain: true, check: 'wallet' }
        : { error: TRANSFER_UNSENT_MESSAGE, uncertain: false, check: null };
    }
    if (attemptReverted(op) && !transferLetOut(op)) return { error: TRANSFER_REVERTED_PLAIN_MESSAGE, uncertain: false, check: null };
    return { error: text, uncertain: true, check: op.check ?? (swapOut && !transferLetOut(op) ? 'wallet' : null) };
  }

  // Changes to an operation or its recorded outcome, a sentence turned into
  // a fact (composeFailure).
  function applyChanges(target, changes) {
    Object.assign(target, changes);
    if (Object.hasOwn(changes, 'error')) {
      target.failure = changes.error == null ? null : { fact: 'text', text: changes.error, uncertain: changes.uncertain === true };
    }
  }

  // What the bridge counted for `op`: its live budget, or what was kept of
  // it when the budget retired (retireBudget), or null when nothing is known.
  function spentOf(op) {
    return spendPolicy.spent?.(op.id) ?? op.spentSnapshot ?? null;
  }

  // The budget ends; what it counted stays on the operation, so a late
  // answer still reads it.
  function retireBudget(op) {
    const spent = spendPolicy.spent?.(op.id);
    if (spent) op.spentSnapshot = { ...spent };
    spendPolicy.close(op.id);
  }

  // The earlier attempt of a Try Again's chain (retryChain: every attempt
  // of the result it repeats, kept until the write) that has since been
  // verified done, or null.
  function landedAttemptOf(chain) {
    return (chain ?? []).find((id) => attemptsPaid.has(id)) ?? null;
  }

  // Another attempt than those verified that may still have paid, from
  // the facts now: a transfer or swap of it still out (or its record open),
  // or an outcome of it still unknown. Possible fees alone are not this.
  function othersMayHavePaid(ids) {
    return (ids ?? []).some((id) => {
      if (transfersOf({ id }).includes('landed')) return false;
      if (transfersOf({ id }).includes('out') || swapsOf({ id }).includes('out')) return true;
      if (deposits.ofOperation(id).some((record) => deposits.isOpen(record)) || swaps.ofOperation(id).some((record) => swaps.isOpen(record))) return true;
      // A recorded failure still unknown, its words composed from its facts
      // now (composeFailure alone: no result composition, so no loop).
      const raw = outcomes.get(id);
      return raw ? raw.phase === 'failed' && composeFailure(raw).uncertain === true : attemptsUnknown.has(id);
    });
  }

  // How many distinct transfers of these attempts are verified landed.
  function verifiedPaymentsOf(ids) {
    return (ids ?? []).reduce((count, id) => count + transfersOf({ id }).filter((state) => state === 'landed').length, 0);
  }

  // A result with what is composed of its facts now: a stopped retry's
  // which attempt, whether another may still have paid, and the count of
  // verified payments of its chain; a retry's own payment, that count too.
  function composeResult(op) {
    const result = op.result;
    if (!result || typeof result !== 'object') return result ?? null;
    const chain = op.retryChain ?? [];
    if (result.supersededBy != null) {
      const ids = [...chain, op.id];
      return {
        ...result,
        first: result.supersededBy === chain[0],
        othersMayHavePaid: othersMayHavePaid(ids.filter((id) => id !== result.supersededBy)),
        verifiedPayments: verifiedPaymentsOf(ids),
      };
    }
    if (op.kind === 'deposit' && chain.length > 0) return { ...result, verifiedPayments: verifiedPaymentsOf([...chain, op.id]) };
    return result;
  }

  // What is known of a Try Again's chain, in words: which attempt verified
  // (or how many payments are), that Freedom stopped this retry, and any
  // other attempt that may still have paid.
  function retryLandedWords(chain, landed, self = null) {
    const ids = [...(chain ?? []), ...(self !== null ? [self] : [])];
    const verified = verifiedPaymentsOf(ids);
    const which = verified >= 2
      ? `${verified} payments of this purchase are verified on Gnosis Chain`
      : `${landed === chain?.[0] ? 'The first attempt' : 'An earlier attempt'} of this purchase is verified on Gnosis Chain`;
    const others = othersMayHavePaid(ids.filter((id) => id !== landed)) ? ' Another attempt of it may still have paid: Check Deposit lists any payments that may still land.' : '';
    return `${which}, so Freedom stopped this retry.${others}`;
  }

  // A Try Again whose earlier attempt has since been verified done ends as
  // that result: done, superseded by it, nothing of its own sent, and no
  // Try Again offered on it (the done view has Check Storage and Close).
  function endRetryOfLanded(current) {
    const landed = landedAttemptOf(current.retryChain);
    if (landed === null) return false;
    withdrawAsk(current);
    // Facts only: which attempt it is; the rest is composed on read.
    finishOperation(current, { ...(current.kind === 'deposit' ? { deposit: true } : {}), supersededBy: landed });
    return true;
  }

  // An attempt verified done (a receipt): a failed Try Again of it, with
  // nothing of its own sent, on screen or recorded, becomes that result.
  function supersedeRetriesOf(opId) {
    const current = operation;
    if (current && current.phase === 'failed' && !current.uncertain && spendEvidence(current) === 'none' && current.retryChain?.includes(opId)) {
      finishOperation(current, { ...(current.kind === 'deposit' ? { deposit: true } : {}), supersededBy: opId });
    }
    for (const [id, chain] of retryChains) {
      const ended = endedView(id);
      if (!ended || id === current?.id || !chain.includes(opId)) continue;
      if (ended.phase === 'failed' && ended.uncertain !== true && ended.spend === 'none') {
        correctOutcome(id, { phase: 'done', result: { ...(ended.kind === 'deposit' ? { deposit: true } : {}), supersededBy: opId }, error: null, notice: null, uncertain: false, check: null });
      }
    }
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

  async function askApproval(current, record, next, owner = null) {
    // Which node this is before anything is asked: one that holds the cap.
    const epoch = current.fundingEpoch;
    const gen = current.readGen;
    const version = await nodeVersion();
    if (disposed || operation !== current || current.revoked) return;
    // A top-up landed while the version was read: this ask's price is
    // superseded; the read the landing started asks instead.
    if (current.fundingEpoch !== epoch || !QUOTING_PHASES.has(current.phase)) return;
    // The node switched to one Freedom doesn't run since this was armed:
    // nothing is asked. Stopped or undecided, it waits (syncNode), and a
    // version read from before then (even a failed one) says nothing.
    if (!ownNodeUp()) {
      if (OUTSIDE_MODES.has(node.registryMode)) failOperation(current, MANAGED_OUTSIDE_MESSAGE);
      return;
    }
    if (current.readGen !== gen) return;
    // Another read took over meanwhile: its own price is asked about.
    if (owner && (current.priceRead !== owner.read || current.quote !== owner.quote)) return;
    // Another run or URL answers since the price was read: the panel is
    // asked about the node there is, after its own price; a version read of
    // the node before says nothing of it.
    if (!sameNode(current.pricedBy)) {
      scheduleQuote(current);
      return;
    }
    if (!supportsCappedSpends(version)) {
      failOperation(current, LEGACY_NODE_MESSAGE);
      return;
    }
    if (current.revoked) return;
    // A short price is asked about only for the vault's own key, as checked
    // again at the handoff.
    const askedQuote = owner?.quote ?? current.quote;
    if (askedQuote && askedQuote.sufficientFunds === false && (toBigInt(askedQuote.xdaiToSendWei) ?? 0n) > 0n && !walletIsOwn(askedQuote.walletAddress)) {
      scheduleQuote(current);
      return;
    }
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
        // The view and the record from the same price.
        ...spendRequest(current, record, askedQuote),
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
  async function approvedNow(current, next, owner = null) {
    const record = spendRecord(current);
    if (covers(current.approval, record)) return true;
    // A price not approved is nothing to pay: the figure on screen goes, and
    // says so at once, while the panel is asked about it (the node's version
    // read first, which can take a while).
    if (current.phase === 'awaiting-funds') {
      current.phase = 'quoting';
      emit();
    }
    if (!record) {
      current.notice = UNREADABLE_PRICE_MESSAGE;
      emit();
      scheduleQuote(current);
      return false;
    }
    await askApproval(current, record, next, owner);
    return false;
  }

  async function execute(current) {
    // Exactly once per quote that said the funds are there: a second quote
    // landing while this one runs finds `executed` set and leaves.
    if (current.executed) return;
    // Ended meanwhile (replaced, cancelled, or failed while it waited).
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

    // Right before the write: the node that will pay is the one approved,
    // and its wallet the approved payer, on a node that holds the cap.
    const payer = await api.getAddresses({ timeoutMs: PROBE_TIMEOUT_MS });
    const version = await nodeVersion({ fresh: true });
    if (disposed || operation !== current) return;
    if (current.revoked) {
      failOperation(current, ownerGoneMessage(current));
      return;
    }
    // A node that stopped being Freedom's while it read: nothing is sent.
    if (node.registryMode !== 'bundled') {
      failOperation(current, withEarlierAttempt(current, MANAGED_OUTSIDE_MESSAGE));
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
    // an open payment the user didn't say they checked stops it, and so does
    // the first attempt of a Try Again proving to have gone through.
    if (heldAtDispatch(current)) return;
    if (endRetryOfLanded(current)) return;
    // Only through the node Freedom runs, as approved and as it is now: a
    // node switched to one Freedom doesn't run gets nothing.
    if (current.approval?.registryMode !== 'bundled' || node.registryMode !== 'bundled') {
      failOperation(current, withEarlierAttempt(current, MANAGED_OUTSIDE_MESSAGE));
      return;
    }
    // Nor once Freedom's node has started stopping: no new write then.
    if (!ownNodeUp()) {
      failOperation(current, withEarlierAttempt(current, NODE_STOPPED_MESSAGE));
      return;
    }
    spendPolicy.open(current.id, budgetOf(current, current.approval));
    // A write reopened after a late 409 or 503 settles afresh.
    current.settled = false;
    log.info(`[PublishSetup] ${actionLabel(current.kind)} (${JSON.stringify(current.request)})`);
    current.writing = true;
    const res = await writeOperation(current, {
      signal: current.ownerStop.signal,
      ...(checkedUrl !== undefined ? { expectUrl: checkedUrl } : {}),
    });
    current.writing = false;
    if (operation !== current) return;
    // Stopped before it reached the node: its window closed (a remote write
    // the transport didn't dial says `refused`), or another node answers.
    if (res?.notSent || (res?.refused === true && current.revoked)) {
      // Stopped before it reached the node: its window closed, or another
      // node answers now than the one checked. Nothing of it was sent.
      spendPolicy.pause(current.id);
      failOperation(current, current.revoked ? ownerGoneMessage(current) : withEarlierAttempt(current, PAYER_CHANGED_MESSAGE));
      return;
    }
    // A connection the transport never made reached nothing.
    if (res?.refused !== true) current.dispatched = true;

    if (res.ok) {
      const batchId = normalizeBatchId(res.data?.batchID);
      log.info(
        `[PublishSetup] ${actionLabel(current.kind)} answered${batchId ? `: batch ${batchId}` : ' without a batch'}`
      );
      // Done, in Ant's word, which is no proof: any swap it made, and its
      // transfer, stay open until their verified receipts settle them.
      verifySwapHold(current);
      if (current.kind === 'buy' && !batchId) {
        // Answered with no batch: nothing links a batch to this payment, so
        // it is unknown, never ready (#1571).
        if ((spentOf(current)?.storagePlur ?? 0n) > 0n) toSettlement(current);
        failOperation(current, BUY_ANSWER_WITHOUT_BATCH_MESSAGE, { uncertain: true });
        return;
      }
      if (current.kind === 'buy' && batchId) {
        // Answered: the full write budget goes, and only what is left of its
        // deposit and fees stays, for this node run, while the batch
        // propagates and Ant settles.
        toSettlement(current);
        confirmBatch(current, batchId);
      } else if (current.kind === 'deposit') {
        // A verified outcome comes before the node's answer: its transfer
        // verified reverted, it added nothing; verified landed, it was added;
        // otherwise it waits for that proof (`pending`).
        if (attemptReverted(current)) {
          failOperation(current, TRANSFER_REVERTED_PLAIN_MESSAGE);
          return;
        }
        // Added only on positive proof; with no transfer at all (the target
        // already met), its own words.
        finishOperation(
          current,
          attemptLanded(current) ? { deposit: true } : transferLetOut(current) ? { deposit: true, pending: true } : { deposit: true, nothingSent: true }
        );
      } else if (batchId !== current.params.batchId) {
        // An answer for another batch, or none it names (missing, malformed,
        // unreadable), says nothing of this one: done only on the selected
        // batch's own answer.
        failOperation(current, batchId ? EXTEND_OTHER_BATCH_MESSAGE : EXTEND_UNNAMED_MESSAGE, { uncertain: true });
      } else {
        finishOperation(current, { batchId: current.params.batchId });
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
    // A step after the swap, or the swap's own step with a reverted receipt,
    // in Ant's word only: its verified receipt is looked up now, which alone
    // settles it.
    {
      const failedMessage = res.message || '';
      const { step } = failedStep(failedMessage, current.kind);
      const afterSwap =
        res.status === 502 &&
        (AFTER_SWAP_STEPS.includes(step) || /node loop (?:is no longer accepting commands|dropped the batch registration request)/.test(failedMessage));
      const swapReverted = res.status === 502 && SWAP_STEPS.includes(step) && MINED_FAILED.test(failedMessage);
      if (afterSwap || swapReverted) verifySwapHold(current);
    }
    // A top-up whose transfer the bridge let out (still counted, or still
    // tracked after a node stop closed its budget), and Ant's answer is a
    // failure: the transfer may have landed whatever Ant says, so the
    // outcome is unknown until its verified receipt settles it. A balance
    // never does (#1571): the open payment is listed, and Check Deposit
    // comes first.
    if (current.kind === 'deposit' && ((spentOf(current)?.depositPlur ?? 0n) > 0n || transferLetOut(current))) {
      if (minedFailureAt(res.message || '', 'deposit transfer')) {
        // Ant's word only, from its own unverified receipt.
        log.warn(`[PublishSetup] ${label}: the node reports its transfer reverted, unverified: ${res.message}`);
        failOperation(current, { fact: 'deposit', text: TRANSFER_REPORTED_REVERTED_MESSAGE }, { uncertain: true });
        return;
      }
      log.warn(`[PublishSetup] ${label}: a transfer went out, unconfirmed: ${res.message}`);
      // A chosen amount names it; a top-up to the target has none to name.
      failOperation(current, { fact: 'deposit', text: current.params.amountPlur ? DEPOSIT_UNCONFIRMED_MESSAGE : DEPOSIT_AMBIGUOUS_MESSAGE }, { uncertain: true });
      return;
    }
    // Paid already, whatever the status says: the bridge let this purchase's
    // batch payment out (its storage debit stands), or Ant failed to register
    // a batch it paid for (its node loop stopped or dropped the request).
    // Never a new price or another POST: the payment warning.
    const storagePaid = (spentOf(current)?.storagePlur ?? 0n) > 0n;
    // Ant failed to save a batch it paid for: its node loop stopped or
    // dropped the request, or writing the batch failed (a full disk, say).
    // The payment stands either way.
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
          // The size is seen, not who paid for it, nor any days: unknown.
          failOperation(current, RESIZE_SIZE_SEEN_MESSAGE, { uncertain: true });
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
    // that doesn't carry that text places nothing: the write may have gone
    // through, so it is ambiguous below, never sent again under the same
    // approval.
    const antRefusedBeforeWrite = isAntPreWriteRefusal(res, current.kind);
    if (antRefusedBeforeWrite || isShortOfXdai(res)) {
      // Priced and written again on its own only with nothing of this write
      // let out and unsettled: one answer can come after a swap (the
      // chequebook's catch-up refusal), and the same approval must not pay
      // another (#1571).
      if (endOnOutstandingPayment(current, label)) return;
      spendPolicy.pause(current.id);
      current.executed = false;
      // The next price says what is missing; the funded quote that led
      // here offers nothing to pay.
      current.phase = 'quoting';
      // Ant's own words say how much to send to its account, which only a
      // verified price may say (#1571): a neutral word until then.
      current.notice = nodeErrorText(res, label, { notice: true, op: current });
      // Its words come from the node's answer and the operation's evidence:
      // composed again on read while this notice stands.
      current.noticeFact = { res: answerFacts(res), label, text: current.notice };
      emit();
      scheduleQuote(current);
      return;
    }

    let chainFailure = classifyChainFailure(res, current.kind);
    // Placed by its step, whatever the cause: a failure at a step before
    // anything that moves value is a plain one, said neutrally. At or after
    // a payment, an error, an incomplete answer or a read that couldn't be
    // decoded proves nothing failed (the payment may have mined): only a
    // mined failure or a send the RPC refused is definite. That holds for a
    // top-up whose transfer the bridge let out too.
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
    // Freedom's own bridge refusing it is definite too: refused before any
    // broadcast, as its spend policy words it.
    const bridgeRefused = BRIDGE_REFUSAL_REASONS.has(BRIDGE_REFUSAL.exec(message)?.[1]?.trim());
    const definite = minedFailed || bridgeRefused || (sendingStep && SEND_REFUSED.test(ownCause || message));
    const spentHere = spentOf(current) ?? null;
    // The bridge let the swap out: its receipt not read is no failure. (A
    // top-up's transfer let out was handled above.)
    const swapSent = (spentHere?.swapXdaiWei ?? 0n) > 0n;
    if (chainFailure === 'failed' && res.status === 502 && !early && !definite) {
      if (SWAP_STEPS.includes(failedAt) && swapSent) chainFailure = 'swap-unclear';
    }
    // A 409, or a server error (500, 503 and the like), that isn't Ant's
    // refusal (above), after the write went out: unknown, like a lost
    // answer. (501 is Ant's "can't fund storage": definite.)
    if (chainFailure === 'failed' && (res.status === 409 || (res.status >= 500 && res.status !== 501 && res.status !== 502))) {
      chainFailure = 'unmined';
      current.ambiguousAnswer = true;
    }
    // A swap the bridge let out that Ant says reverted, on its own unverified
    // receipt: unknown until the swap's verified receipt says so.
    if (SWAP_STEPS.includes(failedAt) && minedFailed && swaps.ofOperation(current.id).length > 0) {
      chainFailure = 'swap-unclear';
    }
    // The bridge let this purchase's batch payment out (its storage debit
    // stands, so it wasn't refused or left unsent): unless it was mined and
    // reverted, it may have been paid, whatever Ant's error says.
    if (
      (current.kind === 'buy' || current.kind === 'extend') &&
      chainFailure === 'failed' &&
      (spentOf(current)?.storagePlur ?? 0n) > 0n
    ) {
      // The bridge let this batch payment out: a revert the node reports
      // (its unverified receipt) doesn't cancel that, so it stays unknown.
      chainFailure = 'unmined';
    }
    // Nothing known of what this write let out (no budget, none kept), at a
    // step that sends, without proof it failed: unknown, never a plain
    // failure that offers Try Again first.
    if ((current.kind === 'buy' || current.kind === 'extend') && chainFailure === 'failed' && res.status === 502 && !early && !definite && sendingStep && failedAt && spentOf(current) === null) {
      chainFailure = 'unmined';
    }
    if (chainFailure === 'retry') {
      // Tried again on its own only with nothing of this write let out and
      // unsettled.
      if (endOnOutstandingPayment(current, label)) return;
      log.warn(`[PublishSetup] ${label}: lost Gnosis Chain before paying: ${res.message}`);
      scheduleTransientRetry(current, label);
      return;
    }

    // The swap may still be pending: unknown, not failed, so no second swap
    // before the first is checked (Ant prices from the mined balance, so one
    // still pending would be paid again; its xBZZ would stay in the wallet).
    // No transfer came after it, so no top-up is pending.
    // The swap helper's one-time deployment, not the swap: no exchange was
    // made, only the setup's network fee may have gone out.
    if ((chainFailure === 'swap' || chainFailure === 'swap-unclear') && failedAt === 'prepare swap') {
      log.warn(`[PublishSetup] ${label}: the swap helper's setup failed: ${res.message}`);
      failOperation(current, helperSetupMessage(label));
      return;
    }
    if (chainFailure === 'swap' || chainFailure === 'swap-unclear') {
      // What to check is the node wallet's balances (the Nodes card), not
      // the storage or the deposit. The swap's record, from the bridge's
      // admission, lists it meanwhile.
      current.check = 'wallet';
      log.warn(`[PublishSetup] ${label}: the swap's outcome is unknown: ${res.message}`);
      failOperation(current, { fact: 'swap', label }, { uncertain: true });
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
      // registers no batch for it by itself.
      const bridgeUncertain = BRIDGE_UNCERTAIN.test(res.message || '');
      // No list links a batch to this payment (another one can appear
      // meanwhile, of the same plan): unknown, until the user checks (#1571).
      // A buy whose payment may have gone through keeps only its settlement,
      // for this process, so Ant can still fund the chequebook it paid for.
      if (current.kind === 'buy' && (spentOf(current)?.storagePlur ?? 0n) > 0n) toSettlement(current);
      failOperation(
        current,
        // A top-up has its own advice: check the chequebook's deposit.
        current.kind === 'deposit'
          ? { fact: 'deposit', text: current.ambiguousAnswer ? DEPOSIT_AMBIGUOUS_MESSAGE : droppedAfterPaymentMessage('deposit') }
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
    failOperation(current, { fact: 'node', res: answerFacts(res), label });
  }

  // Checked right before every write, after its last await (the payer's
  // read; an automatic retry's wait): an open payment the user didn't say
  // they checked (one that appeared since it was armed) stops it, a top-up
  // into the same chequebook or a swap for a write that needs one. Its own
  // payments don't. True if it stopped.
  function heldAtDispatch(current) {
    const needsSwap = (toBigInt(current.quote?.swapInputWei) ?? 0n) > 0n || (current.swapNeedPlur ?? 0n) > 0n;
    const pays = { wallet: current.approval?.wallet ?? null, chequebook: current.kind === 'deposit' ? (current.chequebook ?? null) : null, swap: needsSwap };
    return stopOnOpenPayments(current, pays, { earlier: true });
  }

  // A payment this write's bridge let out that nothing has settled yet:
  // no automatic retry or new price may follow it. The attempt ends,
  // uncertain, and says what to check. True if it ended.
  function endOnOutstandingPayment(current, label) {
    const swap = swaps.ofOperation(current.id).some((record) => swaps.isOpen(record));
    const transfer = deposits.ofOperation(current.id).some((record) => deposits.isOpen(record));
    // The bridge let this purchase's batch payment out (its storage debit
    // stands): an answer that says Ant stopped before paying contradicts it,
    // so it may have been paid.
    const storagePaid = current.kind !== 'deposit' && (spentOf(current)?.storagePlur ?? 0n) > 0n;
    if (storagePaid && !transfer) {
      if (current.kind === 'buy') toSettlement(current);
      log.warn(`[PublishSetup] ${label}: its batch payment went out, yet Ant answers it stopped before paying: not tried again`);
      failOperation(current, UNCERTAIN_MESSAGE, { uncertain: true });
      return true;
    }
    if (!swap && !transfer) return false;
    if (swap && !transfer) current.check = 'wallet';
    log.warn(`[PublishSetup] ${label}: a payment of this write may have gone out: not tried again`);
    failOperation(current, transfer ? { fact: 'deposit', text: DEPOSIT_AMBIGUOUS_MESSAGE } : { fact: 'swap', label }, { uncertain: true });
    return true;
  }

  // What a request pays (`pays`: top-ups into `chequebook`, for a top-up;
  // swaps from `wallet`, for a write that needs one) against the open
  // payments the user didn't say they checked. Stopped on any: every
  // applicable one is listed together, so one "I checked" covers them all
  // before the panel asks. True if it stopped.
  function stopOnOpenPayments(current, pays, { earlier = false } = {}) {
    const stopping = unacknowledged(current, { deposit: Boolean(pays.chequebook), swap: pays.swap, wallet: pays.wallet, chequebook: pays.chequebook });
    if (stopping.length === 0) return false;
    const deposit = stopping.some((record) => deposits.byId(deposits.idOf(record)) === record);
    // A swap alone: the node wallet is what to check.
    if (!deposit) current.check = 'wallet';
    const message = deposit ? OPEN_PAYMENTS_MESSAGE : SWAP_PENDING_MESSAGE;
    failOperation(current, earlier ? withEarlierAttempt(current, message) : message, { blocked: pays });
    return true;
  }

  // The open payments a blocked operation's request applies to now, other
  // than its own: what its "I checked, continue anyway" acknowledges.
  function blockedList(op) {
    const pays = op.blockedBy;
    const mine = (book, record) => record.owner === book.ownerOf(op.id);
    const list = [
      ...(pays.chequebook ? deposits.blocking({ wallet: pays.wallet, chequebook: pays.chequebook }).filter((record) => !mine(deposits, record)).map((record) => deposits.publicRecord(record)) : []),
      ...(pays.swap ? swaps.blocking({ wallet: pays.wallet }).filter((record) => !mine(swaps, record)).map((record) => swaps.publicRecord(record)) : []),
    ];
    return list.sort((a, b) => a.at - b.at);
  }

  // What is unsaved, saved: each book that has changes, both tried
  // whatever the first answers. True if nothing is left unsaved.
  function saveUnsaved() {
    const keptDeposits = deposits.retrySave();
    const keptSwaps = swaps.retrySave();
    return keptDeposits && keptSwaps;
  }

  /**
   * After the node and its bridge have wound down at quit: a give-back
   * heard during the wind-down whose save failed gets a last write.
   */
  function flushPayments() {
    return saveUnsaved();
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
  async function knowExtendedBatch(current, gen = current.readGen, owns = () => true) {
    // Read again on another node run: another node's list says nothing of this one.
    if (current.kind !== 'extend' || (current.batchDepth != null && sameNode(current.batchNode))) return true;
    // The run it asks, not the one it answers in.
    const run = nodeRun;
    const askedOf = nodeNow();
    const res = await api.getStamps({ timeoutMs: PROBE_TIMEOUT_MS });
    // Another read took over meanwhile: this list changes nothing, its
    // errors included (that read has its own).
    if (!owns()) return false;
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return false;
    if (current.readGen !== gen || !ownNodeUp()) {
      if (!quoteTimer) scheduleQuote(current);
      return false;
    }
    // Another node run or URL answers now (a health check that failed, then
    // recovered): this list is the old one's, and a read is due.
    if (!sameNode(askedOf)) {
      if (!quoteTimer) scheduleQuote(current);
      return false;
    }
    if (!res.ok || !Array.isArray(res.data?.stamps)) {
      current.notice = nodeErrorText(res, 'Reading your storage', { notice: true });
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
    current.batchRun = run;
    current.batchNode = askedOf;
    return true;
  }

  async function requote(current) {
    quoteTimer = null;
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    if (endRetryOfLanded(current)) return;
    if (current.revoked) {
      failOperation(current, ownerGoneMessage(current));
      return;
    }
    // Priced only by the node Freedom runs; while it is stopped or none is
    // decided yet (syncNode), it waits.
    if (!ownNodeUp()) {
      if (OUTSIDE_MODES.has(node.registryMode)) failOperation(current, MANAGED_OUTSIDE_MESSAGE);
      else scheduleQuote(current);
      return;
    }
    // The node this price is of: the one it was asked of, from the start.
    const pricedBy = nodeNow();
    const gen = current.readGen;
    // This read owns the operation's pricing from here through the panel's
    // ask: a newer read (a landing's, an approval's) takes it over, and this
    // one then writes nothing.
    const read = {};
    current.priceRead = read;
    const owns = () => current.priceRead === read;
    if (!(await knowExtendedBatch(current, gen, owns))) return;
    if (!owns()) return;
    const readEpoch = current.fundingEpoch;
    const res = await fetchQuote(current);
    if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
    // Freedom's node stopped running while it read (syncNode): its answer,
    // an error included, says nothing; the purchase waits for the node,
    // with a read due.
    if (current.readGen !== gen || !ownNodeUp()) {
      if (!quoteTimer) scheduleQuote(current);
      return;
    }
    // Started before a top-up landed: superseded, never shown or asked
    // about. The read the landing started answers instead.
    if (readEpoch !== current.fundingEpoch) return;
    // Another node run, registry or URL answers now: this price is the old
    // one's, so it is never shown, asked about or paid. The next read asks
    // the node there is.
    if (!sameNode(pricedBy)) {
      if (!quoteTimer) scheduleQuote(current);
      return;
    }

    if (!res.ok) {
      if (antStorageApi.isStorageRouteMissing(res) && account) account.storage = 'missing';
      if (isPermanentQuoteFailure(res)) {
        failOperation(current, nodeErrorText(res, actionLabel(current.kind)));
        return;
      }
      current.notice = nodeErrorText(res, 'Getting a price', { notice: true });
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
      // The deposit's destination, bound by the approval and the chain bridge.
      current.chequebook = isAddress(res.data.chequebook) ? res.data.chequebook.toLowerCase() : null;
      // The priced chequebook may not be the one the arm checked (the
      // account read since, or none was read): an open top-up into it the
      // user didn't say they checked stops this one before anything is asked.
      const pricedWallet = isAddress(res.data.walletAddress) ? res.data.walletAddress : null;
      // With any swap it needs from that wallet: all listed together.
      const swapsToo = (toBigInt(res.data?.swapInputWei) ?? 0n) > 0n || (toBigInt(res.data?.bzzToAcquirePlur) ?? 0n) > 0n;
      if (pricedWallet && current.chequebook && stopOnOpenPayments(current, { wallet: pricedWallet, chequebook: current.chequebook, swap: swapsToo })) return;
      if (res.data.managed === false) {
        failOperation(
          current,
          'This node manages its chequebook deposit through its own configuration.'
        );
        return;
      }
      // A full deposit is no reason to skip an amount the user asked for.
      // Full only on the read's own word, consistent: no top-up needed and
      // nothing short.
      if (!current.params.amountPlur && res.data.needsTopUp === false && String(res.data.shortfallPlur ?? '') === '0') {
        finishOperation(current, { deposit: true, alreadyFull: true });
        return;
      }
    }

    // What a swap is to bring: its minimum output (Ant swaps for the xBZZ
    // still missing).
    current.swapNeedPlur = toBigInt(res.data?.bzzToAcquirePlur);
    // A swap from this wallet may still land: a purchase or top-up that needs
    // another waits, before anything is asked (Ant prices from the mined
    // balance, so both swaps would go through), unless the user said they
    // checked. One that needs no swap goes on.
    const needsSwap = (toBigInt(res.data?.swapInputWei) ?? 0n) > 0n || (toBigInt(res.data?.bzzToAcquirePlur) ?? 0n) > 0n;
    const swapWallet = isAddress(res.data?.walletAddress) ? res.data.walletAddress : null;
    if (needsSwap && swapWallet && stopOnOpenPayments(current, { wallet: swapWallet, chequebook: current.kind === 'deposit' ? (current.chequebook ?? null) : null, swap: true })) return;
    const quote = normalizeQuote(
      res.data,
      current.kind,
      current.params.amountPlur ? { depositPlur: current.params.amountPlur } : {}
    );
    if (!quote) {
      // A price that contradicts itself says the one before is stale too:
      // its figure goes until a readable one comes.
      current.quote = null;
      if (current.phase === 'awaiting-funds') current.phase = 'quoting';
      current.notice = UNREADABLE_PRICE_MESSAGE;
      emit();
      scheduleQuote(current);
      return;
    }
    current.quote = quote;
    current.pricedBy = pricedBy;
    current.notice = null;
    // A figure up for an older price that no longer covers this one goes at
    // once, before the wallet read below, so nothing shows it meanwhile.
    if (current.phase === 'awaiting-funds' && !covers(current.approval, spendRecord(current))) {
      current.phase = 'quoting';
      emit();
    }
    // A short price asks the user to send xDAI to the node's wallet: only to
    // the vault's own Bee wallet, checked before the panel is asked about it
    // or anything shows where to pay. A node on another identity (a
    // temporary one, before the vault's is put in) gets no request.
    const short = quote.sufficientFunds === false && (toBigInt(quote.xdaiToSendWei) ?? 0n) > 0n;
    if (short) {
      await refreshOwnWallet();
      if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
      if (current.readGen !== gen || !ownNodeUp()) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      // Another read took over (a landing's, say), or a top-up landed: that
      // read prices. Another node run or URL answers now: a read is due.
      if (!owns() || readEpoch !== current.fundingEpoch || current.quote !== quote) return;
      if (!sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      if (!walletIsOwn(quote.walletAddress)) {
        current.withheld = ownWallet === null ? ownWalletReason : 'setting-up';
        current.phase = 'quoting';
        current.notice = WITHHELD_NOTICES[current.withheld];
        emit();
        scheduleQuote(current);
        return;
      }
    }
    current.withheld = null;
    // Asked on the first price, and again on one above what was approved.
    // Covered: decided here, nothing awaited between this price's checks
    // and what follows (a landing's read can't slip in between).
    if (!covers(current.approval, spendRecord(current))) {
      await approvedNow(current, () => quoteAgain(current), { read, quote });
      return;
    }
    if (quote.sufficientFunds) {
      await execute(current);
      return;
    }
    // Short: what to send, said while this price stands.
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
    // Freedom spends only through the node it runs: on any other, nothing
    // is asked, priced for writing or sent (#1571).
    if (node.registryMode !== 'bundled') {
      return { ok: false, error: MANAGED_OUTSIDE_MESSAGE, managedOutside: true };
    }
    let parsed = parseRequest(request);
    if (parsed.error) return { ok: false, error: parsed.error };
    // Try Again on a failed result: only while that result is still the one
    // on screen and still failed (main may have settled it since, a receipt
    // landing, or another window put up a newer purchase).
    let retryChain = [];
    if (request?.retryOf !== undefined && request?.retryOf !== null) {
      if (!operation || operation.id !== request.retryOf || operation.phase !== 'failed') {
        return { ok: false, error: RETRY_STALE_MESSAGE, stale: true };
      }
      // Every attempt of the result it repeats, kept to the write: one of
      // them proving to have gone through stops it.
      retryChain = [...(operation.retryChain ?? []), operation.id];
      const landed = landedAttemptOf(retryChain);
      if (landed !== null) return { ok: false, error: retryLandedWords(retryChain, landed), stale: true, landed: true };
      // Exactly the failed result's own request, whatever else came with it.
      parsed = parseRequest(operation.request);
      if (parsed.error) return { ok: false, error: parsed.error };
    }
    // The user said they checked the open payments a screen showed them
    // (Check Deposit's or Storage's "I checked, top up anyway", Setup's "I
    // checked, continue anyway"): `acknowledged` names them by id. Exactly
    // those no longer stop it, and its approval lists them. Any other, one
    // that opened after they looked or one on another chequebook, still does.
    if (Array.isArray(request?.acknowledged) && request.acknowledged.length > MAX_ACKNOWLEDGED) {
      return { ok: false, error: TOO_MANY_OPEN_MESSAGE };
    }
    const acknowledged = acknowledgedFrom(request?.acknowledged);
    // An open top-up holds back another into the same chequebook (Ant adds
    // a chosen amount to whatever is there by then), until it settles, for a
    // day, or until the user says they checked it.
    if (parsed.kind === 'deposit') {
      const stopping = unacknowledged({ id: null, acknowledged }, { deposit: true, ...paymentsWhere() });
      if (stopping.length > 0) return { ok: false, error: OPEN_PAYMENTS_MESSAGE, blocked: true, open: stopping.map((record) => deposits.publicRecord(record)) };
    }
    clearQuoteTimer();
    withdrawAsk(operation);
    if (operation) retireBudget(operation);
    // Replaced before it ended (what is known of what it paid, kept).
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
      // Bumped when Freedom's node stops running while it prices or asks:
      // a price or version read started before then answers for nothing.
      readGen: 0,
      // Why a short price isn't asked for (withheldReason), while it isn't.
      withheld: null,
      // An extension's batch depth now, from the node's own list (knowExtendedBatch).
      batchDepth: null,
      phase: 'quoting',
      quote: null,
      notice: null,
      error: null,
      uncertain: false,
      result: null,
      executed: false,
      // Writes tried again after a dropped connection (classifyChainFailure).
      transientRetries: 0,
      // The ids of the open payments the user said they checked.
      acknowledged,
      // What stopped it, when an open payment did: listed on the Setup
      // screen, whose "I checked, continue anyway" names them.
      blockedBy: null,
      // The attempts a Try Again repeats (the failed result and those it
      // repeated), kept until the write: should one prove to have gone
      // through, this one stops (endRetryOfLanded).
      retryChain,
    };
    // The window that chose it closing revokes what it has not sent yet.
    // At every stage: what it has not sent stops (execute and its retry
    // check it right before each write); a write already sent is still
    // seen through. One listener per window, for the operation on screen
    // when it closes, so ended operations aren't kept alive by it.
    if (sender && typeof sender.once === 'function' && !watchedSenders.has(sender)) {
      watchedSenders.add(sender);
      sender.once('destroyed', () => {
        watchedSenders.delete(sender);
        const armed = operation;
        if (!armed || armed.sender !== sender || ['confirming', 'done', 'failed'].includes(armed.phase)) return;
        armed.revoked = true;
        armed.ownerStop.abort();
        if (armed.phase !== 'executing') cancel(armed.id);
      });
    }
    if (retryChain.length > 0) {
      retryChains.set(operation.id, retryChain);
      while (retryChains.size > 32) retryChains.delete(retryChains.keys().next().value);
    }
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
    // Bought, and still reaching the network: nothing to cancel, and its
    // outcome is followed to the end.
    if (operation.phase === 'confirming') {
      return { ok: false, error: CONFIRMING_NOT_CANCELLED_MESSAGE };
    }
    withdrawAsk(operation);
    retireBudget(operation);
    // Cancelled or rejected before anything was sent; a finished one keeps its outcome.
    if (!['done', 'failed'].includes(operation.phase)) cancelledUnsent(operation);
    operation = null;
    clearQuoteTimer();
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

  // `readOf`: the node and account the price was read of (pickerRead); a
  // node or account since then hears nothing of it.
  function attachQuote(option, res, kind, readOf = null) {
    if (antStorageApi.isStorageRouteMissing(res) && account && (!readOf || (account === readOf.account && sameNode(readOf.node)))) {
      account.storage = 'missing';
    }
    const quote = res.ok ? normalizeQuote(res.data, kind) : null;
    return {
      ...option,
      // A picker shows a price, never where or how much to send.
      quote: pricingOnly(quote),
      error: quote ? null : nodeErrorText(res, 'Getting a price'),
    };
  }

  // The node and account a picker's prices are read of (attachQuote).
  function pickerRead() {
    return { node: nodeNow(), account };
  }
  // Read of another node or account than there is now: its prices, and its
  // errors, are no one's to show.
  function pickerReadStale(readOf) {
    return !sameNode(readOf.node) || account !== readOf.account;
  }
  const PICKER_NODE_CHANGED = 'The Swarm node changed while this price was read. Try again.';

  async function getPlans({ again = true } = {}) {
    const readOf = pickerRead();
    const results = await Promise.all(
      PLANS.map((plan) => api.getStorageQuote({ depth: plan.depth, days: plan.days }))
    );
    if (pickerReadStale(readOf)) {
      if (again) return getPlans({ again: false });
      return { plans: PLANS.map((plan) => ({ ...plan, quote: null, error: PICKER_NODE_CHANGED })) };
    }
    const plans = PLANS.map((plan, i) => attachQuote({ ...plan }, results[i], 'buy', readOf));
    emit();
    return { plans };
  }

  async function getExtendOptions(batchId, currentDepth, { again = true } = {}) {
    const id = normalizeBatchId(batchId);
    if (!id) return { error: 'Invalid storage batch.', durations: [], sizes: [] };
    const durations = EXTEND_DAYS.map((days) => ({ days }));
    const sizes = Number.isInteger(currentDepth)
      ? SIZES.filter((size) => size.depth > currentDepth).map((size) => ({ ...size }))
      : [];
    const readOf = pickerRead();
    const results = await Promise.all([
      ...durations.map(({ days }) => api.getStorageQuote({ batchId: id, days })),
      ...sizes.map(({ depth }) => api.getStorageQuote({ batchId: id, days: 0, depth })),
    ]);
    if (pickerReadStale(readOf)) {
      if (again) return getExtendOptions(batchId, currentDepth, { again: false });
      return { error: PICKER_NODE_CHANGED, durations: [], sizes: [] };
    }
    emit();
    return {
      durations: durations.map((d, i) => attachQuote(d, results[i], 'extend', readOf)),
      sizes: sizes.map((s, i) => attachQuote(s, results[durations.length + i], 'extend', readOf)),
    };
  }

  /**
   * The price of one buy or extend request, without arming it: the custom
   * size and duration pickers (#1257) price what the user typed before they
   * choose it. Validated like arm(), so the price is for exactly what arming
   * the same request would buy.
   */
  async function quote(request, { again = true } = {}) {
    const parsed = parseRequest(request);
    if (parsed.error) return { request: null, quote: null, error: parsed.error };
    if (parsed.kind !== 'buy' && parsed.kind !== 'extend') {
      return { request: null, quote: null, error: 'Unknown operation.' };
    }
    const readOf = pickerRead();
    const res = await fetchQuote({ kind: parsed.kind, params: parsed.params });
    if (pickerReadStale(readOf)) {
      if (again) return quote(request, { again: false });
      return { request: parsed.request, quote: null, error: PICKER_NODE_CHANGED };
    }
    const priced = attachQuote({ request: parsed.request }, res, parsed.kind, readOf);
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
    // Still subscribed: a give-back the bridge says during the node's
    // wind-down reaches its record (handleSwapEvent), while no new payment
    // is this service's. Unsaved changes are written now.
    saveUnsaved();
    clearTimeout(saveTimer);
    saveTimer = null;
    clearTimeout(pruneTimer);
    pruneTimer = null;
    retireSettlements();
    withdrawAsk(operation);
    if (operation) retireBudget(operation);
    clearTimeout(watchTimer);
    watchTimer = null;
    clearTimeout(paymentTimer);
    paymentTimer = null;
    clearTimeout(lookupTimer);
    lookupTimer = null;
    clearQuoteTimer();
    stopConfirmPoll();
    watchers.clear();
  }

  // Payments kept from an earlier run: their receipts are looked up, and
  // their day ends, on a quiet node too.
  armPaymentTimer();

  return {
    getState,
    outcomeOf,
    dismissPaymentNote,
    openPaymentsForCredit,
    flushPayments,
    onOperationEnd,
    ensureFresh,
    refresh,
    watch,
    unwatchPrefix,
    handleNodeStatus,
    arm,
    cancel,
    dismiss,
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
    service = createPublishSetupService({
      getNodeStatus: antManager.getStatus,
      readOwnNodeWallet: () => require('../identity-manager').getPublicBeeWallet(),
      getRegistryMode: () => getRegistry().ant?.mode,
      getNodeStartedAt: antManager.getSpawnedAt,
      // A restart, which the Swarm subscriptions on the bundled node wait
      // through (ant-manager's restartingUrl), and one planned
      // restart, so page calls made meanwhile wait too (#988).
      restartNode: () => antManager.restartAnt(),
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
    // A stop clears the registry after its status notice: the same
    // transition, so a purchase stops asking for xDAI then too (#1571).
    require('../service-registry').onServiceChange((name) => {
      if (name === 'ant') service.handleNodeStatus();
    });
  }
  return service;
}

/** On quit, at once: nothing more is quoted, asked or sent. */
function disposePublishSetupService() {
  service?.dispose();
}

/** At quit, once the node and its bridge are down: unsaved payment records written. */
function flushPublishSetupPayments() {
  try {
    return service?.flushPayments() ?? true;
  } catch {
    return false;
  }
}

/** The swarm provider's pre-flight: `{ ok, reason, message }`. */
function getPublishReadiness() {
  return getPublishSetupService().getPublishReadiness();
}

/** For a credit card: `{ open, openOmitted }` (see the service's openPaymentsForCredit). */
function openPaymentsForCredit(wallet = null) {
  try {
    return getPublishSetupService().openPaymentsForCredit(wallet);
  } catch {
    return { open: null, openOmitted: 0 };
  }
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
  ipcMain.handle(IPC.SWARM_SETUP_DISMISS_PAYMENT_NOTE, (_event, id) => svc.dismissPaymentNote(typeof id === 'string' ? id.slice(0, 256) : null));
  ipcMain.handle(IPC.SWARM_SETUP_CANCEL, (event, opId, options) => {
    const id = Number.isInteger(opId) ? opId : null;
    if (options?.dismiss === true) {
      if (id === null) return { ok: true, state: svc.getState() };
      return svc.dismiss(id, `${event.sender.id}:`);
    }
    return svc.cancel(id);
  });
  ipcMain.handle(IPC.SWARM_SETUP_RESTART_NODE, () => svc.restartNode());

  log.info('[PublishSetup] IPC handlers registered');
}

module.exports = {
  createPublishSetupService,
  BRIDGE_REFUSAL_REASONS,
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
  flushPublishSetupPayments,
  openPaymentsForCredit,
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

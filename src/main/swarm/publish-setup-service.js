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
 *     While it waits for funds it re-quotes every few seconds; once a quote
 *     has `sufficientFunds`, the user approves it and the write route fires
 *     exactly once.
 *     It lives here rather than in a window, so closing the screen does not
 *     drop it.
 *   - The approval of what it spends. The sidebar only chooses the
 *     operation: the node is told to pay only once the user approves it in
 *     the approvals panel of the window that chose it (freedom-core design
 *     0011; wallet-approvals.js `confirmStorage`), with main's record of
 *     the purchase from a fresh price the wallet covers. Choosing a plan
 *     approves nothing, and nothing is asked while the wallet is short: the
 *     amount to send is advisory, and the approval comes once the funds are
 *     there (the owner's decision, 2026-12-24). A later price that would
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
const nodeReads = require('./node-read-boundary');
const { NOTHING_SENT, MAY_HAVE_GONE_OUT } = require('./spend-wording');
const { createPaymentBook, createMemoryPendingStore } = require('./payment-book');
const { usableBytesForDepth } = require('./batch-sizes');
// What a node's answer says of its chequebook, by the route it came from:
// one normalizer for both routes (chequebook-state.js).
const { chequebookStateOf } = require('./chequebook-state');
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
  isFullStamp,
  isExpiredStamp,
  isPlaceholderStamp,
  canPublishWith,
} = require('./swarm-service');

// A batch uploads can stamp: the one predicate readiness and the purchase's
// confirmation share with every surface (swarm-service.js canPublishWith).
const hasRoom = canPublishWith;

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
// How many prices in a row may show an extension's batch at another depth
// than the node's list before the purchase stops (Codex round 50).
const DEPTH_RECHECKS = 4;
const WATCH_REFRESH_MS = 15_000;
const STARTUP_REFRESH_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;
// The node's list: Ant enriches every batch from the chain before it
// answers, in sequence, and allows that 8 s (its stamps.rs): a slow but
// complete list must not time out here and stall a purchase (Codex round
// 51). Its own read's 10 s, and a margin.
const LIST_TIMEOUT_MS = 12_000;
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
// How an operation can end.
const ENDED_PHASES = new Set(['done', 'failed', 'cancelled']);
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
// What holds another payment back, with its real limits: until the open one
// is confirmed or handed back, for at most a day, unless the user says they
// checked (payment-book.js).
const SWAP_PENDING_MESSAGE =
  'A swap of xDAI for xBZZ your node started is waiting for confirmation: a purchase or top-up that needs another swap waits until it is confirmed or handed back, for at most a day, unless you say you checked. Each one is listed with the wallet it is from; Check Deposit shows the payments of the account read now, so match the wallet there.';
// Freedom spends only through the Swarm node it runs (#1571): on an
// external node, or one it found running, nothing is bought, extended or
// topped up, and nothing is sent toward it. Its transactions never pass
// Freedom's chain bridge, so nothing would bound or record what it pays.
// A fact, never where else to buy or top up (Codex round 36): the same for
// a buy, an extension and a deposit, the agent's included.
const MANAGED_OUTSIDE_MESSAGE = "Freedom doesn't buy storage or top up a Swarm node it doesn't run.";
// The modes of a node Freedom doesn't run (a purchase not yet written ends),
// as against none decided yet (it waits).
const OUTSIDE_MODES = new Set(['external', 'reused', 'disabled']);
const CONFIRMING_NOT_CANCELLED_MESSAGE =
  'Your node answered that it bought this storage, so there is nothing to cancel. Freedom is still checking it with your node.';
const RETRY_STALE_MESSAGE = 'That result changed before Try Again reached Freedom. Check the screen again.';
const PAID_ON_SCREEN_MESSAGE =
  'The purchase on screen may have sent a payment. Cancel it first; its result then says where to check.';
// Try Again repeats only a purchase that sent nothing (#1571): any other
// failure is checked first, and a new purchase is the user's own choice.
const TRY_AGAIN_REFUSED_MESSAGE = `Freedom doesn't try this purchase again. ${MAY_HAVE_GONE_OUT}`;
const NODE_UNDECIDED_NOTICE = 'Waiting for your Swarm node to run before getting a price…';
// An ask whose figures a newer observation contradicts (Codex round 35):
// withdrawn everywhere, and the price read again for a fresh ask.
const FIGURES_CHANGED_MESSAGE = 'The figures changed — review again.';
// An input of the amount to send that a newer read couldn't confirm: the
// funding instructions withdrawn until a readable observation comes.
const FIGURES_UNCONFIRMED_MESSAGE = "Freedom couldn't read your node's wallet again just now, so it shows no amount to send until it can.";
// A resize's price withheld while it is read again against the chain
// (Codex rounds 59 to 63): nothing failed, the figures just wait.
const PRICE_RECHECKING_MESSAGE = 'Checking the latest storage price before showing an amount to send…';
// The batch's balance on the chain, or the block, a resize's price is
// checked against couldn't be read (Codex round 63).
const CHAIN_BALANCE_UNCONFIRMED_MESSAGE = "Freedom couldn't read this batch's balance on Gnosis just now, so it shows no amount to send until it can.";
// Ant's placeholder for the batch an extension targets (its balance lookup
// failed): nothing asked until a read confirms the batch (Codex round 36).
const BATCH_UNCONFIRMED_MESSAGE = "Your Swarm node couldn't read this batch's balance just now, so Freedom asks nothing until it can.";
// An extension's own price saying the chain has no such batch: a chain
// backend can lag, so nothing is asked until the batch reads (round 41).
// A resize that adds days priced below what any batch with time left would
// cost at the rate confirmed (Codex round 43).
const RESIZE_UNCONFIRMED_MESSAGE = "Your Swarm node's price for growing this batch doesn't fit a batch with time left at the current rate, so Freedom asks nothing until it reads both again.";
// A resize that adds days with no rate confirmed to price its days at: the
// rate is read first, and nothing is asked until it reads (Codex round 44).
const RATE_UNCONFIRMED_MESSAGE = "Your Swarm node couldn't read the current storage rate just now, so Freedom asks nothing for growing this batch until it can.";
// The postage contract's floor couldn't be read for a resize (Codex round
// 52): nothing is asked for growing the batch until it can.
// The same for Keep Bigger's sizes (Codex round 52): what the size picker
// says instead of a price.
const SIZE_BELOW_MINIMUM = 'This batch has too little time left to grow with the same expiry date. Keep it longer first.';
const SIZE_FLOOR_UNKNOWN = "Freedom couldn't read the storage contract's minimum balance just now, so it can't offer a bigger size with the same expiry date. Try again in a moment, or keep it longer first.";
const RESIZE_FLOOR_UNCONFIRMED_MESSAGE = "Freedom couldn't read the storage contract's minimum balance just now, so it asks nothing for growing this batch until it can. Keeping it longer goes ahead meanwhile.";
// An extension whose batch's time left no reading says (Codex round 54):
// its countdown couldn't be read (Ant's -1), so whether a top-up reaches the
// contract in time is unknown.
const BATCH_LIFE_UNCONFIRMED_MESSAGE = "Your Swarm node couldn't read how long this storage has left just now, so Freedom asks nothing for extending it until it can.";
// A plain extension whose list and chain readings of its time left
// disagree about outliving the top-up, or whose chain balance just said it
// doesn't (Codex round 66).
const BATCH_LIFE_RECHECKING_MESSAGE = 'Freedom is checking again how long this storage has left before showing an amount to send.';
// A short price on a node whose release couldn't be read (Codex round 66).
const NODE_VERSION_UNCONFIRMED_MESSAGE = "Freedom couldn't read your Swarm node's version just now, so it shows no amount to send until it can.";
// A resize whose payer's book no read has said (Codex round 57).
const BOOK_UNCONFIRMED_MESSAGE = "Your Swarm node couldn't say just now whether its wallet has a chequebook, so Freedom asks nothing for growing this storage until it can.";
const BATCH_ABSENT_UNCONFIRMED_MESSAGE = "Your Swarm node says the chain doesn't show this batch just now, so Freedom asks nothing until it can confirm it.";
// An extension whose price gives the batch another depth than the node's
// list (a resize mined, its registration missed): nothing asked until they
// agree (Codex round 40).
const BATCH_DEPTH_UNCONFIRMED_MESSAGE = "Your Swarm node's price and its list show this batch at different sizes just now, so Freedom asks nothing until they agree.";
// A buy priced with no chequebook deposit while the deposit read says the
// book is short of its target (Ant prices the plan alone when it couldn't
// read that book): nothing asked until they agree (Codex round 37).
const DEPOSIT_UNCONFIRMED_MESSAGE = "Your Swarm node's price leaves out the chequebook deposit its deposit read reports, so Freedom asks nothing until the two agree.";
// No readable list of the node's batches for a buy's card: no card with a
// number until one reads (Codex round 37).
const ROOM_UNCONFIRMED_MESSAGE = "Freedom couldn't read your node's list of storage just now, so it asks nothing until it can.";
const UNREADABLE_PRICE_MESSAGE = 'The Swarm node returned a price Freedom could not read.';
// After Ant's funds race: the next verified price says what is missing.
const REPRICING_NOTICE = 'The node needs a new price before it can go on. Getting one…';

// Ant's own words can tell the user to send xDAI to its account ("send N
// more xDAI to your account"). Only a price Freedom checked (its payer the
// profile's own key) may say what to send (#1571), so any node text about
// xDAI is said neutrally: on a notice, a failure, its stored outcome and the
// Agent's answer alike. Whether to retry is decided on the exact refusal,
// not on this.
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
const BLOCK_CLEARED_MESSAGE = 'None of the payments that stopped this holds it back any more.';
// A note a shown result points to (payment-book.js `kept`).
const KEPT_NOTE_MESSAGE = 'It stays listed while its purchase is among the recent results Freedom keeps.';
const TOO_MANY_OPEN_MESSAGE =
  'More than 1024 payments from your node are waiting for confirmation. Wait until some are confirmed, or until they turn into notes after a day, before you pay again.';
const OPEN_PAYMENTS_MESSAGE =
  'A top-up your node started is waiting for confirmation: another top-up into the same chequebook waits until it is confirmed or handed back, for at most a day, unless you say you checked. Each one is listed with its chequebook; Check Deposit shows the payments of the account read now, so match the chequebook there.';
// Why a purchase stopped, by key: a failure keeps its key and the facts
// its reason is composed from, never a sentence, and its words are composed
// each time they are read (composeReason). A reason is only what Freedom
// itself did or what the node reported, attributed to it and scoped to its
// step: never what was paid, started or verified. The outcome's sentence
// says what may have been paid, and Check Deposit and Storage show the rest
// (spend-wording.js, #1571).
const REASON_TEXT = Object.freeze({
  'buy-without-batch': 'Your Swarm node answered the purchase without naming a batch. Storage shows the batches it lists.',
  'node-stopped': 'Your Swarm node stopped running, so Freedom stopped the purchase.',
  // A top-up its node answered as done, whose transfer the chain then showed
  // reverted: the node's answer; the result's own transactions say how the
  // transfer ended (`transactions`, Codex round 27).
  'deposit-answered': 'Your Swarm node answered the top-up as done.',
  'resize-failed-after-topup':
    'Your Swarm node reports that its top-up step finished and making the storage bigger failed. Storage shows the batch as the node lists it.',
  'resize-unconfirmed':
    "Your Swarm node reports that its top-up step finished and making the storage bigger wasn't confirmed. Storage may show the old size for a while.",
  'extend-unnamed': 'Your Swarm node answered the extension without naming a batch. Storage shows the batch as the node lists it.',
  'extend-other-batch':
    'Your Swarm node answered the extension for another batch than the one you chose. Storage shows the batch as the node lists it.',
  'registration-failed': "Your Swarm node reports that it couldn't save the new storage.",
  'approval-limited': 'Too many approvals are waiting in the approvals panel. Answer them first.',
  'approval-failed': 'Freedom could not ask you to approve this purchase.',
  'not-approved': 'Freedom has no approval for this purchase.',
  'owner-gone': 'The window where you chose this purchase closed, so Freedom stopped it.',
  'batch-changed':
    "This storage is no longer one of your Swarm node's batches as it was, so Freedom stopped the extension.",
  'list-unreadable': "Freedom couldn't read your Swarm node's storage right before paying, so it stopped.",
  'legacy-node':
    "This Swarm node can't hold a purchase to the price you approve. Freedom buys storage and tops up the deposit only on Ant 0.5.80 or newer.",
  'payer-changed': 'The Swarm node or its wallet changed since you approved this purchase, so Freedom stopped it.',
  'version-unreadable': "Freedom couldn't reach your Swarm node right before sending, so it stopped.",
  'payer-unreadable': "Freedom couldn't confirm which wallet would pay right before sending, so it stopped.",
  'not-own-batch': "This storage isn't one of your Swarm node's batches, so Freedom won't pay for it.",
  'batch-depth-unknown': "Your Swarm node lists this storage without its size, so Freedom can't check the extension.",
  'size-not-larger': 'Choose a larger size than this storage has now.',
  // Present, not usable, not on its way, drained: Ant v0.5.81 can't top it
  // up (Codex round 33).
  'batch-expired': 'Your Swarm node reports this storage expired, so it can no longer be extended.',
  // An extension of a batch that would run out before its top-up reaches
  // the storage contract (Codex round 53). Nothing was paid.
  'too-late-to-extend':
    'This storage expires too soon to extend: it would run out before the top-up reaches the storage contract. Nothing was paid; buy new storage instead.',
  // A resize whose balance after growing would sit below the postage
  // contract's floor: Ant would take the top-up and the resize would then
  // fail (Codex round 52). Nothing was paid.
  // A resize adding days whose price never checked out against the chain
  // (Codex rounds 59, 60): the node's chain reads kept answering from
  // different blocks. Nothing was paid.
  'price-unverifiable':
    "Freedom couldn't confirm the price for growing this batch and adding time: your Swarm node's chain reads kept answering from different blocks. Nothing was paid. Try again in a few minutes, or grow the batch and add the time in two steps.",
  // A batch the node's list kept showing without its balance, and that it
  // couldn't read on its own either (Codex round 64). Nothing was paid.
  'batch-unreadable':
    "Your Swarm node kept listing this batch without its balance and couldn't read it on its own either, so Freedom stopped without paying anything. Try again in a few minutes; restarting your Swarm node can help.",
  // A zero-day resize whose price never matched the batch's balance on the
  // chain (Codex round 63). Nothing was paid.
  'balance-unverifiable':
    "Freedom couldn't match the price for growing this batch with its balance on the chain: your Swarm node's chain reads kept answering from different blocks. Nothing was paid. Try again in a few minutes.",
  'resize-below-minimum':
    'This batch has too little time left to grow with the same expiry date: the storage contract needs more balance per chunk after growing it than it would keep. Keep it longer first, or grow it with more time added. Nothing was paid.',
  // A list and a price that still show the batch at different sizes after
  // its registration was re-read from the chain (Codex round 50).
  'batch-depth-mismatch':
    "Your Swarm node's list and the chain still show this batch at different sizes, so Freedom stopped without paying anything. Restarting your Swarm node usually brings them back in line; then try again.",
  'no-chequebook': 'Your node reports no chequebook yet. Buying storage normally sets one up.',
  'deposit-self-managed': 'This node manages its chequebook deposit through its own configuration.',
  'managed-outside': MANAGED_OUTSIDE_MESSAGE,
});
// Where storage a node lost track of shows again: Ant lists a batch whose
// answer it lost only once it has looked for it after a restart.
const RESTART_HINT = 'A restart makes the node look again for storage it owns.';
const BRIDGE_UNCERTAIN = /Broadcast outcome uncertain; reconcile the signed transaction/;

/** Whether a node's `/health` version holds a write to the swap cap Freedom passes (Ant v0.5.80+, freedom-hq/ant#332). */
function supportsCappedSpends(version) {
  const match = typeof version === 'string' ? /^antd\/v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 0 || minor > 5 || (minor === 5 && patch >= 80);
}

// What a closed window means for an ask: nobody can approve it. Why it
// was asked again (a higher price, another payer) is no fact here.
function noWindowMessage() {
  return 'The window you chose this purchase in has closed, so nobody can approve it.';
}

// A write whose connection to Gnosis Chain dropped before anything that
// moves value was sent is tried again on its own (#992), up to this often,
// this long apart.
const TRANSIENT_RETRY_MS = 15_000;
// How long a finished buy's approved deposit stays open to Ant's settlement,
// which it schedules apart from the buy's answer.
const SETTLEMENT_GRACE_MS = 120_000;
// How long a settlement whose book can't be confirmed yet waits for a read
// that confirms it, before it is reported unconfirmed (Codex round 38).
const SETTLEMENT_HOLD_MS = 30_000;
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
// How long a read of the node's list stands for what an approval says of
// room (Codex round 34).
const INVENTORY_FRESH_MS = 60_000;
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
  'No refill was approved for the chequebook',
  "Freedom can't read this week's refills",
  "The refill is above the chequebook's refill cap",
]);
// Ant's refusals before it writes, as the node reports them: no instruction
// and no claim about this write (Freedom prices again on its own).
const PRE_WRITE_WORDS = Object.freeze({
  'another on-chain operation of this node is in progress; retry when it finishes':
    'Your Swarm node reports it is busy with another transaction.',
  'chain init in progress; retry shortly': 'Your Swarm node reports it is still connecting to Gnosis Chain.',
  "the chain RPC hasn't caught up with this node's just-deployed chequebook yet; nothing was sent, try again in a few minutes":
    "Your Swarm node reports that Gnosis Chain hasn't caught up with its new chequebook yet.",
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

// Whether Ant reports a send it couldn't confirm, after any number of step
// prefixes ("some step: buy storage: rpc: transaction 0x… was sent but no
// receipt arrived …"). One reading, for the words and for whether to try
// again alike.
function sentNotConfirmed(message) {
  return tailsOf(message).some((tail) => SENT_NOT_CONFIRMED.some((re) => re.test(tail)));
}

// A report and every tail of it after a ': ' separator.
function tailsOf(message) {
  const text = typeof message === 'string' ? message : '';
  const tails = [text];
  for (let at = text.indexOf(': '); at !== -1; at = text.indexOf(': ', at + 2)) tails.push(text.slice(at + 2));
  return tails;
}

/** An answer in Ant's own JSON error shape (`{ code: <status>, message }`). */
function isAntAnswer(res) {
  return Boolean(res) && res.data?.code === res.status && typeof res.data?.message === 'string';
}

// A write's failure report, read once (Codex round 27 on #1571): every
// reading of it (its words, how it is classified, whether it is tried
// again, whether its outcome is unknown) takes these fields, never a
// parse of its own.
//
//   - `steps`: the steps it names from Freedom's list, outermost first;
//     `step`: the one that failed (the innermost named), else the report's
//     first part; '' for a bare transaction error, its own cause;
//   - `cause`: what follows that step, every known prefix stripped;
//   - `early`: that step comes before anything of this write that moves
//     value, named first or right inside a wrapper of this write: an
//     unknown prefix places nothing, so a step behind one isn't early;
//     `droppedEarly`: and its cause is the dropped connection Ant gives
//     there (the one automatic retry);
//   - `minedFailed`: the transaction was mined and failed;
//   - `dropped`: the connection to Gnosis Chain dropped;
//   - `unconfirmed`: a send the node couldn't confirm (sentNotConfirmed);
//   - `uncertain`: the send may have happened: a send it couldn't confirm,
//     or a connection dropped at a step that isn't early, however wrapped.
function readNodeReport(message, kind) {
  const text = typeof message === 'string' ? message : '';
  const parts = text.split(': ');
  let last = -1;
  for (let i = 0; i < parts.length - 1; i += 1) if (KNOWN_STEPS.has(parts[i])) last = i;
  const bareTx = /^(?:rpc: )?transaction /.test(text);
  let step;
  let cause;
  if (bareTx) {
    step = '';
    cause = text;
  } else if (last !== -1) {
    step = parts[last];
    cause = parts.slice(last + 1).join(': ');
  } else {
    const split = text.indexOf(': ');
    step = split === -1 ? text : text.slice(0, split);
    cause = split === -1 ? '' : text.slice(split + 2);
  }
  const steps = bareTx ? [] : parts.slice(0, last + 1).filter((part) => KNOWN_STEPS.has(part));
  const wrappers = WRAPPED_STEPS_BEFORE_PAYMENT[kind] ?? {};
  let beforePayment = null;
  if (!bareTx && last === 0) beforePayment = STEPS_BEFORE_PAYMENT[kind] ?? {};
  else if (!bareTx && last === 1 && Object.hasOwn(wrappers, parts[0])) beforePayment = wrappers[parts[0]];
  else if (!bareTx && last === -1) beforePayment = STEPS_BEFORE_PAYMENT[kind] ?? {};
  const dropTest = beforePayment && Object.hasOwn(beforePayment, step) ? beforePayment[step] : null;
  const early = dropTest !== null;
  const minedFailed = MINED_FAILED.test(text);
  // A dropped connection: at the cause's start, or a transaction's ("rpc:
  // http: …") after any prefix of it ("extra: rpc: http: …", Codex round
  // 28). A read's inside a longer cause ("…: eth_call: http: reset") isn't
  // the step's own drop.
  const dropped = /^(?:rpc: )?http: /.test(cause) || tailsOf(cause).some((tail) => /^rpc: http: /.test(tail));
  const unconfirmed = sentNotConfirmed(text);
  // Definite only with evidence at the step that sent the transaction (a
  // read whose error happens to say either proves nothing), or Freedom's
  // own bridge refusing it, as its spend policy words it.
  const sendingStep = !READ_STEP.test(step);
  const refused = BRIDGE_REFUSAL.exec(text)?.[1]?.trim();
  const refusal = refused !== undefined && BRIDGE_REFUSAL_REASONS.has(refused) ? refused : null;
  // The cause in Freedom's words, as the node reports it.
  const causeWords = BRIDGE_UNCERTAIN.test(text)
    ? "your node couldn't confirm whether it sent the transaction"
    : /ran out of gas/i.test(text) && minedFailed
      ? 'your node reports the transaction ran out of gas'
      : minedFailed
        ? 'your node reports the transaction reverted'
        : /insufficient funds for gas/i.test(text)
          ? 'your node reports the RPC refused it: insufficient funds for gas'
          : SEND_REFUSED.test(text)
            ? 'your node reports the RPC refused the transaction'
            : unconfirmed
              ? "your node reports it sent the transaction, but it wasn't confirmed"
              : dropped
                ? 'your node reports its connection to Gnosis Chain dropped'
                : 'your node reported an error';
  return {
    steps,
    step,
    cause,
    early,
    droppedEarly: early && dropTest.test(cause),
    minedFailed,
    dropped,
    unconfirmed,
    uncertain: !minedFailed && (unconfirmed || (dropped && !early)),
    sendingStep,
    minedAtStep: sendingStep && MINED_FAILED.test(cause),
    sendRefusedAtStep: sendingStep && SEND_REFUSED.test(cause || text),
    refusal,
    causeWords,
  };
}

function classifyChainFailure(res, kind, report = null) {
  if (res?.status !== 502 || typeof res.message !== 'string') return 'failed';
  report = report ?? readNodeReport(res.message, kind);
  // Mined and failed: nothing it would have done happened. Since Ant v0.5.81
  // (freedom-hq/ant#364) a receipt that used its whole gas limit reads
  // "transaction ran out of gas: …", and one within 1/64 of it "transaction
  // reverted after using …".
  if (report.minedFailed) return 'failed';
  // Tried again on its own only on Ant's own answer (its JSON shape), at a
  // step this write runs before paying, with the cause Ant gives there: a
  // 502 without it says nothing of where the write stopped (#1571).
  // (A send there it couldn't confirm, an allowance's, ends uncertain
  // through `report.uncertain`.)
  if (report.early) return report.droppedEarly && isAntAnswer(res) ? 'retry' : 'failed';
  if (!report.uncertain) return 'failed';
  if (SWAP_STEPS.includes(report.step)) return 'swap';
  return report.unconfirmed ? 'unmined' : 'uncertain';
}

/** A decimal xDAI figure as wei, or null. */
function decimalToWei(text) {
  const match = /^(\d{1,30})(?:\.(\d{1,18}))?$/.exec(String(text ?? ''));
  if (!match) return null;
  return BigInt(match[1]) * 10n ** 18n + BigInt((match[2] ?? '').padEnd(18, '0'));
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
  // The wallet's xBZZ, which the swap and any xDAI to send are priced
  // against: Ant v0.5.81 prices one it couldn't read as zero (funding.rs),
  // so its swap and its ask for xDAI would cover xBZZ the wallet may hold.
  // Unread, missing or malformed, the price is unreadable: no figure, no
  // approval, no pay step (Codex round 32).
  if (amount(data.walletBzzPlur) === null) return null;
  const walletWei = amount(data.walletXdaiWei);
  if (walletWei !== null) {
    // Exactly what the wallet lacks, never a smaller figure: a short ask
    // would be paid and still leave the wallet short (Codex round 27).
    const missing = BigInt(xdaiRequiredWei) > BigInt(walletWei) ? BigInt(xdaiRequiredWei) - BigInt(walletWei) : 0n;
    if (toSendWei > 0n && toSendWei !== missing) return null;
  }
  // An amount to send is "not enough": "enough" beside one is no quote.
  if (data.sufficientFunds === true && toSendWei > 0n) return null;
  // Nor "enough" from a wallet that holds less than the whole price.
  if (data.sufficientFunds === true && walletWei !== null && BigInt(walletWei) < BigInt(xdaiRequiredWei)) return null;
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
    // In full: a small deposit never reads as 0 xBZZ.
    depositXbzz: toBigInt(depositPlur) > 0n ? formatUnits(depositPlur, 16, 16) : null,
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
 * Whether a deposit read says the deposit needs a top-up, on typed figures
 * that agree (#1571): true when `needsTopUp` is true and the shortfall is
 * exactly the target less the deposit (positive); false when `needsTopUp`
 * is false, the shortfall exactly "0" and the deposit at or above its
 * target; null for anything else (a flag absent or of another type, an
 * array, a number, a shortfall of another size, figures that contradict
 * each other). An absent flag is no answer. A top-up to the target is
 * priced only on true (requote).
 */
function depositNeed(data) {
  const plur = (value) => (typeof value === 'string' && /^\d{1,78}$/.test(value) ? BigInt(value) : null);
  const deposit = plur(data?.depositPlur);
  const target = plur(data?.targetPlur);
  const shortfall = plur(data?.shortfallPlur);
  if (deposit === null || target === null || shortfall === null) return null;
  if (data.needsTopUp === true && deposit < target && shortfall === target - deposit) return true;
  if (data.needsTopUp === false && data.shortfallPlur === '0' && deposit >= target) return false;
  return null;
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
const STALLED_SEARCH_MESSAGE =
  'The Swarm node could not finish looking for storage this wallet already owns: Gnosis Chain keeps failing, so what it lists may not be all this wallet owns. The Gnosis RPC is in Settings.';
// Freedom can't match the purchase to a batch ID, so it says only what it
// can't confirm (Codex round 30), never that the node misses the batch.
const UNRESOLVED_PURCHASE_MESSAGE =
  "A storage purchase of this wallet may have been paid, and Freedom can't confirm whether it produced a batch. A restart makes the node look again for storage it owns; Storage shows what it lists.";
// What the node lists when it lists nothing, and why that may not be all
// (Codex round 30): Ant v0.5.81 looks for storage another address bought
// for this wallet (through a site) only after its own search reports done,
// and nothing reports that second search. Said before any plan, with the
// plans an explicit choice.
const NONE_LISTED_MESSAGE =
  'Your node lists no storage for this wallet now. Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';
// The same caveat whenever no batch the node lists can take uploads, empty
// or not (Codex round 31): a full batch beside a site's batch not yet found
// is as incomplete as an empty list. Said before any advice to get more.
const SITE_STORAGE_CAVEAT =
  'Storage a site bought for this wallet can still appear after a restore, as the node looks for that after its own search, which can take several minutes.';

// The search for this wallet's storage while it holds the plans, in the
// words Storage shows (scanMessage) and the setup's: the same on every
// readiness answer.
function describeSearchHold(rediscovery) {
  const progress = Number.isInteger(rediscovery.percent) ? rediscovery.percent : null;
  const done = progress === null ? '' : ` ${progress}% checked.`;
  if (rediscovery.state === 'retrying') {
    return { rediscovery: 'retrying', progress, message: `Looking for your existing storage…${done} Gnosis Chain did not answer, so the Swarm node is trying again. If this lasts, check the Gnosis RPC in Settings.` };
  }
  if (rediscovery.state === 'unreported') return { rediscovery: 'running', progress: null, message: 'Looking for your existing storage…' };
  return { rediscovery: 'running', progress, message: `Looking for your existing storage…${done} Storage this wallet already owns is listed here once found.` };
}

// Which listed batches have no room (Codex round 32): every one, or how
// many are full beside others that can't be used now.
function describeFull(stamps) {
  if (stamps.full >= stamps.total) return stamps.total === 1 ? 'The one batch your node lists is full.' : `All ${stamps.total} batches your node lists are full.`;
  return `${stamps.full} of the ${stamps.total} batches your node lists ${stamps.full === 1 ? 'is' : 'are'} full, and none of the others can be used now.`;
}

function classifyReadiness({
  node,
  probe,
  runningSince = null,
  rediscovery = null,
  scanStalled = false,
  // What is known of the search for storage this wallet owns, whatever else
  // readiness says (Codex round 29): 'pending' (a hold), 'stalled',
  // 'done' (finished, or not needed for this wallet) or 'unknown'.
  search = 'unknown',
  // A purchase of this wallet whose payment may have gone out while its
  // batch isn't listed (a registration that failed after paying): its
  // record's id, or null.
  unresolvedPurchase = null,
  now = Date.now(),
}) {
  const registryMode = node?.registryMode || 'none';
  const external = registryMode === 'reused' || registryMode === 'external';
  // The search's own status rides on every answer once the node runs, so
  // losing peers never hides it (Codex round 29).
  const holdMessage = rediscovery ? describeSearchHold(rediscovery) : null;
  // No batch the node lists can take uploads (none, or none with room): the
  // inventory may still be incomplete, so any advice to get more storage
  // comes with the caveat (Codex round 31). Freedom buys nothing for a node
  // it doesn't run, so none is said there.
  const noRoomListed =
    probe?.stamps?.known === true && probe.stamps.usable === 0 && probe.stamps.propagating === 0 && !external;
  const searchFacts = node?.status === 'running'
    ? {
        search,
        searchHold: holdMessage,
        siteStorageCaveat: noRoomListed ? SITE_STORAGE_CAVEAT : null,
        // Whether a batch the node lists can take uploads (one with room,
        // or one propagating with room), null while the list isn't known:
        // the one fact the screens decide purchase advice and plans by.
        roomListed: probe?.stamps?.known === true ? probe.stamps.usable > 0 || probe.stamps.propagating > 0 : null,
        searchStalledMessage: scanStalled ? STALLED_SEARCH_MESSAGE : null,
        // Its warning, or null, and which purchase it is of: the id Storage's
        // "I checked" names (Codex round 30).
        unresolvedPurchase: unresolvedPurchase ? UNRESOLVED_PURCHASE_MESSAGE : null,
        unresolvedPurchaseId: unresolvedPurchase || null,
      }
    : {};
  const result = (key, reason, message, extra = {}) => ({
    ok: key === 'ready',
    key,
    reason,
    message,
    slow: false,
    ...searchFacts,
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
  // A peer check that didn't answer is no "ready" (Codex round 27).
  if (probe.peersReady !== true) return result('checking', 'node-not-ready', 'Checking the Swarm node…');
  if (!probe.stamps?.known) return result('checking', 'node-not-ready', 'Checking your storage…');
  if (probe.stamps.usable === 0 && probe.stamps.propagating > 0) {
    // Ant takes uploads with a propagating batch and holds each push until
    // the network knows it, so publishing need not wait for the batch.
    // Permission to try an upload, not a confirmation of readiness: said
    // as the node's report.
    return result(
      'storage-pending',
      null,
      'Your node reports a batch still propagating. It takes uploads now and finishes them once the batch is usable.',
      { ok: true, action: 'storage' }
    );
  }
  if (probe.stamps.usable === 0 && probe.stamps.pending > 0) {
    // A node without the flag refuses uploads until the batch is usable;
    // its list can't tell a new batch from a rejected one, so neither is
    // said.
    return result(
      'storage-pending',
      'node-not-ready',
      "A batch your node lists isn't usable yet. Storage shows each batch's state.",
      { action: 'storage' }
    );
  }
  if (probe.stamps.usable === 0 && rediscovery) {
    // The node is still looking for batches this wallet bought before
    // (rediscoveryHold): offering a plan now invites buying one it owns.
    // Never `slow`: that offers a restart, which starts the scan over.
    // (describeSearchHold says the same, for every other answer.)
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
    // Once the search ends, the setup says what the node lists before any
    // plan (round 30); other surfaces (the Storage screen) show
    // `scanMessage`, which promises none.
    const searching = `Looking for your existing storage…${done}`;
    return result(
      'checking',
      'node-not-ready',
      `${searching} Once it ends, Freedom says what your node lists before any plan.`,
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
    // What to do, decided once for every surface (`action`, Codex round
    // 27): a search that couldn't finish is a purchase only after a check
    // (it may buy twice); a batch that exists but can't take uploads is
    // Storage's to show.
    // A purchase that may have paid for a batch the node doesn't list comes
    // first: never "buy" over it (Codex round 29).
    // No batches at all is what the node lists now, never a plain "buy":
    // storage a site bought for this wallet can still appear after its
    // search reports done (Codex round 30), so the plans are an explicit
    // choice after that is said ('none-listed').
    const action = unresolvedPurchase ? 'unresolved' : scanStalled ? 'check-scan' : probe.stamps.total > 0 ? 'storage' : 'none-listed';
    return result(
      'needs-storage',
      'no-usable-stamps',
      unresolvedPurchase
        ? UNRESOLVED_PURCHASE_MESSAGE
        : scanStalled
        ? STALLED_SEARCH_MESSAGE
        : probe.stamps.full > 0
          ? `${describeFull(probe.stamps)} ${SITE_STORAGE_CAVEAT} Storage shows your batches.`
          : probe.stamps.total > 0
            ? `None of your storage can be used to publish now. ${SITE_STORAGE_CAVEAT} Storage shows each batch's state.`
            : NONE_LISTED_MESSAGE,
      { action, ...(scanStalled ? { scanStalled: true } : {}) }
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

/**
 * Buys that may have paid for a batch the node doesn't list, as the
 * `antUnresolvedPurchases` setting: per node wallet, the purchase's id and
 * time, so the warning outlives a restart of Freedom (Codex round 30). Only
 * main writes it (ipc-sender-policy.js MAIN_ONLY_SETTINGS).
 */
function createUnresolvedPurchaseSettingsStore({
  loadSettings = () => require('../settings-store').loadSettings(),
  saveSettings = null,
  saveSettingsDurable = null,
} = {}) {
  const save = paymentSaver({ saveSettings, saveSettingsDurable });
  return {
    load() {
      const entries = loadSettings()?.antUnresolvedPurchases;
      return Array.isArray(entries) ? entries : [];
    },
    save(entries) {
      return save({ antUnresolvedPurchases: entries });
    },
  };
}

// The most warnings kept, newest first (one per wallet).
const MAX_UNRESOLVED = 16;

// The postage contract's floor for a batch's balance per chunk, read on
// Gnosis through the core's chain data (Codex round 52): increaseDepth
// refuses a resize that leaves less than minimumInitialBalancePerChunk()
// (minimumValidityBlocks x lastPrice) after dividing the balance by the
// growth factor, and Ant tops the batch up before it tries.
// Each call is its own answer (Codex round 54): `{ minimum, price }`, each
// a promise of the word read or null (failed, malformed, or a zero
// minimum), so a price read is a rate reading as soon as it answers,
// whatever becomes of the minimum.
const POSTAGE_FLOOR_CALLS = Object.freeze({ minimum: '0x90697842', price: '0x053f14da' });
// remainingBalance(bytes32): a batch's balance left per chunk, the word Ant
// prices a resize from (v0.5.81 funding.rs).
const POSTAGE_REMAINING_CALL = '0xd71ba7c4';
// The newest Gnosis block number as a hex tag, or null.
function readBlockTag() {
  return Promise.resolve()
    .then(async () => {
      const { result } = await require('../networks/chain-data').request(100, 'eth_blockNumber', []);
      return typeof result === 'string' && /^0x[0-9a-fA-F]{1,16}$/.test(result) ? result : null;
    })
    .catch(() => null);
}
// The newest Gnosis block number, or null (Codex round 59: what a resize
// adding days is checked between).
function readChainBlockOnChain() {
  return readBlockTag().then((tag) => (tag === null ? null : BigInt(tag)));
}
// Both at one block (Codex round 57): the newest block number first, then
// each word at it, so a price update between them can't pair an old
// minimum with a new price. With a `batchId` (Codex round 59), that
// batch's remaining balance per chunk at the same block too, and the
// block: what a resize adding days is checked against.
function readPostageFloorOnChain({ batchId = null } = {}) {
  const chainData = () => require('../networks/chain-data');
  const block = readBlockTag();
  const read = (data) =>
    block
      .then(async (at) => {
        if (at === null) return null;
        const { POSTAGE } = require('./node-spend-policy').CONTRACTS;
        const { result } = await chainData().request(100, 'eth_call', [{ to: POSTAGE, data }, at]);
        return typeof result === 'string' && /^0x[0-9a-fA-F]{64}$/.test(result) ? BigInt(result) : null;
      })
      .catch(() => null);
  const id = typeof batchId === 'string' ? /^(?:0x)?([0-9a-fA-F]{64})$/.exec(batchId)?.[1] : null;
  return {
    minimum: read(POSTAGE_FLOOR_CALLS.minimum).then((minimum) => (minimum !== null && minimum > 0n ? minimum : null)),
    price: read(POSTAGE_FLOOR_CALLS.price),
    ...(id ? { block: block.then((at) => (at === null ? null : BigInt(at))), remaining: read(`${POSTAGE_REMAINING_CALL}${id.toLowerCase()}`) } : {}),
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
  // Where buys that may have paid for a batch the node doesn't list are
  // kept (createUnresolvedPurchaseSettingsStore in the app), so a restart
  // of Freedom still warns (Codex round 30).
  unresolvedStore = createMemoryPendingStore(),
  // A swap's receipt, raw, `{ receipt, verified }` (the app reads it through
  // the core's chain data); null: no lookups.
  getSwapReceipt = null,
  // The postage contract's floor now: `{ minimum, price }` per chunk (its
  // minimumInitialBalancePerChunk() and lastPrice()), or null when it can't
  // be read (Codex round 52).
  readPostageFloor = readPostageFloorOnChain,
  // The newest Gnosis block number (readChainBlockOnChain), or null.
  readChainBlock = readChainBlockOnChain,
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
  // The warnings of buys that may have paid hold a change their store
  // refused (saveUnresolved): retried with the payment books' changes, and
  // at quit (Codex round 31).
  let unresolvedDirty = false;
  // Every read of the node's list, newest last (Codex round 34): when it was
  // asked and whether a batch could take uploads (null: the read failed).
  // A buy's or a resize's approval says what the newest of them shows, and
  // nothing categorical on a failed, old or contradicted one.
  let inventoryReads = [];
  // Bumped when a buy finishes: a probe started before then keeps nothing.
  let probeGen = 0;
  let probeInflightGen = -1;
  let account = null;
  // Bumped only when the account's payer changes (Codex round 54): a
  // picker's prices go stale on that, or on another node, never on a
  // re-read of the same figures into a new object.
  let accountGen = 0;
  const payerOf = (snapshot) => (snapshot ? (snapshot.walletAddress ?? '') : null);
  function setAccount(next) {
    if (payerOf(next) !== payerOf(account)) accountGen += 1;
    account = next;
  }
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
  // Every read of an input, in the order it was asked (Codex rounds 35, 36):
  // one monotonic request id for all of them (observe, below), the account
  // display's included. An account answer applies only if no newer read has
  // answered, and none since a fresh read was asked (accountFloor): a slow
  // read started before a payment landed can't show its old balance as
  // current.
  let obsSeq = 0;
  const nextObs = () => ++obsSeq;
  // The newest observation of each input (observe, below).
  const observations = new Map();
  // Batches observed drained (present, unusable, not propagating, TTL 0) by
  // any reader Freedom trusts: refused for an extension for the rest of the
  // session, whatever a later read with a failed balance lookup shows.
  const expiredIds = new Set();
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
  let walletReadSeq = 0;
  let walletAppliedSeq = 0;

  // A node failure in Freedom's own words, for a notice or a failure: a
  // known one with its specific cause, anything else in general terms. The
  // node's own text is never shown (it could name a payment Freedom hasn't
  // checked, #1571).
  function nodeErrorText(res, label, { notice = false, op = null } = {}) {
    if (!res) return `${label}: the Swarm node gave no answer.`;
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
        : `${label}: your Swarm node reports its wallet held less xDAI than it needed when it wrote. Freedom says what to send only with a price it has checked.`;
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
      // Exact, as compared: no figure rounded into another.
      const limit = limitWei !== null ? `${formatUnits(limitWei.toString(), 18, 18)} xDAI` : null;
      const approvedNote = approvedWei !== null && limitWei !== null && approvedWei !== limitWei ? ` (your approval allows up to ${formatUnits(approvedWei.toString(), 18, 18)} xDAI)` : '';
      const compared = over ? `, more than this attempt's limit of ${limit}${approvedNote}` : ', above the limit it says this attempt gave it';
      return `Your Swarm node reports that the xBZZ swap now needs ${cap[1]} xDAI${compared}.`;
    }
    if (ANT_NOT_OWNER.test(said)) return 'This batch belongs to another Swarm node, so only its owner can resize it.';
    if (ANT_CHEQUEBOOK_FAILED_CHECKS.test(said)) {
      return "Your node's chequebook failed its on-chain checks, so settlement is off for it, and Freedom won't deposit into it.";
    }
    if (said === ANT_NO_CHEQUEBOOK) return 'This node has no chequebook yet. Buying storage normally sets one up.';
    if (Object.hasOwn(PRE_WRITE_WORDS, said)) return PRE_WRITE_WORDS[said];
    // An answer of success that couldn't be read (a picker's, a list's).
    if (res.status >= 200 && res.status < 300) return `${label}: the Swarm node's answer couldn't be read.`;
    switch (res.status) {
      case 501:
        // Ant's own answer (its JSON shape) at 501 from a route it has is
        // its "no write-capable chain" (ant-storage-api.js); any other 501
        // says only which request didn't complete (Codex round 27).
        // Ant's 501 says what it can't provide, not why (no chain, no wallet
        // key, no funding support: Codex round 29).
        return isAntAnswer(res)
          ? `${label}: your Swarm node reports this isn't available on it.`
          : `${label} didn't complete: the Swarm node answered HTTP 501.`;
      case 502:
        return chainFailureText(said, label, res.report ?? readNodeReport(said));
      default:
        // A status alone says which request didn't complete, nothing of why
        // (a 409, a 5xx, a read's 504 too: which hop timed out it doesn't
        // say); another 4xx is the node refusing it.
        return res.status === 409 || res.status >= 500
          ? `${label} didn't complete: the Swarm node answered HTTP ${res.status}.`
          : `${label}: your Swarm node refused it (HTTP ${res.status}).`;
    }
  }

  // A chain step's failure (a 502): the step, if Ant named one Freedom
  // knows, and the cause in Freedom's words, from the report as it was read
  // once (readNodeReport), carried with the failure (Codex round 28).
  function chainFailureText(said, label, report = readNodeReport(said)) {
    // Freedom's own bridge refusing, at whatever step: its reason, as its
    // spend policy words it.
    if (report.refusal !== null) return `${label}: Freedom refused the transaction (${report.refusal}).`;
    // No words at all: the status, as for any other (Codex round 29).
    if (!said) return `${label} didn't complete: the Swarm node answered HTTP 502.`;
    if (report.steps.length === 0) return `${label}: your Swarm node reported an error.`;
    // Said as the node reports it, scoped to its step: Freedom verified none
    // of it, and a step's report says nothing of the purchase's payments.
    return `${label} stopped at the "${report.step}" step: ${report.causeWords}.`;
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
  // address): a short figure naming the old key is withdrawn and held, and
  // the change published. (No card is ever open on a short price.)
  function walletNoLongerVerified() {
    const current = operation;
    const quote = current?.quote;
    const short = quote && quote.sufficientFunds === false && (toBigInt(quote.xdaiToSendWei) ?? 0n) > 0n;
    if (current && short && TRACKING_PHASES.has(current.phase) && !walletIsOwn(quote.walletAddress)) {
      if (current.phase === 'awaiting-funds') current.phase = 'quoting';
      current.withheld = ownWallet === null ? ownWalletReason : 'setting-up';
      current.notice = { kind: 'withheld' };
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
   * key. Advisory (the owner's decision, 2026-12-24): a move between the
   * user's own wallets that nothing spends on; no approval exists while it
   * waits. Shown while the figure holds on what it was built from (round
   * 36), and withdrawn on any read that fails or contradicts it.
   */
  function payableNow(op) {
    const quote = op?.quote;
    if (op?.phase !== 'awaiting-funds' || !quote || quote.sufficientFunds !== false) return false;
    if ((toBigInt(quote.xdaiToSendWei) ?? 0n) <= 0n) return false;
    return ownNodeUp() && walletIsOwn(quote.walletAddress) && askValid(op);
  }
  // Whether the wallet's xDAI on the price asked about rose above what it
  // held at the last shortfall shown (none known: Ant's own word that it
  // was short).
  function fundsArrived(op) {
    if (op.shortXdai == null) return true;
    const now = toBigInt(decimal(op.quoteData?.walletXdaiWei) ?? null);
    return now !== null && now > op.shortXdai;
  }
  // Top-ups and swaps that may still land (payment-book.js), kept with the
  // profile.
  // A payment of an operation whose result still shows (on screen, or a
  // kept outcome) stays listed while it does: the list that result points
  // to keeps it (payment-book.js `keeps`).
  const showsResult = (opId) => operation?.id === opId || outcomes.has(opId);
  const deposits = createPaymentBook({ kind: 'deposit', store: pendingStore, runId, now, log, keeps: showsResult });
  const swaps = createPaymentBook({ kind: 'swap', store: pendingSwapStore, runId, now, log, keeps: showsResult });
  // The freshness rule: per wallet and chequebook, the latest top-up that
  // landed and the read sequence a balance read must pass to count for
  // advice (one started after its receipt was seen). Kept apart from the
  // records, whose pruning never decides whether an old read is usable.
  // A landing restored from an earlier run: every read of this run is after it.
  const landings = new Map();
  const landingKey = (wallet, chequebook) => `${(wallet ?? '').toLowerCase()}|${(chequebook ?? '').toLowerCase()}`;
  // Each operation's transfers and swaps of this run, by admission: the
  // operation's own evidence, kept apart from the payment book (whose
  // pruning, and whose lists for the account read now, never change what a
  // result says of its own payments). Each entry is a fact: its hash, its
  // amount, the wallet (and chequebook) it was made from and to, whether
  // the bridge said it sent it, and what is known of it: 'out', 'landed',
  // 'reverted' or 'released' (handed back, never sent). A result shows
  // them as its own (`transactions`, Codex round 27).
  const opTransfers = new Map();
  const opSwaps = new Map();
  function noteEvidence(maps, opId, key, state, facts) {
    if (opId === null || opId === undefined || key === null || key === undefined) return;
    if (!maps.has(opId)) maps.set(opId, new Map());
    const entries = maps.get(opId);
    const entry = entries.get(key) ?? { state: null, hash: null, amountPlur: null, amountWei: null, wallet: null, chequebook: null, sent: false };
    for (const [name, value] of Object.entries(facts ?? {})) if (value !== null && value !== undefined) entry[name] = value;
    if (state !== null) entry.state = state;
    entries.set(key, entry);
  }
  const noteTransfer = (opId, key, state, facts) => noteEvidence(opTransfers, opId, key, state, facts);
  // Handed back (never sent): kept as that, so the operation still knows it
  // when its answer comes later (compose: a release before, during or after
  // a lost answer says the same).
  const dropTransfer = (opId, key) => {
    const entry = opTransfers.get(opId)?.get(key);
    if (entry) entry.state = 'released';
  };
  const noteSwap = (opId, key, state, facts) => {
    // A settled swap stays settled: a late admission or give-back of the
    // same key doesn't undo its receipt.
    const was = opSwaps.get(opId)?.get(key)?.state;
    noteEvidence(opSwaps, opId, key, was === 'landed' || was === 'reverted' ? null : state, facts);
  };
  // A send the bridge reported, on either evidence map.
  const noteSent = (opId, key) => {
    for (const maps of [opTransfers, opSwaps]) {
      const entry = maps.get(opId)?.get(key);
      if (entry) entry.sent = true;
    }
  };
  const statesOf = (maps, op) => [...(maps.get(op?.id)?.values() ?? [])].map((entry) => entry.state);
  const swapsOf = (op) => statesOf(opSwaps, op);
  // What a payment record says of its transaction, as evidence facts.
  const recordFacts = (record) => ({
    hash: record.hash,
    wallet: record.wallet,
    chequebook: record.chequebook ?? null,
    amountPlur: record.amountPlur ?? null,
    amountWei: record.amountWei ?? null,
  });
  // A result's own transactions, as every reader gets them: kind, amount
  // (a top-up's xBZZ in PLUR, a swap's xDAI in wei), hash, the wallet it
  // was made from (and a top-up's chequebook), whether the bridge said this
  // attempt sent it, and its state: 'waiting' (nothing has settled it yet),
  // 'landed' or 'reverted' (its verified receipt), or 'not-sent' (handed
  // back). Never filtered by the account read now.
  function transactionsOf(op) {
    const listed = [];
    for (const [kind, maps, book] of [['deposit', opTransfers, deposits], ['swap', opSwaps, swaps]]) {
      for (const entry of maps.get(op?.id)?.values() ?? []) {
        const state = entry.state === 'landed' || entry.state === 'reverted' ? entry.state : entry.state === 'released' ? 'not-sent' : 'waiting';
        // A give-back is this attempt's own, kept as that; what another
        // copy of the same transaction (another admission) shows is said
        // beside it (`elsewhere`: landed, reverted, sent or uncertain), as
        // evidence about the shared hash (Codex rounds 28 and 29).
        let elsewhere = null;
        // Said for an attempt that didn't send it itself: handed back, or
        // waiting without its own send (an uncertain one, round 31).
        if ((state === 'not-sent' || (state === 'waiting' && entry.sent !== true)) && entry.hash) {
          // Other purchases' copies only: this one's own record says nothing
          // more of it.
          const owner = book.ownerOf(op.id);
          const copies = book.copiesOf(entry.hash).filter((copy) => copy.owner !== owner);
          const settled = copies.find((copy) => copy.state === 'landed' || copy.state === 'reverted');
          elsewhere = settled ? settled.state : copies.some((copy) => copy.sent === true) ? 'sent' : copies.some((copy) => copy.uncertain === true) ? 'uncertain' : null;
        }
        listed.push({
          kind,
          amount: kind === 'deposit' ? entry.amountPlur : entry.amountWei,
          hash: entry.hash,
          wallet: entry.wallet,
          chequebook: kind === 'deposit' ? entry.chequebook : null,
          // This attempt's own (Codex round 30): one handed back sent nothing,
          // whatever another copy of its hash did (`elsewhere` says that).
          sent: state !== 'not-sent' && entry.sent === true,
          state,
          elsewhere,
        });
      }
    }
    return listed;
  }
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

  // The operation as every screen, the Agent and an end listener read it,
  // composed from its facts now (#1571).
  function publicOperation(op) {
    const payable = payableNow(op);
    const withheld = payable ? null : withheldReason(op);
    const end = composeEnd(op, op.phase);
    // Stopped by open payments: what still stops it, live from the payment
    // book (a payment that settles, is handed back or passes its day leaves).
    const stopping = end.phase === 'failed' && op.blockedBy ? blockedList(op) : null;
    return {
      id: op.id,
      kind: op.kind,
      request: { ...op.request },
      phase: end.phase,
      // Where and how much to send only while main asks for it; a price
      // otherwise (pricingOnly).
      quote: payable ? op.quote : pricingOnly(op.quote),
      // A hold's own notice ends with the hold; any other is composed from
      // its facts now. An ended operation has none (a promise like "prices
      // again" ended with it).
      notice: ENDED_PHASES.has(end.phase) ? null : composeNotice(op, withheld),
      // Why a short figure is not asked for: a key in WITHHELD_NOTICES.
      withheld,
      // Why it failed, and what its outcome says of what was paid.
      error: end.error,
      // How it ended, one of three (spend-wording.js): 'done', 'nothing-sent'
      // or 'may-have-gone-out'; null while it runs.
      outcome: end.outcome,
      // A buy's settlement Freedom didn't let through says so (round 38).
      result: end.result && op.settlementReport ? { ...end.result, settlement: op.settlementReport } : end.result,
      // Whether this is a figure to pay now (payableNow): every screen and
      // the Agent offer a payment only on it.
      payable,
      // Stopped by an open payment the user didn't say they checked
      // (OPEN_PAYMENTS_MESSAGE, SWAP_PENDING_MESSAGE): the screen offers to
      // check, then to go on anyway.
      blocked: op.blocked === true && stopping !== null && stopping.length > 0,
      // The open payments that stop it now, for the Setup screen to list.
      open: stopping,
      // Its own transactions (transactionsOf): what a result says of its
      // payments, whatever account is read now.
      transactions: transactionsOf(op),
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
      const { kept, record } = book.admit({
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
      // A transaction whose verified receipt the book already holds is
      // settled from the start (payment-book.js).
      const state = record?.state === 'landed' || record?.state === 'reverted' ? record.state : 'out';
      const facts = {
        hash: event.hash.toLowerCase(),
        wallet,
        chequebook: transfer ? (record?.chequebook ?? null) : null,
        amountPlur: transfer ? amountString(event.bzzPlur) : null,
        amountWei: transfer ? null : amountString(event.xdaiWei),
        // This attempt's own send only (Codex rounds 30, 31): the book's
        // record may carry another copy's send of the same hash, for its
        // hold; the bridge's word for this attempt sets it (noteSent).
        sent: false,
      };
      if (transfer) noteTransfer(event.opId, event.admission ?? event.hash, state, facts);
      else noteSwap(event.opId, event.admission ?? event.hash, state, facts);
    } else if (event.type === 'sent' || event.type === 'uncertain') {
      book.markSent(event.opId, event.admission ?? null, event.hash, { uncertain: event.type === 'uncertain' });
      if (event.type === 'sent') noteSent(event.opId, event.admission ?? event.hash);
    } else if (event.type === 'released') {
      // Handed back after its budget retired: the bridge can't return that
      // budget's room, so the definite release is kept on the operation's
      // counters (spentOf) instead, by its own amount.
      keepReleaseAfterRetirement(book, event, transfer);
      if (!transfer) noteSwap(event.opId, event.admission ?? event.hash, 'released');
      if (book.giveBack(event.opId, event.admission ?? null, event.hash) && transfer) dropTransfer(event.opId, event.admission ?? event.hash);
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
    if (!op?.chargedBefore || op.budgetOpen) return;
    const hash = typeof event.hash === 'string' ? event.hash.toLowerCase() : null;
    const record = book
      .ofOperation(event.opId)
      .find((entry) => book.isOpen(entry) && (event.admission != null ? entry.admission === event.admission : hash !== null && entry.hash === hash));
    const amount = toBigInt(transfer ? record?.amountPlur : record?.amountWei);
    if (amount === null) return;
    const field = transfer ? 'depositPlur' : 'swapXdaiWei';
    const left = (op.chargedBefore[field] ?? 0n) - amount;
    op.chargedBefore = { ...op.chargedBefore, [field]: left > 0n ? left : 0n };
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

  // A verified receipt for `hash`: its records settle (each operation's
  // result is composed from them on read), and after a landing the screens
  // wait for a balance read started since; a price read before it is not
  // offered.
  function receiptSettles(book, hash, landed) {
    const settledNow = book.settle(hash, landed ? 'landed' : 'reverted');
    if (settledNow.length === 0) return;
    if (book === deposits) {
      // The records settlement returns are the operations' evidence, kept
      // before anything can prune them.
      for (const record of settledNow) noteTransfer(record.opId, record.admission ?? record.hash, landed ? 'landed' : 'reverted', recordFacts(record));
      if (landed) {
        // The freshness rule: only a read started after this counts.
        const seq = obsSeq;
        for (const record of settledNow) {
          landings.set(landingKey(record.wallet, record.chequebook), { amountPlur: record.amountPlur, at: record.settledAt, seq });
        }
        accountFloor = obsSeq;
        void refresh({ withAccount: true, freshAccount: true });
      }
    }
    if (book === swaps) for (const record of settledNow) noteSwap(record.opId, record.admission ?? record.hash, landed ? 'landed' : 'reverted', recordFacts(record));
    // A landing changes what the wallet (and, for a top-up, its book)
    // holds: an observation of those inputs, asked now (Codex round 35). An
    // ask built before it is contradicted (checkAsk withdraws it), and a
    // price read before it is older than it (requote prices afresh).
    // Its withdrawal and push happen whatever the check meets (round 37).
    try {
      for (const record of settledNow) {
        const wallet = isAddress(record.wallet) ? record.wallet.toLowerCase() : null;
        if (!wallet) continue;
        // The operation's own spending, once its write went out (its
        // budget open, or the write answered): what it was approved to do,
        // never a change to what it was approved on (its settlement
        // budget checks the rest).
        const ownSpend = operation && record.opId === operation.id && (operation.budgetOpen || operation.phase === 'confirming' || operation.phase === 'done');
        if (ownSpend) continue;
        const seq = nextObs();
        // A mined revert still paid its network fee (Codex round 49): the
        // payer's xDAI is unconfirmed until read again; its xBZZ and book
        // are as they were.
        if (!landed) {
          observe(`xdai:${wallet}`, seq, undefined, { check: false });
          continue;
        }
        const mark = `landed:${record.hash}`;
        observe(`xbzz:${wallet}`, seq, mark, { check: false });
        observe(book === deposits ? `book:${wallet}` : `xdai:${wallet}`, seq, mark, { check: false });
      }
    } catch (err) {
      // Said, and the check and the push still run on what was recorded.
      log.warn(`[PublishSetup] a verified landing couldn't be recorded: ${err.message}`);
    } finally {
      try {
        checkAsk();
      } finally {
        emit();
      }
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
  // dismissed; `settled` the payments the chain settled that are still kept
  // (a day), each with its `outcome`, 'landed' or 'reverted', so Check
  // Deposit shows each payment and whether it landed (#1571); `landed` the
  // latest top-up into this chequebook that landed, and whether the balance
  // read shown was started since its receipt (`fresh`). Each transaction
  // is listed once (payment-book.js).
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
      settled: [
        ...deposits.settledList(where).map((record) => ({ ...deposits.publicRecord(record), outcome: record.state })),
        ...swaps.settledList(swapWhere).map((record) => ({ ...swaps.publicRecord(record), outcome: record.state })),
      ].sort((a, b) => a.at - b.at),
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
  // exactly those the user said they checked that still hold it back (a
  // note past its day is Check Deposit's), with their amounts in their own
  // units, times and hashes.
  function acknowledgedList(op) {
    const list = [];
    for (const id of op.acknowledged ?? []) {
      const book = deposits.byId(id) ? deposits : swaps;
      const record = book.byId(id);
      if (!record || !book.holds(record)) continue;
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
    if (deposits.unsaved() || swaps.unsaved() || unresolvedDirty) {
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

  // What top-up `current`'s transfers came to (opTransfers): its own
  // evidence, siblings included, whatever the records' pruning did.
  const transfersOf = (current) => statesOf(opTransfers, current);

  // Whether every transfer of top-up `current` the bridge let out (at least
  // one) was verified reverted.
  function attemptReverted(current) {
    const states = transfersOf(current).filter((state) => state !== 'released');
    return states.length > 0 && states.every((state) => state === 'reverted');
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
    // One a shown result points to stays: said, never a silent no.
    const record = typeof id === 'string' ? (deposits.byId(id) ?? swaps.byId(id)) : null;
    const kept = !dismissed && record ? (deposits.byId(id) ? deposits : swaps).publicRecord(record).kept : false;
    return kept ? { ok: false, kept: true, error: KEPT_NOTE_MESSAGE, state: getState() } : { ok: dismissed, state: getState() };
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
      // In full (Codex round 27): a small balance never reads as 0, and a
      // deposit one PLUR short never reads as its target.
      xdai: formatUnits(acc.xdaiWei, 18, 18),
      xdaiWei: toBigInt(acc.xdaiWei) === null ? null : toBigInt(acc.xdaiWei).toString(),
      bzz: formatUnits(acc.bzzPlur, 16, 16),
      // 'present', 'absent' (the node said none) or 'unknown'
      // (chequebookStateOf): every surface reads this one field.
      chequebookState: acc.chequebookState ?? 'unknown',
      chequebook: cb
        ? {
            address: cb.address,
            deposit: formatUnits(cb.depositPlur, 16, 16),
            target: cb.targetPlur == null ? null : formatUnits(cb.targetPlur, 16, 16),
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
    const rediscovery = rediscoveryHold();
    // The stalled-scan warning is for a wallet that may own storage.
    const scanStalled =
      holdKind() === 'reported' &&
      isScanStalled() &&
      !(walletHistory.run === nodeRun && walletHistory.hasHistory === false);
    return classifyReadiness({
      node,
      probe,
      runningSince,
      rediscovery,
      scanStalled,
      search: searchEvidence(rediscovery, scanStalled),
      unresolvedPurchase: unresolvedPurchaseNow(),
      now: now(),
    });
  }

  // What is known now of the search for this wallet's storage (Codex round
  // 29): 'done' only on positive evidence, a probe of the node that says
  // the scan finished (or none can be running), or a wallet with no history.
  function searchEvidence(rediscovery, scanStalled) {
    if (rediscovery) return 'pending';
    if (scanStalled) return 'stalled';
    if (!probe || probe.unreachable) return 'unknown';
    if (walletHistory.run === nodeRun && walletHistory.hasHistory === false) return 'done';
    return holdKind() === null ? 'done' : 'unknown';
  }

  // The id of a buy of the wallet read now that ended with a payment that
  // may have gone out (kept from its outcome, `unresolvedPurchases`), or
  // null: no screen invites a purchase over it until the user makes a
  // choice tied to it.
  function unresolvedPurchaseNow() {
    return unresolvedFor(account?.walletAddress ?? ownWallet ?? null)?.id ?? null;
  }

  /**
   * Storage's "I checked" beside the warning of a buy that may have paid
   * (Codex round 30): `id` is the warned purchase's, as readiness carries
   * it, so it clears that warning for the wallet read now and no other.
   */
  function dismissUnresolved(id) {
    const entry = unresolvedFor(account?.walletAddress ?? ownWallet ?? null);
    if (typeof id !== 'string' || !entry || entry.id !== id) return { ok: false, state: getState() };
    clearUnresolved(entry.wallet, id);
    emit();
    return { ok: true, state: getState() };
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
    // Every change of evidence passes here: an end listener hears an
    // outcome it changed.
    retellCorrected();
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

  async function runProbe(gen = probeGen) {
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
    // A read started before a buy finished is no word on it (probeGen).
    if (!sameNode(probedOn) || gen !== probeGen) return;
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
    // The list is a boundary read (Codex round 38): recorded by its own
    // request id, for the node it went to, the moment it answers, never
    // waiting on the other reads.
    const listOf = (res) => (res.ok && Array.isArray(res.data?.stamps) ? res.data.stamps : null);
    // While an extension prices or pays, its own lists are the batch's
    // (Codex rounds 57, 65): the watch reads none then, so no newer countdown cuts
    // across that price and its checks; the last list's summary stands.
    const keptStamps = probe?.stamps ?? null;
    const listing = !extensionReading();
    const [nodeRes, readinessRes, stampsRes] = await Promise.all([
      api.getNode({ timeoutMs: PROBE_TIMEOUT_MS }),
      api.getReadiness({ timeoutMs: PROBE_TIMEOUT_MS }),
      listing ? ownList(() => api.getStamps({ timeoutMs: LIST_TIMEOUT_MS })) : null,
    ]);
    if (!sameNode(probedOn) || gen !== probeGen) return;
    const stamps = stampsRes ? listOf(stampsRes) : undefined;
    probe = {
      at,
      unreachable: false,
      version,
      walletScan,
      chainReady,
      nodeMode: nodeRes.ok ? normalizeSwarmMode(nodeRes.data?.beeMode) : null,
      peersReady: readinessRes.status === 0 ? null : readinessRes.ok,
      stamps: stamps === undefined
        ? (keptStamps ?? { known: false })
        : stamps
        ? {
            known: true,
            usable: stamps.filter(hasRoom).length,
            // Full of either kind: Freedom publishes with neither (round 29),
            // a propagating one included (round 30).
            full: stamps.filter((s) => (isUsableStamp(s) || isPropagatingStamp(s)) && isFullStamp(s)).length,
            pending: stamps.filter(isPendingStamp).length,
            // One the node takes uploads for while it propagates, with room
            // for them: the core's choice needs room of it too (stamps.rs
            // select_best_batch; Codex round 30).
            propagating: stamps.filter((s) => isPropagatingStamp(s) && !isFullStamp(s)).length,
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
      // What the node said of its chequebook (chequebookStateOf).
      chequebookState: chequebookStateOf(data.chequebook, 'deposit'),
      chequebook: chequebookStateOf(data.chequebook, 'deposit') !== 'present'
        ? null
        : {
            address: data.chequebook.toLowerCase(),
            depositPlur: data.depositPlur,
            targetPlur: data.targetPlur ?? null,
            // True, false, or null when the figures don't say (depositNeed).
            needsTopUp: depositNeed(data),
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
      chequebookState: cbAddress.ok ? chequebookStateOf(address, 'address') : 'unknown',
      chequebook: !cbAddress.ok || chequebookStateOf(address, 'address') !== 'present'
        ? null
        : {
            address: address.toLowerCase(),
            depositPlur: cbBalance.ok ? String(cbBalance.data?.availableBalance ?? '0') : null,
            targetPlur: null,
            // No target figure to tell by.
            needsTopUp: null,
            managed: null,
          },
    };
  }

  // Superseded: a fresh read was asked after this one started, or a newer
  // read has answered already.
  function accountSuperseded(seq) {
    return seq <= accountFloor || seq < accountApplied;
  }

  async function runAccount() {
    if (node.status !== 'running') {
      setAccount(null);
      return;
    }
    // When it was asked: the balance it answers is from then, not later.
    const at = now();
    // A boundary read: its inputs were recorded by its request id, for the
    // node it went to, as it answered (Codex round 38). The display goes by
    // the same id.
    const res = await api.getSettlementDeposit();
    const seq = res.read?.seq;
    if (seq === undefined || accountSuperseded(seq)) return;
    accountApplied = seq;
    accountFailedAt = null;
    if (res.ok && res.data) {
      setAccount({ ...accountFromDeposit(res.data, at), seq });
    } else if (antStorageApi.isStorageRouteMissing(res)) {
      const legacy = await legacyAccount(at, 'missing');
      // Its own reads took a while: a newer read may have answered since.
      if (accountSuperseded(seq)) return;
      setAccount({ ...legacy, seq });
    } else if (res.status === 501 && isAntAnswer(res)) {
      // Ant's own 501: it can't provide the deposit read's operation. Any
      // other 501 is no more than a read that failed (Codex round 28).
      setAccount({
        at,
        storage: 'no-chain',
        walletAddress: null,
        xdaiWei: null,
        bzzPlur: null,
        // A 501 says nothing of the chequebook.
        chequebookState: 'unknown',
        chequebook: null,
      });
    }
    // 503 (chain init), 5xx and timeouts keep the previous snapshot, marked
    // as last known.
    else accountFailedAt = at;
  }

  // A probe under way is shared only within its generation: one started
  // before a buy finished (probeGen) is no word on it, so the first read
  // after is a new one (Codex round 30).
  function probeOnce() {
    if (!probeInflight || probeInflightGen !== probeGen) {
      const gen = probeGen;
      const run = runProbe(gen)
        .catch((err) => log.warn(`[PublishSetup] readiness probe failed: ${err.message}`))
        .finally(() => {
          if (probeInflight === run) probeInflight = null;
        });
      probeInflight = run;
      probeInflightGen = gen;
    }
    return probeInflight;
  }

  // fresh: a read that starts now; any read already under way (which may
  // have started before a payment landed) no longer counts.
  function accountOnce({ fresh = false } = {}) {
    if (fresh) accountFloor = obsSeq;
    else if (accountInflight) return accountInflight;
    const startedAt = obsSeq;
    const read = runAccount()
      .catch((err) => {
        // No read started since has answered: what is shown is last known.
        if (accountApplied <= startedAt) accountFailedAt = now();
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
      if (freshAccount) accountFloor = obsSeq;
      accountFailedAt = now();
    }
    emit();
  }

  /**
   * The profile's node wallet, read now if nothing has read it yet (a status
   * read right after a restart, before any screen watched): what a warning
   * kept per wallet is looked up by (Codex round 31).
   */
  async function ensureWallet() {
    if (account?.walletAddress || ownWallet) return account?.walletAddress ?? ownWallet;
    return refreshOwnWallet();
  }

  async function ensureFresh(maxAgeMs = STATE_MAX_AGE_MS) {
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
      // Another process is another run: its reads, prices and approvals are
      // its own (`node.read`, sameNode, spendRecord), a replacement with no
      // stop seen included (Codex round 27). One that went is a stop, said
      // as such below.
      if (spawn !== null) nodeRun += 1;
      // Nor is a readiness probe of the old process this one's (round 28).
      probe = null;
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
      setAccount(null);
      accountFloor = obsSeq;
      // What the node's list showed, and its book, prices and rate, are that
      // node run's (Codex rounds 36, 37), and a node that stopped, or erred,
      // may have changed meanwhile: from here they are unknown until read
      // again (round 39), so an approval or a figure standing on them, a
      // failed read among them included, waits for fresh ones. Drained
      // batches stay drained on the same node.
      const unknownFrom = nextObs();
      for (const key of [...observations.keys()]) {
        if (key === 'room' || key === 'rate' || key.startsWith('batch:') || key.startsWith('book') || key.startsWith('price:')) {
          observations.set(key, { seq: unknownFrom, value: null, failed: true });
        }
      }
      // Another node's drains are its own to say (round 39).
      if (urlChanged || node.registryMode !== previousMode) expiredIds.clear();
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
        failOperation(current, 'managed-outside');
      } else {
        current.quote = null;
        current.withheld = null;
        current.phase = 'quoting';
        current.notice = { kind: 'undecided' };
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

  function scheduleQuote(current, delay = REQUOTE_MS) {
    clearQuoteTimer();
    if (disposed || operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    quoteTimer = setTimeout(() => void requote(current), delay);
  }

  function fetchQuote(op) {
    // A top-up's price is the deposit read itself: its facts are observations
    // like any other read's, ordered by its request id (requote).
    if (op.kind === 'deposit') return api.getSettlementDeposit({ amountPlur: op.params.amountPlur });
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
  // Per wallet, the last buy that may have paid for a batch the node may
  // not list (recordOutcome): `{ id, at }`, its id `${runId}:${op.id}`.
  // Kept in `unresolvedStore`, so a restart of Freedom still warns, and
  // cleared only by a choice tied to that wallet and that purchase: the
  // approval of another buy that showed it (askApproval), or Storage's "I
  // checked" (dismissUnresolved). Arming a request is no such choice: the
  // Agent arms without showing it (Codex round 30).
  const unresolvedPurchases = loadUnresolved();
  function loadUnresolved() {
    const kept = new Map();
    let entries = [];
    try {
      entries = unresolvedStore.load() || [];
    } catch (err) {
      log.warn(`[PublishSetup] could not read the unresolved purchases: ${err?.message || err}`);
    }
    const valid = (Array.isArray(entries) ? entries : [])
      .filter(
        (entry) =>
          entry &&
          typeof entry.wallet === 'string' &&
          /^0x[0-9a-fA-F]{40}$/.test(entry.wallet) &&
          typeof entry.id === 'string' &&
          entry.id.length > 0 &&
          entry.id.length <= 128 &&
          Number.isSafeInteger(entry.at) &&
          entry.at >= 0
      )
      // Oldest first, as recordOutcome keeps them: the newest for a wallet
      // wins, and past the cap the oldest go (Codex round 31).
      .sort((a, b) => a.at - b.at);
    for (const entry of valid) {
      const wallet = entry.wallet.toLowerCase();
      kept.delete(wallet);
      kept.set(wallet, { id: entry.id, at: entry.at });
    }
    while (kept.size > MAX_UNRESOLVED) kept.delete(kept.keys().next().value);
    return kept;
  }
  // Written now; one the store refuses stays in memory, marked dirty, and is
  // retried with the payment books' changes and at quit (saveUnsaved).
  function saveUnresolved({ retry = true } = {}) {
    const entries = [...unresolvedPurchases].map(([wallet, entry]) => ({ wallet, id: entry.id, at: entry.at }));
    let saved = false;
    try {
      saved = unresolvedStore.save(entries) !== false;
    } catch (err) {
      log.warn(`[PublishSetup] could not save the unresolved purchases: ${err?.message || err}`);
    }
    unresolvedDirty = !saved;
    if (!saved) log.warn('[PublishSetup] the unresolved purchases were not saved; retrying');
    // The retry is armed here unless the save timer itself is trying.
    if (!saved && retry) armPaymentTimer();
    return saved;
  }
  // The warning kept for `wallet`, `{ wallet, id, at }`, or null.
  function unresolvedFor(wallet) {
    const key = typeof wallet === 'string' ? wallet.toLowerCase() : null;
    const entry = key ? unresolvedPurchases.get(key) : undefined;
    return entry ? { wallet: key, ...entry } : null;
  }
  // Cleared for that wallet only while it is still that purchase's.
  function clearUnresolved(wallet, id) {
    if (unresolvedPurchases.get(wallet)?.id !== id) return false;
    unresolvedPurchases.delete(wallet);
    saveUnresolved();
    return true;
  }
  const endListeners = new Set();
  // What each end listener was last told of an operation, by id: told again
  // whenever the evidence changes what its outcome says (retellCorrected).
  const told = new Map();
  // An ended operation is kept as itself (its facts) and how it ended, and
  // what it says is composed from them, with the evidence of now, each time
  // it is read (endedView).
  function recordOutcome(op, phase = op.phase) {
    outcomes.set(op.id, { op, phase });
    // A buy that may have paid: kept for its wallet until the user makes a
    // choice tied to it (Codex rounds 29, 30), however the result is left
    // (Check Deposit, dismissal, re-entry, a restart of Freedom).
    if (op.kind === 'buy' && (phase === 'failed' || phase === 'cancelled') && composeEnd(op, phase).outcome === 'may-have-gone-out') {
      const wallet = (op.approval?.wallet ?? op.quote?.walletAddress ?? null)?.toLowerCase?.() ?? null;
      if (wallet) {
        unresolvedPurchases.delete(wallet);
        unresolvedPurchases.set(wallet, { id: `${runId}:${op.id}`, at: now() });
        while (unresolvedPurchases.size > MAX_UNRESOLVED) unresolvedPurchases.delete(unresolvedPurchases.keys().next().value);
        saveUnresolved();
      }
    }
    while (outcomes.size > 16) {
      const oldest = outcomes.keys().next().value;
      outcomes.delete(oldest);
      told.delete(oldest);
    }
    pruneEvidence();
    tellEnded(endedView(op.id));
  }

  // A recorded outcome as every reader gets it: composed now. The ended
  // phase decides what it says: a cancelled or replaced figure is no
  // payment, and a hold ends with it.
  function endedView(opId) {
    const entry = outcomes.get(opId);
    return entry ? publicOperation({ ...entry.op, phase: entry.phase }) : null;
  }

  // What a listener is told again on any change: the outcome and its words,
  // the result, and what holds it back (a payment of the list confirmed, or
  // one that is now sent, is a change too).
  // Its own transactions too: a receipt that only changes one of them is a
  // change listeners hear (Codex round 28).
  const endSignature = (ended) => JSON.stringify([ended.phase, ended.outcome, ended.error, ended.result, ended.blocked, ended.open, ended.transactions]);

  function tellEnded(ended) {
    told.set(ended.id, endSignature(ended));
    for (const listener of endListeners) {
      try {
        listener({ ...ended });
      } catch (err) {
        log.warn(`[PublishSetup] an operation's end listener failed: ${err?.message || err}`);
      }
    }
  }

  // Evidence that changed after an operation ended (a receipt, a give-back,
  // a payment past its day): every end listener hears the outcome it now
  // composes to, once per change.
  function retellCorrected() {
    for (const id of [...outcomes.keys()]) {
      const ended = endedView(id);
      if (ended && told.get(id) !== endSignature(ended)) tellEnded(ended);
    }
  }

  // An operation's evidence lives as long as something can still read it:
  // the operation on screen, or a kept outcome.
  function pruneEvidence() {
    const live = new Set([operation?.id, ...outcomes.keys()]);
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
    current.notice = null;
    // A bought batch: the readiness probe from before it is no word on it,
    // so readiness is read again before any screen takes it (round 29),
    // and a read still on its way from before is dropped (round 30).
    if (current.kind === 'buy') {
      probe = null;
      probeGen += 1;
    }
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
   * and while Freedom runs. The write succeeding never uses up that one
   * chance: if what the settlement stands on can't be confirmed yet, it is
   * held until it can, and reported if it can't (Codex round 38).
   */
  function toSettlement(op) {
    if (op.settled) return;
    op.settled = true;
    const spentSoFar = spendPolicy.spent?.(op.id) ?? null;
    retireBudget(op);
    if (disposed || !op.approval || op.approval.depositPlur <= 0n) return;
    // Only for the process that approved it.
    if (op.approvalSpawn !== currentSpawn()) return;
    const timer = setTimeout(() => settleHeld(op), SETTLEMENT_HOLD_MS);
    timer.unref?.();
    op.settlementHeld = { spentSoFar, until: now() + SETTLEMENT_HOLD_MS, timer };
    heldSettlements.add(op);
    settleHeld(op);
    // Still held: the book is read again now.
    if (op.settlementHeld) void refresh({ withAccount: true, freshAccount: true });
  }

  // Settlements waiting for a read that says whether they are still due.
  const heldSettlements = new Set();
  function settleHeldAll() {
    for (const op of [...heldSettlements]) settleHeld(op);
  }

  /**
   * The settlement as approved, now (Codex round 38). It is bound to the
   * approved run: the payer approved, a book Ant manages and Freedom may
   * fund (the one approved, if one was), a deposit that book still lacks,
   * and limits not spent. These are the approval's and the current
   * figure's checks, restricted to what the purchase's own effects leave
   * alone. Its own swap and buy change the payer's xDAI and xBZZ, the list
   * and the price, so those prove nothing here. A book refilled by anyone
   * else since says nothing is due. Answers `state` 'open' (with the
   * destination and amounts), 'unresolved' (the book isn't confirmed yet),
   * or why none opens.
   */
  function settlementStanding(op, spentSoFar) {
    const remainingDeposit = op.approval.depositPlur - (spentSoFar?.depositPlur ?? 0n);
    const remainingGas = op.approval.gasWei - (spentSoFar?.gasWei ?? 0n);
    if (!spentSoFar || remainingDeposit <= 0n || remainingGas <= 0n) return { state: 'spent' };
    // An approval revoked before its budget opened stays revoked.
    if (op.approvalRevoked) return { state: 'withheld' };
    // The payer approved: the node process that approved it (toSettlement
    // checks its spawn) pays from one wallet while it runs; its book is
    // read by that wallet.
    const wallet = op.approval.wallet;
    const policy = observations.get(`bookpolicy:${wallet}`);
    const book = observations.get(`book:${wallet}`);
    // Approved for a book still to deploy (the first buy): Ant deploys it
    // after the buy answers and sends the deposit before it says the book's
    // address (Codex round 39), so this opens at once, with no address. The
    // bridge lets the deposit go only to a book the factory deployed whose
    // issuer is this wallet, then only to that book, within what is left.
    // Once Ant has said the book's address, that book's shortfall decides.
    const approvedBook = (op.approvedSnapshot ?? []).find((entry) => entry.key === `book:${wallet}`)?.value ?? null;
    if (op.approvalBook === null && typeof approvedBook === 'string' && approvedBook.startsWith('deploy')) {
      const known = policy && !policy.failed ? policy.value.split('|') : null;
      if (known?.[0] === 'unmanaged') return { state: 'withheld' };
      if (!known || known[1] === 'none') return { state: 'open', chequebook: null, depositPlur: remainingDeposit, gasWei: remainingGas };
    }
    // A book that was there when approved: only positive evidence decides
    // against it (another book, or one Ant no longer manages; a refill shows
    // as nothing due below). A total or a read that is only unavailable (a
    // failed deposit read, or the balance RPC alone failing) opens for that
    // book only, within what is left of the approval, rather than lose the
    // one transfer the node sends right after its answer (rounds 39, 40).
    if (op.approvalBook) {
      const known = policy && !policy.failed ? policy.value.split('|') : null;
      if (known && (known[0] !== 'managed' || known[1] !== op.approvalBook)) return { state: 'withheld' };
      // The book's address read since, newer than the policy, naming
      // another book (or none): positive evidence of another destination.
      if (bookAddressRead?.run === nodeRun && (!policy || bookAddressRead.seq > policy.seq) && bookAddressRead.address !== op.approvalBook) return { state: 'withheld' };
      // A trustworthy total of that same book (a deposit read, or its
      // balance against the target) narrows what is left to what is due,
      // zero included, also when only the policy is unavailable (round 41).
      if (book && !book.failed && book.value.startsWith('managed:')) {
        const due = toBigInt(book.value.slice('managed:'.length)) ?? 0n;
        if (due <= 0n) return { state: 'not-due' };
        return { state: 'open', chequebook: op.approvalBook, depositPlur: due < remainingDeposit ? due : remainingDeposit, gasWei: remainingGas };
      }
      return { state: 'open', chequebook: op.approvalBook, depositPlur: remainingDeposit, gasWei: remainingGas };
    }
    if (!policy || policy.failed || !book || book.failed) return { state: 'unresolved' };
    const [management, address] = policy.value.split('|');
    if (management !== 'managed') return { state: 'withheld' };
    // A book still to deploy (the buy deploys it): due once it is there.
    if (address === 'none') return { state: 'unresolved' };
    if (op.approvalBook && op.approvalBook !== address) return { state: 'withheld' };
    if (!book.value.startsWith('managed:')) return { state: 'unresolved' };
    const due = toBigInt(book.value.slice('managed:'.length)) ?? 0n;
    if (due <= 0n) return { state: 'not-due' };
    return { state: 'open', chequebook: address, depositPlur: due < remainingDeposit ? due : remainingDeposit, gasWei: remainingGas };
  }

  function settleHeld(op) {
    const held = op.settlementHeld;
    if (!held) return;
    const standing = disposed ? { state: 'spent' } : settlementStanding(op, held.spentSoFar);
    if (standing.state === 'unresolved' && now() < held.until) return;
    clearTimeout(held.timer);
    op.settlementHeld = null;
    heldSettlements.delete(op);
    if (standing.state === 'open') {
      openSettlement(op, standing);
      return;
    }
    log.info(`[PublishSetup] settlement budget not opened: ${standing.state}`);
    // What the result says of it: withheld, or unconfirmed in time.
    const report = standing.state === 'unresolved' ? 'unconfirmed' : standing.state === 'withheld' ? 'withheld' : null;
    if (report) {
      op.settlementReport = report;
      emit();
    }
  }

  function openSettlement(op, { chequebook, depositPlur, gasWei }) {
    if (typeof spendPolicy.openSettlement !== 'function') return;
    const id = `settle:${op.id}`;
    spendPolicy.openSettlement(id, { wallet: op.approval.wallet, chequebook, depositPlur, gasWei });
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
    // A settlement still held when the node stops, or Freedom does: none
    // went through Freedom for it, and the result says so (round 39).
    for (const op of heldSettlements) {
      clearTimeout(op.settlementHeld?.timer);
      op.settlementHeld = null;
      op.settlementReport = 'unconfirmed';
    }
    const reported = heldSettlements.size > 0;
    heldSettlements.clear();
    if (reported) emit();
  }

  // `failure`: why it stopped, a key of REASON_TEXT or a fact its reason
  // is composed from (composeReason); `uncertain`: that reason leaves the
  // outcome unknown. `blocked`: what it pays (`{ wallet, chequebook, swap }`),
  // when open payments it wasn't checked beside stopped it; every
  // applicable one is listed with its result (blockedList).
  function failOperation(current, failure, { uncertain = false, blocked = null } = {}) {
    // The bridge's own records say what went out; nothing else is added,
    // so a give-back stays final.
    retireBudget(current);
    clearQuoteTimer();
    stopConfirmPoll();
    current.phase = 'failed';
    current.withheld = null;
    // Facts, not a sentence: the words are composed on read.
    current.failure = typeof failure === 'string' ? { reason: failure, uncertain } : { ...failure, uncertain: failure.uncertain ?? uncertain };
    if (typeof failure === 'string' && !Object.hasOwn(REASON_TEXT, failure)) log.warn(`[PublishSetup] no words for the reason ${failure}`);
    current.notice = null;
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
    // A boundary read: an observation of the list like any other.
    const res = await ownList(() => api.getStamps({ timeoutMs: LIST_TIMEOUT_MS }));
    if (operation !== current || current.phase !== 'confirming') return;
    const listed = res.ok && Array.isArray(res.data?.stamps);
    const batch = listed
      ? res.data.stamps.find((s) => normalizeBatchId(s?.batchID) === current.result.batchId)
      : null;
    if (listed && isUsableStamp(batch)) {
      // Ready to publish only by the test readiness uses (`hasRoom`): a
      // usable batch with no room is bought and not usable yet.
      finishOperation(current, hasRoom(batch) ? { ...current.result, seen: 'usable' } : { ...current.result, slow: true, seen: 'full' });
      return;
    }
    if (listed && batch && batch.propagating === false) {
      // Ant reports it isn't propagating it (storer peers rejected it, or
      // the chain says it is gone): bought all the same, on the purchase's
      // own answer, and not usable now. Said as the node's report, never a
      // diagnosis; never a failure to buy again on (#1571).
      log.warn(`[PublishSetup] batch ${current.result.batchId} stopped propagating`);
      finishOperation(current, { ...current.result, slow: true, seen: 'not-propagating' });
      return;
    }
    // What this read said, kept as the last observation.
    const seen = !listed ? 'unreadable' : batch ? 'pending' : 'unlisted';
    if (current.result.seen !== seen) {
      current.result = { ...current.result, seen };
      emit();
    }
    if (now() >= deadline) {
      log.warn(
        `[PublishSetup] batch ${current.result.batchId} not usable after the confirm window`
      );
      // Freedom stops checking: what the node said last stands, never
      // "usable" (Codex round 27).
      finishOperation(current, { ...current.result, slow: true });
      return;
    }
    confirmTimer = setTimeout(() => void pollConfirm(current, deadline), CONFIRM_POLL_MS);
  }

  /**
   * A bought batch is registered, but storer peers accept its stamps only
   * once they have synced its creation from the chain; until then an upload
   * fails with "not found on-chain". Stay in `confirming` until the node
   * reports the batch usable with room; a batch that isn't by then, or that
   * Ant stops spreading, is done but slow (bought, not usable yet).
   */
  function confirmBatch(current, batchId) {
    current.phase = 'confirming';
    // `seen`: what the node last said of the batch, null before the first
    // read: every surface reports that, never a diagnosis (Codex round 27).
    current.result = { batchId, seen: null };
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
    // The node process too: one that changed, even with no stop seen, is
    // asked about again, never paid under the old approval's allowance.
    const identity = { chainId: GNOSIS_CHAIN_ID, nodeRun, spawn: currentSpawn(), registryMode: node.registryMode };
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
  // What the bridge counts as charged to a budget (node-spend-policy.js).
  const CHARGES = CEILINGS;
  const IDENTITY = ['wallet', 'chainId', 'nodeRun', 'spawn', 'registryMode', 'chequebook'];
  // The same payer and node process, whatever the amounts (round 57).
  function sameIdentity(approval, record) {
    return Boolean(approval) && Boolean(record) && IDENTITY.every((name) => approval[name] === record[name]);
  }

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
    // A buy on a book that was there when approved deposits into that book
    // only, also while its write runs (round 39); a first buy's goes to the
    // book the factory deploys.
    const destination = op.kind === 'buy' && op.approvalBook ? op.approvalBook : chequebook;
    return { wallet, chequebook: destination, swapXdaiWei, gasWei, storagePlur, depositPlur, batch, exactDeposit };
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
    const depth = kind === 'buy' ? params.depth : kind === 'extend' ? params.depth : null;
    return {
      action: kind,
      wallet: quote.walletAddress,
      chainId: GNOSIS_CHAIN_ID,
      cost: record.swapXdaiWei.toString(),
      reserve: record.gasWei.toString(),
      // The card is asked only on a funded price (the owner's decision,
      // 2026-12-24); after a wait for funds it says they arrived, when the
      // wallet's xDAI rose since the shortfall shown (Codex round 66: a
      // price that fell is no transfer received) or Ant said it was short.
      fundsReceived: op.waitedForFunds === true && fundsArrived(op),
      price: kind === 'deposit' ? null : (quote?.planCostPlur ?? null),
      deposit: record.depositPlur > 0n ? record.depositPlur.toString() : null,
      size: sizeOf(depth),
      days: kind === 'deposit' || !params.days ? null : params.days,
      immutable: kind === 'buy' ? params.immutable : null,
      batch: kind === 'extend' ? params.batchId : null,
      // Open payments it goes ahead beside (the user said they checked).
      open: openAsk(op),
      // A buy whose price adds to the chequebook deposit while a top-up of
      // that wallet is still open (one the user wasn't asked about): listed,
      // as the deposit may land on top of it (Codex round 32).
      besideOpen: besideOpenTopUps(op, record, quote),
    };
  }

  function besideOpenTopUps(op, record, quote) {
    if (op.kind !== 'buy' || !(record.depositPlur > 0n) || !isAddress(quote?.walletAddress)) return null;
    const acknowledged = new Set(op.acknowledged ?? []);
    const chequebook = account?.chequebook?.address ?? null;
    const list = deposits
      .open({ wallet: quote.walletAddress.toLowerCase(), chequebook })
      // A note the user dismissed isn't brought back (round 33).
      .filter((entry) => !acknowledged.has(deposits.idOf(entry)) && entry.dismissed !== true)
      .map((entry) => approvalEntry('deposit', entry))
      .sort((a, b) => a.at - b.at);
    return list.length ? list : null;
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

  // The parts of a node's answer its words are composed from.
  // An answer as a failure keeps it: its facts, and the report as it was
  // read once (`report`), so the words never read it again.
  function answerFacts(res, report = null) {
    if (!res || typeof res !== 'object') return res ?? null;
    return {
      ...(report ? { report } : {}),
      ok: res.ok === true,
      status: res.status,
      message: typeof res.message === 'string' ? res.message : null,
      data: res.data && typeof res.data === 'object' ? { message: typeof res.data.message === 'string' ? res.data.message : undefined, code: res.data.code } : null,
      notSent: res.notSent === true,
      timedOut: res.timedOut === true,
      unreachable: res.unreachable === true,
    };
  }

  // What `op` sent, from its facts now (#1571): 'none' only when the
  // evidence shows the chain bridge let no transfer, swap or batch payment
  // of it out (one it handed back unsent was never sent) and no write of it
  // can still do so; 'maybe' in every other case. Nothing known of what a
  // write let out is never "none". Its payments are its own evidence
  // (opTransfers, opSwaps), kept as long as it can be read, whatever the
  // payment book's pruning does; the bridge's counters cover the rest (a
  // batch payment, a fee).
  function sentOf(op, failure = op.failure) {
    const letOut = (state) => state !== 'released';
    if (transfersOf(op).some(letOut) || swapsOf(op).some(letOut)) return 'maybe';
    const spent = spentOf(op);
    if (spent && Object.values(spent).some((amount) => typeof amount === 'bigint' && amount > 0n)) return 'maybe';
    // Never written: nothing of it could go out.
    if (op.dispatched !== true && op.writing !== true) return 'none';
    // Written: only the node's own definite answer, with nothing let out,
    // says nothing went.
    if (failure?.uncertain === true) return 'maybe';
    return spent === null ? 'maybe' : 'none';
  }

  // How an operation ended, composed from its facts now: its phase (a top-up
  // the chain shows reverted is a failure, whatever its answer said), its
  // result, its words and its outcome (spend-wording.js).
  function composeEnd(op, phase) {
    if (phase === 'done' && op.kind === 'deposit') {
      const deposit = depositDone(op);
      if (deposit.failure) return failedEnd(op, deposit.failure);
      return { phase, result: deposit.result, error: null, outcome: 'done' };
    }
    if (phase === 'done') return { phase, result: op.result ?? null, error: null, outcome: 'done' };
    if (phase === 'failed') return failedEnd(op, op.failure);
    if (phase === 'cancelled') {
      const nothing = sentOf(op) === 'none';
      return { phase, result: null, error: `The purchase was cancelled. ${nothing ? NOTHING_SENT : MAY_HAVE_GONE_OUT}`, outcome: nothing ? 'nothing-sent' : 'may-have-gone-out' };
    }
    return { phase, result: op.result ?? null, error: null, outcome: null };
  }

  function failedEnd(op, failure) {
    const nothing = sentOf(op, failure) === 'none';
    return {
      phase: 'failed',
      result: null,
      error: `${composeReason(op, failure)} ${nothing ? NOTHING_SENT : MAY_HAVE_GONE_OUT}`,
      outcome: nothing ? 'nothing-sent' : 'may-have-gone-out',
    };
  }

  // A top-up the node answered with success, by what is known of its
  // transfers now: added only once every transfer it let out landed, waiting
  // while one may still, nothing added when none went out, and a failure
  // once the chain shows one reverted.
  function depositDone(op) {
    if (op.result?.alreadyFull) return { result: { deposit: true, alreadyFull: true } };
    const sent = transfersOf(op).filter((state) => state !== 'released');
    // No transfer through the bridge: that, and nothing more (a swap of it
    // may still have gone out; Check Deposit lists it).
    if (sent.length === 0) return { result: { deposit: true, noTransfer: true } };
    if (sent.includes('reverted')) return { failure: { reason: 'deposit-answered' } };
    if (sent.includes('out')) return { result: { deposit: true, pending: true } };
    return { result: { deposit: true } };
  }

  // Why it stopped, in words, from its facts now. Never what was paid: the
  // outcome says that.
  function composeReason(op, failure) {
    if (!failure) return 'The purchase failed.';
    switch (failure.reason) {
      case 'node':
        // A price read's answer is no write's (its 504 is a node that didn't
        // answer). A buy whose answer leaves its batch unknown says where it
        // shows again.
        return `${nodeErrorText(failure.res, failure.label, { op: failure.read ? null : op })}${failure.restart ? ` ${RESTART_HINT}` : ''}`;
      case 'no-window':
        return noWindowMessage();
      case 'dropped-before':
        return `${failure.label}: your Swarm node reports that its connection to Gnosis Chain dropped, and Freedom stopped trying again.`;
      case 'helper':
        return `${failure.label}: your Swarm node reports that setting up its one-time swap helper didn't finish.`;
      case 'blocked': {
        // What stops it now, live: a top-up among them, or swaps only, or none.
        const stopping = blockedList(op);
        if (stopping.length === 0) return BLOCK_CLEARED_MESSAGE;
        return stopping.some((payment) => payment.kind === 'deposit') ? OPEN_PAYMENTS_MESSAGE : SWAP_PENDING_MESSAGE;
      }
      case 'registration-failed':
        return `${REASON_TEXT['registration-failed']} ${RESTART_HINT}`;
      default:
        return REASON_TEXT[failure.reason] ?? 'The purchase failed.';
    }
  }

  // A notice, from its facts now: a hold's own while it holds, a node's
  // answer in Freedom's words, or a fixed one.
  function composeNotice(op, withheld) {
    const notice = op.notice;
    if (!notice || notice.kind === 'withheld') return withheld ? WITHHELD_NOTICES[withheld] : null;
    if (notice.kind === 'node') return nodeErrorText(notice.res, notice.label, { notice: true });
    if (notice.kind === 'undecided') return NODE_UNDECIDED_NOTICE;
    if (notice.kind === 'unreadable-price') return UNREADABLE_PRICE_MESSAGE;
    if (notice.kind === 'figures-changed') return FIGURES_CHANGED_MESSAGE;
    if (notice.kind === 'figures-unconfirmed') return FIGURES_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'price-rechecking') return PRICE_RECHECKING_MESSAGE;
    if (notice.kind === 'chain-balance-unconfirmed') return CHAIN_BALANCE_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'batch-unconfirmed') return BATCH_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'batch-depth-unconfirmed') return BATCH_DEPTH_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'batch-absent-unconfirmed') return BATCH_ABSENT_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'resize-unconfirmed') return RESIZE_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'rate-unconfirmed') return RATE_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'resize-floor-unconfirmed') return RESIZE_FLOOR_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'batch-life-unconfirmed') return BATCH_LIFE_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'batch-life-rechecking') return BATCH_LIFE_RECHECKING_MESSAGE;
    if (notice.kind === 'node-version-unconfirmed') return NODE_VERSION_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'book-unconfirmed') return BOOK_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'deposit-unconfirmed') return DEPOSIT_UNCONFIRMED_MESSAGE;
    if (notice.kind === 'room-unconfirmed') return ROOM_UNCONFIRMED_MESSAGE;
    return null;
  }

  // Everything the bridge ever charged to `op`, cumulative, kept apart from
  // the active allowance (#1571): what its retired budgets counted
  // (`chargedBefore`) plus its live budget's counters. A budget that retires
  // and reopens under the same id starts at zero in the policy; what it
  // charged before stays here. Null when nothing is known.
  function spentOf(op) {
    // A budget whose counters went missing leaves what it charged unknown,
    // whatever earlier ones counted.
    if (op.chargesUnknown) return null;
    const live = op.budgetOpen ? (spendPolicy.spent?.(op.id) ?? null) : null;
    if (op.budgetOpen && !live) return null;
    if (!live && !op.chargedBefore) return null;
    const sum = {};
    for (const field of CHARGES) sum[field] = (op.chargedBefore?.[field] ?? 0n) + (live?.[field] ?? 0n);
    return sum;
  }

  // The budget ends; what it counted is added to what the operation was
  // charged before, so a late answer, and every later budget, still reads it.
  function retireBudget(op) {
    if (op.budgetOpen) {
      const live = spendPolicy.spent?.(op.id);
      if (live) {
        const kept = {};
        for (const field of CHARGES) kept[field] = (op.chargedBefore?.[field] ?? 0n) + (live[field] ?? 0n);
        op.chargedBefore = kept;
      } else {
        op.chargesUnknown = true;
      }
      op.budgetOpen = false;
    }
    spendPolicy.close(op.id);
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
    // The sequence of reads ends here: the panel is the user's time.
    closeWindows(current);
    // Which node this is before anything is asked: one that holds the cap.
    const gen = current.readGen;
    // A buy reads the node's list for its ask too (Codex round 34): what the
    // approval says of room is the newest read's.
    const [version] = await Promise.all([nodeVersion(), current.kind === 'buy' ? readInventory().catch(() => {}) : null]);
    if (disposed || operation !== current || current.revoked) return;
    if (!QUOTING_PHASES.has(current.phase)) return;
    // A buy's ask stands on the list too (Codex round 36): the newest read
    // of this node's list, bound with its own request id, room or not, and
    // unknown when it failed. A resize's own list read is in its snapshot.
    const roomRead = inventoryReads.filter((read) => sameNode(read.of)).at(-1) ?? null;
    const roomSeen = observations.get('room');
    // No readable list for a buy's card: no card with a number until one
    // reads (Codex round 37). Two readable lists that disagree still give
    // the cautious wording below.
    if (current.kind === 'buy' && (!roomSeen || roomSeen.failed)) {
      withdrawFigure(current);
      current.notice = { kind: 'room-unconfirmed' };
      emit();
      scheduleQuote(current);
      return;
    }
    if (current.kind === 'buy' && current.snapshot) {
      current.snapshot = [...current.snapshot.filter((entry) => entry.key !== 'room'), { key: 'room', seq: roomSeen?.seq ?? 0, value: roomSeen && !roomSeen.failed ? roomSeen.value : null }];
    }
    // The one decider before the panel opens: a newer read that
    // contradicted this price while the version was read (a landing, a
    // wallet read) prices afresh; one that failed opens no new card with a
    // number until a readable read (Codex round 36).
    const standing = askState(current, 'ask', { panel: true });
    if (standing !== 'valid') {
      withdrawFigure(current);
      scheduleQuote(current, standing === 'changed' ? 0 : REQUOTE_MS);
      return;
    }
    // The node switched to one Freedom doesn't run since this was armed:
    // nothing is asked. Stopped or undecided, it waits (syncNode), and a
    // version read from before then (even a failed one) says nothing.
    if (!ownNodeUp()) {
      if (OUTSIDE_MODES.has(node.registryMode)) failOperation(current, 'managed-outside');
      return;
    }
    if (current.readGen !== gen) return;
    // Another read took over meanwhile: its own price is asked about.
    if (owner && (current.priceRead !== owner.read || current.quote !== owner.quote)) return;
    // A short answer of this purchase that arrived since the price this card
    // would show began to be read disproves it (Codex round 69), whenever it
    // came: before the card's own waits, during them, or during the reads
    // after a tap. (A write needs an approval, which that answer retires.)
    if (shortfallStale(current, owner?.read ?? current.priceRead)) return;
    // Another run or URL answers since the price was read: the panel is
    // asked about the node there is, after its own price; a version read of
    // the node before says nothing of it.
    if (!sameNode(current.pricedBy)) {
      scheduleQuote(current);
      return;
    }
    if (!supportsCappedSpends(version)) {
      failOperation(current, 'legacy-node');
      return;
    }
    if (current.revoked) return;
    const askedQuote = owner?.quote ?? current.quote;
    clearQuoteTimer();
    const controller = new AbortController();
    current.asking = controller;
    current.phase = APPROVING_PHASE;
    current.notice = null;
    emit();
    // A buy of a wallet whose earlier buy may have paid: the approval says
    // so, and only its approval clears that warning (Codex round 30).
    const warned = current.kind === 'buy' ? unresolvedFor(askedQuote?.walletAddress) : null;
    // Storage that adds room (a buy, or a batch made bigger) while no batch
    // the node lists has room: the card says a site's storage can still
    // appear (Codex round 31), as every screen that suggests it does.
    const addsRoom = current.kind === 'buy' || (current.kind === 'extend' && current.params.depth !== null);
    // What was read, and nothing more (Codex round 32): an extension's own
    // list just read, else the readiness probe; no read, or a failed one, is
    // unknown, said as such with the caveat kept.
    // The newest read of the node's list, carried across operations (a
    // declined resize's, the probe's, a buy's own): what it shows, and
    // nothing categorical on a failed, old or contradicted one (round 34),
    // shown as a dated fact (round 35) from the same read the ask is bound
    // to; a newer read that differs withdraws it.
    const roomNow = roomAtAsk();
    let answer = null;
    try {
      answer = await askSpend({
        sender: current.sender,
        signal: controller.signal,
        // The view and the record from the same price.
        ...spendRequest(current, record, askedQuote),
        unresolved: warned !== null,
        noRoomListed: addsRoom && roomNow === false,
        roomUnconfirmed: addsRoom && roomNow === null,
        // When the list behind that fact was read: the card dates it.
        roomAt: addsRoom && roomNow !== true && roomRead ? roomRead.at : null,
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
      // Asked again: a higher price, or another payer or node process; the
      // log says only that (Codex round 27).
      const again = Boolean(current.approval);
      // The chain bridge's budget opens only for the write itself (execute),
      // so nothing Ant does on its own while this waits can spend it.
      current.approval = record;
      // A new approval: no revocation of the one before stands on it.
      current.approvalRevoked = false;
      current.approvalSpawn = currentSpawn();
      // The book its deposit and settlement go to: the one the card's own
      // snapshot was built on, never what a read failing meanwhile leaves
      // (round 42). None for a first buy's book, still to deploy.
      current.approvalBook = current.snapshotBook ?? null;
      // The final check before spending reads the same inputs again: one
      // that differs, or fails, refuses (round 35).
      current.finalCheck = true;
      current.approvedSnapshot = current.snapshot;
      log.info(
        `[PublishSetup] ${actionLabel(current.kind)} approved${again ? ' again' : ''}`
      );
      // Approved with the warning shown: the user's choice for that wallet
      // and that purchase. A rejection keeps it.
      if (warned) clearUnresolved(warned.wallet, warned.id);
      next();
      return;
    }
    if (answer?.code === 'USER_REJECTED') {
      log.info(`[PublishSetup] ${actionLabel(current.kind)} rejected in the approvals panel`);
      cancel(current.id);
      return;
    }
    if (answer?.code === 'NO_WINDOW') {
      failOperation(current, { reason: 'no-window' });
      return;
    }
    failOperation(current, answer?.code === 'LIMIT_EXCEEDED' ? 'approval-limited' : 'approval-failed');
  }

  /** Quote again at once, after an approval: the price shown may have aged while the user read it. */
  function quoteAgain(current) {
    current.phase = 'quoting';
    emit();
    void requote(current);
  }

  /**
   * A funded price the approval doesn't authorize: asked about
   * (askApproval, then `next`); one main can't read is quoted again.
   */
  async function approvedNow(current, next, owner = null) {
    const record = spendRecord(current);
    // The shortfall shown until now goes, at once, while the panel is asked
    // about the funded price (the node's version read first, which can take
    // a while).
    if (current.phase === 'awaiting-funds') {
      current.phase = 'quoting';
      emit();
    }
    if (!record) {
      current.notice = { kind: 'unreadable-price' };
      emit();
      scheduleQuote(current);
      return;
    }
    await askApproval(current, record, next, owner);
  }

  async function execute(current) {
    const close = openWindow(current);
    try {
      await executeOnce(current);
    } finally {
      close();
    }
  }
  async function executeOnce(current) {
    // Exactly once per quote that said the funds are there: a second quote
    // landing while this one runs finds `executed` set and leaves.
    if (current.executed) return;
    // Ended meanwhile (replaced, cancelled, or failed while it waited).
    if (operation !== current || current.phase === 'done' || current.phase === 'failed') return;
    // Never without the panel's approval of what this write spends. One a
    // shortfall retired while a retry waited (Codex round 68) sends it back
    // to pricing, where a fresh funded price is asked about.
    if (!current.approval) {
      approvalMoved(current, undefined);
      return;
    }
    // The one decider on the approval and this price, on every way in (the
    // funded price, a covered reprice, the retry after a transient failure):
    // anything changed or unconfirmed since refuses, nothing spent, and the
    // user is asked again (Codex round 36). (A zero-day resize: its ceiling
    // on the approval, round 56.)
    if (!authorized(current) || (!ceilingOf(current) && !askValid(current))) {
      refuseApproval(current);
      return;
    }
    current.executed = true;
    // The approval this execution acts on, read again after every await
    // below (approvalMoved, Codex round 68).
    const approved = current.approval;
    // The batch as the last list before the write showed it (an extension).
    let lastListed = null;
    // The node this write is checked against, and must go to: a node
    // switched or restarted during the reads below gets nothing.
    const checkedRun = nodeRun;
    const checkedUrl = typeof api.currentNodeUrl === 'function' ? api.currentNodeUrl() : undefined;
    // A payment still being tracked stays tracked: if this write goes back
    // to a new price (a 409), its confirmation still reveals what is missing.
    clearQuoteTimer();
    current.phase = 'executing';
    current.notice = null;
    emit();

    // Right before the write: the node that will pay is the one approved,
    // and its wallet the approved payer, on a node that holds the cap.
    const payer = await api.getAddresses({ timeoutMs: PROBE_TIMEOUT_MS });
    const version = await nodeVersion({ fresh: true });
    if (disposed || operation !== current) return;
    if (approvalMoved(current, approved)) return;
    if (current.revoked) {
      failOperation(current, 'owner-gone');
      return;
    }
    // A node that stopped being Freedom's while it read: nothing is sent.
    if (node.registryMode !== 'bundled') {
      failOperation(current, 'managed-outside');
      return;
    }
    const payerWallet =
      typeof payer?.data?.ethereum === 'string' ? payer.data.ethereum.toLowerCase() : null;
    // A node that didn't answer is not an old release: each says what it
    // is; what the purchase sent is its outcome's to say (sentOf).
    if (version === null) {
      failOperation(current, 'version-unreadable');
      return;
    }
    if (!supportsCappedSpends(version)) {
      failOperation(current, 'legacy-node');
      return;
    }
    // A failed read is not a changed payer.
    if (!payer?.ok || !payerWallet) {
      failOperation(current, 'payer-unreadable');
      return;
    }
    if (payerWallet !== current.approval.wallet || !covers(current.approval, spendRecord(current))) {
      failOperation(current, 'payer-changed');
      return;
    }
    // An extension pays only for the batch the paying node lists now, at the
    // depth the bridge checks it at.
    if (current.kind === 'extend') {
      // A boundary read: recorded and checked as it answers.
      const listed = await ownList(() => api.getStamps({ timeoutMs: LIST_TIMEOUT_MS }));
      const listedSeq = listed.read?.seq ?? null;
      if (disposed || operation !== current) return;
      if (approvalMoved(current, approved)) return;
      const batch = Array.isArray(listed?.data?.stamps)
        ? listed.data.stamps.find((stamp) => normalizeBatchId(stamp?.batchID) === current.params.batchId)
        : null;
      if (current.revoked) {
        failOperation(current, 'owner-gone');
        return;
      }
      if (!listed?.ok) {
        // A newer read of the batch answered meanwhile (round 37): this
        // failed list ends nothing; back to pricing, nothing spent.
        if (listedSeq !== null && askState({ kind: current.kind, params: current.params, snapshot: [{ key: `batch:${current.params.batchId}`, seq: listedSeq, value: null }] }, 'ask', { life: false }) === 'changed') {
          backToPricing(current);
          return;
        }
        failOperation(current, 'list-unreadable');
        return;
      }
      if (!batch || batch.depth !== current.batchDepth) {
        failOperation(current, 'batch-changed');
        return;
      }
      lastListed = batch;
      // Expired since it was priced, or observed so this session: never
      // paid for (Codex rounds 33, 35).
      if (isExpiredStamp(batch) || expiredIds.has(current.params.batchId)) {
        failOperation(current, 'batch-expired');
        return;
      }
      // A balance the node couldn't read (Ant's placeholder) is no confirmed
      // batch: nothing is paid on it, whatever a later price said of its
      // depth; asked again once a list confirms it (round 41). The batch
      // read on its own, at the depth checked, stands in for it (Codex round
      // 64).
      if (isPlaceholderStamp(batch)) {
        const single = await readOneBatch(current, current.batchDepth);
        if (disposed || operation !== current || current.phase !== 'executing') return;
        if (approvalMoved(current, approved)) return;
        if (!single) {
          refuseApproval(current);
          current.notice = { kind: 'batch-unconfirmed' };
          emit();
          return;
        }
        lastListed = single.stamp;
      }
    }
    if (current.revoked) {
      failOperation(current, 'owner-gone');
      return;
    }
    if (nodeRun !== checkedRun || (checkedUrl !== undefined && api.currentNodeUrl() !== checkedUrl)) {
      failOperation(current, 'payer-changed');
      return;
    }
    // After the last read, right before the write: whatever the price saw,
    // an open payment the user didn't say they checked stops it.
    if (heldAtDispatch(current)) return;
    // Only through the node Freedom runs, as approved and as it is now: a
    // node switched to one Freedom doesn't run gets nothing.
    if (current.approval?.registryMode !== 'bundled' || node.registryMode !== 'bundled') {
      failOperation(current, 'managed-outside');
      return;
    }
    // Nor once Freedom's node has started stopping: no new write then.
    if (!ownNodeUp()) {
      failOperation(current, 'node-stopped');
      return;
    }
    // A resize: one fresh exact price after the last list, under the same
    // approval (Codex rounds 56, 57). The batch's balance falls every
    // block, so that list can move it past the price approved; the write
    // sends this price, held to the approval's ceiling, the batch, its time
    // left, the floor and the spend limits below. Never the older price,
    // and no list read again. A price showing more balance than the list's
    // countdown leaves (a block behind it) is refused; one saying the
    // wallet is short goes back to pricing, where a short price drops the
    // approval (the owner's decision, 2026-12-24).
    let dispatch = null;
    if (current.kind === 'extend' && current.params.depth != null) {
      // The payer's book once more on the pass that pays (Codex round 58),
      // before the price so its balances stay the newest: the one approved,
      // read again; another, or none read, refuses before anything is
      // priced.
      await api.getSettlementDeposit();
      if (disposed || operation !== current || current.phase !== 'executing') return;
      if (approvalMoved(current, approved)) return;
      const key = `bookpolicy:${current.approval.wallet}`;
      const book = observations.get(key);
      const approvedBook = (current.approvedSnapshot ?? []).find((entry) => entry.key === key);
      if (!book || book.failed || !approvedBook || book.value !== approvedBook.value) {
        refuseApproval(current);
        return;
      }
      // A resize adding days: the block before its price, what the price is
      // checked between (Codex round 59, below).
      if (Number(current.params.days) > 0) {
        current.blockBeforePrice = await Promise.resolve()
          .then(() => readChainBlock())
          .then((block) => (typeof block === 'bigint' ? block : null), () => null);
        if (disposed || operation !== current || current.phase !== 'executing') return;
        if (approvalMoved(current, approved)) return;
      }
      const fresh = await fetchQuote(current);
      if (disposed || operation !== current || current.phase !== 'executing') return;
      if (approvalMoved(current, approved)) return;
      if (nodeRun !== checkedRun || !ownNodeUp()) {
        failOperation(current, 'payer-changed');
        return;
      }
      const quote = fresh?.ok ? normalizeQuote(fresh.data, current.kind) : null;
      const facts = quote ? resizeFacts({ depth: current.params.depth, days: String(current.params.days ?? 0) }, fresh.data) : null;
      const pair = quote && facts.depth === current.batchDepth ? bindResizePair(current, null, fresh.read?.seq ?? null, fresh.data, boundRate(current)) : null;
      const [left, rate] = pair === null ? [null, null] : pair.split(':').map((part) => BigInt(part));
      const listedTtl = lastListed?.batchTTL;
      const behind = pair !== null && Number.isSafeInteger(listedTtl) && listedTtl >= 0 && (5n * left) / rate > BigInt(listedTtl);
      if (pair === null || behind) {
        refuseApproval(current);
        return;
      }
      current.quote = quote;
      if (!quote.sufficientFunds) {
        backToPricing(current);
        return;
      }
      dispatch = { seq: fresh.read.seq, left: left.toString(), pair, wallet: quote.walletAddress.toLowerCase(), required: quote.xdaiRequiredWei };
    }
    // After the last read (an extension's batch list included): the node
    // process the approval was for, and nothing above it. A process that
    // replaced it meanwhile, no stop seen, gets nothing under the old
    // approval (Codex round 27). The same process and payer with a price
    // above what was approved is asked about again (round 57).
    if (!covers(current.approval, spendRecord(current))) {
      if (sameIdentity(current.approval, spendRecord(current))) refuseApproval(current);
      else failOperation(current, 'payer-changed');
      return;
    }
    // A resize's floor once more right before the budget opens (Codex round
    // 52): the contract's floor or price may have moved since it was asked.
    if (current.kind === 'extend' && current.params.depth != null) {
      const { floor } = await readFloor(current.params.batchId);
      if (disposed || operation !== current || current.phase !== 'executing') return;
      if (approvalMoved(current, approved)) return;
      const verdict = floorVerdict(current.params, current.quote, current, floor);
      if (verdict === 'below') {
        failOperation(current, 'resize-below-minimum');
        return;
      }
      if (verdict === 'unknown') {
        refuseApproval(current);
        return;
      }
      // Only a floor that clears goes on (Codex round 60). One at another
      // rate than the price's, or superseded by a newer reading, decides
      // nothing: priced again at the next poll, under the approval unless a
      // read revoked it meanwhile.
      if (verdict !== 'clears') {
        backToPricing(current, REQUOTE_MS);
        return;
      }
      // A resize adding days, its price checked on its own, every time
      // (Codex rounds 59, 60): its amount must be what the batch's balance
      // read at a known block and the confirmed rate give, for a block its
      // reads span. One that isn't (Ant's rate or balance read at another
      // head) is never sent: priced again at the next poll, under the same
      // approval, and after a few in a row the purchase ends.
      // A zero-day resize, its price reconciled with that block's balance
      // (Codex round 62): one below it beyond the head difference (another
      // payer's top-up) is never sent; priced again, and asked again if
      // that is above the approval. Counted the same way (round 63).
      if (!verifiedPrice(current, current.quote, floor, current.blockBeforePrice, { dispatch: true })) {
        if (operation === current && current.phase === 'executing') backToPricing(current, REQUOTE_MS);
        return;
      }
      // The batch's balance at that block must itself still cover the steps
      // before the top-up and the minute's margin, at that block's rate
      // (Codex round 60), apart from how the price compares: unread or too
      // little, nothing is paid, and pricing decides (lifeVerdict reads the
      // same balance).
      const cutoff = lifeCutoff(current.quote);
      if (floor.remaining === null || (5n * floor.remaining) / (floor.price > 1n ? floor.price : 1n) < cutoff) {
        refuseApproval(current);
        return;
      }
    }
    // A buy's or a plain extension's price is the rate times its blocks
    // (Codex round 60): right before paying, the contract's rate must still
    // be the one it was priced at (where the price gave one), and a buy's
    // amount at least the contract's minimum, read at one block; anything
    // else, or either word it needs unread, asks again. A plain extension
    // needs the rate alone: the contract checks a top-up's balance after it
    // against the minimum (Codex round 63), which a live batch with whole
    // days added at the rate there is already meets, at the default
    // validity of one day (17,280 blocks).
    if (current.kind === 'buy' || (current.kind === 'extend' && current.params.depth == null)) {
      // Decided on what was read before it first: the contract's reading
      // can only refuse, never confirm a rate the approval no longer stands
      // on (its request id is no block order).
      if (!authorized(current)) {
        refuseApproval(current);
        return;
      }
      const plain = current.kind === 'extend';
      const { floor, price, remaining } = await readFloor(plain ? current.params.batchId : null);
      if (disposed || operation !== current || current.phase !== 'executing') return;
      if (approvalMoved(current, approved)) return;
      const buy = current.kind === 'buy';
      const bound = (current.approvedSnapshot ?? []).find((entry) => entry.key === 'rate');
      const perChunk = toBigInt(decimal(current.quote?.amountPerChunk) ?? null);
      const rate = price === null ? null : (price > 1n ? price : 1n).toString();
      if (rate === null || (buy && !floor) || (bound && bound.value !== rate) || (buy && (perChunk === null || perChunk < floor.minimum))) {
        refuseApproval(current);
        return;
      }
      // A plain extension's batch must still last, at that block's balance
      // and rate, until the top-up reaches the contract (Codex round 64):
      // Ant pays for the token approval first, and the contract refuses a
      // batch already spent. Unread, nothing is paid either.
      if (plain && (remaining === null || (5n * remaining) / BigInt(rate) < lifeCutoff(current.quote))) {
        refuseApproval(current);
        return;
      }
    }
    // The price about to be sent, at its own request id (Codex round 57):
    // a newer exact balance or pair of the batch (another size's price, a
    // countdown) supersedes it, and a newer wallet reading short of it goes
    // back to funding; either way priced again under the same approval.
    if (dispatch) {
      const id = current.params.batchId;
      const newer = (key, value) => {
        const seen = observations.get(key);
        return Boolean(seen) && seen.seq > dispatch.seq && (seen.failed || seen.value !== value);
      };
      const xdai = observations.get(`xdai:${dispatch.wallet}`);
      const short = Boolean(xdai) && xdai.seq > dispatch.seq && (xdai.failed || !isDecimal(xdai.value) || BigInt(xdai.value) < BigInt(dispatch.required));
      if (newer(`remaining:${id}`, dispatch.left) || newer(`resize:${id}`, dispatch.pair) || short) {
        backToPricing(current);
        return;
      }
    }
    // The old batch must live until the top-up reaches the contract (Codex
    // rounds 53 to 55): a condition of the approval itself (askState), so
    // the check below refuses one too late, or whose time left is unread,
    // and the price read again ends it there.
    // Right before the budget opens, after every read above: the one decider
    // again. A watch's read, a landing or the batch list since that changed
    // what the user approved, or couldn't be read, refuses: nothing spent,
    // asked again (Codex round 36).
    // (A zero-day resize just priced afresh: its ceiling, on the approval,
    // decides; the standing figure was the price before.)
    if (!authorized(current) || (!ceilingOf(current) && !askValid(current))) {
      refuseApproval(current);
      return;
    }
    // The reads are done: the write is no sample (round 58).
    closeWindows(current);
    spendPolicy.open(current.id, budgetOf(current, current.approval));
    current.budgetOpen = true;
    current.budgetPaused = false;
    current.shortDuringWrite = null;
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
      failOperation(current, current.revoked ? 'owner-gone' : 'payer-changed');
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
        failOperation(current, 'buy-without-batch', { uncertain: true });
        return;
      }
      if (current.kind === 'buy' && batchId) {
        // Answered: the full write budget goes, and only what is left of its
        // deposit and fees stays, for this node run, while the batch
        // propagates and Ant settles.
        toSettlement(current);
        confirmBatch(current, batchId);
      } else if (current.kind === 'deposit') {
        // Done on its own answer. What it added is composed from its
        // transfers' verified receipts on read (depositDone): added only on
        // that proof, waiting for it meanwhile, and a failure if one reverted.
        finishOperation(current, { deposit: true });
      } else if (batchId !== current.params.batchId) {
        // An answer for another batch, or none it names (missing, malformed,
        // unreadable), says nothing of this one: done only on the selected
        // batch's own answer.
        failOperation(current, batchId ? 'extend-other-batch' : 'extend-unnamed', { uncertain: true });
      } else {
        finishOperation(current, { batchId: current.params.batchId });
      }
      return;
    }

    const label = actionLabel(current.kind);
    // The report read once, here, for every decision and the words below
    // (readNodeReport, carried with the failure: Codex rounds 28 and 29).
    const message = res.message || '';
    const report = readNodeReport(message, current.kind);
    // A step after the swap, or the swap's own step with a reverted receipt,
    // in Ant's word only: its verified receipt is looked up now, which alone
    // settles it.
    {
      const failedMessage = message;
      const { step } = report;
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
    if (current.kind === 'deposit' && ((spentOf(current)?.depositPlur ?? 0n) > 0n || transferLetOut(current) || attemptReverted(current))) {
      // Its reason is the node's answer as it reports it; how the transfer
      // ended is Check Deposit's to show.
      log.warn(`[PublishSetup] ${label}: a transfer went out, unconfirmed: ${res.message}`);
      failOperation(current, { reason: 'node', res: answerFacts(res, report), label }, { uncertain: true });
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
      failOperation(current, resizeFailed ? 'resize-failed-after-topup' : 'resize-unconfirmed', { uncertain: true });
      return;
    }
    if ((current.kind === 'buy' || current.kind === 'extend') && (registrationLost || (storagePaid && (res.status === 409 || res.status === 503)))) {
      if (current.kind === 'buy') toSettlement(current);
      failOperation(current, registrationLost ? 'registration-failed' : { reason: 'node', res: answerFacts(res, report), label, restart: true }, { uncertain: true });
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
      if (endOnOutstandingPayment(current, label, res, report)) return;
      pauseForRetry(current);
      current.executed = false;
      // Ant's word that the wallet is short is a shortfall like a short
      // price's (Codex round 66): the approval goes, and only a fresh card
      // on a fresh funded price, and a fresh tap, can write (the owner's
      // decision, 2026-12-24).
      if (isShortOfXdai(res)) shortfallKnown(current, null);
      // The next price says what is missing; the funded quote that led
      // here offers nothing to pay.
      current.phase = 'quoting';
      // Ant's own words say how much to send to its account, which only a
      // verified price may say (#1571): a neutral word until then, composed
      // from the answer on read.
      current.notice = { kind: 'node', res: answerFacts(res, report), label };
      emit();
      scheduleQuote(current);
      return;
    }

    let chainFailure = classifyChainFailure(res, current.kind, report);
    // Placed by its step, whatever the cause: a failure at a step before
    // anything that moves value is a plain one, said neutrally. At or after
    // a payment, an error, an incomplete answer or a read that couldn't be
    // decoded proves nothing failed (the payment may have mined): only a
    // mined failure or a send the RPC refused is definite. That holds for a
    // top-up whose transfer the bridge let out too.
    const failedAt = report.step;
    const { early } = report;
    // Definite only with evidence at the step that sent the transaction: its
    // receipt with status 0x0, or the RPC refusing the send. A read whose
    // error happens to say either proves nothing about a transfer.
    // All from the one reading of the report (readNodeReport).
    const { sendingStep } = report;
    const minedFailed = report.minedAtStep;
    // Freedom's own bridge refusing it is definite too: refused before any
    // broadcast, as its spend policy words it.
    const bridgeRefused = report.refusal !== null;
    const definite = minedFailed || bridgeRefused || report.sendRefusedAtStep;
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
    // A bare 501 or 502 (no answer of Ant's own, no report it gives) says
    // as little: unknown too (Codex round 28).
    const bare = !isAntAnswer(res) && report.steps.length === 0 && !report.minedFailed && !bridgeRefused;
    if (chainFailure === 'failed' && (res.status === 409 || (res.status >= 500 && res.status !== 501 && res.status !== 502) || ((res.status === 501 || res.status === 502) && bare))) {
      chainFailure = 'unmined';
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
    // step that sends, without proof it failed: unknown.
    if ((current.kind === 'buy' || current.kind === 'extend') && chainFailure === 'failed' && res.status === 502 && !early && !definite && sendingStep && failedAt && spentOf(current) === null) {
      chainFailure = 'unmined';
    }
    if (chainFailure === 'retry') {
      // Tried again on its own only with nothing of this write let out and
      // unsettled.
      if (endOnOutstandingPayment(current, label, res, report)) return;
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
      // Its transaction was sent or dropped unconfirmed: may have gone out.
      failOperation(current, { reason: 'helper', label }, { uncertain: true });
      return;
    }
    if (chainFailure === 'swap' || chainFailure === 'swap-unclear') {
      // The swap's record, from the bridge's admission, is listed on Check
      // Deposit until its verified receipt settles it.
      log.warn(`[PublishSetup] ${label}: the swap's outcome is unknown: ${res.message}`);
      failOperation(current, { reason: 'node', res: answerFacts(res, report), label }, { uncertain: true });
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
      // No list links a batch to this payment (another one can appear
      // meanwhile, of the same plan): unknown, until the user checks (#1571).
      // A buy whose payment may have gone through keeps only its settlement,
      // for this process, so Ant can still fund the chequebook it paid for.
      if (current.kind === 'buy' && (spentOf(current)?.storagePlur ?? 0n) > 0n) toSettlement(current);
      // The node's answer as it reports it (a lost answer says nothing of
      // Gnosis Chain); a purchase's or an extension's says where its storage
      // shows again.
      failOperation(current, { reason: 'node', res: answerFacts(res, report), label, restart: current.kind !== 'deposit' }, { uncertain: true });
      return;
    }

    log.warn(`[PublishSetup] ${label} failed: ${res.status} ${res.message || ''}`);
    // A send the node reports it couldn't confirm (its own, or the bridge's
    // uncertain broadcast) may have gone out, at whatever step.
    failOperation(current, { reason: 'node', res: answerFacts(res, report), label }, { uncertain: report.uncertain });
  }

  // Checked right before every write, after its last await (the payer's
  // read; an automatic retry's wait): an open payment the user didn't say
  // they checked (one that appeared since it was armed) stops it, a top-up
  // into the same chequebook or a swap for a write that needs one. Its own
  // payments don't. True if it stopped.
  function heldAtDispatch(current) {
    const needsSwap = (toBigInt(current.quote?.swapInputWei) ?? 0n) > 0n || (current.swapNeedPlur ?? 0n) > 0n;
    const pays = { wallet: current.approval?.wallet ?? null, chequebook: current.kind === 'deposit' ? (current.chequebook ?? null) : null, swap: needsSwap };
    return stopOnOpenPayments(current, pays);
  }

  // A payment of this purchase the bridge let out that nothing has settled
  // yet: no automatic retry or new price may follow it. That is an open swap
  // or transfer, its batch payment (its storage debit stands), or, for a buy
  // or an extension, a transfer charged to it that no record follows (its
  // deposit counter, kept through a budget that retired and reopened). The
  // attempt ends, uncertain, with the node's answer as its reason. True if
  // it ended.
  function endOnOutstandingPayment(current, label, res, report = null) {
    const swap = swaps.ofOperation(current.id).some((record) => swaps.isOpen(record));
    const transfer = deposits.ofOperation(current.id).some((record) => deposits.isOpen(record));
    const charged = current.kind === 'deposit' ? null : spentOf(current);
    const storagePaid = (charged?.storagePlur ?? 0n) > 0n;
    const transferCharged = (charged?.depositPlur ?? 0n) > 0n;
    if (!swap && !transfer && !storagePaid && !transferCharged) return false;
    if (current.kind === 'buy' && storagePaid) toSettlement(current);
    log.warn(`[PublishSetup] ${label}: a payment of this purchase may have gone out, yet Ant answers it stopped before paying: not tried again`);
    failOperation(current, { reason: 'node', res: answerFacts(res, report), label, restart: storagePaid }, { uncertain: true });
    return true;
  }

  // What a request pays (`pays`: top-ups into `chequebook`, for a top-up;
  // swaps from `wallet`, for a write that needs one) against the open
  // payments the user didn't say they checked. Stopped on any: every
  // applicable one is listed together, so one "I checked" covers them all
  // before the panel asks. True if it stopped.
  function stopOnOpenPayments(current, pays) {
    const stopping = unacknowledged(current, { deposit: Boolean(pays.chequebook), swap: pays.swap, wallet: pays.wallet, chequebook: pays.chequebook });
    if (stopping.length === 0) return false;
    // Its reason is composed from what stops it now (composeReason).
    failOperation(current, { reason: 'blocked' }, { blocked: pays });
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
    // The warnings of buys that may have paid, the same way (round 31).
    const keptWarnings = unresolvedDirty ? saveUnresolved({ retry: false }) : true;
    return keptDeposits && keptSwaps && keptWarnings;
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
      failOperation(current, { reason: 'dropped-before', label });
      return;
    }
    // Still `executing`, so the screen keeps saying the purchase is on its
    // way and nothing can arm or cancel meanwhile. The quote timer carries
    // the wait: whatever stops quoting (a result, a new arm, dispose) stops
    // it too.
    current.transientRetries += 1;
    current.executed = false;
    pauseForRetry(current);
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
    // Read for every price (Codex round 33): the batch may have expired, or
    // the inventory gained room, since the last one.
    if (current.kind !== 'extend') return true;
    // The run it asks, not the one it answers in.
    const run = nodeRun;
    const askedOf = nodeNow();
    // A boundary read (Codex round 38): what the node's list shows is
    // recorded and checked against the standing ask the moment it answers,
    // before the price is awaited, so a withdrawal is published at once.
    const res = await ownList(() => api.getStamps({ timeoutMs: LIST_TIMEOUT_MS }));
    const listSeq = res.read?.seq ?? null;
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
    // Unrecorded (nothing observes it): no list an ask can stand on.
    const listed = listSeq !== null && res.ok && Array.isArray(res.data?.stamps);
    const batch = listed ? res.data.stamps.find((s) => normalizeBatchId(s?.batchID) === current.params.batchId) : null;
    // This list against what was read since, by the one decider (Codex
    // round 36): a newer read of the batch that differs, or failed, makes
    // this one superseded, so it decides nothing, its errors included, and
    // never ends the operation; a price is read afresh.
    const batchEntry = { key: `batch:${current.params.batchId}`, seq: listSeq, value: !listed ? null : batch ? batchFact(batch) : 'absent' };
    if (listSeq !== null && askState({ kind: current.kind, params: current.params, snapshot: [batchEntry] }, 'ask', { life: false }) !== 'valid' && !(current.kind === 'extend' && expiredIds.has(current.params.batchId))) {
      scheduleQuote(current, 0);
      return false;
    }
    if (!listed) {
      // The final check couldn't read the batch again: refused, nothing
      // spent (Codex round 36).
      if (current.finalCheck) {
        refuseApproval(current);
        return false;
      }
      // No figure stands on a read that didn't answer (Codex round 33).
      withdrawFigure(current);
      current.notice = { kind: 'node', res: answerFacts(res), label: 'Reading your storage' };
      emit();
      scheduleQuote(current);
      return false;
    }
    if (!batch) {
      failOperation(current, 'not-own-batch');
      return false;
    }
    // Drained now, or observed drained before this session's later reads
    // (a failed balance lookup shows a placeholder): refused (round 35).
    if (isExpiredStamp(batch) || expiredIds.has(current.params.batchId)) {
      failOperation(current, 'batch-expired');
      return false;
    }
    if (!Number.isInteger(batch.depth)) {
      failOperation(current, 'batch-depth-unknown');
      return false;
    }
    if (current.params.depth != null && current.params.depth <= batch.depth) {
      failOperation(current, 'size-not-larger');
      return false;
    }
    // Ant's placeholder (its balance lookup failed): not even the balance
    // is known, so nothing says it can still be topped up. No ask until a
    // read confirms it (Codex round 36); a positive balance with an
    // unconfirmed countdown is eligible. The list stays the inventory, and
    // the batch is read on its own (Codex round 64): a list that runs out
    // of time before reaching it keeps leaving its balance out. That read,
    // at the same depth and readable, stands in for the row; anything else
    // asks nothing, and after a few the purchase ends.
    let row = batch;
    let rowEntry = batchEntry;
    if (isPlaceholderStamp(batch)) {
      const single = await readOneBatch(current, batch.depth);
      if (!owns() || operation !== current || !QUOTING_PHASES.has(current.phase)) return false;
      if (!single) {
        current.unreadBatch = (current.unreadBatch ?? 0) + 1;
        if (current.unreadBatch >= MAX_UNVERIFIED) {
          failOperation(current, 'batch-unreadable');
          return false;
        }
        if (current.finalCheck) {
          refuseApproval(current);
          return false;
        }
        withdrawFigure(current);
        current.notice = { kind: 'batch-unconfirmed' };
        emit();
        scheduleQuote(current);
        return false;
      }
      row = single.stamp;
      rowEntry = { key: `batch:${current.params.batchId}`, seq: single.seq, value: batchFact(single.stamp) };
    }
    current.unreadBatch = 0;
    current.batchDepth = row.depth;
    current.batchRun = run;
    current.batchNode = askedOf;
    // The batch's state, and for a resize the room, this price stands on.
    current.batchObs = rowEntry;
    current.depthObs = { key: `depth:${current.params.batchId}`, seq: listSeq, value: String(batch.depth) };
    current.roomObs = { key: 'room', seq: listSeq, value: listHasRoom(res.data.stamps) };
    return true;
  }

  // The operation's batch read on its own (Ant's `/stamps/{id}`, a boundary
  // read like the list): the batch with its balance, at `depth`, neither
  // expired nor Ant's placeholder, with its request id; or null.
  async function readOneBatch(current, depth) {
    if (typeof api.getStamp !== 'function') return null;
    const id = current.params.batchId;
    const res = await ownList(() => api.getStamp(id, { timeoutMs: LIST_TIMEOUT_MS })).catch(() => null);
    const stamp = res?.ok && normalizeBatchId(res.data?.batchID) === id ? res.data : null;
    const seq = res?.read?.seq ?? null;
    if (!stamp || seq === null || isPlaceholderStamp(stamp) || isExpiredStamp(stamp) || stamp.depth !== depth) return null;
    return { stamp, seq };
  }
  // Whether a list read shows a batch that can take uploads: one with room,
  // or one propagating with room (the core's two passes).
  function listHasRoom(stamps) {
    return stamps.some((s) => hasRoom(s) || (isPropagatingStamp(s) && !isFullStamp(s)));
  }
  // Each read with the node it is of (Codex round 35): another node run's
  // or URL's reads say nothing of this one.
  // Each list read with its request id and the node it was asked of (Codex
  // rounds 35, 36): ordered by request, never by the clock, which only ages
  // them; another node run's or URL's reads say nothing of this one.
  function recordInventory(seq, at, room, of) {
    inventoryReads.push({ seq, at, room, of });
    inventoryReads.sort((a, b) => a.seq - b.seq);
    if (inventoryReads.length > 8) inventoryReads = inventoryReads.slice(-8);
  }
  // What the approval may say of room (Codex rounds 32 to 34): true, false
  // (a fresh read found none, nothing fresh says otherwise), or null (no
  // read, the newest failed or is old, or fresh reads disagree).
  function roomAtAsk() {
    const reads = inventoryReads.filter((read) => sameNode(read.of));
    const latest = reads.at(-1);
    if (!latest) return null;
    if (latest.room === true) return true;
    if (latest.room === null || now() - latest.at > INVENTORY_FRESH_MS) return null;
    if (reads.some((read) => read.room === true && now() - read.at <= INVENTORY_FRESH_MS)) return null;
    return false;
  }
  // A read of `wallet`'s book for an ask (the final check's): every input it
  // carries, recorded only for the node it asked; one of another wallet
  // leaves this book unknown.
  // Whether it read that book.
  async function readBook(wallet) {
    // A boundary read: every input it carries was recorded as it answered.
    const res = await api.getSettlementDeposit();
    const read = res.read;
    if (!read || !sameNode(read.of)) return false;
    const same = res.ok && isAddress(res.data?.walletAddress) && res.data.walletAddress.toLowerCase() === wallet;
    if (!same) observe(`book:${wallet}`, read.seq, undefined);
    return same && chequebookStateOf(res.data.chequebook, 'deposit') !== 'unknown';
  }
  // A read of the list for an ask (a buy's before its card, and the final
  // check's): the newest observation, recorded only for the node it asked.
  async function readInventory() {
    // A boundary read: recorded, and checked, as it answers.
    await ownList(() => api.getStamps({ timeoutMs: LIST_TIMEOUT_MS }));
  }
  // The list read again in full because a read left room or a batch
  // unconfirmed: one at a time, however many reads asked for it (round 41).
  let inventoryRefresh = null;
  function refreshInventory() {
    if (!inventoryRefresh) {
      inventoryRefresh = readInventory()
        .catch(() => {})
        .finally(() => {
          inventoryRefresh = null;
        });
    }
    return inventoryRefresh;
  }

  // ---------------------------------------------------------------------------
  // Rule 1 (Codex rounds 35, 36): every payment ask is bound to a snapshot,
  // and one decider says whether it holds.
  //
  // Every read of an input an operation depends on is an observation,
  // ordered by a monotonic request id taken when the read is asked (never a
  // clock), recorded only for the node it was asked of:
  //   - `price:<operation>`: the price of exactly this operation and its
  //     parameters (a chosen deposit apart from a top-up to the target),
  //     its cost components and exact need;
  //   - `xdai:<wallet>`, `xbzz:<wallet>`: the payer's balances;
  //   - `book:<wallet>`: its chequebook under the deposit policy (`managed:`
  //     and the shortfall to the target, `deploy:` and the target, or
  //     `unmanaged`);
  //   - `room`: whether a listed batch takes uploads;
  //   - `depth:<id>`: a batch's depth (lists, single reads, the chain, the
  //     core, and a plain extension's price, round 41);
  //   - `batch:<id>`: a batch's state (`live`, `expired`, `absent`,
  //     or `unconfirmed` for Ant's placeholder).
  // A failed read, and a verified landing, are observations too. An ask
  // (the approval card; the amount to send with its QR, Send and funding
  // link; the Nodes card's amount; the agent's figure) is built on a
  // snapshot of every input the operation depends on, and an approval keeps
  // the snapshot it approved. askState compares a snapshot with what was
  // read since, at every stage: building a price into an ask, keeping it,
  // before the panel opens, the final check after approving, while waiting
  // for funds, and right before the chain bridge's budget opens. Every
  // surface shows main's published state, so it decides for all of them.
  // ---------------------------------------------------------------------------
  // `cause` 'countdown': a rate unread because a batch's countdown was
  // (Ant's -1), never the rate read itself failing (Codex round 57).
  // The newest rate read, apart from any later failed reading (Codex round
  // 63): what a reading answering late is held to (rateConflict).
  let lastGoodRate = null;
  function observe(key, seq, value, { check = true, cause = null } = {}) {
    const prev = observations.get(key);
    if (prev && prev.seq > seq) return;
    observations.set(key, { seq, value: value === undefined ? null : value, failed: value === undefined, ...(cause ? { cause } : {}) });
    if (key === 'rate' && value !== undefined && (!lastGoodRate || lastGoodRate.seq <= seq)) lastGoodRate = { seq, value };
    if (check) checkAsk();
  }
  const decimal = (value) => (typeof value === 'string' && /^\d{1,78}$/.test(value) ? value : undefined);
  const isZero = (value) => decimal(value) !== undefined && BigInt(value) === 0n;
  const isDecimal = (value) => decimal(value) !== undefined;
  // The operation a price is of: its kind and exact parameters.
  function priceKeyOf(op) {
    if (op.kind === 'deposit') return op.params.amountPlur ? `price:deposit:${op.params.amountPlur}` : 'price:deposit:target';
    if (op.kind === 'extend') return `price:extend:${op.params.batchId}:${op.params.days ?? 0}:${op.params.depth ?? '-'}`;
    return `price:buy:${op.params.depth}:${op.params.days}`;
  }
  // A price's cost components and exact need: what Ant computed for this
  // operation, the payer included, apart from the xDAI it lacks (that
  // follows from `xdai:<wallet>` and the need, and rises as funds arrive).
  // A deposit read also carries its book's figures.
  // A chosen deposit (`book: false`) is priced on its own amount, whatever
  // the book's balance, target or shortfall (Ant v0.5.81): those aren't part
  // of its price (round 37).
  function priceValue(data, { book = true } = {}) {
    const fields = ['depth', 'days', 'amountPerChunk', 'planCostPlur', 'settlementDepositPlur', 'chequebook', ...(book ? ['depositPlur', 'targetPlur', 'shortfallPlur'] : []), 'bzzToAcquirePlur', 'swapInputWei', 'gasReserveWei', 'xdaiRequiredWei'];
    const wallet = isAddress(data?.walletAddress) ? data.walletAddress.toLowerCase() : null;
    return JSON.stringify([wallet, ...fields.map((name) => (data?.[name] === undefined ? null : String(data[name]).toLowerCase()))]);
  }
  // A chequebook as a deposit read reports it, under the deposit policy
  // (Ant v0.5.81 funding.rs): a managed book short by `shortfall`, a book
  // still to deploy (the whole target), or one Ant doesn't manage (no
  // deposit). Unread is undefined.
  function bookPolicy(data) {
    const state = chequebookStateOf(data?.chequebook, 'deposit');
    if (state === 'unknown') return undefined;
    if (data.managed === false) return 'unmanaged';
    // No book yet: the policy is known (a buy deploys it with the target);
    // the target itself only when the read gives it.
    if (state === 'absent') return decimal(data.targetPlur) ? `deploy:${data.targetPlur}` : 'deploy';
    return decimal(data.shortfallPlur) ? `managed:${data.shortfallPlur}` : undefined;
  }
  // What a chosen deposit depends on of the book: that Ant manages it, and
  // which book it is; never its balance (round 37).
  function bookEligibility(data) {
    const state = chequebookStateOf(data?.chequebook, 'deposit');
    if (state === 'unknown') return undefined;
    return `${data.managed === false ? 'unmanaged' : 'managed'}|${state === 'present' ? data.chequebook.toLowerCase() : 'none'}`;
  }
  // A batch's state as an extension depends on it: whether it still has a
  // balance (live, drained, or a balance the node couldn't read). Its depth
  // is apart (`depth:<id>`, round 41): a plain extension's price gives the
  // depth, never the balance, so it never confirms a balance a newer list
  // couldn't read.
  function batchFact(stamp) {
    if (isExpiredStamp(stamp)) return 'expired';
    if (isPlaceholderStamp(stamp)) return 'unconfirmed';
    return 'live';
  }
  // A batch as an observation: Ant's placeholder (its balance left out) is
  // a reading that says nothing of the batch, so it withholds rather than
  // contradicts (Codex round 64: a list that keeps leaving the balance out,
  // the batch read on its own, never revokes an approval on its own).
  function listedFact(stamp) {
    const fact = batchFact(stamp);
    return fact === 'unconfirmed' ? undefined : fact;
  }
  function observeDepth(seq, id, depth) {
    if (Number.isInteger(depth)) observe(`depth:${id}`, seq, String(depth), { check: false });
  }
  // A batch on the chain whose countdown Ant answers -1 (v0.5.81 stamps.rs:
  // its read of the postage price failed and counts as zero, whatever the
  // balance): the rate every price is made of is unconfirmed at that read's
  // request id, until a readable read (Codex round 44). The batch itself is
  // what its balance says: a positive one stays live. A batch gone from the
  // chain (`exists: false`) also says -1 and is apart: it is expired.
  function readsNoRate(batch) {
    return Boolean(batch) && batch.exists !== false && typeof batch.batchTTL === 'number' && batch.batchTTL < 0;
  }
  // A batch's countdown as Ant gives it (v0.5.81 stamps.rs): floor(5 x
  // balance left per chunk / price) seconds, at an integer price. The newest
  // positive one read of each batch, at its request id, Ant's placeholder
  // (no balance read) apart (Codex round 45).
  const countdowns = new Map();
  // Every countdown read of each batch too, newest first, each checked at
  // its own request id against the balance a price stands on, also one a
  // later-asked read answered before (Codex round 54), and kept for a
  // price that answers later.
  const countdownLog = new Map();
  const COUNTDOWNS_KEPT = 16;
  // A readable zero counts too (Codex round 49): Ant rounds down, so a
  // batch still usable can read 0 with a balance below a fifth of the rate;
  // never a drain on its own.
  // A present batch's -1 (its rate read failed) says nothing of how long it
  // has left (Codex round 54).
  function observeCountdown(seq, id, batch) {
    const ttl = batch?.batchTTL;
    if (isPlaceholderStamp(batch)) return;
    if (readsNoRate(batch)) observeLife(seq, id, null);
    if (!Number.isSafeInteger(ttl) || ttl < 0) return;
    observeLife(seq, id, BigInt(ttl));
    const kept = countdowns.get(id);
    if (!kept || kept.seq < seq) countdowns.set(id, { seq, ttl });
    countdownLog.set(id, [...(countdownLog.get(id) ?? []).filter((entry) => entry.seq !== seq), { seq, ttl }].sort((a, b) => b.seq - a.seq).slice(0, COUNTDOWNS_KEPT));
    checkRemaining(id);
    checkResize(id);
  }
  // How long each batch has left, for whether a top-up can still reach the
  // contract (Codex round 54): the newest reading of it, at its request id,
  // in seconds, or null where the newest couldn't say. A countdown and the
  // core's description (its explicit null: no whole block) count, and a
  // zero-day resize price's exact balance (exactBalances).
  const lives = new Map();
  // And the newest exact balance left a zero-day resize price gave of each
  // batch, at its request id (Codex round 56): seconds only at the rate
  // there is when it is judged, so a rate known later, or superseded, is
  // the one it is judged at.
  const exactBalances = new Map();
  function observeLife(seq, id, seconds) {
    const kept = lives.get(id);
    if (!kept || kept.seq < seq) lives.set(id, { seq, seconds });
  }
  // A countdown newer than the balance left a resize's price showed, that
  // no price can give from that balance: the balance moved since (a block
  // passed), so whatever stands on it is priced again. Kept at the
  // countdown's request id, also when the price answers after it.
  // So does a newer price of a resize of the batch that adds days, whatever
  // rate it was priced at, when no whole rate fits it (Codex round 47).
  function checkRemaining(id) {
    const seen = observations.get(`remaining:${id}`);
    // One older than the balance changes nothing (observe keeps the newer).
    if (!seen || seen.failed || !isDecimal(seen.value)) return;
    const balance = BigInt(seen.value);
    // (Any rate gives zero from a balance: a zero rules out none.)
    for (const countdown of countdownLog.get(id) ?? []) {
      if (countdown.ttl <= 0) continue;
      const funds = 5n * balance;
      const ttl = BigInt(countdown.ttl);
      // Some integer price p with funds / (ttl + 1) < p <= funds / ttl.
      if (funds / ttl <= funds / (ttl + 1n)) observe(`remaining:${id}`, countdown.seq, REMAINING_MOVED, { check: false });
    }
    const mixed = mixedQuotes.get(id);
    if (mixed && mixedRate(mixed, balance) === null) observe(`remaining:${id}`, mixed.seq, REMAINING_MOVED, { check: false });
    // The core's description, whatever rate (Codex round 50): some whole
    // rate must give floor(balance / rate) within the blocks it allows,
    // that is floor(balance / low) > floor(balance / (high + 1)).
    const blocks = describedBlocks(coreExpiries.get(id));
    if (blocks && !(balance / blocks[0] > balance / (blocks[1] + 1n))) observe(`remaining:${id}`, coreExpiries.get(id).seq, REMAINING_MOVED, { check: false });
    // A real stamp's amount, or the chain's value, is the balance plus the
    // chain's total paid out (zero when that read failed): never below the
    // balance (Codex round 50). Below it, the balance moved; above says
    // nothing.
    for (const bound of amountBounds.get(id) ?? []) {
      if (bound.amount < balance) observe(`remaining:${id}`, bound.seq, REMAINING_MOVED, { check: false });
    }
    // The newest list with this batch's row (Codex round 51): its amount less
    // the balance is the reply's one payout, so every row's balance follows,
    // and their countdowns must share one whole rate.
    for (const reply of listReplies) {
      const own = reply.run === nodeRun ? reply.rows.find((row) => row.id === id) : null;
      // Its own amount below the balance is an amount bound (above), kept
      // at this reply's request id whatever answered since (round 53).
      if (!own || own.amount < balance) continue;
      const payout = own.amount - balance;
      let low = 1n;
      let high = null;
      for (const { amount, ttl } of reply.rows) {
        const left = amount - payout;
        if (left < 0n) {
          high = 0n;
          break;
        }
        const five = 5n * left;
        if (five / (ttl + 1n) + 1n > low) low = five / (ttl + 1n) + 1n;
        if (ttl > 0n && (high === null || five / ttl < high)) high = five / ttl;
      }
      if (high !== null && low > high) observe(`remaining:${id}`, reply.seq, REMAINING_MOVED, { check: false });
    }
  }
  // The amount (or value) reads of each batch, with their request ids: all
  // but those a newer one at least as low makes redundant (round 53).
  const amountBounds = new Map();
  // The newest list's rows that carry the chain's figures (Codex round 51):
  // every real stamp of one reply has amount = balance + payout and a
  // countdown of floor(5 x balance / rate), with one rate and one payout
  // for the whole reply (Ant v0.5.81 stamps.rs). Placeholders, batches gone
  // from the chain, -1 and saturated figures are left out; amounts of
  // separate replies are never combined.
  // Several replies are kept (Codex round 52), newest first: one that
  // answers late is still checked on its own rows, and a price that answers
  // later still meets them.
  let listReplies = [];
  const LIST_REPLIES_KEPT = 8;
  const SATURATED = 2n ** 128n - 1n;
  function keepListRows(seq, stamps) {
    const rows = [];
    for (const stamp of stamps ?? []) {
      const id = normalizeBatchId(stamp?.batchID);
      const raw = stamp?.amount;
      const amount = toBigInt(decimal(typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw) ?? null);
      const ttl = stamp?.batchTTL;
      if (!id || amount === null || amount >= SATURATED || stamp.exists === false || isPlaceholderStamp(stamp) || !Number.isSafeInteger(ttl) || ttl < 0) continue;
      rows.push({ id, amount, ttl: BigInt(ttl) });
    }
    listReplies = [...listReplies.filter((reply) => reply.run === nodeRun && reply.seq !== seq), { seq, run: nodeRun, rows }]
      .sort((a, b) => b.seq - a.seq)
      .slice(0, LIST_REPLIES_KEPT);
  }
  // Whether one payout fits every row at `rate`: a countdown T gives a
  // balance in [ceil(T x rate / 5), ceil((T + 1) x rate / 5) - 1], and the
  // payout is the amount less it, never below zero.
  function listAdmitsRate(rows, rate) {
    let low = 0n;
    let high = null;
    for (const { amount, ttl } of rows) {
      const least = (ttl * rate + 4n) / 5n;
      const most = ((ttl + 1n) * rate + 4n) / 5n - 1n;
      if (amount - most > low) low = amount - most;
      if (high === null || amount - least < high) high = amount - least;
    }
    return high === null || low <= high;
  }
  // The rate confirmed against the newest list, in either order: one its
  // rows admit no common payout at is unconfirmed from that list.
  // Each kept reply on its own rows, never pooled (round 52); and each
  // single read's ceiling.
  function checkListRate() {
    const seen = observations.get('rate');
    if (!seen || seen.failed || !isDecimal(seen.value)) return;
    const rate = BigInt(seen.value);
    for (const reply of listReplies) {
      if (reply.run === nodeRun && reply.rows.length > 0 && !listAdmitsRate(reply.rows, rate)) observe('rate', reply.seq, undefined, { check: false });
    }
    for (const ceiling of rateCeilings) {
      if (ceiling.run === nodeRun && rate > ceiling.most) observe('rate', ceiling.seq, undefined, { check: false });
    }
  }
  // A single stamp's or a chain lookup's own reply (Codex round 52): its
  // balance is at most its amount (or value), so a positive countdown T and
  // amount A allow a rate of at most floor(5 x A / T), at its request id.
  // Each bound is checked as it arrives, whatever came since, and is
  // dropped only for a newer one at least as tight (Codex round 53).
  const BOUNDS_KEPT = 16;
  let rateCeilings = [];
  function observeRateCeiling(seq, id, batch, value) {
    const raw = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    const amount = toBigInt(decimal(raw) ?? null);
    const ttl = batch?.batchTTL;
    if (amount === null || amount >= SATURATED || batch?.exists === false || isPlaceholderStamp(batch) || !Number.isSafeInteger(ttl) || ttl <= 0) return;
    const bound = { seq, run: nodeRun, most: (5n * amount) / BigInt(ttl) };
    rateCeilings = [...rateCeilings.filter((kept) => kept.run === nodeRun), bound]
      .filter((kept, _i, all) => !all.some((other) => other.seq > kept.seq && other.most <= kept.most))
      .slice(-BOUNDS_KEPT);
    checkListRate();
  }
  function observeAmount(seq, id, batch, value) {
    const amount = toBigInt(decimal(typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value) ?? null);
    if (amount === null || batch?.exists === false || isPlaceholderStamp(batch)) return;
    // Kept as the ceilings are (round 53): a newer, higher amount never
    // hides an older, lower one.
    const all = [...(amountBounds.get(id) ?? []), { seq, amount }];
    amountBounds.set(
      id,
      all.filter((kept) => !all.some((other) => other.seq > kept.seq && other.amount <= kept.amount)).slice(-BOUNDS_KEPT)
    );
    checkRemaining(id);
  }
  // A balance left a newer countdown contradicts: no balance.
  const REMAINING_MOVED = 'moved';
  // The newest price of each batch's resize that adds days (Codex round 47):
  // (F - 1) x balance + F x days x 17,280 x rate per chunk (funding.rs).
  const mixedQuotes = new Map();
  function observeMixedQuote(seq, query, data, depthNow) {
    const perChunk = toBigInt(decimal(data?.amountPerChunk) ?? null);
    const days = toBigInt(query.days);
    const asked = Number(query.depth);
    if (perChunk === null || days === null || days <= 0n || depthNow === null || !(asked > depthNow)) return;
    const kept = mixedQuotes.get(query.batchId);
    if (!kept || kept.seq < seq) mixedQuotes.set(query.batchId, { seq, factor: 1n << BigInt(asked - depthNow), days, perChunk });
  }
  // Such a price against the rate confirmed and a batch with time left
  // (Codex round 48): at that rate its balance is (price - F x days x
  // 17,280 x rate) / (F - 1). None above zero says the batch is drained or
  // the rate is not that one: an ask on that batch is withheld until both
  // read again, never kept as a drain. Below even zero, or no whole
  // balance, the rate itself is ruled out, for every price made of it.
  function checkMixedAgainstRate(id) {
    const mixed = mixedQuotes.get(id);
    const seen = observations.get('rate');
    if (!mixed || !seen || seen.failed || !isDecimal(seen.value)) return;
    const rest = mixed.perChunk - mixed.factor * mixed.days * BLOCKS_PER_DAY * BigInt(seen.value);
    if (rest > 0n && rest % (mixed.factor - 1n) === 0n) return;
    if (rest === 0n) observe(`batch:${id}`, mixed.seq, undefined, { check: false });
    else observe('rate', mixed.seq, undefined, { check: false });
  }
  function checkMixedQuotes() {
    for (const id of mixedQuotes.keys()) checkMixedAgainstRate(id);
  }
  // The whole rate such a price implies with `balance` left, or null when
  // none does.
  function mixedRate(mixed, balance) {
    const rest = mixed.perChunk - (mixed.factor - 1n) * balance;
    const unit = mixed.factor * mixed.days * BLOCKS_PER_DAY;
    return rest > 0n && rest % unit === 0n ? rest / unit : null;
  }
  // A resize that adds days stands on its balance and its rate together
  // (`resize:<id>`, "balance:rate"): a newer such price of the batch that
  // the two can't give both moves it (Codex round 47).
  // And a newer countdown must be the pair's own, floor(5 x balance / rate)
  // (stamps.rs): one some other rate gives from that balance still moves it
  // (Codex round 48).
  function checkResize(id) {
    const seen = observations.get(`resize:${id}`);
    if (!seen || seen.failed || typeof seen.value !== 'string' || !/^\d+:\d+$/.test(seen.value)) return;
    const [balance, rate] = seen.value.split(':').map((part) => BigInt(part));
    const mixed = mixedQuotes.get(id);
    if (mixed && mixedRate(mixed, balance) !== rate) observe(`resize:${id}`, mixed.seq, REMAINING_MOVED, { check: false });
    for (const countdown of countdownLog.get(id) ?? []) {
      if (rate > 0n && BigInt(countdown.ttl) !== (5n * balance) / rate) observe(`resize:${id}`, countdown.seq, REMAINING_MOVED, { check: false });
    }
    // The core's description of the batch (Codex round 49): it expires at
    // its own clock's now plus 5 x floor(balance / price) seconds (cored
    // v0.46.0 add_batch.rs), that now within the read's dispatch and
    // answer. A pair whose time left puts that now outside the window,
    // allowing a second either side, moves; an overlap says nothing.
    const described = coreExpiries.get(id);
    if (described && rate > 0n) {
      // An explicit null is no whole block: a pair predicting one moves.
      const blocks = balance / rate;
      if (described.expires === null ? blocks > 0n : outsideRead(described, described.expires - Number(blocks * 5000n))) {
        observe(`resize:${id}`, described.seq, REMAINING_MOVED, { check: false });
      }
    }
  }
  // The newest description of each batch the core gave, with its expiry
  // (null: none, no whole block left) and the read's dispatch and answer
  // times (ms).
  const coreExpiries = new Map();
  // Whether the core's now `at` falls outside its read, a second either side.
  const outsideRead = (described, at) => at < described.from - 1000 || at > described.to + 1000;
  // The whole blocks left a description allows (its expiry less the core's
  // now, within its read): [low, high], or null.
  function describedBlocks(described) {
    if (!Number.isFinite(described?.expires)) return null;
    const low = Math.max(1, Math.ceil((described.expires - described.to - 1000) / 5000));
    const high = Math.floor((described.expires - described.from + 1000) / 5000);
    return high >= low ? [BigInt(low), BigInt(high)] : null;
  }
  // A complete read of the node's list (`stamps` null: it failed), asked
  // of `of`: room, and each batch's state by ID, the drained ones kept. A
  // failed read leaves the batch an extension targets unknown too. Checked
  // against the standing ask and approval the moment it answers.
  function observeList(seq, at, stamps, { check = true, of = nodeNow() } = {}) {
    keepListRows(seq, stamps);
    recordInventory(seq, at, stamps ? listHasRoom(stamps) : null, of);
    observe('room', seq, stamps ? listHasRoom(stamps) : undefined, { check: false });
    for (const stamp of stamps ?? []) {
      const id = normalizeBatchId(stamp?.batchID);
      if (!id) continue;
      // Drained: present, unusable, not propagating, its countdown at 0.
      if (isExpiredStamp(stamp) && stamp.exists !== false) expiredIds.add(id);
      observe(`batch:${id}`, seq, listedFact(stamp), { check: false });
      observeDepth(seq, id, stamp.depth);
      observeCountdown(seq, id, stamp);
      observeAmount(seq, id, stamp, stamp.amount);
    }
    if ((stamps ?? []).some(readsNoRate)) observe('rate', seq, undefined, { check: false, cause: 'countdown' });
    checkListRate();
    const target = operation?.kind === 'extend' ? operation.params.batchId : null;
    if (target && !stamps) observe(`batch:${target}`, seq, undefined, { check: false });
    else if (target && !stamps.some((stamp) => normalizeBatchId(stamp?.batchID) === target)) observe(`batch:${target}`, seq, 'absent', { check: false });
    if (check) checkAsk();
  }
  // Whether the node answers a list read with a query in full (round 39):
  // the bundled Ant v0.5.81 reads no query on `/stamps` and lists every
  // batch (its stamps.rs). Any other node, or another release, may answer a
  // subset.
  function ignoresListQuery() {
    return node.registryMode === 'bundled' && probe?.version === 'antd/0.5.81';
  }
  // A list that may be a subset (round 39): what it shows counts (the
  // batches listed; room, if one of them has it), never what it leaves out.
  // Without room among them, or without the batch an extension targets, the
  // ask that stands on room or that batch is withheld, never refused, and
  // the list is read again in full.
  function observePartialList(seq, stamps) {
    keepListRows(seq, stamps);
    const target = operation?.kind === 'extend' ? operation.params.batchId : null;
    for (const stamp of stamps ?? []) {
      const id = normalizeBatchId(stamp?.batchID);
      if (!id) continue;
      if (isExpiredStamp(stamp) && stamp.exists !== false) expiredIds.add(id);
      observe(`batch:${id}`, seq, listedFact(stamp), { check: false });
      observeDepth(seq, id, stamp.depth);
      observeCountdown(seq, id, stamp);
      observeAmount(seq, id, stamp, stamp.amount);
    }
    if ((stamps ?? []).some(readsNoRate)) observe('rate', seq, undefined, { check: false, cause: 'countdown' });
    checkListRate();
    const roomShown = Boolean(stamps) && listHasRoom(stamps);
    observe('room', seq, roomShown ? true : undefined, { check: false });
    // Room it shows is room for what the approval card says (round 40).
    if (roomShown) recordInventory(seq, now(), true, nodeNow());
    const targetShown = Boolean(stamps) && Boolean(target) && stamps.some((stamp) => normalizeBatchId(stamp?.batchID) === target);
    if (target && !targetShown) observe(`batch:${target}`, seq, undefined, { check: false });
    checkAsk();
    if ((!roomShown || (target && !targetShown)) && operation && !ENDED_PHASES.has(operation.phase)) void refreshInventory();
  }

  // ---------------------------------------------------------------------------
  // The read boundary's observer (node-read-boundary.js, Codex round 38).
  // Every read in main of the batch list, a batch, the wallet, the
  // chequebook or a price reaches the decider here. That includes this
  // service's own reads, Storage's, a site's, the agent's (its batch choice,
  // inspection, chain batch and diagnostic GETs), the move check's and the
  // browsing credit's. Each read takes its request id when it is dispatched
  // and names the backend it went to. Only reads of the node this service
  // runs now are kept. Each one is checked against the standing ask and
  // approval the moment it answers, before its caller does anything else.
  // ---------------------------------------------------------------------------
  // The pricing read the operation's own requote is dispatching now. Its
  // answers withdraw a standing figure they contradict at once, without
  // taking over the pricing that asked for them: that goes on with the same
  // answer (Codex round 38).
  let dispatchingFor = null;
  function ownedRead(read, call) {
    dispatchingFor = read;
    try {
      return call();
    } finally {
      dispatchingFor = null;
    }
  }
  // The own pricing read whose answer is being recorded now, if any.
  let recordingFor = null;
  function beginRead({ url = null } = {}) {
    return { seq: nextObs(), at: now(), of: { nodeRun, registryMode: node.registryMode, url }, own: dispatchingFor };
  }
  // The book a chequebook balance read is reconciled against: the newest
  // deposit read of this node run that names a managed book and its target.
  let bookBasis = null;
  // The newest chequebook address read of this node run.
  let bookAddressRead = null;
  function recordRead(read, route, answer) {
    if (disposed || !read || !sameNode(read.of)) return;
    recordingFor = read.own ?? null;
    try {
      recordAnswer(read, route, answer);
    } catch (err) {
      // An answer that couldn't be recorded may contradict the figure:
      // withheld until a readable read (round 39).
      log.warn(`[PublishSetup] a read's answer couldn't be recorded: ${err.message}`);
      withholdFigure();
    } finally {
      recordingFor = null;
    }
  }
  // The standing figure goes until a price is read again.
  function withholdFigure() {
    const current = operation;
    if (!current || current.phase !== 'awaiting-funds') return;
    withdrawFigure(current);
    current.notice = { kind: 'figures-unconfirmed' };
    emit();
    scheduleQuote(current);
  }
  // The payer an ask stands on now, or null.
  const establishedPayer = () => {
    const payer = operation?.quote?.walletAddress ?? account?.walletAddress ?? null;
    return isAddress(payer) ? payer.toLowerCase() : null;
  };
  function recordAnswer(read, route, answer) {
    const data = answer.ok ? answer.data : null;
    switch (route.name) {
      case 'stamps':
        // A complete list: room by the same calculation as every other
        // list, and each batch's state. One with a query may be a subset,
        // unless this node is known to ignore the query (round 39).
        if (route.partial && !ignoresListQuery()) observePartialList(read.seq, Array.isArray(data?.stamps) ? data.stamps : null);
        else observeList(read.seq, read.at, Array.isArray(data?.stamps) ? data.stamps : null, { of: read.of });
        return;
      case 'stamp':
        // One batch says only what it is, never whether the list has room.
        recordOneBatch(read.seq, route.id, data && normalizeBatchId(data.batchID) === route.id ? data : null);
        return;
      case 'chainBatch':
        if (data) recordChainBatch(read.seq, route.id, data);
        else if (!antStorageApi.isStorageRouteMissing(answer)) {
          // The batch named isn't on the chain (Ant's own 404): withdrawn and
          // read again, never a drain (round 39). Any other failure (a 500 or
          // 504 of the lookup) leaves that batch unconfirmed until a readable
          // read (round 40).
          observe(`batch:${route.id}`, read.seq, answer.status === 404 ? 'chain-absent' : undefined);
        }
        return;
      case 'chainState':
        // A failed read of the rate leaves it unconfirmed until a readable
        // price or chain state (round 40).
        if (data) recordRate(read.seq, data.currentPrice);
        else if (!antStorageApi.isStorageRouteMissing(answer)) observe('rate', read.seq, undefined);
        return;
      case 'coreBatch':
        if (data) recordCoreBatch(read.seq, route.id, data, read.at);
        return;
      case 'quote':
        recordPrice(read.seq, route.query, answer);
        return;
      case 'deposit':
        recordDeposit(read.seq, route.query, answer);
        return;
      case 'wallet':
        recordWallet(read.seq, data);
        return;
      case 'chequebookAddress':
        if (data) recordBookAddress(read.seq, data);
        // A failed address read (round 46): not the node's word on its book.
        else if (!antStorageApi.isStorageRouteMissing(answer)) recordAddressFailure(read.seq);
        return;
      case 'chequebookBalance':
        recordBookBalance(read.seq, data, answer);
        return;
      // The node's status (its `settlement`) and its settlement state on its
      // own (flat) name the book the node's settlement runs on: a positive
      // address counts as an address read (Codex round 48). Neither's null,
      // nor any cached amount, says anything.
      case 'node':
      case 'settlementSwap': {
        const named = route.name === 'node' ? data?.settlement?.chequebook : data?.chequebook;
        if (isAddress(named)) recordBookAddress(read.seq, { chequebookAddress: named });
        return;
      }
      default:
    }
  }
  // The price key a quote's parameters name.
  function quoteKey({ batchId, depth, days }) {
    if (batchId) return `price:extend:${batchId}:${days}:${depth ?? '-'}`;
    return depth !== null ? `price:buy:${depth}:${days}` : null;
  }
  function recordOneBatch(seq, id, stamp) {
    if (stamp && isExpiredStamp(stamp) && stamp.exists !== false) expiredIds.add(id);
    if (stamp) observeDepth(seq, id, stamp.depth);
    if (stamp) observeCountdown(seq, id, stamp);
    if (stamp) observeAmount(seq, id, stamp, stamp.amount);
    if (stamp) observeRateCeiling(seq, id, stamp, stamp.amount);
    if (readsNoRate(stamp)) observe('rate', seq, undefined, { check: false, cause: 'countdown' });
    observe(`batch:${id}`, seq, stamp ? listedFact(stamp) : undefined, { check: false });
    // Checked once, whichever of its facts was the newest (Codex round 51).
    checkAsk();
  }
  // A batch as the chain holds it (the agent's inspection). If it disagrees
  // with the list (another depth; no time left as the chain counts it, or a
  // countdown it can't say, -1), the ask that stands on that batch is
  // withdrawn and the batch is read again. It is never taken as a permanent
  // drain: the chain's countdown is rounded down, -1 is unknown, and a
  // failed read says nothing.
  function recordChainBatch(seq, id, data) {
    const ttl = data.batchTTL;
    if (normalizeBatchId(data.batchID) !== id || typeof ttl !== 'number' || !Number.isFinite(ttl) || !Number.isInteger(data.depth)) return;
    observeDepth(seq, id, data.depth);
    // Its -1 is the same failed price read (stamps.rs, the single batch's
    // lookup): the rate unconfirmed too. Its balance there is not apart from
    // the chain's total, so the batch stays unconfirmed as well.
    if (ttl < 0) observe('rate', seq, undefined, { check: false, cause: 'countdown' });
    observeCountdown(seq, id, data);
    observeAmount(seq, id, data, data.value);
    observeRateCeiling(seq, id, data, data.value);
    observe(`batch:${id}`, seq, ttl > 0 ? 'live' : 'chain-unconfirmed', { check: false });
    // Checked once, whichever of its facts was the newest: a newer list of
    // the batch leaves its failed rate standing (Codex round 51).
    checkAsk();
  }
  // What the core read of one batch on Gnosis for a site's add (round 39):
  // the batch gone, or no balance left, or its depth there. Like the chain
  // read, a disagreement with the list withdraws the ask that stands on the
  // batch and has it read again; it is never kept as a drain, and one batch
  // says nothing of room.
  function recordCoreBatch(seq, id, { verdict, depth, expiresAt }, from = now()) {
    if (verdict === 'expired') observe(`batch:${id}`, seq, 'core-expired', { check: false });
    else if (verdict === 'absent') observe(`batch:${id}`, seq, 'core-absent', { check: false });
    // The core couldn't read the batch on Gnosis (round 41): unconfirmed
    // until a readable read.
    else if (verdict === 'unreadable') observe(`batch:${id}`, seq, undefined, { check: false });
    else if (verdict === 'live' && Number.isInteger(depth)) {
      observeDepth(seq, id, depth);
      // An explicit null: no whole block left (round 50), apart from an
      // expiry that is missing or not one.
      const expires = expiresAt === null ? null : typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
      if (expires === null || Number.isFinite(expires)) {
        const kept = coreExpiries.get(id);
        const described = { seq, from, to: now(), expires };
        if (!kept || kept.seq < seq) coreExpiries.set(id, described);
        // How long it has left at the least (round 54): none for the
        // explicit null, else its fewest whole blocks.
        const blocks = expires === null ? [0n] : describedBlocks(described);
        if (blocks) observeLife(seq, id, blocks[0] * 5n);
        checkRemaining(id);
        checkResize(id);
      }
      observe(`batch:${id}`, seq, 'live', { check: false });
    }
    // Checked once, whichever of its facts was the newest (Codex round 51).
    checkAsk();
  }
  // A quote: exactly that purchase's price, and the payer's balances. A
  // failed one leaves that price unconfirmed, at its request id (round 38).
  // An RPC outage or a 502 is only a price that didn't come; Ant's own 404
  // for an extension's batch is the chain's word on that batch (round 40). Shared evidence counts whichever
  // option was priced (round 39): the payer's balances (also for a query
  // that names no one purchase), the postage rate a buy's or a plain
  // extension's amount per chunk is made of, and a buy's settlement
  // deposit, which is the same for every plan.
  function recordPrice(seq, query, answer) {
    const key = query ? quoteKey(query) : null;
    if (!answer.ok || !answer.data) {
      if (!key || antStorageApi.isStorageRouteMissing(answer)) return;
      // An extension's price that the node refuses because the chain has no
      // such batch (Ant's own 404, "batch not found on chain") is the
      // chain's word on that batch, whatever duration was asked: the ask
      // that stands on it is withdrawn and the batch read again, never
      // refused, as a lagging chain backend can say so too (round 40). Any
      // other failure is that price's alone.
      observe(key, seq, undefined, { check: false });
      if (query.batchId && answer.status === 404) observe(`batch:${query.batchId}`, seq, 'chain-absent', { check: false });
      // Ant's own 502 names the read that failed first (funding.rs): the
      // postage rate every price is made of, or the requested batch (its
      // owner and depth, or a resize's balance). That input is unconfirmed
      // at this price's request id, whatever option was priced, until a
      // readable read (round 42).
      // Ant's own 400 for a resize to the depth the batch already has, or
      // below (funding.rs resize_delta): the batch's depth on the chain,
      // bound to the batch and the depth asked (Codex round 49).
      if (answer.status === 400 && isAntAnswer(answer) && query.batchId && query.depth !== null) {
        const told = /^new depth (\d+) must be greater than the batch's depth (\d+)$/.exec(answer.data.message);
        if (told && told[1] === query.depth) observeDepth(seq, query.batchId, Number(told[2]));
      }
      if (answer.status === 502 && isAntAnswer(answer)) {
        const said = answer.data.message;
        if (said.startsWith('read storage price:')) observe('rate', seq, undefined, { check: false });
        if (query.batchId && (said.startsWith('read batch:') || said.startsWith('read storage balance:'))) observe(`batch:${query.batchId}`, seq, undefined, { check: false });
        if (said.startsWith('read swap price:')) observe('pool', seq, undefined, { check: false });
      }
      checkAsk();
      return;
    }
    const { data } = answer;
    observeSwap(seq, data);
    if (key) {
      observe(key, seq, priceValue(data), { check: false });
      shortPriceSeen(key, data);
      // A resize priced with no added days at no cost at all: its top-up is
      // the batch's balance times a positive factor (funding.rs), so the
      // balance is zero. The batch can't be paid for until a list confirms
      // it again (round 42).
      if (query.batchId && query.depth !== null && query.days === '0' && isZero(data.amountPerChunk) && isZero(data.planCostPlur)) {
        observe(`batch:${query.batchId}`, seq, 'drained', { check: false });
      }
      // Any resize's price gives the batch's depth now, and one with no added
      // days its remaining balance, whatever size it asks (Codex round 44):
      // a depth that differs from the list withdraws the ask on that batch,
      // and a balance that differs the ask of any size of it that stands on
      // its balance. One that fits no batch leaves the balance unconfirmed.
      if (query.batchId && query.depth !== null) {
        const facts = resizeFacts(query, data);
        if (facts.depth !== null) observeDepth(seq, query.batchId, facts.depth);
        if (query.days === '0') {
          observe(`remaining:${query.batchId}`, seq, facts.remaining ?? undefined, { check: false });
          // The exact balance left is how long the batch has left too, at
          // the rate there is when that is judged (Codex rounds 55, 56).
          if (facts.remaining !== null) {
            const kept = exactBalances.get(query.batchId);
            if (!kept || kept.seq < seq) exactBalances.set(query.batchId, { seq, balance: BigInt(facts.remaining) });
          }
        } else observeMixedQuote(seq, query, data, facts.depth);
        checkRemaining(query.batchId);
        checkResize(query.batchId);
        checkMixedAgainstRate(query.batchId);
      }
      const rate = rateOf(query, data);
      // A plain price's rate overlapping a newer reading of another rate is
      // a conflict too (Codex round 61).
      if (rate !== undefined && !rateConflict(seq, rate)) {
        observe('rate', seq, rate, { check: false });
        // A resize price that answered first, against this rate (round 48),
        // and a list (round 51).
        checkMixedQuotes();
        checkListRate();
      }
      if (!query.batchId) observePlanDeposit(seq, data);
      // A plain extension's price gives the batch's depth on the chain, any
      // duration's (a resize's gives the depth asked for): one that differs
      // from the list withdraws the ask on that batch, which is read again
      // (round 40). Only its depth: the price never reads the balance
      // (round 41).
      if (query.batchId && query.depth === null) observeDepth(seq, query.batchId, data.depth);
    }
    observeWallet(seq, data.walletAddress, data.walletXdaiWei, data.walletBzzPlur);
    checkAsk();
  }
  // The pool's price, shared by every price that acquires xBZZ (round 43):
  // the xDAI a price swaps for exactly the xBZZ it acquires, whatever it
  // prices. Two prices acquiring the same quantity must swap the same input;
  // a newer one that differs says the pool moved. Prices that acquire
  // nothing don't depend on it.
  // Two prices acquiring different quantities must fit one pool price too
  // (Codex round 44): where they can't, the older one's swap is moved at the
  // newer one's request id, and whatever stands on it is priced again.
  function observeSwap(seq, data) {
    const quantity = decimal(data?.bzzToAcquirePlur);
    if (quantity === undefined || BigInt(quantity) === 0n) return;
    const input = decimal(data.swapInputWei);
    observe(`swap:${quantity}`, seq, input, { check: false });
    observe('pool', seq, 'read', { check: false });
    // Compared only as the newest reading of its quantity.
    if (input === undefined || observations.get(`swap:${quantity}`).seq !== seq) return;
    for (const [key, seen] of [...observations]) {
      if (!key.startsWith('swap:') || key === `swap:${quantity}` || seen.failed || !isDecimal(seen.value)) continue;
      if (onePoolPrice(BigInt(key.slice('swap:'.length)), BigInt(seen.value), BigInt(quantity), BigInt(input))) continue;
      if (seen.seq < seq) observe(key, seq, SWAP_MOVED, { check: false });
      else observe(`swap:${quantity}`, seen.seq, SWAP_MOVED, { check: false });
    }
  }
  // An older swap a newer one of another quantity contradicts: no input.
  const SWAP_MOVED = 'moved';
  // Whether two swaps can come from one pool price (Ant v0.5.81 funding.rs):
  // each input is floor(fair x 105 / 100), its fair value floor(p x q) at
  // the pool's price p. An input gives its fair value as a range, and that
  // range the prices p it allows; the two must share one.
  function onePoolPrice(q1, input1, q2, input2) {
    const fair = (input) => [(input * 100n + 104n) / 105n, (input * 100n + 99n) / 105n];
    const [low1, high1] = fair(input1);
    const [low2, high2] = fair(input2);
    if (low1 > high1 || low2 > high2) return false;
    // p x q1 in [low1, high1 + 1) and p x q2 in [low2, high2 + 1).
    return low1 * q2 < (high2 + 1n) * q1 && low2 * q1 < (high1 + 1n) * q2;
  }
  // A zero-day resize's rate and its balance-and-rate pair (Codex round
  // 56): the rate entry at the confirmed reading's own request id; the pair
  // observed and bound at the price's, checked against every countdown
  // (checkResize). Entries are added to `entries` when given.
  // Generalized (round 57): a resize adding days prices its balance at the
  // rate it was priced on (rateAtDispatch); a zero-day one at `rate`, the
  // reading it is bound to (the contract's own, round 57, so a newer
  // reading of another rate supersedes it).
  function bindResizePair(current, entries, priceSeq, data, rate) {
    const id = current.params.batchId;
    const adds = Number(current.params.days) > 0;
    const at = adds ? current.rateAtDispatch : rate;
    const confirmed = Boolean(at) && !at.failed && isDecimal(at.value);
    const left = !confirmed ? null : adds ? mixedRemaining(current, data) : resizeFacts({ depth: current.params.depth, days: '0' }, data).remaining;
    const pair = left !== null ? `${left}:${at.value}` : null;
    if (pair !== null && priceSeq !== null) {
      if (adds) observe(`remaining:${id}`, priceSeq, left, { check: false });
      observe(`resize:${id}`, priceSeq, pair, { check: false });
      checkRemaining(id);
      checkResize(id);
    }
    if (!entries) return pair;
    if (!adds) {
      entries.push(confirmed ? { key: 'rate', seq: at.seq, value: at.value } : { key: 'rate', seq: -1, value: null });
      entries.push({ key: `resize:${id}`, seq: priceSeq, value: pair, own: true });
    }
    return pair;
  }
  // The rate a resize's approval is bound to: its approved snapshot's rate
  // entry (a zero-day resize), or the rate it was priced on (adding days).
  function boundRate(current) {
    if (Number(current.params.days) > 0) return current.rateAtDispatch;
    return (current.approvedSnapshot ?? current.snapshot ?? []).find((entry) => entry.key === 'rate') ?? null;
  }
  // The balance per chunk a resize leaves the batch (Codex round 52): Ant
  // tops it up first and increaseDepth then divides it by the growth
  // factor, so what is left is the balance now, plus the added days at the
  // rate it was priced on. Null where the price fits no balance.
  function grownBalance(params, data, current = null) {
    const adds = Number(params.days) > 0;
    const left = adds ? (current ? mixedRemaining(current, data) : null) : resizeFacts({ depth: params.depth, days: '0' }, data).remaining;
    if (left === null) return null;
    return BigInt(left) + (adds ? BigInt(params.days) * BLOCKS_PER_DAY * BigInt(current.rateAtDispatch.value) : 0n);
  }
  // The floor read is an observation like any other (Codex round 53): its
  // request id is taken as it goes, `floor` keeps what it read (or that it
  // failed), and its price is a reading of the shared rate (the chain's,
  // whichever node), recorded and checked as a numeric chain state is. The
  // price counts the moment it answers, read or failed, whatever becomes of
  // the minimum (Codex round 54); a floor takes both.
  // With a `batchId`, the floor also carries its block and that batch's
  // balance left at it (`block`, `remaining`; null where unread).
  async function readFloor(batchId = null) {
    const seq = nextObs();
    const calls = await Promise.resolve()
      .then(() => (batchId ? readPostageFloor({ batchId }) : readPostageFloor()))
      .catch(() => null);
    const word = (value) => Promise.resolve(value).then((read) => (typeof read === 'bigint' ? read : null), () => null);
    // Either word failing leaves the floor unread at once, whatever the
    // other call is doing (Codex round 55).
    const required = (read) => {
      if (read === null) observe('floor', seq, undefined);
      return read;
    };
    const pricing = word(calls?.price).then((price) => {
      if (price === null) observe('rate', seq, undefined, { check: false });
      else recordRate(seq, price.toString());
      return required(price);
    });
    // A batch's balance (or the block) it can't read withdraws the funding
    // figure of a resize of that batch at once (Codex round 63): no answer
    // of the other calls can make its price usable.
    const tagged = (value) => {
      if (batchId && value === null) balanceUnread(batchId);
      return value;
    };
    const remainingRead = batchId ? word(calls?.remaining).then(tagged) : word(calls?.remaining);
    // A standing transfer checked as soon as the balance and the rate it
    // needs answer (Codex round 64), whatever the minimum is doing.
    if (batchId) {
      // With no days added the rate isn't part of the cost (Codex round 65):
      // the balance alone decides, as soon as it answers.
      void remainingRead.then((left) => {
        if (left !== null && !(Number(operation?.params?.days) > 0)) transferAtBalance(batchId, 1n, left);
      });
      void Promise.all([pricing, remainingRead]).then(([rate, left]) => {
        if (rate !== null && left !== null) {
          transferAtBalance(batchId, rate, left);
          lifeAtBalance(batchId, rate, left);
        }
      });
    }
    const [minimum, price, block, remaining] = await Promise.all([word(calls?.minimum).then(required), pricing, batchId ? word(calls?.block).then(tagged) : word(calls?.block), remainingRead]);
    const floor = minimum !== null && price !== null ? { minimum, price, seq, block, remaining } : null;
    // The batch's balance on chain at a known block is how long it has left
    // too (Codex round 60), at its request id like any exact balance.
    if (batchId && remaining !== null) {
      const kept = exactBalances.get(batchId);
      if (!kept || kept.seq < seq) exactBalances.set(batchId, { seq, balance: remaining });
    }
    if (floor) observe('floor', seq, `${minimum}:${price}`);
    return { seq, floor, price, remaining };
  }
  // A resize of `batchId` waiting for funds whose balance on the chain, or
  // the block it is read at, couldn't be read: its figure withdrawn now,
  // saying so; pricing reads it again (Codex round 63).
  // A resize of `batchId` showing an amount to send, checked against a
  // floor read's balance and rate as soon as they answer (Codex round 64):
  // a wallet that covers the cost there has nothing to send, withdrawn now
  // while its pricing finishes; one still short there shows the smaller
  // transfer, an advisory estimate (round 66: withdrawing it instead, a
  // resize whose every price samples a block before its floor read never
  // showed anything to send).
  function transferAtBalance(batchId, rate, remaining) {
    const current = operation;
    if (!current || current.kind !== 'extend' || current.params?.depth == null || current.params.batchId !== batchId || current.phase !== 'awaiting-funds' || !current.quote || !current.quoteData) return;
    if (!atFloorEstimate(current, current.quote, current.quoteData, { price: rate, remaining })) return;
    withdrawFigure(current);
    current.notice = { kind: 'price-rechecking' };
    emit();
  }
  // The transfer at the floor's balance (transferAtFloor) applied to the
  // figure `quote` shows: true where the wallet covers the cost there
  // (nothing to send: the caller withdraws); a smaller transfer replaces
  // the figure in place, published by the caller's next push (or at once
  // here, for a standing one).
  function atFloorEstimate(current, quote, data, floor) {
    const need = transferAtFloor(current, data, floor);
    if (need === null) return false;
    if (need === 0n) return true;
    const atFloor = roundUpToCent(need.toString());
    if (BigInt(atFloor.wei) >= BigInt(quote.send.wei)) return false;
    quote.xdaiToSendWei = need.toString();
    quote.send = atFloor;
    if (current.quote === quote && current.phase === 'awaiting-funds') emit();
    return false;
  }
  // A plain extension of `batchId` showing an amount to send whose
  // balance on the chain, at the rate read with it, says it can't outlive
  // the top-up: withdrawn now, whatever the minimum is still doing (Codex
  // round 66); its pricing decides.
  function lifeAtBalance(batchId, rate, remaining) {
    const current = operation;
    if (!current || current.kind !== 'extend' || current.params?.depth != null || current.params.batchId !== batchId || current.phase !== 'awaiting-funds' || !current.quote) return;
    if ((5n * remaining) / (rate > 0n ? rate : 1n) >= lifeCutoff(current.quoteData ?? current.quote)) return;
    withdrawFigure(current);
    current.notice = { kind: 'batch-life-rechecking' };
    emit();
  }
  function balanceUnread(batchId) {
    const current = operation;
    if (!current || current.kind !== 'extend' || current.params.batchId !== batchId || current.phase !== 'awaiting-funds' || !current.quote) return;
    withdrawFigure(current);
    current.notice = { kind: 'chain-balance-unconfirmed' };
    emit();
  }
  // Whether that balance clears the contract's floor once the resize lands,
  // as Ant checks its own dilute: a minute (12 blocks) of payout at the
  // contract's price off it, and 1/256 of headroom on the floor, which a
  // price update can raise. 'clears', 'below', 'unknown' (the floor or the
  // balance unread), or 'rate-moved': a resize adding days priced at
  // another rate than the contract's now, so its balance and days are
  // priced again before either verdict counts (Codex round 53).
  function floorVerdict(params, data, current, floor) {
    if (!floor) return 'unknown';
    const rate = floor.price > 1n ? floor.price : 1n;
    if (Number(params.days) > 0 && current?.rateAtDispatch) {
      // A rate unread when it was priced: no verdict (Codex round 59).
      if (current.rateAtDispatch.failed || !isDecimal(current.rateAtDispatch.value)) return 'unknown';
      if (BigInt(current.rateAtDispatch.value) !== rate) return 'rate-moved';
    }
    // A newer reading of another rate than this floor's (Codex round 57):
    // the floor is superseded, so it is priced again before either verdict.
    const seen = observations.get('rate');
    if (Number.isInteger(floor.seq) && seen && !seen.failed && seen.seq > floor.seq && seen.value !== rate.toString()) return 'rate-moved';
    const balance = grownBalance(params, data, current);
    if (balance === null) return 'unknown';
    return clearsFloor(balance, `${floor.minimum}:${floor.price}`) ? 'clears' : 'below';
  }
  function clearsFloor(balance, value) {
    const [minimum, price] = String(value).split(':');
    if (!isDecimal(minimum) || !isDecimal(price)) return false;
    return balance - BigInt(price) * 12n >= BigInt(minimum) + BigInt(minimum) / 256n;
  }
  // Whether the batch would run out before a top-up reaches the contract
  // (Codex round 53): Ant approves the token and only then tops up, each a
  // block at least, after a swap when the price needs one, and topUp
  // refuses a batch already spent; a swap or a deposit the price needs
  // goes first, a block each. On the newest countdown read of it, with a
  // minute (12 blocks) of margin. 'late', 'ok', or 'unknown' where nothing
  // says (Codex round 54): on the newest reading of its time left (lives),
  // a -1 or no reading being no evidence it lasts; and for a resize adding
  // days, on the balance its own price implies at its rate too, which
  // stands as evidence where the newest reading says nothing.
  // A plain extension's two readings, both readable, must agree (Codex
  // round 66): Ant's list and Freedom's chain reads can come from heads
  // apart either way, so neither outranks the other by its request id.
  // Both clearing the cutoff is 'ok', both short 'late'; disagreeing,
  // 'unknown' until both are read again (lifeDisagrees says which).
  const EXTEND_MARGIN_BLOCKS = 12;
  function lifeVerdict(current, data) {
    const cutoff = lifeCutoff(data);
    const rate = current.rateAtDispatch;
    const mixed = Number(current.params.days) > 0 && current.params.depth != null && rate && !rate.failed && data ? mixedRemaining(current, data) : null;
    const own = mixed === null ? null : (5n * BigInt(mixed)) / BigInt(rate.value);
    if (own !== null && own < cutoff) return 'late';
    let { list: life, chain } = lifeReadings(current);
    if (current.params.depth == null && life?.seconds != null && chain?.seconds != null) {
      const [listLate, chainLate] = [life.seconds < cutoff, chain.seconds < cutoff];
      if (listLate !== chainLate) return 'unknown';
      return listLate ? 'late' : 'ok';
    }
    if (chain && (!life || chain.seq > life.seq)) life = chain;
    if (life && life.seconds !== null) return life.seconds < cutoff ? 'late' : 'ok';
    return own !== null ? 'ok' : 'unknown';
  }
  // A batch's time left by its newest countdown (lives) and by its newest
  // exact balance on the chain at the rate read (exactBalances).
  function lifeReadings(current) {
    const list = lives.get(current.params.batchId) ?? null;
    const exact = exactBalances.get(current.params.batchId);
    const seen = observations.get('rate');
    const chain = exact ? { seq: exact.seq, seconds: seen && !seen.failed ? (5n * exact.balance) / BigInt(seen.value) : null } : null;
    return { list, chain };
  }
  function lifeDisagrees(current, data) {
    if (current.kind !== 'extend' || current.params.depth != null) return false;
    const { list, chain } = lifeReadings(current);
    if (list?.seconds == null || chain?.seconds == null) return false;
    const cutoff = lifeCutoff(data);
    return list.seconds < cutoff !== chain.seconds < cutoff;
  }
  // A resize that adds days (Ant v0.5.81 funding.rs): its amount per chunk
  // is (F - 1) x balance left + F x days x 17,280 x rate, F = 2^(depth
  // added); at the rate it was priced on, the balance left. Null where it
  // fits no whole balance above zero (Codex round 46).
  function mixedRemaining(current, data) {
    const baseline = current.rateAtDispatch;
    const perChunk = toBigInt(decimal(data?.amountPerChunk) ?? null);
    if (!baseline || baseline.failed || perChunk === null || !Number.isInteger(current.batchDepth) || !(current.params.depth > current.batchDepth)) return null;
    const factor = 2n ** BigInt(current.params.depth - current.batchDepth);
    const days = factor * BigInt(current.params.days) * BLOCKS_PER_DAY * BigInt(baseline.value);
    if (perChunk <= days || (perChunk - days) % (factor - 1n) !== 0n) return null;
    return ((perChunk - days) / (factor - 1n)).toString();
  }
  // Whether a resize adding days was priced on the confirmed rate (Codex
  // round 59). Its amount gives no rate of its own: Ant reads lastPrice and
  // remainingBalance in separate calls at the latest block, so a lagging
  // read of an older rate prices fewer days for less, which no ceiling can
  // tell from decay. Checked against the floor read's own block instead:
  // there the batch's balance per chunk R and the rate r (the confirmed
  // one, or floorVerdict says the rate moved) are read on chain, and the
  // price must be (F - 1)(R + k r) + F x days x 17,280 x r for a whole
  // number of blocks k from the read before the price to that block, with
  // a minute of blocks either side (Codex round 60: the node's reads and
  // Freedom's can come from sources whose heads differ by a few blocks;
  // the minute is the margin the time-left check keeps, and a lagging
  // rate fits it only where what it leaves out is a whole number of blocks
  // within it). Past that, a few tries end the purchase (MAX_UNVERIFIED).
  const HEAD_SKEW_BLOCKS = 12n;
  function mixedExact(current, data, floor, before) {
    const perChunk = toBigInt(decimal(data?.amountPerChunk) ?? null);
    if (!floor || typeof floor.block !== 'bigint' || typeof floor.remaining !== 'bigint' || typeof before !== 'bigint' || perChunk === null) return false;
    if (!Number.isInteger(current.batchDepth) || !(current.params.depth > current.batchDepth)) return false;
    const factor = 2n ** BigInt(current.params.depth - current.batchDepth);
    const rate = floor.price;
    const step = (factor - 1n) * rate;
    if (step <= 0n) return false;
    const residual = perChunk - (factor - 1n) * floor.remaining - factor * BigInt(current.params.days) * BLOCKS_PER_DAY * rate;
    if (residual % step !== 0n) return false;
    const blocks = residual / step;
    return blocks >= -HEAD_SKEW_BLOCKS && blocks <= floor.block - before + HEAD_SKEW_BLOCKS;
  }
  // A resize adding days whose price didn't check out (mixedExact): priced
  // again, and after this many the purchase ends, nothing paid: in a row
  // while pricing, or in all right before paying (Codex round 61: a pricing
  // pass that checks out, with its wider span between the two reads, says
  // nothing of the next payment's, so it resets none of those).
  const MAX_UNVERIFIED = 3;
  // Whether a resize adding days may go on with this price: true when it
  // checked out; false when it didn't (counted, and the purchase ended once
  // there were too many). `dispatch`: the check right before paying.
  // A zero-day resize's price against that block's balance the same way
  // (zeroDayCurrent, Codex round 63), ending as 'balance-unverifiable'.
  function verifiedPrice(current, data, floor, before, { dispatch = false } = {}) {
    const adds = Number(current.params.days) > 0;
    const key = dispatch ? 'unverifiedAtDispatch' : 'unverified';
    if (adds ? mixedExact(current, data, floor, before) : zeroDayCurrent(current, data, floor)) {
      if (!dispatch) current.unverified = 0;
      return true;
    }
    current[key] = (current[key] ?? 0) + 1;
    if (current[key] >= MAX_UNVERIFIED) failOperation(current, adds ? 'price-unverifiable' : 'balance-unverifiable');
    return false;
  }
  // Whether the wallet, at the floor read's block, already holds what the
  // resize costs there and the gas reserve (Codex round 61; transferAtFloor
  // now): a price sampled
  // a block or so earlier can say it's short by that block's rent when, by
  // the time it would be shown as what to send, nothing is. The cost at
  // that block: (F - 1) x the balance read + F x days x 17,280 x the rate,
  // per chunk at the batch's depth now.
  // Round 62: or holds the gas reserve and what the smaller swap for the
  // xBZZ it still lacks there could cost, at the pool price the price's own
  // swap allows (its quantity and input, the same integer rules as
  // onePoolPrice); a swap at least the price's own leaves the price's
  // figure standing.
  // Round 63: more generally, the transfer at that block: the gas reserve
  // and any smaller swap, less what the wallet holds (zero where it covers
  // it). Null where it doesn't apply, or a swap at least the price's own
  // leaves the price's figure standing.
  function transferAtFloor(current, data, floor) {
    if (!floor || typeof floor.remaining !== 'bigint' || !Number.isInteger(current.batchDepth) || !(current.params.depth > current.batchDepth)) return null;
    const bzz = toBigInt(decimal(data?.walletBzzPlur) ?? null);
    const xdai = toBigInt(decimal(data?.walletXdaiWei) ?? null);
    const reserve = toBigInt(decimal(data?.gasReserveWei) ?? null);
    if (bzz === null || xdai === null || reserve === null) return null;
    const factor = 2n ** BigInt(current.params.depth - current.batchDepth);
    const rate = floor.price > 1n ? floor.price : 1n;
    const perChunk = (factor - 1n) * floor.remaining + factor * BigInt(current.params.days ?? 0) * BLOCKS_PER_DAY * rate;
    const lacking = perChunk * 2n ** BigInt(current.batchDepth) - bzz;
    let swap = 0n;
    if (lacking > 0n) {
      const quantity = toBigInt(decimal(data?.bzzToAcquirePlur) ?? null);
      const input = toBigInt(decimal(data?.swapInputWei) ?? null);
      if (quantity === null || input === null || quantity <= 0n || lacking >= quantity) return null;
      swap = leastSwapInput(quantity, input, lacking);
    }
    return reserve + swap > xdai ? reserve + swap - xdai : 0n;
  }
  // The least input a swap of `q` can take at a pool price that gave
  // `input` for `quantity` (onePoolPrice's rules: input = floor(fair x
  // 105 / 100), fair = floor(p x q)).
  function leastSwapInput(quantity, input, q) {
    const low = (input * 100n + 104n) / 105n;
    // p >= low / quantity, so p x q >= low x q / quantity.
    const fair = (low * q) / quantity;
    return (fair * 105n) / 100n;
  }
  // Whether a zero-day resize's price still stands on the batch's balance
  // read at the floor's block (Codex round 62): its amount is (F - 1) x the
  // balance it sampled, which must not be materially below the balance
  // there (more than the head difference mixedExact allows, in blocks'
  // rent): someone else's top-up since asks for a fresh price, and above
  // the approval, another decision. A lower balance there (decay) is
  // ordinary.
  function zeroDayCurrent(current, data, floor) {
    if (!floor || typeof floor.remaining !== 'bigint') return false;
    const sampled = resizeFacts({ depth: current.params.depth, days: '0' }, data).remaining;
    if (sampled === null) return false;
    const rate = floor.price > 1n ? floor.price : 1n;
    return floor.remaining <= BigInt(sampled) + rate * HEAD_SKEW_BLOCKS;
  }
  // How long a batch must still last for a top-up to reach the contract,
  // in seconds (Codex round 53): the token approval and the top-up, any
  // swap or deposit the price needs first, a block each, and a minute.
  function lifeCutoff(data) {
    const before = [data?.swapInputWei, data?.settlementDepositPlur].filter((value) => (toBigInt(decimal(value) ?? null) ?? 0n) > 0n).length;
    return BigInt((2 + before + EXTEND_MARGIN_BLOCKS) * 5);
  }
  // What a resize's price says of its batch (Ant v0.5.81 funding.rs): the
  // plan cost is the amount per chunk times 2^depth at the batch's depth
  // now, and with no added days the amount per chunk is the balance left
  // per chunk times (2^(depth asked - depth now) - 1). Null where the
  // figures fit none.
  function resizeFacts(query, data) {
    const perChunk = toBigInt(decimal(data?.amountPerChunk) ?? null);
    const cost = toBigInt(decimal(data?.planCostPlur) ?? null);
    let depth = null;
    if (perChunk !== null && cost !== null && perChunk > 0n && cost % perChunk === 0n) {
      const chunks = cost / perChunk;
      if ((chunks & (chunks - 1n)) === 0n) depth = chunks.toString(2).length - 1;
    }
    let remaining = null;
    const asked = Number(query.depth);
    if (String(query.days) === '0' && perChunk !== null) {
      if (perChunk === 0n) remaining = '0';
      else if (depth !== null && Number.isInteger(asked) && asked > depth) {
        const factor = (1n << BigInt(asked - depth)) - 1n;
        if (perChunk % factor === 0n) remaining = (perChunk / factor).toString();
      }
    }
    return { depth, remaining };
  }
  // The postage rate a price's amount per chunk is made of (Ant v0.5.81
  // funding.rs: max(1, currentPrice) × 17,280 blocks a day × days), for a
  // buy or a plain extension with days; never a resize's, whose amount
  // tops the batch up at its own depth.
  const BLOCKS_PER_DAY = 17_280n;
  function rateOf(query, data) {
    if (query.batchId && query.depth !== null) return undefined;
    const days = toBigInt(query.days);
    const perChunk = toBigInt(decimal(data.amountPerChunk) ?? null);
    if (days === null || days <= 0n || perChunk === null) return undefined;
    const blocks = BLOCKS_PER_DAY * days;
    if (perChunk % blocks !== 0n || perChunk === 0n) return undefined;
    return (perChunk / blocks).toString();
  }
  // A rate read this node run and not failed since.
  function confirmedRate() {
    const seen = observations.get('rate');
    return Boolean(seen) && !seen.failed;
  }
  // The chain's postage price as the node reads it (`/chainstate`), raw,
  // before the agent's floor: the rate Ant prices with (max(1, it)).
  // A reading asked for before the newest one, answering after it with
  // another rate (Codex round 60): the two overlapped, and the order they
  // were asked in says nothing of the blocks they read, so neither is
  // trusted: the rate is unconfirmed until a reading asked for after that
  // is seen (round 61: at a request id of its own, so no read already out,
  // started before it was known, can clear it). It withholds, never revokes
  // (askState). True if it was one.
  // Round 63: a newer reading that failed hides nothing; the reading is
  // held to the last one read (lastGoodRate), and differing from it is a
  // conflict the same way.
  function rateConflict(seq, value) {
    const newest = observations.get('rate');
    if (!newest || newest.seq <= seq) return false;
    const against = newest.failed ? lastGoodRate : newest;
    if (!against || against.value === value) return false;
    observe('rate', nextObs(), undefined, { check: false, cause: 'conflict' });
    return true;
  }
  function recordRate(seq, currentPrice) {
    const raw = typeof currentPrice === 'string' ? decimal(currentPrice) : Number.isSafeInteger(currentPrice) && currentPrice >= 0 ? String(currentPrice) : undefined;
    if (raw === undefined) return;
    const value = (BigInt(raw) > 1n ? BigInt(raw) : 1n).toString();
    if (rateConflict(seq, value)) {
      checkAsk();
      return;
    }
    observe('rate', seq, value, { check: false });
    checkMixedQuotes();
    checkListRate();
    checkAsk();
  }
  // Any plan's price gives the book's deposit due, the same for every plan
  // (Ant v0.5.81 deposit_due). A positive one says what a managed book Ant
  // read lacks; zero is ambiguous (at its target, unmanaged, refused, or a
  // balance Ant couldn't read) and says nothing; one above the target the
  // newest deposit read gave leaves that book unconfirmed.
  // The newest one is kept by payer for the node run, at its request id,
  // also while no deposit read has named that payer's book yet, and
  // reconciled when one does (Codex round 44).
  // A zero says one thing for sure: no managed book Ant read is short then.
  // An outstanding positive shortfall of that payer's managed book is
  // unconfirmed from then, until the book is read again; never taken as a
  // refill (Codex round 45).
  function observePlanDeposit(seq, data) {
    const deposit = toBigInt(decimal(data.settlementDepositPlur) ?? null);
    const wallet = isAddress(data.walletAddress) ? data.walletAddress.toLowerCase() : null;
    if (deposit === null || !wallet) return;
    const kept = planDeposits.get(wallet);
    if (!kept || kept.run !== nodeRun || kept.seq < seq) planDeposits.set(wallet, { seq, run: nodeRun, deposit });
    if (deposit > 0n) reconcilePlanDeposit(seq, wallet, deposit);
    // A newer zero kept, against the shortfall this plan or any read set
    // (round 46: also a positive plan answering after it), and a book read
    // absent that a positive deposit other than the target contradicts.
    challengeShortfall(wallet);
    challengeAbsence(wallet);
  }
  function reconcilePlanDeposit(seq, wallet, deposit) {
    if (bookBasis?.run !== nodeRun || bookBasis.wallet !== wallet) return;
    observe(`book:${wallet}`, seq, deposit <= BigInt(bookBasis.targetPlur) ? `managed:${deposit}` : undefined, { check: false });
  }
  function challengeShortfall(wallet) {
    const planned = planDeposits.get(wallet);
    if (planned?.run !== nodeRun || planned.deposit !== 0n) return;
    const seen = observations.get(`book:${wallet}`);
    // A zero older than the shortfall changes nothing (observe keeps the
    // newer).
    if (!seen || seen.failed || !seen.value.startsWith('managed:')) return;
    if ((toBigInt(seen.value.slice('managed:'.length)) ?? 0n) > 0n) observe(`book:${wallet}`, planned.seq, undefined, { check: false });
  }
  // The newest plan deposit of each payer in this node run.
  const planDeposits = new Map();
  // The newest deposit read of this node run that found no book for a
  // payer Ant manages one for, with the target it gave (Codex round 46): a
  // buy then deploys one for exactly that target. A newer address read
  // naming a book, or a positive plan deposit other than the target (a
  // managed book Ant read, short by less), says a book is there after all:
  // that payer's book and its policy are unconfirmed from then, until a
  // deposit read names it.
  let bookAbsent = null;
  // The newest balance read of this node run that proved a book is there.
  let bookPresence = null;
  function challengeAbsence(wallet) {
    if (bookAbsent?.run !== nodeRun || bookAbsent.wallet !== wallet) return;
    const since = [];
    if (bookAddressRead?.run === nodeRun && bookAddressRead.address) since.push(bookAddressRead.seq);
    // A positive total: Ant reads zero for no book (Codex round 47).
    if (bookPresence?.run === nodeRun) since.push(bookPresence.seq);
    // A plan deposit other than the target, a zero included when there is
    // a target (a refused book, a full one, or one whose balance read
    // failed): a deposit read after it tells which (round 47).
    const planned = planDeposits.get(wallet);
    const target = toBigInt(bookAbsent.targetPlur);
    if (planned?.run === nodeRun && (planned.deposit > 0n ? planned.deposit !== target : target !== null && target > 0n)) since.push(planned.seq);
    for (const seq of since) {
      if (seq <= bookAbsent.seq) continue;
      observe(`book:${wallet}`, seq, undefined, { check: false });
      observe(`bookpolicy:${wallet}`, seq, undefined, { check: false });
    }
  }
  // The newest failed read of the chequebook's address in this node run
  // (Codex round 46): the book every top-up and a buy's deposit go to is
  // unconfirmed from then, for the payer known and any named later.
  let addressFailure = null;
  function recordAddressFailure(seq) {
    if (!addressFailure || addressFailure.run !== nodeRun || addressFailure.seq < seq) addressFailure = { seq, run: nodeRun };
    const wallets = [establishedPayer(), bookBasis?.run === nodeRun ? bookBasis.wallet : null, bookAbsent?.run === nodeRun ? bookAbsent.wallet : null];
    for (const wallet of new Set(wallets.filter(Boolean))) {
      observe(`book:${wallet}`, seq, undefined, { check: false });
      observe(`bookpolicy:${wallet}`, seq, undefined, { check: false });
    }
    checkAsk();
  }
  function observeWallet(seq, walletAddress, xdaiWei, bzzPlur) {
    if (!isAddress(walletAddress)) return;
    const wallet = walletAddress.toLowerCase();
    // Two readings of the wallet that overlapped and disagree (Codex round
    // 64): the order they were asked in says nothing of when each read the
    // chain, so neither stands; the balance is unconfirmed (no amount to
    // send) until a reading asked for after that is seen.
    // Either completion order (Codex round 66): a newer-asked reading, or an
    // older-asked one recorded once this one was asked (walletRecordedAt,
    // the newest request id when it was recorded), overlapped it.
    for (const [key, value] of [[`xdai:${wallet}`, decimal(xdaiWei)], [`xbzz:${wallet}`, decimal(bzzPlur)]]) {
      const newest = observations.get(key);
      const overlapped = newest && !newest.failed && (newest.seq > seq || walletRecordedAt.get(key) >= seq);
      if (value !== undefined && overlapped && newest.value !== value) observe(key, nextObs(), undefined, { check: false, cause: 'conflict' });
      else observe(key, seq, value, { check: false });
      if (observations.get(key)?.seq >= seq) walletRecordedAt.set(key, obsSeq);
    }
    // A failed read of the node's wallet, or of a deposit (which reads the
    // same balances), from before its payer was known (rounds 43, 44): this
    // payer's balances are unconfirmed from then, if that is newer than what
    // they were read with (observe keeps the newer).
    for (const failure of [walletFailure, depositFailure]) {
      if (failure?.run !== nodeRun) continue;
      observe(`xdai:${wallet}`, failure.seq, undefined, { check: false });
      observe(`xbzz:${wallet}`, failure.seq, undefined, { check: false });
    }
  }
  // When each wallet balance was last recorded, as the newest request id
  // then (observeWallet).
  const walletRecordedAt = new Map();
  // The newest failed read of the node's wallet in this node run, kept also
  // while no payer is attached to a price yet (round 43).
  let walletFailure = null;
  // The same for a deposit read, which also reads the payer's book (Codex
  // round 44).
  let depositFailure = null;
  // A deposit read: the account's, a top-up's own price, a buy's book read
  // or anyone else's. It gives the payer's balances, its book, the book's
  // eligibility, and the price of that top-up (the target's, or a chosen
  // amount's, priced on its own amount).
  function recordDeposit(seq, query, answer) {
    // A query whose amount is repeated names no one top-up: its book and
    // the payer's balances still count (round 39).
    const key = !query ? null : query.amount !== null ? `price:deposit:${query.amount}` : 'price:deposit:target';
    if (!answer.ok || !answer.data) {
      if (antStorageApi.isStorageRouteMissing(answer)) return;
      // Its inputs couldn't be confirmed: that price, and the known payer's.
      if (key) observe(key, seq, undefined, { check: false });
      if (answer.status === 502 && isAntAnswer(answer) && answer.data.message.startsWith('read swap price:')) observe('pool', seq, undefined, { check: false });
      if (!depositFailure || depositFailure.run !== nodeRun || depositFailure.seq < seq) depositFailure = { seq, run: nodeRun };
      const payer = establishedPayer();
      if (payer) {
        for (const name of ['xdai', 'xbzz', 'book', 'bookpolicy']) observe(`${name}:${payer}`, seq, undefined, { check: false });
      }
      checkAsk();
      return;
    }
    const { data } = answer;
    observeSwap(seq, data);
    const known = chequebookStateOf(data.chequebook, 'deposit') !== 'unknown';
    if (key) observe(key, seq, known ? priceValue(data, { book: query.amount === null }) : undefined, { check: false });
    if (key && known) shortPriceSeen(key, data);
    if (isAddress(data.walletAddress)) {
      const wallet = data.walletAddress.toLowerCase();
      observeWallet(seq, wallet, data.walletXdaiWei, data.walletBzzPlur);
      observe(`book:${wallet}`, seq, bookPolicy(data), { check: false });
      observe(`bookpolicy:${wallet}`, seq, bookEligibility(data), { check: false });
      // A failed deposit read, or address read (round 46), from before this
      // payer was known (Codex round 44): its book is unconfirmed from then,
      // if that is newer.
      for (const failure of [depositFailure, addressFailure]) {
        if (failure?.run !== nodeRun) continue;
        observe(`book:${wallet}`, failure.seq, undefined, { check: false });
        observe(`bookpolicy:${wallet}`, failure.seq, undefined, { check: false });
      }
      const present = chequebookStateOf(data.chequebook, 'deposit') === 'present';
      if (!bookBasis || bookBasis.run !== nodeRun || bookBasis.seq < seq) {
        bookBasis = present && data.managed !== false && decimal(data.targetPlur)
          ? { seq, run: nodeRun, wallet, chequebook: data.chequebook.toLowerCase(), targetPlur: data.targetPlur }
          : null;
        // The newest total of this node run, which may have arrived before
        // this deposit read: reconciled now that the book's address and
        // target are known (round 43). One older than this read is older
        // than its own book figure, so it changes nothing.
        if (bookBasis && bookTotalRead?.run === nodeRun) reconcileBookTotal(bookTotalRead.seq, bookTotalRead.total, { check: false });
        // So is a positive plan deposit of this payer that came before it
        // (Codex round 44): one older than this read changes nothing.
        const planned = planDeposits.get(wallet);
        if (bookBasis && planned?.run === nodeRun && planned.deposit > 0n) reconcilePlanDeposit(planned.seq, wallet, planned.deposit);
      }
      // No book, managed: kept with its target (round 46); a newer read
      // naming one ends it.
      const absent = chequebookStateOf(data.chequebook, 'deposit') === 'absent' && data.managed !== false;
      if (!bookAbsent || bookAbsent.run !== nodeRun || bookAbsent.seq < seq) bookAbsent = absent ? { seq, run: nodeRun, wallet, targetPlur: decimal(data.targetPlur) ?? null } : null;
      challengeAbsence(wallet);
      // And a newer zero, against the shortfall this read gives (round 45).
      challengeShortfall(wallet);
    }
    checkAsk();
  }
  // The wallet's balances, and the book it names. One that failed leaves
  // the established payer's balances unconfirmed (round 39).
  function recordWallet(seq, data) {
    if (!data) {
      if (!walletFailure || walletFailure.run !== nodeRun || walletFailure.seq < seq) walletFailure = { seq, run: nodeRun };
      const payer = establishedPayer();
      if (!payer) return;
      observe(`xdai:${payer}`, seq, undefined, { check: false });
      observe(`xbzz:${payer}`, seq, undefined, { check: false });
      checkAsk();
      return;
    }
    observeWallet(seq, data.walletAddress, data.nativeTokenBalance, data.bzzBalance);
    if (Object.hasOwn(data, 'chequebookContractAddress')) recordBookAddress(seq, { chequebookAddress: data.chequebookContractAddress }, { check: false });
    checkAsk();
  }
  // The chequebook's address. One that differs from the book the newest
  // deposit read named leaves that book unconfirmed until it is read again.
  function recordBookAddress(seq, data, { check = true } = {}) {
    const state = chequebookStateOf(data.chequebookAddress, 'address');
    if (state === 'unknown') return;
    const address = state === 'present' ? data.chequebookAddress.toLowerCase() : null;
    if (!bookAddressRead || bookAddressRead.run !== nodeRun || bookAddressRead.seq < seq) bookAddressRead = { seq, run: nodeRun, address };
    if (bookBasis?.run === nodeRun && bookBasis.seq < seq && bookBasis.chequebook !== address) {
      observe(`book:${bookBasis.wallet}`, seq, undefined, { check: false });
    }
    // A book named where the last deposit read found none (round 46).
    if (bookAbsent?.run === nodeRun) challengeAbsence(bookAbsent.wallet);
    if (check) checkAsk();
  }
  // The chequebook's balance: its total is the balance Ant prices a deposit
  // on, so a newer total of the same book on the same node, against the
  // target the newest deposit read gave, says what the book lacks now
  // (Codex round 38). If the book may have changed since (another address
  // read since), that book is unconfirmed until it is read again.
  // The newest total read of the node's chequebook in this node run (null:
  // it failed), kept also before a deposit read gave its address and target,
  // so it is reconciled when one does (round 43).
  let bookTotalRead = null;
  // Ant answers zero at once for no book, and its own 502 or 504 (a chain
  // RPC failing) only after it found one (chain.rs): either is presence
  // (Codex rounds 47, 48). A failure in transport says nothing of it.
  function recordBookBalance(seq, data, answer = null) {
    const total = toBigInt(decimal(data?.totalBalance) ?? null);
    // A readable total with Ant's own note on its available credit (its
    // issued-cheques total or the book's payout couldn't be read, or the
    // ledger lost its figures) comes only from a book it found, a zero one
    // included: no book answers two bare zeros (Codex round 51).
    const noted = Boolean(data) && (typeof data.availableBalanceError === 'string' || typeof data.chequeLedgerLost === 'string');
    const present = total !== null ? total > 0n || noted : !data && (answer?.status === 502 || answer?.status === 504) && isAntAnswer(answer);
    if (!bookTotalRead || bookTotalRead.run !== nodeRun || bookTotalRead.seq < seq) bookTotalRead = { seq, run: nodeRun, total, present };
    // The newest read proving a book, kept apart: a later bare zero (an
    // empty book reads the same as none) or a failure in transport proves
    // no absence (Codex round 52).
    if (present && (!bookPresence || bookPresence.run !== nodeRun || bookPresence.seq < seq)) bookPresence = { seq, run: nodeRun };
    // A book there where the last deposit read found none (round 47).
    if (bookAbsent?.run === nodeRun) challengeAbsence(bookAbsent.wallet);
    reconcileBookTotal(seq, total, { check: false });
    checkAsk();
  }
  function reconcileBookTotal(seq, total, { check = true } = {}) {
    if (bookBasis?.run !== nodeRun) return;
    // Its total couldn't be read (the balance RPC failed): that book is
    // unconfirmed until it is read again (round 39).
    if (total === null) {
      observe(`book:${bookBasis.wallet}`, seq, undefined, { check });
      return;
    }
    const latest = bookAddressRead?.run === nodeRun && bookAddressRead.seq > bookBasis.seq ? bookAddressRead.address : bookBasis.chequebook;
    if (latest !== bookBasis.chequebook) {
      observe(`book:${bookBasis.wallet}`, seq, undefined, { check });
      return;
    }
    const target = BigInt(bookBasis.targetPlur);
    observe(`book:${bookBasis.wallet}`, seq, `managed:${(target > total ? target - total : 0n).toString()}`, { check: false });
    // A newer zero plan deposit, against the shortfall this total gives
    // (round 45).
    challengeShortfall(bookBasis.wallet);
    if (check) checkAsk();
  }

  /**
   * The snapshot a price builds (Codex round 36): every input this
   * operation depends on under its funding policy, each with the request id
   * and value it was read with. Entries with a null value were unknown when
   * built and equal nothing read later. Returns null when the price is
   * older than a newer read of the book it depends on (`overtaken`), or
   * `confirm` when a deposit it asserts needs the book read first.
   */
  function buildSnapshot(current, data, priceSeq) {
    const wallet = isAddress(data?.walletAddress) ? data.walletAddress.toLowerCase() : null;
    // `own`: read by this price itself, and observed at its request id.
    const chosen = current.kind === 'deposit' && Boolean(current.params.amountPlur);
    const entries = [{ key: priceKeyOf(current), seq: priceSeq, value: priceValue(data, { book: !chosen }), own: true }];
    if (!wallet) return { entries };
    entries.push({ key: `xdai:${wallet}`, seq: priceSeq, value: decimal(data.walletXdaiWei) ?? null, own: true });
    entries.push({ key: `xbzz:${wallet}`, seq: priceSeq, value: decimal(data.walletBzzPlur) ?? null, own: true });
    // What it swaps for the xBZZ it acquires, and the pool read that says
    // so: any price acquiring the same quantity can contradict it, and a
    // failed read of the pool suspends it (round 43). None to acquire, none.
    const quantity = decimal(data.bzzToAcquirePlur);
    if (quantity !== undefined && BigInt(quantity) > 0n) {
      entries.push({ key: `swap:${quantity}`, seq: priceSeq, value: decimal(data.swapInputWei) ?? null, own: true });
      entries.push({ key: 'pool', seq: priceSeq, value: 'read', own: true });
    }
    // The postage rate its amount per chunk is made of (a buy, or a plain
    // extension), which any other read of the rate can contradict (round 39).
    if (current.kind !== 'deposit') {
      const { batchId = null, depth = null, days } = current.params;
      const rate = rateOf({ batchId, depth, days: String(days ?? 0) }, data);
      if (rate !== undefined) entries.push({ key: 'rate', seq: priceSeq, value: rate, own: true });
      // A resize that also adds days: its amount mixes the batch's balance
      // with the added days, so no rate is read from it, but its days are
      // priced at the rate (round 41). It stands on the rate last confirmed
      // when it was asked for, at that reading's own request id (round 42):
      // a later reading that differs, any later reading when none was
      // confirmed then, or a failed one, asks nothing until it is priced
      // again on the rate there is.
      else if (current.kind === 'extend' && depth != null && Number(days) > 0) {
        const baseline = current.rateAtDispatch;
        entries.push(baseline && !baseline.failed ? { key: 'rate', seq: baseline.seq, value: baseline.value } : { key: 'rate', seq: -1, value: null });
        // And the balance left its amount is made of at that rate, which any
        // countdown or zero-day price of the batch can contradict (Codex
        // round 46).
        const left = mixedRemaining(current, data);
        entries.push({ key: `remaining:${batchId}`, seq: priceSeq, value: left, own: true });
        // And the two together: another resize adding days at a different
        // rate leaves the balance, not this price (Codex round 47).
        entries.push({ key: `resize:${batchId}`, seq: priceSeq, value: left === null ? null : `${left}:${baseline.value}`, own: true });
      }
      // A resize with no added days: the batch's balance left, which its
      // amount is made of and any other size's price of the batch says too
      // (Codex round 44). A plain extension's amount doesn't depend on it.
      if (current.kind === 'extend' && depth != null && !(Number(days) > 0)) {
        entries.push({ key: `remaining:${batchId}`, seq: priceSeq, value: resizeFacts({ depth, days: '0' }, data).remaining, own: true });
      }
      // Any resize: the payer's book as last read, its absence included
      // (rounds 56, 57; the price itself read it if it wasn't), part of the
      // one outcome its approval covers (ceilingOf).
      if (current.kind === 'extend' && depth != null) {
        const book = observations.get(`bookpolicy:${wallet}`);
        entries.push(book && !book.failed ? { key: `bookpolicy:${wallet}`, seq: book.seq, value: book.value } : { key: `bookpolicy:${wallet}`, seq: -1, value: null });
      }
    }
    if (chosen) {
      entries.push({ key: `bookpolicy:${wallet}`, seq: priceSeq, value: bookEligibility(data) ?? null, own: true });
    } else if (current.kind === 'deposit') {
      entries.push({ key: `book:${wallet}`, seq: priceSeq, value: bookPolicy(data) ?? null, own: true });
    } else if (current.kind === 'buy') {
      // A buy's settlement deposit depends on the book's policy, which the
      // price alone doesn't name (Ant v0.5.81: the shortfall of a managed
      // book, the target for one to deploy, nothing when unmanaged or when
      // its balance couldn't be read). Bound to the book as read, whether
      // or not it agrees; where it contradicts the price, the newer wins.
      const deposit = toBigInt(decimal(data.settlementDepositPlur) ?? null) ?? 0n;
      const seen = observations.get(`book:${wallet}`);
      // Not read yet, or unreadable: read first, whatever the deposit (a
      // zero can be any policy's, Ant's unread balance included).
      if (!seen || seen.failed) return { entries, confirm: true };
      {
        // What the deposit must be under the policy read (round 37): none
        // when unmanaged; the target, or none for a book Ant refused, when
        // there is no book (a deposit read can't tell those apart); exactly
        // the shortfall of a managed book. A zero against a managed book
        // short of its target is ambiguous: Ant prices the plan alone when
        // it couldn't read that book, so it is confirmed against a fresh
        // read, and held while the two still disagree.
        const amountOf = (policy) => toBigInt(policy.slice(policy.indexOf(':') + 1));
        const fits = (policy) =>
          policy === 'unmanaged' ? deposit === 0n
            : policy === 'deploy' ? true
              : policy.startsWith('deploy:') ? deposit === 0n || deposit === amountOf(policy)
                : deposit === amountOf(policy);
        // A zero against a managed book needs a readable book read after this
        // price, on every price that asks or spends, after a wait too (Codex
        // round 38): Ant prices zero when that book is at its target, and
        // also when its balance read failed. Only a fresh read tells them
        // apart. Zero for an unmanaged or refused book needs none.
        if (fits(seen.value) && deposit === 0n && seen.value.startsWith('managed:') && seen.seq < priceSeq) return { entries, confirm: true };
        if (fits(seen.value)) entries.push({ key: `book:${wallet}`, seq: seen.seq, value: seen.value });
        else if (deposit === 0n && seen.value.startsWith('managed:')) return seen.seq > priceSeq ? { entries, held: true } : { entries, confirm: true };
        else if (seen.seq > priceSeq) return { entries, overtaken: true };
        else {
          // The price read the book after that read: what it implies.
          const implied = seen.value.startsWith('deploy:') ? `deploy:${deposit}` : `managed:${deposit}`;
          entries.push({ key: `book:${wallet}`, seq: priceSeq, value: implied, own: true, implied: true });
        }
        // A managed book's deposit goes to that book: its address must be
        // confirmed before anything is asked, and is an input the ask stands
        // on (round 43). A price that recovers only the amount (a failed
        // watch left the address unknown) has the book read first. Only a
        // book still to deploy has none.
        const bookNow = entries.find((entry) => entry.key === `book:${wallet}`)?.value ?? '';
        if (bookNow.startsWith('managed:')) {
          const eligible = observations.get(`bookpolicy:${wallet}`);
          if (!eligible || eligible.failed || !eligible.value.startsWith('managed|0x')) return { entries, confirm: true };
          entries.push({ key: `bookpolicy:${wallet}`, seq: eligible.seq, value: eligible.value });
        }
      }
    } else if (current.batchObs) {
      entries.push(current.batchObs);
      if (current.depthObs) entries.push(current.depthObs);
      if (current.params.depth != null && current.roomObs) entries.push(current.roomObs);
    }
    // The managed book this snapshot's deposit is for, as read when it was
    // built (round 42): what its approval and both budgets are bound to,
    // whatever a failed read says while the card is open. None for a book
    // still to deploy.
    let book = null;
    if (current.kind === 'buy') {
      const eligible = observations.get(`bookpolicy:${wallet}`);
      if (eligible && !eligible.failed && eligible.value.startsWith('managed|0x')) book = eligible.value.slice('managed|'.length);
    }
    return { entries, book };
  }

  /**
   * The one decider (Codex rounds 35, 36): whether what an ask, or an
   * approval, stands on still holds. `mode` 'ask' reads the operation's
   * snapshot; 'authorization' the one its approval was given on (a funded
   * price, between the tap and the write). `fresh`: inputs that must have
   * been read again since (the final check's). Answers 'valid'; 'failed', a
   * newer read of an input (or one required afresh) couldn't be read; or
   * 'changed', a newer observation differs from the value it stands on
   * (exact, before any rounding; unknown equals nothing).
   */
  function askState(op, mode = 'ask', { fresh = null, life = true, panel = false } = {}) {
    const entries = mode === 'authorization' ? op?.approvedSnapshot : op?.snapshot;
    if (!Array.isArray(entries) || entries.length === 0) return 'changed';
    if (op.kind === 'extend' && expiredIds.has(op.params.batchId)) return 'changed';
    let failed = false;
    // An extension's batch must outlive its top-up, at every handoff (Codex
    // round 55): too late is a change, a time left no reading says a
    // failure. (Not for a list or price checked on its own: `life` false.)
    if (life && op.kind === 'extend') {
      const verdict = lifeVerdict(op, op.quote);
      if (verdict === 'late') return 'changed';
      if (verdict === 'unknown') failed = true;
    }
    // A resize's approval is a ceiling for one exact outcome (the
    // coordinator's decision for the owner, rounds 56, 57): see ceilingOf.
    const resize = op.kind === 'extend' && op.params?.depth != null;
    const ceiling = mode === 'authorization' ? ceilingOf(op) : null;
    // A resize's balance, or balance and rate, that a newer countdown says
    // moved (ordinary decay): for its approval, unconfirmed until a fresh
    // price says what it is now (Codex round 56); for an open card, or one
    // about to open, nothing, where the ask is a ceiling (round 57: a watch
    // list never closes the card; the write is priced afresh). The funding
    // figure, exact, still goes.
    const moving = resize ? [`remaining:${op.params.batchId}`, `resize:${op.params.batchId}`] : [];
    const offered = mode === 'ask' && panel && resize && ceilingOf(op, entries) !== null;
    for (const entry of entries) {
      const seen = observations.get(entry.key);
      const newer = Boolean(seen) && seen.seq > entry.seq;
      if (!newer) {
        if (fresh?.has(entry.key)) failed = true;
        continue;
      }
      if (seen.failed) {
        // A resize's rate read failing (the contract's price, the chain
        // state, Ant's price read): its ask and approval go, asked again
        // once it reads (Codex round 57). A countdown Ant couldn't read
        // (its -1) withholds only.
        if (resize && entry.key === 'rate' && seen.cause !== 'countdown' && seen.cause !== 'conflict') return 'changed';
        // A resize approved with a swap whose pool read then failed (a
        // retry after the final check), priced now with none to acquire:
        // no later price would read that pool again, so the approval goes,
        // and the price that needs no swap is asked about afresh (Codex
        // rounds 59, 66). With a swap still needed, it withholds.
        if (ceiling && (entry.key === 'pool' || entry.key.startsWith('swap:')) && swapless(op)) return 'changed';
        failed = true;
        continue;
      }
      if (entry.value !== null && seen.value === entry.value) continue;
      // A resize's floor (Codex round 53): a newer floor and price it still
      // clears change nothing; one it doesn't is a change.
      if (entry.grown !== undefined && clearsFloor(BigInt(entry.grown), seen.value)) continue;
      if (moving.includes(entry.key) && seen.value === REMAINING_MOVED) {
        if (offered) continue;
        if (mode === 'authorization') {
          failed = true;
          continue;
        }
      }
      if (ceiling) {
        // A newer balance a price gave, at the bound rate, and a price for
        // the same outcome at or below the approved one.
        if (entry.key === ceiling.left && isDecimal(seen.value)) continue;
        if (entry.key === ceiling.pair && typeof seen.value === 'string' && seen.value.endsWith(`:${ceiling.rate}`)) continue;
        if (entry.key === ceiling.price && underCeiling(entry.value, seen.value)) continue;
      }
      return 'changed';
    }
    return failed ? 'failed' : 'valid';
  }
  // Whether the operation's current price acquires no xBZZ: its snapshot,
  // read, holds no swap and no pool.
  function swapless(op) {
    return Array.isArray(op.snapshot) && op.snapshot.length > 0 && !op.snapshot.some((entry) => entry.key === 'pool' || entry.key.startsWith('swap:'));
  }
  // A zero-day resize's approval as a ceiling for one exact outcome (the
  // coordinator's decision for the owner, round 56): the same batch, depth,
  // payer and book, each established (the book a reading of it, its absence
  // included, never two missing fields), and the confirmed rate, all bound
  // as entries of their own, so any change to them, or a failed read of
  // one, asks again or withholds payment. Within them its cost is (F - 1) x
  // the balance left, which falls only by decay (or rises by someone else's
  // top-up), so a newer price at or below the approved one is that same
  // outcome, for less; the write sends the fresh price (execute). Null where
  // it doesn't apply: the exact snapshot decides.
  // A resize adding days too (round 57): at a fixed confirmed rate and
  // fixed days its added term is constant, so the same holds; its days are
  // part of the outcome. `entries`: a snapshot to read in place of the
  // approved one (an ask not approved yet).
  function ceilingOf(op, entries = null) {
    if (op?.kind !== 'extend' || op.params?.depth == null) return null;
    const approved = entries ?? op.approvedSnapshot ?? [];
    const priced = approved.find((entry) => entry.key === priceKeyOf(op));
    let wallet = op.approval?.wallet ?? null;
    if (entries) {
      try {
        wallet = JSON.parse(priced?.value ?? 'null')?.[0] ?? null;
      } catch {
        wallet = null;
      }
    }
    const rate = approved.find((entry) => entry.key === 'rate');
    const book = approved.find((entry) => entry.key === `bookpolicy:${wallet}`);
    if (!wallet || !rate?.value || !book?.value) return null;
    const id = op.params.batchId;
    return { price: priceKeyOf(op), left: `remaining:${id}`, pair: `resize:${id}`, rate: rate.value };
  }
  // The same outcome's price at or below the approved one: the same payer,
  // depth and days, the amount per chunk and plan cost not above it
  // (priceValue: [wallet, depth, days, amountPerChunk, planCostPlur, ...]).
  function underCeiling(approvedValue, seenValue) {
    let was;
    let is;
    try {
      was = JSON.parse(approvedValue);
      is = JSON.parse(seenValue);
    } catch {
      return false;
    }
    if (!Array.isArray(was) || !Array.isArray(is) || [0, 1, 2].some((i) => was[i] === null || was[i] !== is[i])) return false;
    return [3, 4].every((i) => {
      const [then, nowValue] = [toBigInt(decimal(was[i]) ?? null), toBigInt(decimal(is[i]) ?? null)];
      return then !== null && nowValue !== null && nowValue <= then;
    });
  }
  function askValid(op) {
    return askState(op) === 'valid';
  }
  // Whether the approval still authorizes the next write: it holds, on the
  // snapshot it was given on, and covers what this price spends.
  function authorized(op) {
    return Boolean(op.approval) && !op.approvalRevoked && askState(op, 'authorization') === 'valid' && covers(op.approval, spendRecord(op));
  }

  // Run on every new observation. While asking or waiting for funds: an ask
  // a newer read contradicts is withdrawn (the open approval closed, the
  // figure gone, the price read again); one an input of couldn't be read
  // loses its funding instructions only. An approval, given on a funded
  // price, holds only until its write: one whose snapshot is contradicted
  // goes. While executing, the last check before the budget opens decides
  // (execute).
  function checkAsk() {
    // A settlement held for its book is decided once the book is known.
    if (heldSettlements.size > 0) settleHeldAll();
    const current = operation;
    if (!current) return;
    // An approval, in any phase until its budget opens: a read that
    // contradicts what it was given on revokes it, and stays remembered
    // even if a later read returns to the approved value (round 37). While
    // executing, the last check before the budget opens refuses on it.
    // A budget paused for a retry spends nothing until it opens again, so a
    // contradiction meanwhile is remembered too (Codex round 38).
    const holding = current.approval && current.approvedSnapshot && (!current.budgetOpen || current.budgetPaused) && (current.phase === 'quoting' || current.phase === APPROVING_PHASE || current.phase === 'executing');
    const revoked = holding && askState(current, 'authorization') === 'changed';
    if (revoked && current.phase === 'executing') current.approvalRevoked = true;
    if (!(current.phase === APPROVING_PHASE || current.phase === 'awaiting-funds')) {
      if (revoked && current.phase !== 'executing') dropApproval(current);
      return;
    }
    if (current.kind === 'extend' && expiredIds.has(current.params.batchId)) {
      withdrawAsk(current);
      failOperation(current, 'batch-expired');
      return;
    }
    // An approval a read revoked goes first (Codex round 58), whatever
    // else is unread: a read that recovers next can't save it.
    if (revoked) {
      dropApproval(current);
      figuresChanged(current);
      return;
    }
    // The batch must still outlive the top-up while it is asked about or
    // waited for (Codex rounds 54, 55): a condition of the ask itself
    // (askState), so a reading too late for it withdraws the ask at once
    // and prices again, where the node's own list decides (a single read
    // disagreeing with it is no drain); a time left no reading says takes
    // the funding instructions until one does, saying so.
    const life = current.kind === 'extend' ? lifeVerdict(current, current.quote) : 'ok';
    if (life === 'unknown' && current.phase === 'awaiting-funds') {
      const disagrees = lifeDisagrees(current, current.quoteData ?? current.quote);
      withdrawFigure(current);
      current.notice = { kind: disagrees ? 'batch-life-rechecking' : 'batch-life-unconfirmed' };
      emit();
      scheduleQuote(current);
      return;
    }
    if (!current.snapshot) return;
    const state = askState(current, 'ask', { panel: current.phase === APPROVING_PHASE });
    // A failed input: the figure goes at once, published at once, while an
    // open card stays open; the list, if it is that, is read again.
    if (state === 'valid') return;
    if (state === 'failed') {
      if (current.phase !== 'awaiting-funds') return;
      const roomUnread = Boolean(observations.get('room')?.failed) && current.snapshot.some((entry) => entry.key === 'room');
      withdrawFigure(current);
      current.notice = { kind: 'figures-unconfirmed' };
      emit();
      if (roomUnread) void refreshInventory();
      scheduleQuote(current);
      return;
    }
    figuresChanged(current);
  }
  /**
   * The one place a shortfall of the active purchase retires its approval
   * (the owner's decision, 2026-12-24; Codex round 67): a readable price of
   * exactly this purchase, from this node, saying the wallet is short,
   * wherever it came from (its own pricing, the price right before paying,
   * a retry's, a picker's, the account watch's deposit read, any surface
   * through the read boundary), or Ant's own word at the write. It is known
   * when it is recorded, before anything decides what to show, so no
   * conflict check or retry exit can keep the approval; only a fresh card
   * on a fresh funded price, and a fresh tap, can write. A write already
   * out (its budget open) is left to its own outcome, and an operation past
   * its write keeps what its settlement stands on.
   */
  function shortfallKnown(current, walletXdai) {
    if (!current || !(QUOTING_PHASES.has(current.phase) || current.phase === APPROVING_PHASE || current.phase === 'executing')) return;
    // Every funded price read before now is disproved (shortfallStale).
    current.shortGen = (current.shortGen ?? 0) + 1;
    // A write out keeps the approval its outcome and settlement stand on;
    // the shortfall is remembered, and retires the approval if that write
    // is refused and would be tried again (pauseForRetry, Codex round 68).
    if (current.budgetOpen && !current.budgetPaused) {
      current.shortDuringWrite = { walletXdai };
      return;
    }
    if (current.approval) {
      log.info(`[PublishSetup] ${actionLabel(current.kind)}: the wallet is short, the approval goes`);
      dropApproval(current);
    }
    current.waitedForFunds = true;
    current.shortXdai = walletXdai;
    // An open card on the price before goes, its answer void (the abort
    // signal), and the purchase is priced again (Codex round 68): only a
    // card on a fresh funded price can be tapped.
    if (current.phase === APPROVING_PHASE) figuresChanged(current);
  }
  // Whether a short answer of this purchase arrived after the pricing pass
  // `read` began: its funded price is then priced again at once, nothing
  // asked or written on it (Codex round 69). A pass's own short price
  // takes the short branch instead, where it stands as what to send.
  function shortfallStale(current, read) {
    if ((current.shortGen ?? 0) === (read?.shortAt ?? 0)) return false;
    withdrawFigure(current);
    if (current.priceRead === read) current.priceRead = {};
    emit();
    scheduleQuote(current, 0);
    return true;
  }
  // A refused write's budget paused for another try: a shortfall seen while
  // it was out retires the approval now, before any retry can reopen it.
  function pauseForRetry(current) {
    spendPolicy.pause(current.id);
    current.budgetPaused = true;
    const seen = current.shortDuringWrite;
    current.shortDuringWrite = null;
    if (seen) shortfallKnown(current, seen.walletXdai);
  }
  // The approval an execution started on (`approved`) is the one it acts
  // on: re-read after each await (Codex round 68). One a shortfall retired,
  // or a new tap replaced, sends it back to pricing, nothing spent, where a
  // fresh funded price is asked about.
  function approvalMoved(current, approved) {
    if (current.approval === approved && approved) return false;
    current.executed = false;
    closeWindows(current);
    if (current.phase === 'executing') current.phase = 'quoting';
    emit();
    scheduleQuote(current, 0);
    return true;
  }
  function shortPriceSeen(key, data) {
    const current = operation;
    if (!current || key !== priceKeyOf(current) || data?.sufficientFunds !== false) return;
    const quote = normalizeQuote(data, current.kind);
    if (!quote || quote.sufficientFunds !== false || (toBigInt(quote.xdaiToSendWei) ?? 0n) <= 0n) return;
    shortfallKnown(current, toBigInt(decimal(data.walletXdaiWei) ?? null));
  }
  function dropApproval(current) {
    current.approval = null;
    current.approvedSnapshot = null;
    current.approvalRevoked = false;
    current.finalCheck = false;
    // What the approval bound (its node process and book) goes with it; the
    // next tap binds them afresh.
    current.approvalSpawn = undefined;
    current.approvalBook = undefined;
  }
  // Out of the execution, back to pricing at once, nothing spent: a resize
  // whose price about to be sent was superseded, or says the wallet is
  // short (Codex round 57), or a failed list a newer read answered. The
  // approval is kept for a price it still covers, unless a read revoked it
  // meanwhile (round 58).
  function backToPricing(current, delay = 0) {
    current.executed = false;
    // One a read revoked during the execution goes with it (round 58).
    if (current.approvalRevoked) dropApproval(current);
    current.phase = 'quoting';
    emit();
    scheduleQuote(current, delay);
  }
  // The approval no longer holds where it is checked (the final check, or
  // right before the budget opens): it goes, nothing is spent, and the user
  // is asked again on the new figures.
  function refuseApproval(current) {
    dropApproval(current);
    current.executed = false;
    if (current.phase === 'executing') current.phase = 'quoting';
    figuresChanged(current);
  }

  function figuresChanged(current) {
    withdrawAsk(current);
    if (current.phase === APPROVING_PHASE) current.phase = 'quoting';
    withdrawFigure(current);
    current.notice = { kind: 'figures-changed' };
    emit();
    // The operation's own price said so: its pricing goes on with it.
    if (recordingFor !== null && recordingFor === current.priceRead) return;
    // A read on its way from before owns nothing now.
    current.priceRead = {};
    scheduleQuote(current, 0);
  }

  // The figure up for a price goes, and a pay step with it: back to quoting.
  function withdrawFigure(current) {
    current.quote = null;
    current.snapshot = null;
    if (current.phase === 'awaiting-funds') current.phase = 'quoting';
  }

  // An extension's pricing in flight holds the sampling window open
  // (extensionReading).
  async function requote(current) {
    const close = openWindow(current);
    try {
      await priceOnce(current);
    } finally {
      close();
    }
  }
  function extensionReading() {
    return samplingWindows > 0;
  }
  // An extension's own list, price and checks as one bounded sequence
  // (Codex rounds 58, 65): while one runs, a list another surface reads waits its turn
  // (node-read-boundary.js gate), so no later sample cuts across them; the
  // sequence ends before the approval panel is awaited and before the
  // write. Each opening returns its own closer, closing once;
  // closeWindows ends all of an operation's.
  let samplingWindows = 0;
  let samplingDone = null;
  let releaseSampling = null;
  function openWindow(current) {
    // Any extension (Codex round 65: a plain one's list stands on the batch
    // read on its own too, which a site's list can cut across).
    if (current.kind !== 'extend') return () => {};
    if (samplingWindows === 0) samplingDone = new Promise((resolve) => (releaseSampling = resolve));
    samplingWindows += 1;
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      current.windows.delete(close);
      samplingWindows = Math.max(0, samplingWindows - 1);
      if (samplingWindows === 0) {
        releaseSampling?.();
        releaseSampling = null;
        samplingDone = null;
      }
    };
    (current.windows ??= new Set()).add(close);
    return close;
  }
  function closeWindows(current) {
    for (const close of [...(current.windows ?? [])]) close();
  }
  // The service's own list reads go at once, whatever window is open.
  let selfListing = false;
  function ownList(call) {
    selfListing = true;
    try {
      return call();
    } finally {
      selfListing = false;
    }
  }
  function listTurn() {
    return samplingWindows > 0 && !selfListing ? samplingDone : null;
  }
  async function priceOnce(current) {
    quoteTimer = null;
    if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
    if (current.revoked) {
      failOperation(current, 'owner-gone');
      return;
    }
    // Priced only by the node Freedom runs; while it is stopped or none is
    // decided yet (syncNode), it waits.
    if (!ownNodeUp()) {
      if (OUTSIDE_MODES.has(node.registryMode)) failOperation(current, 'managed-outside');
      else scheduleQuote(current);
      return;
    }
    // The node this price is of: the one it was asked of, from the start.
    const pricedBy = nodeNow();
    const gen = current.readGen;
    // This read owns the operation's pricing from here through the panel's
    // ask: a newer read (a landing's, an approval's) takes it over, and this
    // one then writes nothing.
    // The shortfalls of this purchase known when this pass began (Codex
    // round 69): a funded price it returns is turned into a card only if no
    // exact short answer arrived since (shortfallStale, in askApproval).
    const read = { shortAt: current.shortGen ?? 0 };
    current.priceRead = read;
    const owns = () => current.priceRead === read;
    if (!(await knowExtendedBatch(current, gen, owns))) return;
    if (!owns()) return;
    const priceAt = now();
    // The final check after an approval reads its other inputs again with the
    // price: the list, for a buy (an extension's list was just read); and
    // the book, for a buy on a managed one, whose zero deposit can be
    // Ant's unread book (round 37).
    const roomCheck = current.finalCheck && current.kind !== 'extend' && (current.approvedSnapshot ?? []).some((entry) => entry.key === 'room');
    const approvedBook = (current.approvedSnapshot ?? []).find((entry) => entry.key.startsWith('book:')) ?? null;
    const bookCheck = Boolean(current.finalCheck && current.kind === 'buy' && typeof approvedBook?.value === 'string' && approvedBook.value.startsWith('managed:'));
    // A resize's book (Codex round 57): read through the node's deposit
    // route before the price, so the price's own balances are the newest,
    // when no reading of the payer's book stands (a failed one included),
    // and again for the final check after an approval. Before a resize
    // adding days confirms its rate below (Codex round 59), so a rate read
    // failing while this one is out is read again before that price.
    if (current.kind === 'extend' && current.params.depth != null) {
      const expected = current.approval?.wallet ?? (isAddress(current.quote?.walletAddress) ? current.quote.walletAddress.toLowerCase() : null) ?? account?.walletAddress ?? null;
      const known = expected ? observations.get(`bookpolicy:${expected}`) : null;
      if (current.finalCheck || !known || known.failed) {
        await ownedRead(read, () => api.getSettlementDeposit());
        if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
        if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
          if (!quoteTimer) scheduleQuote(current);
          return;
        }
      }
    }
    // The price is a boundary read (Codex round 38): it and the payer's
    // balances it carries are recorded at its request id, and checked
    // against the standing figure, the moment it answers. That is before
    // its siblings, any confirmation read or the key check are awaited.
    // The rate last confirmed as this price is asked for: what a resize that
    // adds days is priced at, compared with later readings by their own
    // request ids (round 42). With none confirmed (none read yet this run,
    // or the last reading failed), it is read first, from a plain
    // extension's price of the same batch and days, and the resize is priced
    // only on it (Codex round 44): its amount gives no rate of its own, so
    // without one nothing could tell a drained batch's price from a live
    // one's, and a failed reading would never recover.
    // So is a pair (balance and rate) a newer read moved (Codex round 49):
    // the balance and the rate are read again together, so a rate that
    // changed meanwhile can't price the same contradicted pair forever.
    const pairMoved = observations.get(`resize:${current.params?.batchId}`)?.value === REMAINING_MOVED;
    // A resize's floor read below, with the batch's balance at its block.
    let taggedFloor = null;
    // A resize adding days: the block before its price (Codex round 60), what
    // the price is checked between before it is asked about or shown
    // (mixedExact, below), read before its rate is confirmed so nothing is
    // awaited between that and the price.
    if (current.kind === 'extend' && current.params.depth != null && Number(current.params.days) > 0) {
      current.blockBeforePrice = await Promise.resolve()
        .then(() => readChainBlock())
        .then((block) => (typeof block === 'bigint' ? block : null), () => null);
      if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
      if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      // No block, no check of the price (Codex round 63): its figure goes
      // at once, and it is read again at the next poll.
      if (current.blockBeforePrice === null) {
        withdrawFigure(current);
        current.notice = { kind: 'chain-balance-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    if (current.kind === 'extend' && current.params.depth != null && Number(current.params.days) > 0 && (!confirmedRate() || pairMoved)) {
      await ownedRead(read, () => fetchQuote({ kind: 'extend', params: { batchId: current.params.batchId, days: current.params.days, depth: null } })).catch(() => null);
      if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
      if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      if (!confirmedRate()) {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'rate-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    const rateSeen = observations.get('rate');
    current.rateAtDispatch = rateSeen ? { ...rateSeen } : null;
    const pricing = ownedRead(read, () => fetchQuote(current));
    const [res, bookRead] = await Promise.all([
      pricing,
      bookCheck ? readBook(approvedBook.key.slice('book:'.length)).catch(() => false) : true,
      roomCheck ? readInventory().catch(() => {}) : null,
    ]);
    const priceSeq = res.read?.seq ?? null;
    if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
    // Freedom's node stopped running while it read (syncNode): its answer,
    // an error included, says nothing; the purchase waits for the node,
    // with a read due.
    if (current.readGen !== gen || !ownNodeUp()) {
      if (!quoteTimer) scheduleQuote(current);
      return;
    }
    // Another node run, registry or URL answers now: this price is the old
    // one's, so it is never shown, asked about or paid. The next read asks
    // the node there is.
    if (!sameNode(pricedBy)) {
      if (!quoteTimer) scheduleQuote(current);
      return;
    }

    // The final check's book read failed: refused at once, never recovered
    // by a later read under this approval (Codex round 38).
    if (current.finalCheck && !bookRead) {
      refuseApproval(current);
      return;
    }
    // The book the approval is bound to must be the one the fresh check
    // reads: another book, even with the same shortfall, is asked about
    // again (round 42).
    if (current.finalCheck && bookCheck && current.approvalBook) {
      const policyNow = observations.get(`bookpolicy:${approvedBook.key.slice('book:'.length)}`);
      if (!policyNow || policyNow.failed || policyNow.value !== `managed|${current.approvalBook}`) {
        refuseApproval(current);
        return;
      }
    }

    if (!res.ok) {
      if (antStorageApi.isStorageRouteMissing(res) && account) account.storage = 'missing';
      // A newer read of this price answered first: this failure is
      // superseded and ends nothing (round 37); a price is read afresh.
      if (priceSeq !== null && askState({ kind: current.kind, params: current.params, snapshot: [{ key: priceKeyOf(current), seq: priceSeq, value: null }] }, 'ask', { life: false }) !== 'valid') {
        scheduleQuote(current, 0);
        return;
      }
      // Ant's own 404 for an extension's batch ("batch not found on chain"):
      // a chain backend can lag, so it ends nothing; nothing is asked or
      // paid, and the batch is read again at the usual pace. Its list says
      // whether it is gone (round 41).
      if (current.kind === 'extend' && res.status === 404 && !antStorageApi.isStorageRouteMissing(res)) {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'batch-absent-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
      if (isPermanentQuoteFailure(res)) {
        failOperation(current, { reason: 'node', res: answerFacts(res), label: actionLabel(current.kind), read: true });
        return;
      }
      // The final check after an approval couldn't read the inputs again:
      // refused, nothing spent, asked again (rounds 35, 36).
      if (current.finalCheck) {
        refuseApproval(current);
        return;
      }
      // A price that didn't come withdraws the one before (Codex round 33):
      // the wallet may hold enough by now, so nothing asks for an amount, a
      // QR or a Send until a readable price says what is missing.
      withdrawFigure(current);
      current.notice = { kind: 'node', res: answerFacts(res), label: 'Getting a price' };
      emit();
      scheduleQuote(current);
      return;
    }

    // A price that says nothing Freedom can use: no figure stands, and after
    // an approval the final check refuses (Codex round 36: unknown equals
    // nothing).
    const unreadable = () => {
      if (current.finalCheck) {
        refuseApproval(current);
        return;
      }
      current.quote = null;
      current.snapshot = null;
      if (current.phase === 'awaiting-funds') current.phase = 'quoting';
      current.notice = { kind: 'unreadable-price' };
      emit();
      scheduleQuote(current);
    };

    // The snapshot this price builds, checked by the one decider against
    // what was read since, before anything is decided on it (Codex round
    // 36): a superseded answer never asks, shows, pays or ends the
    // operation.
    // Unrecorded (nothing observes it): no price an ask can stand on.
    if (priceSeq === null) {
      unreadable();
      return;
    }
    // A resize's book (Codex round 57), read before this price (above):
    // no ask, and no write, on a book never read.
    const payer = isAddress(res.data?.walletAddress) ? res.data.walletAddress.toLowerCase() : null;
    if (current.kind === 'extend' && current.params.depth != null && payer) {
      const book = observations.get(`bookpolicy:${payer}`);
      if (!book || book.failed) {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'book-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    let built = buildSnapshot(current, res.data, priceSeq);
    // A price on a balance the node couldn't read is no price (round 32),
    // whatever any other read says: said so, with nothing asked or shown.
    if (built.entries.some((entry) => entry.own && entry.key.startsWith('xbzz:') && entry.value === null)) {
      unreadable();
      return;
    }
    // A resize with no added days whose figures fit no balance left (Ant
    // v0.5.81 prices one as exactly that): no price (Codex round 44).
    if (!(Number(current.params?.days) > 0) && built.entries.some((entry) => entry.own && entry.key.startsWith('remaining:') && entry.value === null)) {
      unreadable();
      return;
    }
    // A plain extension's price gives the batch's depth on the chain: one
    // that differs from the depth its own list read (a resize mined but not
    // registered) asks nothing, and pays nothing, until the two agree
    // (round 40). Read again at the usual pace.
    // A resize's price gives the depth now from its cost (Codex round 44).
    const pricedDepth = current.kind !== 'extend' ? null : current.params.depth == null ? res.data?.depth : resizeFacts({ depth: current.params.depth, days: String(current.params.days ?? 0) }, res.data).depth;
    if (Number.isInteger(pricedDepth) && pricedDepth !== current.batchDepth) {
      if (current.finalCheck) {
        refuseApproval(current);
        return;
      }
      withdrawFigure(current);
      // Bounded (Codex round 50): the node's own registration can stay
      // behind the chain for good (a resize mined, its confirmation lost),
      // and the two then never agree on their own.
      current.depthMismatches = (current.depthMismatches ?? 0) + 1;
      if (current.depthMismatches > DEPTH_RECHECKS) {
        failOperation(current, 'batch-depth-mismatch');
        return;
      }
      current.notice = { kind: 'batch-depth-unconfirmed' };
      emit();
      // The chain's depth above the node's: its registration is re-read
      // from the chain once (Ant's connect with no relay keeps the batch's
      // binding and registers it at its on-chain depth; nothing is paid, and
      // the resize that caused it is never sent again). Then the list and
      // the price are read again at once.
      if (!current.registrationRefreshed && pricedDepth > current.batchDepth && typeof api.refreshBatchRegistration === 'function') {
        current.registrationRefreshed = true;
        await api.refreshBatchRegistration({ batchId: current.params.batchId }).catch(() => null);
        if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
        scheduleQuote(current, 0);
        return;
      }
      scheduleQuote(current);
      return;
    }
    current.depthMismatches = 0;
    // A resize that also adds days: Ant prices it at (F - 1) x remaining +
    // F x days x 17,280 x rate per chunk, F = 2^(depth added) (funding.rs),
    // so with any balance left it costs more than F x days x 17,280 at the
    // rate confirmed. A price at or below that fits no batch with time left
    // at that rate: nothing is asked until the batch and the rate read again
    // (round 43). Neither read is taken as the stale one, so it is no drain.
    if (current.kind === 'extend' && current.params.depth != null && Number(current.params.days) > 0) {
      const baseline = current.rateAtDispatch;
      const perChunk = toBigInt(decimal(res.data?.amountPerChunk) ?? null);
      if (baseline && !baseline.failed && perChunk !== null && Number.isInteger(current.batchDepth) && current.params.depth > current.batchDepth) {
        const factor = 2n ** BigInt(current.params.depth - current.batchDepth);
        const floor = factor * BigInt(current.params.days) * BLOCKS_PER_DAY * BigInt(baseline.value);
        if (perChunk <= floor) {
          if (current.finalCheck) {
            refuseApproval(current);
            return;
          }
          withdrawFigure(current);
          current.notice = { kind: 'resize-unconfirmed' };
          emit();
          // The rate read again: a plain extension's price of the same batch
          // and days gives it (a boundary read, recorded as it answers).
          void fetchQuote({ kind: 'extend', params: { batchId: current.params.batchId, days: current.params.days, depth: null } }).catch(() => {});
          scheduleQuote(current);
          return;
        }
        // Above it, the balance left it implies at that rate (Codex round
        // 46): one that fits no whole balance is read again the same way;
        // one that does is observed at this price's request id, so a newer
        // countdown or zero-day price that contradicts it prices it again.
        const left = mixedRemaining(current, res.data);
        if (left === null) {
          if (current.finalCheck) {
            refuseApproval(current);
            return;
          }
          withdrawFigure(current);
          current.notice = { kind: 'resize-unconfirmed' };
          emit();
          void fetchQuote({ kind: 'extend', params: { batchId: current.params.batchId, days: current.params.days, depth: null } }).catch(() => {});
          scheduleQuote(current);
          return;
        }
        observe(`remaining:${current.params.batchId}`, priceSeq, left, { check: false });
        observe(`resize:${current.params.batchId}`, priceSeq, `${left}:${current.rateAtDispatch.value}`, { check: false });
        checkRemaining(current.params.batchId);
        checkResize(current.params.batchId);
      }
    }
    // A resize the postage contract would refuse after Ant took its top-up
    // (Codex round 52): its balance after growing below the contract's
    // floor ends it, nothing paid; a floor that can't be read asks nothing
    // until it can.
    if (current.kind === 'extend' && current.params.depth != null) {
      const { seq: floorSeq, floor } = await readFloor(current.params.batchId);
      taggedFloor = floor;
      if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
      if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      const verdict = floorVerdict(current.params, res.data, current, floor);
      // The contract's rate is another than this price's: nothing derived
      // from the old rate counts (its balance, its time left), so it is
      // priced again at once on the rate there is (Codex round 55).
      if (verdict === 'rate-moved') {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        emit();
        scheduleQuote(current, 0);
        return;
      }
      if (verdict === 'below') {
        failOperation(current, 'resize-below-minimum');
        return;
      }
      if (verdict === 'unknown') {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'resize-floor-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
      // A resize adding days: its price checked against the chain before it
      // is asked about, approved or shown as an amount to send (Codex round
      // 60), as at dispatch. One that doesn't check out is withheld and
      // priced again; after a few in a row the purchase ends.
      // A zero-day resize's price below the balance at the floor's block
      // (Codex round 62): withheld, priced again; counted the same way
      // (round 63), so heads that stay apart end it.
      if (!verifiedPrice(current, res.data, floor, current.blockBeforePrice)) {
        if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
        withdrawFigure(current);
        current.notice = { kind: 'price-rechecking' };
        emit();
        scheduleQuote(current);
        return;
      }
      // The floor it cleared is an input its ask stands on: a newer read
      // that fails or differs withdraws it (round 53).
      built.entries.push({ key: 'floor', seq: floorSeq, value: `${floor.minimum}:${floor.price}`, own: true, grown: grownBalance(current.params, res.data, current).toString() });
      // A resize with no added days: the rate confirmed now (the contract's
      // own, just read), bound in its own right, and the balance and rate
      // together, which a newer countdown can contradict (Codex round 56).
      if (!(Number(current.params.days) > 0)) bindResizePair(current, built.entries, priceSeq, res.data, { seq: floorSeq, value: (floor.price > 1n ? floor.price : 1n).toString() });
    }
    // A plain extension's batch balance on the chain, read like a resize's
    // (Codex round 65): it is what says whether the batch lasts until the
    // top-up, before anything asks for funds or approval, not only right
    // before paying (lifeVerdict reads it, below). Unread, nothing is shown.
    if (current.kind === 'extend' && current.params.depth == null) {
      const { remaining } = await readFloor(current.params.batchId);
      if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
      if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      if (remaining === null) {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'chain-balance-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    // An extension of a batch that would run out before its top-up reaches
    // the contract (Codex round 53): ended, nothing paid. One whose time
    // left no reading says (round 54) asks nothing until one does.
    if (current.kind === 'extend') {
      const life = lifeVerdict(current, res.data);
      if (life === 'late') {
        failOperation(current, 'too-late-to-extend');
        return;
      }
      if (life === 'unknown') {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: lifeDisagrees(current, res.data) ? 'batch-life-rechecking' : 'batch-life-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    if (built.confirm) {
      // A deposit the price asserts on a book whose policy isn't known:
      // the book is read first, and the price judged against it.
      // A boundary read: every input it carries (the payer's balances and
      // the book, the same GET as the account watch's) was recorded and
      // checked as it answered. One of another wallet says nothing of this
      // payer's book.
      const bookRes = await ownedRead(read, () => api.getSettlementDeposit());
      if (bookRes.read && sameNode(bookRes.read.of)) {
        const sameWallet = bookRes.ok && isAddress(bookRes.data?.walletAddress) && isAddress(res.data?.walletAddress) && bookRes.data.walletAddress.toLowerCase() === res.data.walletAddress.toLowerCase();
        if (!sameWallet && isAddress(res.data?.walletAddress)) observe(`book:${res.data.walletAddress.toLowerCase()}`, bookRes.read.seq, undefined);
      }
      if (operation !== current || !QUOTING_PHASES.has(current.phase) || !owns()) return;
      // The node and the pricing generation, again after this await.
      if (current.readGen !== gen || !ownNodeUp() || !sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      built = buildSnapshot(current, res.data, priceSeq);
      if (built.confirm) {
        if (current.finalCheck) {
          refuseApproval(current);
          return;
        }
        withdrawFigure(current);
        current.notice = { kind: 'figures-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
    }
    // A price that leaves out a deposit the book read since says is due:
    // nothing asked or shown on it until the two agree (round 37).
    if (built.held) {
      if (current.finalCheck) {
        refuseApproval(current);
        return;
      }
      withdrawFigure(current);
      current.notice = { kind: 'deposit-unconfirmed' };
      emit();
      scheduleQuote(current);
      return;
    }
    const standing = built.overtaken ? 'changed' : askState({ kind: current.kind, params: current.params, snapshot: built.entries }, 'ask', { life: false });
    if (standing !== 'valid') {
      if (current.finalCheck) {
        refuseApproval(current);
        return;
      }
      withdrawFigure(current);
      emit();
      // Two overlapping readings that disagree (Codex rounds 60, 64): a read
      // asked for now is what resolves them, at once.
      const conflicted = built.entries.some((entry) => {
        const seen = observations.get(entry.key);
        return seen?.cause === 'conflict' && seen.seq > entry.seq;
      });
      scheduleQuote(current, standing === 'changed' || conflicted ? 0 : REQUOTE_MS);
      return;
    }
    // What it implies of the book (a buy priced after the book was read),
    // observed at its request id. Its own facts were recorded as it answered.
    for (const entry of built.entries) {
      if (entry.implied) observe(entry.key, priceSeq, entry.value, { check: false });
    }
    // A top-up's price is an account read too: shown, in the one order, if
    // nothing newer has answered (it replaces orderedDepositRead's own).
    if (current.kind === 'deposit' && !accountSuperseded(priceSeq)) {
      accountApplied = priceSeq;
      accountFailedAt = null;
      setAccount({ ...accountFromDeposit(res.data, priceAt), seq: priceSeq });
    }

    if (current.kind === 'deposit') {
      // Only the node's own word that it has none ends a top-up; a missing
      // or malformed address is no price (chequebookStateOf).
      const book = chequebookStateOf(res.data?.chequebook, 'deposit');
      if (book === 'absent') {
        failOperation(current, 'no-chequebook');
        return;
      }
      if (book === 'unknown') {
        unreadable();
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
        failOperation(current, 'deposit-self-managed');
        return;
      }
      // A top-up to the target is done as "already full", or priced, only
      // on figures that agree (depositNeed): full, or short by exactly the
      // target less the deposit. Any other answer is no price. A chosen
      // amount prices its own amount, whatever the target says.
      if (!current.params.amountPlur) {
        const need = depositNeed(res.data);
        if (need === false) {
          finishOperation(current, { deposit: true, alreadyFull: true });
          return;
        }
        if (need !== true) {
          unreadable();
          return;
        }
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
      unreadable();
      return;
    }
    // After an approval, the final check before spending: the same inputs
    // read again (the price; the list, for a buy or resize; the batch, for
    // an extension), by the one decider on the approved snapshot. One that
    // differs, failed, or wasn't read again refuses: nothing spent, asked
    // again (Codex rounds 35, 36).
    if (current.finalCheck) {
      const fresh = new Set([priceKeyOf(current)]);
      if (current.kind === 'extend') {
        fresh.add(`batch:${current.params.batchId}`);
        fresh.add(`depth:${current.params.batchId}`);
      }
      if ((current.approvedSnapshot ?? []).some((entry) => entry.key === 'room')) fresh.add('room');
      if (bookCheck) fresh.add(approvedBook.key);
      // A resize's book, read again by this price (round 57).
      if (current.kind === 'extend' && current.params.depth != null && isAddress(res.data?.walletAddress)) fresh.add(`bookpolicy:${res.data.walletAddress.toLowerCase()}`);
      current.finalCheck = false;
      if (askState(current, 'authorization', { fresh }) !== 'valid') {
        refuseApproval(current);
        return;
      }
    }
    // The figure on screen, if any, before this price replaces it.
    const shownBefore = current.phase === 'awaiting-funds' ? current.quote : null;
    current.quote = quote;
    // The price as Ant gave it: what a standing transfer is checked
    // against when a floor read's balance answers (Codex round 64).
    current.quoteData = res.data;
    current.snapshot = built.entries;
    current.snapshotBook = built.book ?? null;
    current.pricedBy = pricedBy;
    current.notice = null;
    // An approval whose snapshot no longer holds authorizes nothing (Codex
    // round 36): asked again, even for a price it would cover.
    if (current.approval && askState(current, 'authorization') === 'changed') dropApproval(current);
    // A short price: no approval is asked for, and none waits for funds (the
    // owner's decision, 2026-12-24): one given before a price found the
    // wallet short goes, and the user confirms afresh, on a fresh funded
    // price, once the funds arrive. Meanwhile Setup shows what to send to
    // the node's wallet, advisory (a move between the user's own wallets
    // nothing spends on): only to the vault's own Bee wallet, checked before
    // anything shows where to pay. A node on another identity (a temporary
    // one, before the vault's is put in) gets no request.
    if (!quote.sufficientFunds) {
      shortfallKnown(current, toBigInt(decimal(res.data?.walletXdaiWei) ?? null));
      // Another figure than the one on screen (another wallet, or another
      // amount as shown, to the cent) goes at once, before the reads below,
      // so nothing shows the old one meanwhile.
      if (shownBefore && (shownBefore.send?.wei !== quote.send?.wei || shownBefore.walletAddress !== quote.walletAddress)) {
        current.phase = 'quoting';
        emit();
      }
      // The node must be one that can hold a purchase to its approval at
      // all before anything says to fund it.
      const [, version] = await Promise.all([refreshOwnWallet(), nodeVersion()]);
      if (operation !== current || !QUOTING_PHASES.has(current.phase)) return;
      if (current.readGen !== gen || !ownNodeUp()) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      // Another read took over, or a newer observation contradicted this
      // price meanwhile (checkAsk withdrew it): that read prices. Another
      // node run or URL answers now: a read is due.
      if (!owns() || current.quote !== quote) return;
      if (!sameNode(pricedBy)) {
        if (!quoteTimer) scheduleQuote(current);
        return;
      }
      // Contradicted while the wallet was read (a landing): never shown or
      // asked about; priced afresh.
      if (!askValid(current)) {
        withdrawFigure(current);
        scheduleQuote(current, 0);
        return;
      }
      // A version read that failed can't say this node holds a purchase to
      // its approval (Codex round 66): nothing is shown to send until it
      // reads; a release that can't ends the purchase.
      if (version === null) {
        withdrawFigure(current);
        current.notice = { kind: 'node-version-unconfirmed' };
        emit();
        scheduleQuote(current);
        return;
      }
      if (!supportsCappedSpends(version)) {
        failOperation(current, 'legacy-node');
        return;
      }
      if (!walletIsOwn(quote.walletAddress)) {
        current.withheld = ownWallet === null ? ownWalletReason : 'setting-up';
        current.phase = 'quoting';
        current.notice = { kind: 'withheld' };
        emit();
        scheduleQuote(current);
        return;
      }
      current.withheld = null;
      // A resize short by a block or so of rent its price sampled earlier,
      // while the wallet already covers the cost at the floor read's block
      // and holds the reserve (Codex round 61): nothing is said to send;
      // priced again at the next poll. Still short there, the smaller
      // transfer there is shown (rounds 63, 66).
      if (current.kind === 'extend' && current.params.depth != null && atFloorEstimate(current, quote, res.data, taggedFloor)) {
        withdrawFigure(current);
        current.notice = { kind: 'price-rechecking' };
        emit();
        scheduleQuote(current);
        return;
      }
      // Short: what to send, said while this price stands; the card that
      // follows says the funds arrived.
      current.phase = 'awaiting-funds';
      emit();
      scheduleQuote(current);
      return;
    }
    current.withheld = null;
    // Between the tap and the write (the final check, or a dispatch price
    // superseded): an approval an input of couldn't be read again since
    // authorizes nothing yet, no write until a readable read. The list,
    // which no price reads, is read again now (round 39). One for another
    // node run or payer, or below this price, is no approval of it: asked
    // again below.
    if (current.approval && askState(current, 'authorization') === 'failed' && covers(current.approval, spendRecord(current))) {
      withdrawFigure(current);
      current.notice = { kind: 'figures-unconfirmed' };
      emit();
      if (observations.get('room')?.failed && (current.approvedSnapshot ?? []).some((entry) => entry.key === 'room')) void refreshInventory();
      scheduleQuote(current);
      return;
    }
    // A funded price: asked about now ("Funds received" after a wait), and
    // again on one the approval no longer authorizes. Authorized: decided
    // here, nothing awaited between this price's checks and the write.
    if (!authorized(current)) {
      await approvedNow(current, () => quoteAgain(current), { read, quote });
      return;
    }
    await execute(current);
  }

  /**
   * Start the operation `request` names, chosen in the chrome window
   * `sender`: its approvals panel is asked to approve what it spends.
   */
  function arm(request, { sender = null } = {}) {
    if (disposed) return { ok: false, error: 'Freedom is shutting down.' };
    if (operation?.phase === 'executing') {
      const doing = { deposit: 'topping up the deposit', extend: 'extending storage' }[operation.kind] ?? 'buying storage';
      return { ok: false, error: `Freedom is already ${doing}. Wait for it to finish.`, operation: { id: operation.id, phase: operation.phase } };
    }
    if (operation?.phase === 'confirming') {
      return {
        ok: false,
        error: 'Freedom is still checking the storage your node bought. Wait for it to finish.',
        operation: { id: operation.id, phase: operation.phase },
      };
    }
    // Freedom spends only through the node it runs: on any other, nothing
    // is asked, priced for writing or sent (#1571).
    if (node.registryMode !== 'bundled') {
      return { ok: false, error: MANAGED_OUTSIDE_MESSAGE, managedOutside: true };
    }
    // Try Again (`tryAgain`: the failed result's id): only while that result
    // is still the one on screen, still failed, and its outcome still
    // "nothing sent" (#1571). Any other failure gets no second attempt: the
    // user checks, and may start a new purchase, a request of its own.
    let parsed;
    if (request?.tryAgain !== undefined && request?.tryAgain !== null) {
      const shown = operation && operation.id === request.tryAgain ? publicOperation(operation) : null;
      if (!shown || shown.phase !== 'failed') return { ok: false, error: RETRY_STALE_MESSAGE, stale: true };
      if (shown.outcome !== 'nothing-sent') return { ok: false, error: TRY_AGAIN_REFUSED_MESSAGE, stale: true };
      // Exactly the failed result's own request, whatever else came with it.
      parsed = parseRequest(operation.request);
    } else {
      parsed = parseRequest(request);
    }
    if (parsed.error) return { ok: false, error: parsed.error };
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
    // A purchase still pricing or asked about after a payment of it may have
    // gone out is never replaced unseen: the user cancels it first, and its
    // outcome shows (#1571).
    if (operation && !ENDED_PHASES.has(operation.phase) && sentOf(operation) === 'maybe') {
      // Which result it speaks of: Setup drops it once that result changes.
      return { ok: false, error: PAID_ON_SCREEN_MESSAGE, operation: { id: operation.id, phase: operation.phase } };
    }
    clearQuoteTimer();
    withdrawAsk(operation);
    if (operation) retireBudget(operation);
    // Replaced before it ended, nothing of it sent.
    if (operation && !ENDED_PHASES.has(operation.phase)) cancelledUnsent(operation);
    // A warning of a buy that may have paid stays: arming is no choice tied
    // to it (the Agent arms with nothing shown). Its approval shows it, and
    // only that approval, approved, clears it (askApproval, Codex round 30).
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
      // Why it failed, as facts (failOperation); its words are composed on read.
      failure: null,
      result: null,
      executed: false,
      // Writes tried again after a dropped connection (classifyChainFailure).
      transientRetries: 0,
      // The ids of the open payments the user said they checked.
      acknowledged,
      // What stopped it, when an open payment did: listed on the Setup
      // screen, whose "I checked, continue anyway" names them.
      blockedBy: null,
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
        if (!armed || armed.sender !== sender || armed.phase === 'confirming' || ENDED_PHASES.has(armed.phase)) return;
        armed.revoked = true;
        armed.ownerStop.abort();
        if (armed.phase !== 'executing') cancel(armed.id);
      });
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
    // Bought on the node's answer, and still being checked: nothing to
    // cancel, and its outcome is followed to the end.
    if (operation.phase === 'confirming') {
      return { ok: false, error: CONFIRMING_NOT_CANCELLED_MESSAGE };
    }
    withdrawAsk(operation);
    retireBudget(operation);
    clearQuoteTimer();
    stopConfirmPoll();
    // Cancelled (Cancel, a rejection in the panel, its window closing) after
    // a payment of it may have gone out: the cancellation stays on screen,
    // with that outcome and Check Deposit, until a viewer leaves it, like a
    // failure (#1571). Nothing of it sent: it goes. A finished one keeps its
    // outcome.
    if (!ENDED_PHASES.has(operation.phase)) {
      if (sentOf(operation) === 'maybe') {
        operation.phase = 'cancelled';
        operation.withheld = null;
        operation.notice = null;
        recordOutcome(operation);
        emit();
        return { ok: true, state: getState() };
      }
      cancelledUnsent(operation);
    }
    operation = null;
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
    if (!ENDED_PHASES.has(operation.phase)) {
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
    if (!ENDED_PHASES.has(operation.phase)) return;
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

  // The node and account a picker's prices are read of (attachQuote): the
  // account object itself, so an old missing-route answer never marks a
  // newer one, and its payer's generation.
  function pickerRead() {
    return { node: nodeNow(), account, accountGen };
  }
  // Read of another node or payer than there is now: its prices, and its
  // errors, are no one's to show. A re-read of the same payer is no change
  // (Codex round 54).
  function pickerReadStale(readOf) {
    return !sameNode(readOf.node) || accountGen !== readOf.accountGen;
  }
  const PICKER_NODE_CHANGED = 'The Swarm node changed while this price was read. Try again.';

  // A picker's price is a boundary read like the operation's own (Codex
  // rounds 37, 38): of exactly that purchase, and of the payer's balances,
  // recorded by its request id for the node it went to, and checked the
  // moment it answers, before its sibling options; a failed one leaves that
  // price unconfirmed. A different purchase's price leaves an ask alone; the
  // same purchase's, or the payer's balances, that differ or fail withdraw
  // it.
  const observedQuote = (op) => fetchQuote(op);

  async function getPlans({ again = true } = {}) {
    const readOf = pickerRead();
    const results = await Promise.all(
      PLANS.map((plan) => observedQuote({ kind: 'buy', params: { depth: plan.depth, days: plan.days } }))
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
      ...durations.map(({ days }) => observedQuote({ kind: 'extend', params: { batchId: id, days, depth: null } })),
      ...sizes.map(({ depth }) => observedQuote({ kind: 'extend', params: { batchId: id, days: 0, depth } })),
    ]);
    if (pickerReadStale(readOf)) {
      if (again) return getExtendOptions(batchId, currentDepth, { again: false });
      return { error: PICKER_NODE_CHANGED, durations: [], sizes: [] };
    }
    emit();
    // A size the postage contract would refuse with the same expiry (Codex
    // round 52) is offered as that, never as a price. One floor read for
    // all its sizes, an observation like any other (round 53): a standing
    // resize whose floor it can't confirm is withdrawn with it.
    const { floor } = sizes.length > 0 ? await readFloor() : { floor: null };
    if (pickerReadStale(readOf)) {
      if (again) return getExtendOptions(batchId, currentDepth, { again: false });
      return { error: PICKER_NODE_CHANGED, durations: [], sizes: [] };
    }
    const verdicts = sizes.map(({ depth }, i) => (results[durations.length + i]?.ok ? floorVerdict({ depth, days: 0 }, results[durations.length + i].data, null, floor) : 'clears'));
    return {
      durations: durations.map((d, i) => attachQuote(d, results[i], 'extend', readOf)),
      sizes: sizes.map((s, i) => {
        const option = attachQuote(s, results[durations.length + i], 'extend', readOf);
        if (verdicts[i] === 'below') return { ...option, quote: null, error: SIZE_BELOW_MINIMUM };
        if (verdicts[i] === 'unknown') return { ...option, quote: null, error: SIZE_FLOOR_UNKNOWN };
        return option;
      }),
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
    const res = await observedQuote({ kind: parsed.kind, params: parsed.params });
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
    nodeReads.clearObserver(readObserver);
    // No list waits on a service that's gone.
    if (operation) closeWindows(operation);
    samplingWindows = 0;
    releaseSampling?.();
    releaseSampling = null;
    samplingDone = null;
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

  // Every read at the read boundary reaches this service (Codex round 38).
  const readObserver = { begin: beginRead, record: recordRead, gate: listTurn };
  nodeReads.setObserver(readObserver);

  return {
    getState,
    outcomeOf,
    dismissPaymentNote,
    dismissUnresolved,
    ensureWallet,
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
      unresolvedStore: createUnresolvedPurchaseSettingsStore(),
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
  // Storage's "I checked" beside the warning of a buy that may have paid.
  ipcMain.handle(IPC.SWARM_SETUP_DISMISS_UNRESOLVED, (_event, id) => svc.dismissUnresolved(typeof id === 'string' ? id.slice(0, 256) : null));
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
  createUnresolvedPurchaseSettingsStore,
  classifyReadiness,
  normalizeQuote,
  roundUpToCent,
  formatUnits,
  normalizeSwarmMode,
  parseDepositAmount,
  classifyChainFailure,
  readPostageFloorOnChain,
  readChainBlockOnChain,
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
  INVENTORY_FRESH_MS,
  MIN_DEPOSIT_AMOUNT_PLUR,
  MAX_DEPOSIT_AMOUNT_PLUR,
};

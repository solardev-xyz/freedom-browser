/**
 * Transaction Service
 *
 * Handles gas estimation, transaction building, and broadcasting.
 * Signing is delegated to a Signer (see ./signers.js), so this module
 * never touches key material.
 */

const { parseUnits, formatUnits, Interface, Transaction, keccak256 } = require('ethers');
const chainData = require('../networks/chain-data');
const { getTxExplorerUrl } = require('./chains');
const { isRemoteSendProvablyUnsent } = require('./remote/errors');
const { closedText, getIntentStore } = require('./intent-store');
const { isStateUnknown } = require('../core/core-client');
const { reserve, withAccountLock, withIntentKeyLock } = require('./nonce-reservations');
// Every send is built one way, which a confirmation binds (signing-confirmation.js).
const { buildTransaction } = require('./signing-utils');

// ERC-20 transfer function interface
const ERC20_INTERFACE = new Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
]);

// OP-stack chains charge an L1 data fee and an operator fee on top of
// gasLimit x fee, and the sequencer checks the balance covers both before
// the transaction runs (op-geth buyGas: value + gasLimit * maxFeePerGas +
// l1Cost + operatorCost). Both are read from the GasPriceOracle predeploy.
// Every chain listed is past Fjord and Isthmus, which these calls need.
const OP_STACK_CHAIN_IDS = new Set([10, 8453, 84532, 11155420]);
const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const GAS_PRICE_ORACLE_INTERFACE = new Interface([
  'function getL1FeeUpperBound(uint256 _unsignedTxSize) view returns (uint256)',
  'function getOperatorFee(uint256 _gasUsed) view returns (uint256)',
]);
// The L1 base fee keeps moving after review; reserve three times the bound
// so a send that sits on the review screen for a while still fits.
const L1_FEE_HEADROOM = 3n;
// Placeholders as long as any real value, so the serialized size is at least
// the real transaction's. getL1FeeUpperBound prices that size as if nothing
// compressed, which getL1Fee would not for these repetitive bytes.
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;

async function readGasPriceOracle(chainId, fn, args) {
  const { result } = await chainData.request(chainId, 'eth_call', [
    { to: GAS_PRICE_ORACLE, data: GAS_PRICE_ORACLE_INTERFACE.encodeFunctionData(fn, args) },
    'latest',
  ]);
  return GAS_PRICE_ORACLE_INTERFACE.decodeFunctionResult(fn, result)[0];
}

/**
 * Fee to keep back beyond gasLimit x fee per gas: on an OP-stack chain the
 * L1 data fee (upper bound, with headroom) plus the operator fee for this
 * gas limit; 0 on every other chain. Throws when the oracle cannot answer,
 * so a caller never mistakes "unknown" for "free".
 */
async function estimateL1Fee({ to, data, chainId, gasLimit }) {
  if (!OP_STACK_CHAIN_IDS.has(Number(chainId))) return 0n;
  const unsigned = Transaction.from({
    type: 2,
    chainId,
    nonce: Number.MAX_SAFE_INTEGER,
    to,
    value: MAX_UINT256,
    data: data || '0x',
    gasLimit: MAX_UINT64,
    maxFeePerGas: MAX_UINT256,
    maxPriorityFeePerGas: MAX_UINT256,
  }).unsignedSerialized;
  const size = (unsigned.length - 2) / 2;
  const [l1Fee, operatorFee] = await Promise.all([
    readGasPriceOracle(chainId, 'getL1FeeUpperBound', [size]),
    readGasPriceOracle(chainId, 'getOperatorFee', [gasLimit]),
  ]);
  return l1Fee * L1_FEE_HEADROOM + operatorFee;
}

/**
 * Estimate gas for a transaction
 * @param {Object} params - Transaction parameters
 * @param {string} params.from - Sender address
 * @param {string} params.to - Recipient address
 * @param {string} params.value - Value in wei (as string)
 * @param {string} [params.data] - Transaction data (for token transfers)
 * @param {number} params.chainId - Chain ID
 * @param {boolean} [params.includeL1Fee] - Also return `l1Fee`, what an
 *   OP-stack chain charges on top of gasLimit x fee (L1 data fee with
 *   headroom, plus operator fee); '0' elsewhere
 * @returns {Promise<{gasLimit: string, l1Fee?: string}>}
 */
async function estimateGas({ from, to, value, data, chainId, includeL1Fee = false }) {
  try {
    const tx = {
      from,
      to,
      value: value || '0',
    };

    if (data) {
      tx.data = data;
    }

    const { result } = await chainData.request(chainId, 'eth_estimateGas', [tx]);
    const gasLimit = BigInt(result);

    // Add 20% buffer for safety
    const bufferedGas = (gasLimit * 120n) / 100n;

    const estimate = { gasLimit: bufferedGas.toString() };
    if (includeL1Fee) {
      estimate.l1Fee = (
        await estimateL1Fee({ to, data, chainId, gasLimit: bufferedGas })
      ).toString();
    }
    return estimate;
  } catch (err) {
    console.error('[TransactionService] Gas estimation failed:', err);
    throw new Error(`Gas estimation failed: ${err.message}`, { cause: err });
  }
}

/**
 * Get current gas prices for a chain
 * Returns EIP-1559 fee data with market preset
 * @param {number} chainId - Chain ID
 * @returns {Promise<Object>} Gas price data
 */
async function getGasPrices(chainId) {
  try {
    const quote = await chainData.getFeeQuote(chainId);
    console.log('[TransactionService] Fee quote:', {
      chainId,
      type: quote.type,
      source: quote.source,
      maxFeePerGas: quote.maxFeePerGas,
      maxPriorityFeePerGas: quote.maxPriorityFeePerGas,
      gasPrice: quote.gasPrice,
    });
    return quote;
  } catch (err) {
    console.error('[TransactionService] Failed to get gas prices:', err);
    throw new Error(`Failed to get gas prices: ${err.message}`, { cause: err });
  }
}

/**
 * getGasPrices result → the fee fields buildTransaction / send params
 * expect, so callers don't re-derive the eip1559-vs-legacy branch.
 * @param {Object} gasPrices - Result of getGasPrices
 * @returns {{maxFeePerGas: string, maxPriorityFeePerGas: string}|{gasPrice: string}}
 */
function toFeeFields(gasPrices) {
  return gasPrices.type === 'eip1559'
    ? {
        maxFeePerGas: gasPrices.maxFeePerGas,
        maxPriorityFeePerGas: gasPrices.maxPriorityFeePerGas,
      }
    : { gasPrice: gasPrices.gasPrice };
}

/**
 * Build ERC-20 transfer calldata
 * @param {string} to - Recipient address
 * @param {string} amount - Amount in token's smallest unit (as string)
 * @returns {string} Encoded calldata
 */
function buildErc20TransferData(to, amount) {
  return ERC20_INTERFACE.encodeFunctionData('transfer', [to, amount]);
}

/**
 * Parse amount string to wei/smallest unit
 * @param {string} amount - Human-readable amount (e.g., "1.5")
 * @param {number} decimals - Token decimals
 * @returns {bigint} Amount in smallest unit
 */
function parseAmount(amount, decimals = 18) {
  return parseUnits(amount, decimals);
}

/**
 * Format amount from wei/smallest unit to human-readable
 * @param {string|bigint} amount - Amount in smallest unit
 * @param {number} decimals - Token decimals
 * @returns {string} Human-readable amount
 */
function formatAmount(amount, decimals = 18) {
  return formatUnits(amount, decimals);
}


/**
 * Fill in fee parameters the caller didn't supply.
 *
 * ethers' Wallet.sendTransaction used to populate missing fees from the
 * network before signing. Now that signing and broadcasting are separate
 * steps nothing does, so an unpriced tx would be signed with
 * maxFeePerGas = 0 and rejected by every node as underpriced — on a
 * hardware wallet, only after the user confirmed it on-device. Populate
 * (or refuse) here, before the signer is ever asked to sign.
 *
 * @param {Object} params
 * @returns {Promise<{maxFeePerGas?: string, maxPriorityFeePerGas?: string, gasPrice?: string}>}
 */
/**
 * Whether a transaction names its own fees, which resolveFeeParams keeps:
 * both EIP-1559 fees, or a gas price. One that doesn't is given today's.
 */
function namesOwnFees({ maxFeePerGas, maxPriorityFeePerGas, gasPrice }) {
  return Boolean((maxFeePerGas && maxPriorityFeePerGas) || gasPrice);
}

async function resolveFeeParams({ maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId }) {
  if (namesOwnFees({ maxFeePerGas, maxPriorityFeePerGas, gasPrice })) {
    return { maxFeePerGas, maxPriorityFeePerGas, gasPrice };
  }

  const fees = await getGasPrices(chainId);

  // The quote carries its headroom (the core's fee quote, chain-data.js): a
  // type-2 cap of 2x base fee + tip. Sign it as quoted; an EIP-1559 quote
  // that cannot form a valid transaction is never downgraded to a legacy
  // gasPrice here (#749). Main's router also lifts a legacy quote above
  // eth_gasPrice and sets a minimum tip; the core's quote doesn't yet.
  if (fees.type === 'eip1559') {
    if (
      isPositiveFee(fees.maxFeePerGas) &&
      isPositiveFee(fees.maxPriorityFeePerGas) &&
      BigInt(fees.maxPriorityFeePerGas) <= BigInt(fees.maxFeePerGas)
    ) {
      return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
    }
  } else if (isPositiveFee(fees.gasPrice)) {
    return { gasPrice: fees.gasPrice };
  }

  throw new Error('Unable to determine a gas price for this transaction. Please try again.');
}

function isPositiveFee(value) {
  try {
    return value !== undefined && value !== null && BigInt(value) > 0n;
  } catch {
    return false;
  }
}

// Today's friendly texts for send failures (texts are PR 10's). Device
// backends' errors and the intent records' own refusals carry a stable code
// and a message meant for the user, so they pass through as they are.
function toSendError(err) {
  // A confirmation the identity core refused at the signature (freedom-core
  // design 0012) keeps its code: nothing was signed.
  if (typeof err.code === 'string' && /^(LEDGER|REMOTE|INTENT|NONCE)_|^SIGNING_NOT_CONFIRMED$/.test(err.code)) {
    return err;
  }

  const message = String(err?.message || '');
  const normalizedMessage = message.toLowerCase();
  if (normalizedMessage.includes('insufficient funds')) {
    return new Error('Insufficient funds for transaction', { cause: err });
  }
  if (
    [
      'nonce too low',
      'nonce too high',
      'invalid nonce',
      'nonce has already been used',
      'replacement transaction underpriced',
    ].some((pattern) => normalizedMessage.includes(pattern))
  ) {
    return new Error('Transaction nonce error. Please try again.', { cause: err });
  }
  if (
    normalizedMessage.includes('priority fee') ||
    normalizedMessage.includes('priorityfee') ||
    normalizedMessage.includes('maxfeepergas') ||
    normalizedMessage.includes('maxpriorityfeepergas') ||
    normalizedMessage.includes('fee cap') ||
    normalizedMessage.includes('base fee')
  ) {
    return new Error('Transaction fee data is invalid. Please refresh and try again.', {
      cause: err,
    });
  }
  if (normalizedMessage.includes('gas')) {
    return new Error('Gas estimation error. The transaction may fail.', { cause: err });
  }
  // Server errors (rate limiting, blocked, etc.)
  if (
    err.code === 'SERVER_ERROR' ||
    message.includes('SERVER_ERROR') ||
    message.includes('403') ||
    message.includes('429') ||
    normalizedMessage.includes('invalid numeric value')
  ) {
    return new Error('RPC provider temporarily unavailable. Please try again.', { cause: err });
  }

  return new Error(`Transaction failed: ${err.message}`, { cause: err });
}

// A send with `redactErrors` (the domains flow: its commitment and reveal
// carry preimages) logs no details and fails with one of two plain errors.
// The operation journal (domains/service.js) owns the reconciliation of an
// uncertain one.
const WITHHELD = 'Sensitive transaction details withheld';

function logFailure(label, err, redact) {
  console.error(`[TransactionService] ${label}:`, redact ? WITHHELD : err);
}

function redactedSendError(broadcastAttempted) {
  const error = new Error(
    broadcastAttempted
      ? 'The wallet transaction did not return a confirmed broadcast result. Inspect the saved operation before retrying.'
      : 'The wallet did not broadcast this transaction. A fresh approval is needed to resume.'
  );
  error.code = broadcastAttempted ? 'DOMAIN_BROADCAST_UNKNOWN' : 'DOMAIN_NOT_BROADCAST';
  return error;
}

/**
 * Phone wallets (the remote signer) populate fees, pick the nonce and
 * broadcast through their own RPC, so main has neither the nonce nor the
 * bytes: no intent record, no reservation (design 0005, "Retrying an
 * intent"). Only the intent fields go over; our gas parameters would be
 * stale guesses by the time the user confirms on the device.
 *
 * A lost answer to a payment that reached the phone is
 * REMOTE_OUTCOME_UNKNOWN (remote/bridge.js), passed through as it is: the
 * payment may have been sent, and nothing here sends it again.
 *
 * The identity core checks the reported transaction (design 0012, PHN-2):
 * the result carries its `phoneCheck`, `verified` when the transaction was
 * visible at the answer and is the one asked for; `unverified`, with
 * `phoneRecord` (the core's job id and `answeredAt`), when it wasn't
 * visible yet or the read failed, and the core saved its record; `unknown`
 * when that save failed (`durable: false`, the core still checks it in
 * memory). tx-recorder.js keeps the job in the payment's history row, for
 * the core's `phone.checked`. A visible transaction that isn't the one
 * asked for is refused (REMOTE_WRONG_TRANSACTION, REMOTE_WRONG_ACCOUNT),
 * never recorded as the payment.
 */
async function sendThroughDevice(
  { to, value, data, chainId, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, redactErrors = false },
  signer,
  { beforeSign = null } = {}
) {
  let broadcastAttempted = false;
  try {
    const from = await signer.getAddress();
    // The caller's last check, after the address lookup and with no await
    // before the signer's call: its refusal sends nothing.
    runBeforeSign(beforeSign);
    broadcastAttempted = true;
    let sent;
    try {
      sent = await signer.sendTransaction({ to, value, data, chainId, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice });
    } catch (err) {
      // A phone rejection, or a failure before the request ever reached
      // the phone, broadcast nothing; only the rest stays uncertain.
      if (isRemoteSendProvablyUnsent(err)) broadcastAttempted = false;
      throw err;
    }
    const answeredAt = Date.now();
    const { hash, outcome, job } = sent;
    const phoneCheck = outcome === 'verified' || outcome === 'unverified' ? outcome : 'unknown';
    console.log('[TransactionService] Transaction broadcast by signer:', hash, phoneCheck);
    return {
      hash,
      from,
      to,
      value,
      chainId,
      explorerUrl: getTxExplorerUrl(chainId, hash),
      phoneCheck,
      ...(phoneCheck !== 'verified' && typeof job === 'string'
        ? { phoneRecord: { job, answeredAt, ...(sent.durable === false ? { durable: false } : {}) } }
        : {}),
    };
  } catch (err) {
    // Withdrawn by the caller's check: nothing sent, and the caller hears
    // its own refusal.
    if (guardRefusals.has(err)) throw err;
    logFailure('Transaction failed', err, redactErrors);
    if (redactErrors) throw redactedSendError(broadcastAttempted);
    throw toSendError(err);
  }
}

// The txpool refusals design 0005 lists ("Refusals"), as a `rejected`
// outcome's reason class.
const REFUSAL_CLASSES = [
  'insufficient funds',
  'nonce too low',
  'replacement transaction underpriced',
  'transaction underpriced',
  'intrinsic gas too low',
  'exceeds block gas limit',
  'max fee per gas less than block base fee',
  'max priority fee per gas higher than max fee per gas',
  'invalid sender',
  'invalid chain id',
  'oversized data',
  'transaction type not supported',
];

function refusalClass(err) {
  const message = String(err?.message || '');
  return REFUSAL_CLASSES.find((refusal) => message.startsWith(refusal)) ?? null;
}

function shortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

/**
 * Hand a committed transaction of an intent to the broadcaster, and record
 * how it ended. The handoff is committed before the bytes leave main.
 *
 * Returns for `sent` and `uncertain`: `uncertain` may have been sent, so it
 * is never a failure, and the hash is always main's own keccak of the bytes.
 * Throws only for `rejected` and `not_sent` (today's texts, with `outcome`,
 * `intentId` and, for a refusal, its `reasonClass` on the error); nothing
 * after a broadcast that may have gone out throws.
 *
 * @param {Object} intent - Intent store view: intentId, chainId, sender, nonce
 * @param {{ handoffId: string, hash: string, raw: string }} handoff
 * @param {{ resent?: boolean }} [extra]
 * @param {{ redact?: boolean }} [options] `redactErrors`: fail as
 *   redactedSendError (`uncertain` and `rejected` as possibly broadcast,
 *   `not_sent` as not), and log no details
 */
async function broadcastIntent(intent, handoff, extra = {}, { redact = false } = {}) {
  const { intentId, chainId } = intent;
  const { hash, raw } = handoff;
  // Everything the result needs, before the bytes go anywhere.
  const parsed = Transaction.from(raw);
  const result = {
    hash,
    nonce: parsed.nonce,
    from: parsed.from,
    to: parsed.to,
    value: parsed.value.toString(),
    chainId,
    explorerUrl: getTxExplorerUrl(chainId, hash),
    intentId,
    ...extra,
  };

  let outcome;
  let source;
  let failure = null;
  try {
    const broadcast = await chainData.broadcastRawTransaction(chainId, raw);
    source = broadcast?.source ?? null;
    // `sent` only when the broadcaster names these very bytes.
    const named = typeof broadcast?.result === 'string' && broadcast.result.toLowerCase() === hash;
    outcome = broadcast?.outcome !== 'uncertain' && named ? 'sent' : 'uncertain';
    if (outcome === 'uncertain' && broadcast?.result && !named) {
      console.warn(
        `[TransactionService] Broadcaster answered ${broadcast.result} for ${hash}; treating it as uncertain`
      );
    }
  } catch (err) {
    failure = err;
    source = err?.source ?? null;
    // A throw with no outcome may have gone out.
    outcome =
      err?.outcome === 'rejected' || err?.outcome === 'not_sent' ? err.outcome : 'uncertain';
  }

  try {
    await getIntentStore().outcome({
      intentId,
      handoffId: handoff.handoffId,
      outcome,
      source: shortText(source, 64),
      reasonClass: outcome === 'rejected' ? refusalClass(failure) : null,
    });
  } catch (err) {
    // The handoff stays open: possibly sent, which is the safe reading.
    console.warn(
      `[TransactionService] Could not record the outcome of intent ${intentId}:`,
      err.message
    );
  }

  if (outcome === 'rejected' || outcome === 'not_sent') {
    logFailure('Transaction failed', failure, redact);
    // Fail-closed for the domains journal: only `not_sent` proves nothing left.
    if (redact) throw redactedSendError(outcome !== 'not_sent');
    const error = toSendError(failure);
    error.outcome = outcome;
    error.intentId = intentId;
    if (outcome === 'rejected') error.reasonClass = refusalClass(failure);
    throw error;
  }
  if (failure) {
    console.warn(
      `[TransactionService] Broadcast of ${hash} ended without an outcome:`,
      redact ? WITHHELD : failure.message
    );
  }
  // The domains flow's journal reconciles a send that may have gone out
  // (domains/service.js): it is told so, not handed a result.
  if (redact && outcome === 'uncertain') throw redactedSendError(true);
  console.log(`[TransactionService] Transaction ${outcome}:`, hash);
  return { ...result, outcome, broadcastSource: source };
}

// The identity core's answer to a commit was lost (it died or hung with the
// request written: design 0013's coordinator call G9), or came back too
// large for one frame, its state unknown (freedom-core #697). The intent may be
// held at its nonce, never handed off: nothing was sent, the commit is never
// sent again, and once the core answers it shows among the held intents,
// for the user to send again rather than pay a second time.
function commitUnknown(err) {
  const error = new Error(
    "The wallet couldn't confirm it recorded this payment, and sent nothing. If it shows " +
      'under Payments waiting, send it again from there rather than starting a new one.',
    { cause: err }
  );
  error.code = 'INTENT_COMMIT_UNKNOWN';
  return error;
}

// The identity core's answer to a replacement's commit was lost, or came
// back too large for one frame, its state unknown (freedom-core #697): the
// replacement may be recorded, and this attempt sent nothing. The intent's
// earlier transactions at its nonce may still land.
function replacementUnknown(err) {
  const error = new Error(
    "The wallet couldn't confirm it recorded this replacement, and sent nothing for it. " +
      'The payment may still go through at its earlier fee: check Payments waiting before trying again.',
    { cause: err }
  );
  error.code = 'INTENT_REPLACEMENT_UNKNOWN';
  return error;
}

// A lost answer to a commit: `core_unavailable`, or `state_unknown`.
const commitLost = (err) => err?.code === 'core_unavailable' || isStateUnknown(err);

// Committed, but not handed off: nothing left main.
function notSent(err, intentId) {
  const error = toSendError(err);
  error.outcome = 'not_sent';
  error.intentId = intentId;
  return error;
}

/**
 * A new intent: reserve the account's next nonce, build the transaction at
 * it, sign it (vault through the core, or a Ledger approval) and commit it,
 * all under the account's lock. Resolves with the committed intent (its id
 * named by the store); nothing has been sent yet. A failure before the
 * commit (a rejection on the device, a locked vault, a refused commit)
 * leaves nothing recorded.
 */
// The refusals a caller's guard threw to withdraw a send (guardCommit): they
// reach the caller as they are, never wrapped as a send's failure.
const guardRefusals = new WeakSet();

/**
 * The caller's check right before a signer is called (`beforeSign`, the
 * Agent's: the token its amount was computed from is still the wallet's,
 * freedom-core #784), run with no await before the signer's call. What it
 * throws withdraws the send, nothing signed, and reaches the caller as it
 * is.
 */
function runBeforeSign(beforeSign) {
  if (typeof beforeSign !== 'function') return;
  try {
    beforeSign();
  } catch (err) {
    if (err && typeof err === 'object') guardRefusals.add(err);
    throw err;
  }
}

/**
 * Run `effect` (a commit, a handoff) through the caller's guard, which runs
 * it itself in the same run as its last check, or throws to withdraw the
 * send. An error of the effect's own stays an effect's; anything else the
 * guard throws is its refusal.
 */
async function runGuarded(guard, effect) {
  let effectError = null;
  const run = async () => {
    try {
      return await effect();
    } catch (err) {
      effectError = err;
      throw err;
    }
  };
  try {
    return await guard(run);
  } catch (err) {
    if (err !== effectError && err && typeof err === 'object') guardRefusals.add(err);
    throw err;
  }
}

/**
 * Throws CHAIN_NOT_SENDABLE for a chain Freedom sends nothing on: a custom
 * chain saved before with currency decimals other than 18 (freedom-browser
 * #1665; network-registry.js `chainSendable`). Every send here checks it
 * before anything is signed or sent again: a new one, a held one's bytes
 * again, or a replacement.
 */
function assertChainSendable(chainId) {
  require('../networks/network-registry').assertChainSendable(chainId);
}

async function commitNewIntent(params, signer, { context = {}, key = null, guardCommit = null, beforeSign = null } = {}) {
  const { to, value, data, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId } =
    params;
  if (!gasLimit) throw new Error('Missing gas limit: refusing to sign a transaction without one');
  // All raw-signing backends need complete fee data before device approval.
  const fees = await resolveFeeParams({ maxFeePerGas, maxPriorityFeePerGas, gasPrice, chainId });
  const store = getIntentStore();
  await store.ready;

  let intent;
  try {
    const from = await signer.getAddress();
    let nonceSource;
    const readPending = async () => {
      const response = await chainData.request(chainId, 'eth_getTransactionCount', [
        from,
        'pending',
      ]);
      nonceSource = response.source;
      return BigInt(response.result);
    };

    intent = await reserve({ chainId, sender: from, readPending, store }, async (nonce) => {
      const tx = buildTransaction({
        to,
        value,
        data,
        gasLimit,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        gasPrice: fees.gasPrice,
        nonce,
        chainId,
      });

      console.log('[TransactionService] Signing transaction:', {
        to: tx.to,
        value: tx.value,
        gasLimit: tx.gasLimit,
        chainId: tx.chainId,
        nonce: tx.nonce,
        nonceSource,
      });

      // The caller's last check, after the address, fee and nonce lookups,
      // with no await before the signer's call.
      runBeforeSign(beforeSign);
      const raw = await signer.signTransaction(tx);
      // The store names the intent: its id comes back with the commit,
      // before anything is handed off.
      const commit = () =>
        store
          .commit({
            chainId,
            sender: from,
            nonce,
            hash: keccak256(raw),
            raw,
            via: 'original',
            context: intentContext(context, key),
          })
          .catch((err) => {
            throw commitLost(err) ? commitUnknown(err) : err;
          });
      // The caller's guard, after the signature's wait: it commits in the
      // same run as its last checks, or withdraws the send.
      return guardCommit ? runGuarded(guardCommit, commit) : commit();
    });
  } catch (err) {
    // Withdrawn by the caller's guard: nothing recorded or sent, and the
    // caller hears its own refusal.
    if (guardRefusals.has(err)) throw err;
    // Before the commit: nothing was signed into the records or sent.
    logFailure('Transaction failed', err, params.redactErrors);
    if (params.redactErrors) throw redactedSendError(false);
    throw toSendError(err);
  }
  return intent;
}

// A committed new intent, handed to the broadcaster once the account's
// lock is released.
async function handOff(intent, { redact = false } = {}) {
  let handoff;
  try {
    handoff = await getIntentStore().handoff(intent.intentId);
  } catch (err) {
    logFailure('Transaction not sent', err, redact);
    if (redact) throw redactedSendError(false);
    throw notSent(err, intent.intentId);
  }
  return broadcastIntent(intent, handoff, {}, { redact });
}

const KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

// What the record keeps of a send's context: display-only, so a value the
// record can't hold is dropped rather than failing the send.
function intentContext(context, key) {
  const walletIndex = context.walletIndex;
  return {
    kind: KIND_PATTERN.test(context.kind ?? '') ? context.kind : 'wallet-send',
    origin: shortText(context.origin, 2048),
    key,
    walletIndex: Number.isSafeInteger(walletIndex) && walletIndex >= 0 ? walletIndex : null,
  };
}

/**
 * Send a held intent's latest committed bytes again: no signing and no
 * nonce read, so it keeps its one nonce. The handoff is taken under the
 * account's lock, which a void takes too: a voided intent is refused, and a
 * void can't slip in while this one is under way. The broadcast itself runs
 * after the lock is released, as a new intent's does.
 *
 * @param {string} intentId
 * @param {{ hash?: string }} [options] which committed transaction to send
 *   again (one whose bytes are still kept); the latest by default
 * @returns {Promise<Object>} as signAndSendTransaction, with `resent: true`
 */
async function resendIntent(intentId, { hash, guardHandoff = null } = {}) {
  const store = getIntentStore();
  await store.ready;
  const intent = await store.get(intentId);
  if (!intent) {
    const error = new Error(
      "This payment is not in the wallet's records, so it can't be sent again."
    );
    error.code = 'INTENT_UNKNOWN';
    throw error;
  }
  assertChainSendable(intent.chainId);
  let handoff;
  const takeHandoff = () => store.handoff(intentId, hash);
  try {
    // A keyed send's caller may guard its last point before the bytes go
    // out again (sendUnderKey). The account's lock comes first, however long
    // another send of the account holds it; then the guard checks, and takes
    // the handoff itself, in the same run.
    handoff = await withAccountLock({ chainId: intent.chainId, sender: intent.sender }, () =>
      guardHandoff ? runGuarded(guardHandoff, takeHandoff) : takeHandoff()
    );
  } catch (err) {
    if (guardRefusals.has(err)) throw err;
    console.error('[TransactionService] Transaction not sent:', err);
    throw notSent(err, intentId);
  }
  console.log(`[TransactionService] Sending intent ${intentId} again at nonce ${intent.nonce}`);
  return broadcastIntent(intent, handoff, { resent: true });
}

// A replacement must raise every fee it pays by at least 10%: what nodes
// require of a transaction replacing another at the same nonce.
const REPLACEMENT_BUMP_PERCENT = 110n;

function bumped(value) {
  return (BigInt(value) * REPLACEMENT_BUMP_PERCENT + 99n) / 100n;
}

function feeTooLow() {
  const error = new Error('A replacement must raise the fee by at least 10%.');
  error.code = 'INTENT_FEE_TOO_LOW';
  return error;
}

/**
 * The fees of a replacement of `fields` (a held intent's latest unsigned
 * fields), checked: the same fee type, every fee at least 10% higher, and a
 * priority fee no higher than the maximum. Returns them as decimal strings.
 *
 * The rule is the one nodes apply to a replacement, `new ≥ ceil(old × 1.1)`
 * for each fee, so a priority fee of 0 may stay 0: its floor is 0 (and
 * `replacementFees` offers exactly that when no quote is available). The
 * maximum fee, or a legacy gas price, must be positive, so a replacement
 * always differs from what it replaces.
 */
function replacementFeesFor(fields, fees) {
  const quantity = (value, { positive }) => {
    try {
      const n = BigInt(value);
      if (n < 0n || (positive && n === 0n)) throw new Error('out of range');
      return n;
    } catch {
      throw feeTooLow();
    }
  };
  if (fields.type === 2) {
    const maxFeePerGas = quantity(fees?.maxFeePerGas, { positive: true });
    const maxPriorityFeePerGas = quantity(fees?.maxPriorityFeePerGas, { positive: false });
    if (fees.gasPrice !== undefined && fees.gasPrice !== null) throw feeTooLow();
    if (
      maxFeePerGas < bumped(fields.maxFeePerGas) ||
      maxPriorityFeePerGas < bumped(fields.maxPriorityFeePerGas)
    ) {
      throw feeTooLow();
    }
    if (maxPriorityFeePerGas > maxFeePerGas) {
      throw new Error('Invalid transaction fees: priority fee exceeds maximum fee');
    }
    return {
      maxFeePerGas: maxFeePerGas.toString(),
      maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
    };
  }
  if (fees?.maxFeePerGas !== undefined || fees?.maxPriorityFeePerGas !== undefined) {
    throw feeTooLow();
  }
  const gasPrice = quantity(fees?.gasPrice, { positive: true });
  if (gasPrice < bumped(fields.gasPrice)) throw feeTooLow();
  return { gasPrice: gasPrice.toString() };
}

async function heldIntent(store, intentId) {
  const intent = await store.get(intentId);
  if (!intent) {
    const error = new Error("This payment is not in the wallet's records.");
    error.code = 'INTENT_UNKNOWN';
    throw error;
  }
  if (intent.state !== 'held') {
    const error = new Error(closedText(intent.state));
    error.code = 'INTENT_NOT_HELD';
    throw error;
  }
  return intent;
}

/**
 * The fees to offer for replacing a held intent: each at least 10% above
 * what its latest transaction pays, and at least today's quote.
 *
 * @param {string} intentId
 * @returns {Promise<{maxFeePerGas: string, maxPriorityFeePerGas: string}|{gasPrice: string}>}
 */
async function replacementFees(intentId) {
  const store = getIntentStore();
  await store.ready;
  const { fields, chainId } = await heldIntent(store, intentId);
  let quote = null;
  try {
    quote = await getGasPrices(chainId);
  } catch {
    // The bump alone still makes a valid replacement.
  }
  const atLeast = (floor, candidate) => {
    try {
      const n = BigInt(candidate);
      return n > floor ? n : floor;
    } catch {
      return floor;
    }
  };
  // The maximum fee and a legacy gas price must be positive in a
  // replacement (replacementFeesFor). An original sent at 0, with no quote
  // to raise it, is offered 1 wei: the smallest replacement allowed.
  const positive = (n) => (n > 0n ? n : 1n);
  if (fields.type === 2) {
    const eip1559 = quote?.type === 'eip1559';
    const maxPriorityFeePerGas = atLeast(
      bumped(fields.maxPriorityFeePerGas),
      eip1559 ? quote.maxPriorityFeePerGas : null
    );
    let maxFeePerGas = positive(
      atLeast(bumped(fields.maxFeePerGas), eip1559 ? quote.maxFeePerGas : quote?.gasPrice)
    );
    if (maxPriorityFeePerGas > maxFeePerGas) maxFeePerGas = maxPriorityFeePerGas;
    return {
      maxFeePerGas: maxFeePerGas.toString(),
      maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
    };
  }
  return {
    gasPrice: positive(
      atLeast(bumped(fields.gasPrice), quote?.gasPrice ?? quote?.maxFeePerGas)
    ).toString(),
  };
}

/**
 * Replace a held intent at its nonce: the same payment (to, value, data,
 * gas limit), signed again with fees at least 10% higher, so it can take
 * the nonce's slot from the transaction it replaces. Under the account's
 * lock, as a new intent's signature is, but `pending` is never read: the
 * nonce is the intent's own. Only one transaction at that nonce can be
 * mined, so a replacement can't pay twice.
 *
 * @param {string} intentId
 * @param {Object} fees - {maxFeePerGas, maxPriorityFeePerGas} or {gasPrice}
 * @param {import('./signers').Signer} signer - the intent's own account
 * @returns {Promise<Object>} as signAndSendTransaction, with `replaced: true`
 */
async function replaceIntent(intentId, fees, signer) {
  const store = getIntentStore();
  await store.ready;
  const intent = await heldIntent(store, intentId);
  assertChainSendable(intent.chainId);
  replacementFeesFor(intent.fields, fees);

  let committed = null;
  let handoff;
  try {
    handoff = await withAccountLock(
      { chainId: intent.chainId, sender: intent.sender },
      async () => {
        // As it stands under the lock: another replacement may have landed.
        const current = await heldIntent(store, intentId);
        const checked = replacementFeesFor(current.fields, fees);
        if (String(await signer.getAddress()).toLowerCase() !== current.sender) {
          const error = new Error("This payment's account is not the one asked to sign it.");
          error.code = 'INTENT_KEY_MISMATCH';
          throw error;
        }
        const tx = buildTransaction({
          to: current.fields.to,
          value: current.fields.value,
          data: current.fields.data,
          gasLimit: current.fields.gasLimit,
          ...checked,
          nonce: current.nonce,
          chainId: current.chainId,
        });
        const raw = await signer.signTransaction(tx);
        committed = await store
          .commit({
            intentId,
            chainId: current.chainId,
            sender: current.sender,
            nonce: current.nonce,
            hash: keccak256(raw),
            raw,
            via: 'replacement',
          })
          .catch((err) => {
            throw commitLost(err) ? replacementUnknown(err) : err;
          });
        return store.handoff(intentId, committed.hash);
      }
    );
  } catch (err) {
    console.error('[TransactionService] Replacement failed:', err);
    if (committed) throw notSent(err, intentId);
    const error = toSendError(err);
    error.intentId = intentId;
    throw error;
  }
  console.log(`[TransactionService] Replacing intent ${intentId} at nonce ${committed.nonce}`);
  return broadcastIntent(committed, handoff, { replaced: true });
}

/**
 * Replace a held intent at its nonce with a transaction prepared whole
 * elsewhere, a Safe deployment's speed-up (freedom-core design 0016,
 * SAFE-3's C1: `safe.deploy`'s send, its `executor-send` token leaving the
 * nonce to main): `params` (main's form, as signAndSendTransaction takes
 * it: to, value, data, gas limit and fees, on the intent's chain) signed at
 * the intent's nonce, and nothing else changed. It must pay what the
 * intent pays (its to, value and data, the journal's own rule for a
 * replacement), and each of its fees must be at least 10% above the
 * intent's latest (INTENT_FEE_TOO_LOW, nothing signed, otherwise: a node
 * would refuse it). Under the account's lock, as replaceIntent, whose
 * outcome it has.
 *
 * @param {string} intentId
 * @param {Object} params - to, value, data, gasLimit, chainId, and
 *   {maxFeePerGas, maxPriorityFeePerGas} or {gasPrice}
 * @param {import('./signers').Signer} signer - the intent's own account
 * @returns {Promise<Object>} as signAndSendTransaction, with `replaced: true`
 */
async function replaceIntentWith(intentId, params, signer) {
  const store = getIntentStore();
  await store.ready;
  const intent = await heldIntent(store, intentId);
  assertChainSendable(intent.chainId);
  const feesOf = (given) =>
    given?.gasPrice !== undefined && given?.gasPrice !== null
      ? { gasPrice: given.gasPrice }
      : { maxFeePerGas: given?.maxFeePerGas, maxPriorityFeePerGas: given?.maxPriorityFeePerGas };
  const samePayment = (fields) => {
    try {
      return (
        String(fields.to).toLowerCase() === String(params.to).toLowerCase() &&
        BigInt(fields.value ?? 0) === BigInt(params.value ?? 0) &&
        String(fields.data ?? '0x').toLowerCase() === String(params.data ?? '0x').toLowerCase()
      );
    } catch {
      return false;
    }
  };
  const notSame = () => {
    const error = new Error("This replacement doesn't pay what the waiting payment pays. Nothing was sent.");
    error.code = 'INTENT_REPLACEMENT_MISMATCH';
    return error;
  };
  if (Number(params?.chainId) !== intent.chainId || !samePayment(intent.fields)) throw notSame();
  replacementFeesFor(intent.fields, feesOf(params));

  let committed = null;
  let handoff;
  try {
    handoff = await withAccountLock(
      { chainId: intent.chainId, sender: intent.sender },
      async () => {
        // As it stands under the lock: another replacement may have landed.
        const current = await heldIntent(store, intentId);
        if (!samePayment(current.fields)) throw notSame();
        const fees = replacementFeesFor(current.fields, feesOf(params));
        if (String(await signer.getAddress()).toLowerCase() !== current.sender) {
          const error = new Error("This payment's account is not the one asked to sign it.");
          error.code = 'INTENT_KEY_MISMATCH';
          throw error;
        }
        const tx = buildTransaction({
          to: params.to,
          value: params.value,
          data: params.data,
          gasLimit: params.gasLimit,
          ...fees,
          nonce: current.nonce,
          chainId: current.chainId,
        });
        const raw = await signer.signTransaction(tx);
        committed = await store
          .commit({
            intentId,
            chainId: current.chainId,
            sender: current.sender,
            nonce: current.nonce,
            hash: keccak256(raw),
            raw,
            via: 'replacement',
          })
          .catch((err) => {
            throw commitLost(err) ? replacementUnknown(err) : err;
          });
        return store.handoff(intentId, committed.hash);
      }
    );
  } catch (err) {
    console.error('[TransactionService] Replacement failed:', err);
    if (committed) throw notSent(err, intentId);
    const error = toSendError(err);
    error.intentId = intentId;
    throw error;
  }
  console.log(`[TransactionService] Replacing intent ${intentId} at nonce ${committed.nonce}`);
  return broadcastIntent(committed, handoff, { replaced: true });
}

/**
 * The held intent an intent key names (`safe-exec:<chain>:<safeTxHash>`,
 * `safe-deploy:<chain>:<safeAddress>`), or null.
 */
async function heldIntentFor(intentKey) {
  if (!intentKey) return null;
  const store = getIntentStore();
  await store.ready;
  return store.byKey(intentKey);
}

/**
 * A send under an intent key: the operation's first send creates the
 * intent, any later one sends it again. Keys come from main's own callers
 * only (Safe execution and deployment derive theirs), never from a
 * renderer. The decision is made under the key's lock, and the key is
 * checked again inside it before `pending` is read or anything is signed,
 * so two first sends can't both create the intent: the second waits and
 * sends the first's bytes again. A held intent of another chain, sender or
 * kind is refused, with nothing sent. With `freshOnly`, the caller's send
 * is a new transaction its user approved at its own fee (a Safe's
 * activation): a held intent found under the lock is refused instead
 * (INTENT_HELD, naming it), so its bytes go again only on their own resend
 * decision, never under another approval.
 */
async function sendUnderKey(params, signer, intentKey, context, onCommitted = null, guardCommit = null, { freshOnly = false, beforeSign = null } = {}) {
  const next = await withIntentKeyLock({ intentKey }, async () => {
    const held = await heldIntentFor(intentKey);
    if (!held) {
      return { committed: await commitNewIntent(params, signer, { context, key: intentKey, guardCommit, beforeSign }) };
    }
    if (freshOnly) {
      const error = new Error('Another send of this payment is waiting. Nothing was sent: send that one again instead.');
      error.code = 'INTENT_HELD';
      error.intentId = held.intentId;
      throw error;
    }
    const sender = String(await signer.getAddress()).toLowerCase();
    const { kind } = intentContext(context, intentKey);
    if (
      held.chainId !== Number(params.chainId) ||
      held.sender !== sender ||
      held.context.kind !== kind
    ) {
      const error = new Error(
        "This payment's records belong to another account, network or kind of payment. " +
          'Nothing was sent.'
      );
      error.code = 'INTENT_KEY_MISMATCH';
      throw error;
    }
    return { held };
  });
  onCommitted?.();
  return next.held
    ? resendIntent(next.held.intentId, { guardHandoff: guardCommit })
    : handOff(next.committed);
}

/**
 * Sign and broadcast a transaction.
 *
 * Signing and broadcasting are separate steps so the signer can be
 * anything implementing the signer interface (vault key, hardware
 * device) — the provider only ever sees the serialized signed tx.
 *
 * Every send main signs is an intent (freedom-core design 0005, "Retrying
 * an intent"): signed at one nonce, committed to the intent records before
 * its bytes go anywhere, and never signed again at another nonce.
 * - **Phone wallets** sign and broadcast themselves: today's path, no record.
 * - **An `intentKey`**, from main's own callers only, names an operation
 *   that may be retried (sendUnderKey): its first send creates the intent,
 *   later ones send its bytes again (resendIntent). That is how Safe "Try
 *   again" and activation retries keep their nonce.
 * - **Anything else** is a new intent.
 *
 * Fee parameters are optional: when the caller supplies none they are
 * fetched from the network (see resolveFeeParams) rather than signed as
 * zero.
 *
 * @param {Object} params - Transaction parameters
 * @param {string} params.to - Recipient (or token contract for ERC-20)
 * @param {string} params.value - Value in wei
 * @param {string} [params.data] - Transaction data
 * @param {string} params.gasLimit - Gas limit
 * @param {string} [params.maxFeePerGas] - Max fee per gas (EIP-1559)
 * @param {string} [params.maxPriorityFeePerGas] - Max priority fee (EIP-1559)
 * @param {string} [params.gasPrice] - Gas price (legacy)
 * @param {number} params.chainId - Chain ID
 * @param {boolean} [params.redactErrors] - Log no details, and fail with
 *   DOMAIN_NOT_BROADCAST (nothing went out) or DOMAIN_BROADCAST_UNKNOWN
 *   (it may have): the domains flow, whose transactions carry preimages
 * @param {import('./signers').Signer} signer - Signer for the sending account
 * @param {Object} [options]
 * @param {string} [options.intentKey] - Names the intent across retries.
 *   Main's own callers only: never pass a renderer's value.
 * @param {{ kind?: string, origin?: string, walletIndex?: number }} [options.context]
 *   what the intent record keeps for display
 * @param {() => void} [options.onCommitted] - Called once nothing more of
 *   this send will enter the intent records: its intent committed, before
 *   the broadcast; at once for a phone, which keeps no record; before a
 *   resend, which commits nothing new. Not called when the send fails
 *   first. ("Always allow"'s per-site turn, auto-approve-pause.js.)
 * @param {(commit: () => Promise<Object>) => Promise<Object>} [options.guardCommit]
 *   A new intent's guard, run once its transaction is signed (after the
 *   signer's wait: a Ledger, the core) and before the signed bytes enter the
 *   intent records: it calls `commit()` itself, in the same run as its last
 *   checks, or throws to withdraw the send, with nothing recorded or sent
 *   (freedom-core design 0011, PRQ-5b: a page's send checks its name and
 *   its document again here). On a keyed send it guards the first commit,
 *   and a resend's handoff, the last point before held bytes go out again.
 *   A refusal reaches the caller as it was thrown. A phone signs and
 *   broadcasts in one step, so its send has no such point.
 * @param {() => void} [options.beforeSign] - The caller's last check, run
 *   right before the signer is called (a phone's send as a raw signature),
 *   after the address, fee and nonce lookups, with no await between: it
 *   throws to withdraw the send, nothing signed or recorded, and its
 *   refusal reaches the caller as it was thrown (the Agent's transfer: its
 *   token is still the wallet's, freedom-core #784).
 * @returns {Promise<Object>} Transaction result: `hash` (main's keccak of
 *   the bytes), `nonce`, `from`, `to`, `value`, `chainId`, `explorerUrl`,
 *   `broadcastSource`, `intentId` and `outcome` (`sent` or `uncertain`)
 */
async function signAndSendTransaction(
  params,
  signer,
  { intentKey = null, context = {}, onCommitted = null, guardCommit = null, freshOnly = false, beforeSign = null } = {}
) {
  assertChainSendable(params?.chainId);
  if (typeof signer.sendTransaction === 'function') {
    onCommitted?.();
    return sendThroughDevice(params, signer, { beforeSign });
  }
  if (intentKey) return sendUnderKey(params, signer, intentKey, context, onCommitted, guardCommit, { freshOnly, beforeSign });
  const committed = await commitNewIntent(params, signer, { context, guardCommit, beforeSign });
  onCommitted?.();
  return handOff(committed, { redact: Boolean(params.redactErrors) });
}

/**
 * Get transaction status/receipt
 * @param {string} txHash - Transaction hash
 * @param {number} chainId - Chain ID
 * @param {Object} [sent] - What the transaction was signed with, when known
 * @param {string} [sent.from] - Signing account
 * @param {number} [sent.nonce] - Nonce it was signed with; with `from`, lets
 *   a transaction that can no longer be mined report 'dropped' rather than
 *   'pending' forever
 * @param {boolean} [sent.sweep] - Set by payment-history's background sweep.
 *   Its rows are mostly hashes no source has a receipt for (still pending,
 *   dropped, or pre-change rows that can never resolve), and Colibri traps on
 *   an unknown hash, retiring its worker each time (see
 *   nonceTakenByAnotherTransaction). A sweep re-polls those rows on every
 *   send and every confirm timer, so it reads receipts without Colibri;
 *   quorum still verifies the answer.
 * @returns {Promise<Object>} Transaction status. A receipt's status carries
 *   `verified`: true only when the core's chain data labelled the receipt
 *   verified (design 0005: Colibri or the RPC quorum). A caller that
 *   writes something for good on a receipt, like a Safe's deployed mark
 *   (#1066), must require it.
 */
async function getTransactionStatus(txHash, chainId, { from, nonce, sweep = false } = {}) {
  try {
    // The sweep reads without Colibri: chain.request's `exclude_sources`
    // (design 0005, Methods main calls), on a core that offers it.
    const { result: receipt, verified } = await chainData.request(
      chainId,
      'eth_getTransactionReceipt',
      [txHash],
      sweep ? { excludeSources: ['colibri'] } : undefined
    );

    if (!receipt) {
      if (await nonceTakenByAnotherTransaction(txHash, chainId, from, nonce)) {
        return { status: 'dropped', hash: txHash, nonce };
      }
      return {
        status: 'pending',
        hash: txHash,
      };
    }

    return {
      status: BigInt(receipt.status || 0) === 1n ? 'confirmed' : 'failed',
      hash: txHash,
      verified: verified === true,
      blockNumber: receipt.blockNumber ? Number(BigInt(receipt.blockNumber)) : null,
      gasUsed: receipt.gasUsed ? BigInt(receipt.gasUsed).toString() : null,
      effectiveGasPrice: receipt.effectiveGasPrice
        ? BigInt(receipt.effectiveGasPrice).toString()
        : null,
      explorerUrl: getTxExplorerUrl(chainId, txHash),
    };
  } catch (err) {
    console.error('[TransactionService] Failed to get transaction status:', err);
    return {
      status: 'unknown',
      hash: txHash,
      error: err.message,
    };
  }
}

/**
 * A transaction with no receipt is either still waiting or will never be
 * mined. It can never be mined once its sender's mined nonce has moved past
 * it: some other transaction took that nonce (a re-send, a replacement, or
 * this one dropped and the slot reused). Re-check the receipt after reading
 * the nonce, since this transaction may itself be what moved it in between.
 *
 * 'dropped' is final, so the nonce and the receipt that decide it must come
 * from one source's view of the chain. Routed independently, a source whose
 * head is ahead (Myotis serves the nonce but no receipts) could report the
 * nonce moved by this very transaction while a lagging source still has no
 * receipt for it, marking a mined transaction dropped. So the nonce is read
 * from a source that also serves receipts, and the receipt re-check is
 * pinned to that same source; if it cannot answer, nothing is decided.
 *
 * "Serves receipts" means it can answer "no receipt" for a hash it has never
 * seen. Colibri cannot: its verifier traps ('memory access out of bounds',
 * colibri-stateless 3.0.2) on an unknown hash instead of returning null. The
 * first receipt read above falls past that trap to the next source, but a
 * re-check pinned to Colibri has nowhere to fall, so a dropped transaction
 * could never be decided on a Colibri chain. Neither Myotis nor Colibri
 * answers the nonce read for that reason.
 *
 * Even one source is not one consistent view: quorum members and Direct's
 * URL list can answer the two reads from different endpoints, one lagging.
 * So this verdict is only a sighting; payment-history marks a row dropped
 * once a later sweep sees it again (see repollPending).
 */
async function nonceTakenByAnotherTransaction(txHash, chainId, from, nonce) {
  if (typeof from !== 'string' || !Number.isSafeInteger(nonce) || nonce < 0) return false;
  const { result: count, source } = await chainData.request(
    chainId,
    'eth_getTransactionCount',
    [from, 'latest'],
    { excludeSources: sourcesWithoutReceipts() }
  );
  if (BigInt(count) <= BigInt(nonce)) return false;
  if (typeof source !== 'string') return false;
  const { result: receipt, source: receiptSource } = await chainData.request(
    chainId,
    'eth_getTransactionReceipt',
    [txHash],
    { excludeSources: allSourcesBut(source) }
  );
  // Defensive: the router honours excludeSources, but a different source's
  // empty answer must never decide a final status.
  if (receiptSource !== source) return false;
  return !receipt;
}

function knownSources() {
  return Object.keys(chainData.SOURCE_CAPABILITIES || {});
}

// Myotis answers account reads from its verified head but serves no
// receipts; Colibri throws rather than answering null for an unknown hash.
const SOURCES_WITHOUT_NULL_RECEIPTS = ['myotis', 'colibri'];
function sourcesWithoutReceipts() {
  return [...SOURCES_WITHOUT_NULL_RECEIPTS, ...knownSources().filter((source) =>
    !SOURCES_WITHOUT_NULL_RECEIPTS.includes(source) &&
    chainData.SOURCE_CAPABILITIES[source]?.unsupported?.has?.('eth_getTransactionReceipt')
  )];
}

function allSourcesBut(source) {
  return knownSources().filter((other) => other !== source);
}

/**
 * Wait for transaction confirmation
 * @param {string} txHash - Transaction hash
 * @param {number} chainId - Chain ID
 * @param {number} confirmations - Number of confirmations to wait for
 * @returns {Promise<Object>} Transaction receipt
 */
async function waitForTransaction(txHash, chainId, confirmations = 1) {
  try {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const status = await getTransactionStatus(txHash, chainId);
      if (status.status === 'failed') return status;
      if (status.status === 'confirmed') {
        if (confirmations <= 1) return status;
        try {
          const { result: head } = await chainData.request(chainId, 'eth_blockNumber');
          if (Number(BigInt(head)) - status.blockNumber + 1 >= confirmations) return status;
        } catch (err) {
          // Receipt confirmation is already known. A transient head lookup
          // must not turn that into a false timeout; keep polling until the
          // requested confirmation depth can be established.
          console.warn('[TransactionService] Confirmation head lookup failed:', err.message);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error('Timed out waiting for transaction confirmation');
  } catch (err) {
    console.error('[TransactionService] Wait for transaction failed:', err);
    throw new Error(`Transaction confirmation timeout: ${err.message}`, { cause: err });
  }
}

module.exports = {
  estimateGas,
  getGasPrices,
  toFeeFields,
  namesOwnFees,
  buildErc20TransferData,
  parseAmount,
  formatAmount,
  buildTransaction,
  signAndSendTransaction,
  resendIntent,
  replaceIntent,
  replaceIntentWith,
  replacementFees,
  heldIntentFor,
  getTransactionStatus,
  waitForTransaction,
};

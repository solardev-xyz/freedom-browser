const log = require('../logger');
const registry = require('./network-registry');
const myotis = require('../myotis/myotis-manager');
const { distinctEndpoints } = require('./endpoint-identity');

const READ_METHODS = new Set([
  'eth_blockNumber',
  'eth_getBalance',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_feeHistory',
  'eth_maxPriorityFeePerGas',
  'eth_getLogs',
]);

// Stateful filters live on the one node that created them, and web3_* answers
// describe that node, so only a single direct endpoint can serve them: a
// verifier or a quorum has nothing to check them against.
const SINGLE_NODE_METHODS = new Set([
  'eth_getFilterChanges',
  'eth_getFilterLogs',
  'eth_newFilter',
  'eth_newBlockFilter',
  'eth_newPendingTransactionFilter',
  'eth_uninstallFilter',
  'web3_clientVersion',
  'web3_sha3',
]);
READ_METHODS.add('web3_clientVersion');
READ_METHODS.add('web3_sha3');

// What each read source can serve, consulted before the router tries it
// (#497). One descriptor per source:
//
// - unsupported: methods the source never serves, whatever the params. The
//   router leaves the source out of such a request up front, alongside the
//   caller's own excludeSources (both are named in the error as "excluded for
//   this request"). excludeSources stays the caller's policy (Ant's log scans
//   leave out Myotis and Colibri); this is the source's capability. A source not
//   listed here serves the method as far as the router knows, and its adapter
//   still refuses what depends on the request (Myotis: which methods its addon
//   version serves, block tags other than `latest`, state overrides, blob
//   transactions; see requestMyotis. Colibri: a block it can't prove at; see
//   requestColibri), which is reported as that source's failure. A Myotis
//   refusal of the request itself is not a source failure: it is the answer
//   (see nativeResult).
// - logSpan: the widest eth_getLogs block span the source serves.
//   'learned-per-endpoint' means each RPC endpoint's cap is learned from its
//   range-limit replies and the source asks only endpoints whose cap covers
//   the span (logRangeState, shared by the quorum and Direct; applied to
//   range-capped log scans, i.e. callers that pass rangeCapOf). null means no
//   limit is tracked.
// - logResults: 'may-truncate' when the source's answer can come back
//   incomplete without an error once the result set is large. Public Gnosis
//   RPCs (rpc.gnosischain.com and gateway.fm alike, measured 2026-10-04 for
//   #496) answer a
//   query matching more than ~50k logs with only the latest ~474 blocks' logs.
//   The router checks such a source's eth_getLogs answer for that shape
//   (checkLogTruncation) before accepting it.
// - cost: what trying the source costs, which decides who may wait for it.
//   'serialized': one native read per chain at a time; background callers
//   (Ant's polling) take it only when idle and never queue (Myotis).
//   'proof': a proof fetched from the prover and verified in a worker thread,
//   with a bounded number in flight (Colibri). 'fanout': k RPC requests per
//   read (quorum). 'single': one RPC request at a time (direct).
//
// A range-capped log scan wider than any quorum can verify (#596): only one
// keyless Gnosis RPC serves the full history in one query (rpc.gnosischain.com,
// Tenderly), and the independent ones stop at 10,000 blocks or fewer, so no
// two can agree on a wallet's first scan. When Direct follows the quorum in
// the read order, such a span goes to Direct, which asks only endpoints whose
// cap covers it and reuses a quorum member's answer when there is one; the
// answer is labelled unverified like any Direct read. Narrower spans (every
// later scan) are verified by the quorum as before. A read order without
// Direct keeps such scans to verified windows, which the caller reads one by
// one. (Blockscout's log index used to be the second full-history source,
// #529; it has refused scripted clients since 2026-11-06.)
//
// Colibri never serves eth_getLogs, whoever asks: its inclusion proofs show
// that each returned log is real, not that none is missing, so a log answer
// its upstream RPC cut short (above) would be labelled verified (#496). That
// covers Ant's log scans and any connected page's window.ethereum eth_getLogs
// alike. (Verification itself no longer blocks the browser: it runs in a
// worker thread since #495, where a wide range used to freeze the main
// process for 20-30 s.)
//
// Colibri doesn't prove every answer either (#1046). Colibri 3.2.5 classes
// some requests as unproofable (src/chains/eth/verifier/eth_verify.c), sends
// those to one of its `eth_rpc` servers and returns that server's `result`
// as a success, even under Strategy.VerifiedOnly (rpc_handle_unproofable,
// src/api/colibri_common.c). The servers are the package's default public
// RPC hosts, which the user never configured. Such an answer is one public
// RPC's word, and would be labelled verified. So Colibri serves neither kind:
// - eth_gasPrice and eth_feeHistory, which it never proves
//   (`not_verifieable_yet_methods`): `unsupported` below;
// - a read at a `pending` or `earliest` block (`eth_has_unproofable_block_tag`:
//   a pending block has no beacon block, and the earliest predates the beacon
//   chain): requestColibri refuses it before Colibri is asked
//   (colibriRequestParams), and the next source answers.
// Nor does it serve eth_call or eth_estimateGas. In privacy mode
// (`privacy_mode: 'basic'`, which the worker always sets) Colibri runs both
// locally (METHOD_LOCAL in eth_verify.c) on contract code it fetches from an
// `eth_rpc` server, and never checks that code against the proven code hash
// (call_ctx.c's call_account_get_code, eth_account.c). A call that reads no
// storage and no block context fetches no proof at all, and its result is
// accepted (verify_call.c's verify_call_result_and_finish). So a call's
// answer can be one public RPC's code, run locally with no proof behind it:
// both are `unsupported` below.
// Nor does it serve eth_maxPriorityFeePerGas: Colibri 3.2.5 answers it with a
// hard-coded 1 gwei (verify_block.c's eth_set_block_data), attached to a
// proven header but not derived from it, so the "verified" tip says nothing
// about the market. `unsupported` below.
// Nor does it answer a read whose proof isn't tied to the requested block
// (#1060). Up to 3.0.3 Colibri proved an account read from *some*
// authenticated block, so a lying prover could answer from another one, and
// it would be labelled verified. 3.1.1 compares the requested number or hash
// with the proven header for account reads too (eth_check_requested_block in
// eth_verify.c), and 3.2.1 authenticates `safe` and `finalized` with a
// finality proof (c4_verify_block); the router has not widened its scope to
// match. requestColibri refuses those reads, and asks Colibri only for:
// - an account read (eth_getBalance, eth_getCode, eth_getTransactionCount,
//   eth_getStorageAt) at `latest`, given or appended, whose proof must be at
//   most a minute old;
// - eth_getBlockByNumber at `latest`, a number or a hash, which Colibri
//   compares with the proven block, or without a block (`latest`);
// - eth_getBlockByHash at a 32-byte hash, compared the same way.
// A block that isn't a string (an EIP-1898 object), `safe`, `finalized` and
// `justified` go elsewhere for every method: Colibri 3.0.3 tied none of them
// to its proof, 3.2.5 still has no witness for `justified` (eth_verify.h),
// and nothing here relies on its `safe`/`finalized` proofs yet.
const COST = Object.freeze({
  SERIALIZED: 'serialized',
  PROOF: 'proof',
  FANOUT: 'fanout',
  SINGLE: 'single',
});
const NO_METHODS = new Set();
const SOURCE_CAPABILITIES = Object.freeze({
  myotis: Object.freeze({
    unsupported: SINGLE_NODE_METHODS,
    logSpan: null,
    logResults: null,
    cost: COST.SERIALIZED,
  }),
  colibri: Object.freeze({
    unsupported: new Set([
      ...SINGLE_NODE_METHODS,
      'eth_getLogs',
      'eth_gasPrice',
      'eth_feeHistory',
      'eth_call',
      'eth_estimateGas',
      'eth_maxPriorityFeePerGas',
    ]),
    // Its upstream refuses more than 10,000 blocks per log query, then retries
    // another node (#496). Not consulted while eth_getLogs is unsupported.
    logSpan: 10_000,
    logResults: 'may-truncate',
    cost: COST.PROOF,
  }),
  quorum: Object.freeze({
    unsupported: SINGLE_NODE_METHODS,
    logSpan: 'learned-per-endpoint',
    logResults: 'may-truncate',
    cost: COST.FANOUT,
  }),
  direct: Object.freeze({
    unsupported: NO_METHODS,
    logSpan: 'learned-per-endpoint',
    logResults: 'may-truncate',
    cost: COST.SINGLE,
  }),
});

// Whether `source` can serve `method` at all. An unknown source is left to
// requestSource, which refuses it as before.
function sourceServesMethod(source, method) {
  return !SOURCE_CAPABILITIES[source]?.unsupported.has(method);
}

// Where each read method Colibri serves takes its block parameter, as
// Colibri 3.2.5 reads it (`eth_block_tag_index`, moved to eth_verify.h,
// which mirrors its prover modules). Methods not listed take none.
const COLIBRI_BLOCK_PARAM = new Map([
  ['eth_getBalance', 1],
  ['eth_getCode', 1],
  ['eth_getTransactionCount', 1],
  ['eth_getStorageAt', 2],
  ['eth_getBlockByNumber', 0],
]);
// The account reads, which Colibri is asked only at `latest` (#1060).
// Colibri 3.0.3 compared no requested number or hash with the proven header,
// so any other block passed unchecked. 3.2.5's verify_account_proof.c does
// compare (eth_check_requested_block), rejects a missing block, `pending`
// and `earliest`, and requires exactly the method's params; keeping these
// reads at `latest` is now the router's narrower policy, not a verifier gap.
// At `latest` each proof must be at most a minute old: Colibri's freshness
// gate (eth_check_latest_freshness, with the worker's
// max_latest_age_seconds). The verifier reads the block as the account
// read's last param (account_block_tag), so the block must be last.
const COLIBRI_LATEST_ONLY = new Set([
  'eth_getBalance',
  'eth_getCode',
  'eth_getTransactionCount',
  'eth_getStorageAt',
]);
// The blocks eth_getBlockByNumber is Colibri's at: `latest`, which its
// freshness gate holds to a minute; a block number, compared with the proven
// block's; a 32-byte hash, compared with its hash (verify_block.c's
// c4_eth_matches_blocknumber). Every other string goes elsewhere:
// - `pending` and `earliest`, which Colibri answers from a public RPC
//   (`eth_json_is_unproofable_tag`);
// - `safe` and `finalized`, which c4_eth_matches_blocknumber matches with
//   any proven block. 3.2.5's c4_verify_block also demands a finality proof
//   for them; Colibri 3.0.3 did not, and the router keeps refusing them;
// - any other string: 3.0.3's validator (json_validate.c's check_hex) also
//   passed `0X10` or `1x10`, which then matched any proven block; 3.2.5's
//   check_hex rejects them, and `justified`, a tag Colibri names but doesn't
//   gate (eth_verify.h), fails its block validator.
// A number is `0x` and at most 16 hex digits without a leading zero,
// which Colibri compares as a 64-bit number (json_as_uint64); a hash is `0x`
// and 64 hex digits, which it compares as 32 bytes.
const COLIBRI_BLOCK_NUMBER = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const COLIBRI_BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;
const COLIBRI_NOT_A_STRING = 'at a block that isn\'t a string';

// The params Colibri is asked this read with (`{ params }`), or why it
// can't prove it (`{ refusal }`, completing "Colibri cannot prove <method>").
// Only a read whose answer Colibri ties to the requested block goes to it:
// - an account read at `latest`. Without its block parameter it is read at
//   `latest` by every source, and Colibri is asked with `latest` appended:
//   left out, Colibri would apply no freshness gate (the verifier would read
//   the address or storage slot as the block). Any other block, params too
//   short to append it in its place, and params after the block, go
//   elsewhere.
// - eth_getBlockByNumber at `latest`, a number, a hash or no block at all
//   (null params included), which verify_block.c compares with the proven
//   block or holds to the freshness gate;
// - eth_getBlockByHash at a 32-byte hash;
// - eth_blockNumber with no params, which the freshness gate holds to a
//   minute.
// A block that isn't a string (an EIP-1898 object, null, a number) is never
// Colibri's: no verifier compares one.
function colibriRequestParams(method, params) {
  if (method === 'eth_blockNumber') {
    // eth_blockNumber takes no params, and every RPC answers the head.
    // Colibri 3.2.5 holds its proven header to the freshness gate only when
    // args are empty or args[0] is `latest`, and matches any other args[0]
    // (`finalized`, say) with any proven block (verify_block.c:312-313; its
    // finality proof is keyed to a method's block param, and eth_blockNumber
    // has none in eth_block_tag_index), so
    // a lying prover's stale number would be labelled verified. Colibri is
    // asked only with no params (null, which it reads as `[]`, included).
    if (params == null || (Array.isArray(params) && params.length === 0)) return { params };
    return { refusal: 'with params' };
  }
  if (method === 'eth_getBlockByHash') {
    if (!Array.isArray(params) || params.length === 0) return { refusal: 'without a block hash' };
    if (typeof params[0] !== 'string') return { refusal: COLIBRI_NOT_A_STRING };
    return COLIBRI_BLOCK_HASH.test(params[0]) ? { params } : { refusal: `at block "${params[0]}"` };
  }
  const index = COLIBRI_BLOCK_PARAM.get(method);
  if (index === undefined) return { params };
  if (!COLIBRI_LATEST_ONLY.has(method)) {
    // Colibri reads params that aren't an array as `[params]`, null as `[]`.
    if (!Array.isArray(params)) {
      return params == null ? { params } : { refusal: 'with params that aren\'t an array' };
    }
    if (index >= params.length) return { params };
    const block = params[index];
    if (typeof block !== 'string') return { refusal: COLIBRI_NOT_A_STRING };
    return block === 'latest' || COLIBRI_BLOCK_NUMBER.test(block) || COLIBRI_BLOCK_HASH.test(block)
      ? { params }
      : { refusal: `at block "${block}"` };
  }
  if (!Array.isArray(params)) return { refusal: 'with params that aren\'t an array' };
  if (params.length === index) return { params: [...params, 'latest'] };
  if (params.length < index || params.length > index + 1) {
    return { refusal: `with params of length ${params.length}` };
  }
  const block = params[index];
  if (typeof block !== 'string') return { refusal: COLIBRI_NOT_A_STRING };
  return block === 'latest' ? { params } : { refusal: `at block "${block}"` };
}

const DEFAULT_READ_ORDER = ['myotis', 'colibri', 'quorum', 'direct'];
const DEFAULT_NON_MYOTIS_READ_ORDER = ['colibri', 'quorum', 'direct'];
const DEFAULT_BROADCAST_ORDER = ['myotis', 'direct'];
const INTERACTIVE_SOURCE_DEADLINE_MS = 2000;
const SOURCE_TIMEOUT_COOLDOWNS_MS = [15_000, 30_000, 60_000];
// Route admission is per chain; native admission belongs to each supervised
// Myotis child. The router retains its slot until the manager request settles.
// A deadline stops that generation; it never frees native child capacity.
const MAX_MYOTIS_IN_FLIGHT = 1;
// The queue is still bounded: past this depth the slot is demonstrably not
// turning over inside anyone's deadline, so refuse rather than park unbounded
// work behind a stalled native read.
const MAX_MYOTIS_QUEUED = 16;
const MAX_COLIBRI_IN_FLIGHT = 8;
const MAX_COLIBRI_IN_FLIGHT_PER_ROUTE = 2;
// Colibri proves that a transaction is in a block; it cannot prove one is
// absent or still pending. Asked for a hash its prover has not seen (a send
// not mined yet, a dropped one, a pending one), Colibri 3.0.2's verifier spins
// for 4-10 s of CPU and then traps with "memory access out of bounds"
// (#750, reproduced 2026-10-19 against mainnet1.colibri-proof.tech). Two of
// those at once keep its worker from answering the host's liveness ping, so
// the host kills the worker and every request on it, verifiable or not. So
// these lookups ask the RPC sources after Colibri first, and only a
// transaction they report as mined goes on to Colibri for its proof (see
// txLookupNeedsProof and request()).
const TX_LOOKUP_METHODS = new Set(['eth_getTransactionReceipt', 'eth_getTransactionByHash']);
// The field of a transaction lookup's answer that names its transaction.
// Colibri 3.2.5's privacy-mode receipt lookup (verify_pap_tx.c,
// pap_tx_receipt) takes the block and index from the prover's tx_cache, which
// nothing authenticates, and proves the receipt at that index without
// comparing its transaction hash with the requested one (#1060). A lying
// prover can so hand back another transaction's genuinely proven receipt: a
// reverted send would read as confirmed. The receipt's transactionHash is the
// keccak of the proven transaction's bytes (eth_tx.c,
// c4_write_receipt_data_from_raw), so comparing it with the requested hash
// binds the answer to the request. pap_tx_by_hash already compares; the
// router checks both lookups the same way.
const TX_LOOKUP_HASH_FIELD = {
  eth_getTransactionReceipt: 'transactionHash',
  eth_getTransactionByHash: 'hash',
};
// Per (chain, method) backoff from the verifier itself faulting (a WASM trap,
// or its worker replaced under the request), whoever asked: wallet-internal
// reads carry no routing context, so the per-app adaptive state above never
// sees them. COLIBRI_FAULT_THRESHOLD faults within COLIBRI_FAULT_WINDOW_MS
// keep Colibri out of that method on that chain for the next cooldown step;
// a Colibri answer for it clears the record. Process-local, like the rest.
const COLIBRI_FAULT_WINDOW_MS = 60_000;
const COLIBRI_FAULT_THRESHOLD = 2;
const COLIBRI_FAULT_COOLDOWNS_MS = [60_000, 5 * 60_000, 15 * 60_000];
const COLIBRI_FAULT_PATTERN =
  /memory access out of bounds|(?:^|: )unreachable(?: executed)?$|retired after a trap|Colibri worker replaced/i;
const MAX_ADAPTIVE_SOURCE_ROUTES = 1024;

// These are deliberately process-local. A source that struggles with one
// app's call shape should not reorder the user's chain policy, affect another
// app, or stay demoted after Freedom restarts.
const adaptiveSourceState = new Map();
const myotisSlots = new Map();
const colibriInFlight = new Set();
const colibriInFlightByRoute = new Map();
// `${chainId} ${method}` -> { faults: [timestamps], strikes, coolUntil }
const colibriFaults = new Map();
// What each RPC endpoint can serve for a range-capped log scan (callers that
// pass rangeCapOf, i.e. the bundled Ant node's eth_getLogs through its bridge),
// learned from the quorum's and Direct's requests alike:
// `${chainId} ${url}` -> { refusedFrom, capUntil, slowFrom, slowUntil,
// coolUntil, servedSpan }. refusedFrom is the smallest block span the endpoint
// refused as a range limit, null while none was, and counts until capUntil.
// slowFrom is the smallest span its own upstream timed out on, and counts only
// until slowUntil (a short while: a busy moment is no range cap). coolUntil
// keeps an endpoint that failed for its own reasons out of these scans for a
// while. servedSpan is the widest span it has answered (0 while none), lowered
// when it names a smaller cap: what tells a span a quorum can verify from one
// it cannot (quorumServesLogSpan), so a quorum that fails on the first is
// never settled by one endpoint's word.
// Process-local like the adaptive state: nothing is saved, and a cap is
// relearned with one refusal.
const logRangeState = new Map();
// How long a learned cap holds. After that the endpoint is asked for wider
// spans again, so a provider that raises its limit is noticed.
const LOG_RANGE_CAP_TTL_MS = 30 * 60_000;
// How long a log scan leaves out an endpoint that hung, refused the
// connection, throttled or failed some other way that does not depend on the
// requested range, and how long a span its upstream timed out on bounds it.
const LOG_SCAN_COOLDOWN_MS = 30_000;
// A log scan's quorum takes as many rounds as it needs, each asking at least
// one endpoint no earlier round asked, until a quorum agrees or no endpoint
// is left to ask (#596: before Direct may answer, every quorum that could
// verify the span is tried). Together the rounds get this many times the
// scan's quorum budget: one round with an endpoint hanging uses one budget.
const LOG_SCAN_QUORUM_BUDGETS = 2;

class SourceUnavailableError extends Error {
  constructor(message, failureKind = null) {
    super(message);
    this.name = 'SourceUnavailableError';
    this.failureKind = failureKind;
  }
}

class SourceDeadlineError extends SourceUnavailableError {
  constructor(source, timeoutMs) {
    super(`${source} exceeded its ${timeoutMs}ms interactive deadline`, 'timeout');
    this.name = 'SourceDeadlineError';
  }
}

function safeErrorMessage(error) {
  return (error?.message || String(error))
    .replace(/0x[0-9a-fA-F]{128,}/g, (hex) =>
      `${hex.slice(0, 10)}…(${Math.floor((hex.length - 2) / 2)} bytes)`)
    .replace(/\s+/g, ' ')
    .slice(0, 500);
}

function normalizeRoutingOrigin(routingContext) {
  const origin = routingContext?.origin;
  if (typeof origin !== 'string') return null;
  // The renderer supplies its canonical permission key. Do not lowercase it
  // again here: content-addressed identifiers such as CIDv0 are case-sensitive.
  const normalized = origin.trim();
  const hasControlCharacter = [...normalized].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
  if (!normalized || normalized.length > 2048 || hasControlCharacter) {
    return null;
  }
  return normalized;
}

function requestTarget(method, params) {
  let target;
  if (CALL_OBJECT_METHODS.has(method)) target = params?.[0]?.to;
  else if (['eth_getBalance', 'eth_getCode', 'eth_getStorageAt',
    'eth_getTransactionCount'].includes(method)) target = params?.[0];
  else if (method === 'eth_getLogs') target = params?.[0]?.address;
  if (Array.isArray(target)) {
    const addresses = target
      .filter((address) => typeof address === 'string' && /^0x[0-9a-f]{40}$/i.test(address))
      .map((address) => address.toLowerCase())
      .sort();
    return addresses.length ? addresses.join(',') : '*';
  }
  return typeof target === 'string' && /^0x[0-9a-f]{40}$/i.test(target.trim())
    ? target.trim().toLowerCase()
    : '*';
}

function adaptiveRouteKey(source, chainId, method, params, routingContext) {
  const origin = normalizeRoutingOrigin(routingContext);
  if (!origin) return null;
  return JSON.stringify([source, Number(chainId), origin, method, requestTarget(method, params)]);
}

function isCapacityFailure(error) {
  if (error?.failureKind === 'capacity') return true;
  const message = safeErrorMessage(error);
  return /out of gas|execution (?:gas|resource) limit|exceeds? (?:the )?(?:gas|execution) limit/i
    .test(message);
}

// How useful a failure is to a caller that adapts its request to the error
// (the bundled Ant node's log scan halves its eth_getLogs window on a range
// limit or a timeout). The caller supplies rankError(error) -> one of these.
const ERROR_RANK = Object.freeze({
  // Depends on the endpoint, the caller cannot act on it (method not found,
  // internal error, rate limit, HTTP 5xx, transport failure, source not ready).
  ENDPOINT: 0,
  // An endpoint's own reply the caller may act on, though it cannot tell it
  // apart from an endpoint-dependent one (Ant: a range cap worded outside the
  // bridge's known list). Other endpoints are still asked, but it is reported
  // over any endpoint failure, so a later 429 or refused connection cannot
  // hide it.
  HINT: 1,
  // A timeout: the caller can shrink the request and try again.
  TIMEOUT: 2,
  // Depends on the request itself (a range limit): no other endpoint or retry
  // is expected to do better, so it ends the request at once.
  REQUEST: 3,
});

// The single error rule for a ranked request: keep the most useful failure
// seen so far across every tier, endpoint and retry. A later failure replaces
// it only when it ranks strictly higher, so an earlier range limit survives a
// later timeout or 429, an earlier timeout survives a later -32601 and a
// possible range cap (HINT) survives a later transport failure. The
// one equal-rank replacement is timeout by timeout: the later one is the
// attempt that actually ended the request (Direct's widened retry after
// quorum's 5 s cut), so its budget is what the caller and logs should see.
// Only a REQUEST-ranked failure is final. Without rankError nothing is kept and the
// router reports failures exactly as before (wallet reads, broadcasts).
//
// `endpointCap`: the refusal taught the router this endpoint's block-range cap
// (noteLogRangeFailure). That is the endpoint's limit, not the request's:
// another endpoint may serve the span, so it ranks at most HINT and does not
// end the request. When no endpoint can, the router's own range refusal
// (logRangeRefusal), which ranks REQUEST, ends it.
function createErrorKeeper(rankError) {
  let kept = null;
  let keptRank = -1;
  return {
    note(error, { endpointCap = false } = {}) {
      if (typeof rankError !== 'function' || !error) return;
      let rank;
      try {
        rank = Number(rankError(error));
      } catch {
        rank = ERROR_RANK.ENDPOINT;
      }
      if (!Number.isFinite(rank)) rank = ERROR_RANK.ENDPOINT;
      if (endpointCap) rank = Math.min(rank, ERROR_RANK.HINT);
      if (rank > keptRank || (rank === keptRank && rank === ERROR_RANK.TIMEOUT)) {
        kept = error;
        keptRank = rank;
      }
    },
    get final() {
      return keptRank >= ERROR_RANK.REQUEST;
    },
    // Only a failure the caller can act on replaces the router's own report;
    // endpoint-dependent failures keep the existing aggregate/last-RPC error.
    get error() {
      return keptRank > ERROR_RANK.ENDPOINT ? kept : null;
    },
  };
}

function failureKind(error) {
  if (isCapacityFailure(error)) return 'capacity';
  if (error?.failureKind === 'timeout' || error?.name === 'AbortError') return 'timeout';
  return null;
}

function adaptiveSourceUnavailable(routeKey, now = Date.now()) {
  if (!routeKey) return false;
  const state = adaptiveSourceState.get(routeKey);
  if (!state) return false;
  return state.sessionBlocked === true || state.openUntil > now;
}

function recordAdaptiveSuccess(routeKey) {
  if (!routeKey) return;
  // A deterministic execution ceiling is a capability boundary for this app
  // session, not a health fluctuation. A lighter concurrent call succeeding
  // against the same contract must not erase it.
  if (adaptiveSourceState.get(routeKey)?.sessionBlocked) return;
  adaptiveSourceState.delete(routeKey);
}

function setAdaptiveSourceState(routeKey, state) {
  if (!adaptiveSourceState.has(routeKey) &&
      adaptiveSourceState.size >= MAX_ADAPTIVE_SOURCE_ROUTES) {
    adaptiveSourceState.delete(adaptiveSourceState.keys().next().value);
  }
  adaptiveSourceState.set(routeKey, state);
}

function recordAdaptiveFailure(routeKey, error, now = Date.now()) {
  if (!routeKey) return;
  const kind = failureKind(error);
  if (!kind) return;
  const previous = adaptiveSourceState.get(routeKey) || {
    timeoutCount: 0,
    openUntil: 0,
    sessionBlocked: false,
  };
  if (kind === 'capacity') {
    setAdaptiveSourceState(routeKey, { ...previous, sessionBlocked: true });
    return;
  }
  const timeoutCount = previous.timeoutCount + 1;
  const cooldownMs = SOURCE_TIMEOUT_COOLDOWNS_MS[
    Math.min(timeoutCount - 1, SOURCE_TIMEOUT_COOLDOWNS_MS.length - 1)
  ];
  setAdaptiveSourceState(routeKey, {
    ...previous,
    timeoutCount,
    openUntil: now + cooldownMs,
  });
}

function configuredSourceTimeoutMs(chainId) {
  const network = registry.getNetwork(chainId) || {};
  return Math.max(500, Number(network.quorum?.timeoutMs) || 5000);
}

// The quorum asks `k` endpoints and settles on `m` that agree.
function quorumSize(chainId) {
  const network = registry.getNetwork(chainId) || {};
  const k = Math.max(1, Number(network.quorum?.k) || 3);
  const m = Math.max(1, Math.min(k, Number(network.quorum?.m) || 2));
  return { k, m };
}

// A quorum's answer is verified only when it takes at least two endpoints
// that agree (#1092, as freedom-core's router: deviation `singleton-quorum`).
// With m = 1, however the configuration comes to it, it is one endpoint's
// answer: not `verified`, and its trust level is the one Direct gives that
// endpoint.
function quorumVerifies(chainId) {
  return quorumSize(chainId).m > 1;
}

// Whether an answer from `source` on `chainId` is labelled verified.
function sourceVerifies(source, chainId) {
  if (source === 'quorum') return quorumVerifies(chainId);
  return source === 'myotis' || source === 'colibri';
}

// The chain's RPC endpoints, each URL once, in its first place in registry
// order (#1092, as freedom-core's router: deviation `endpoint-dedup`). Direct
// and its fee quote take this list: they make no verification claim, so they
// keep every distinct URL and fail over to a same-provider alias (a second
// local node, a second key, DRPC's public host behind an expired key).
function rpcEndpoints(chainId) {
  return [...new Set(registry.getEndpoints(chainId, 'rpc'))];
}

// The chain's RPC endpoints as quorum members: each provider once, at its
// first place in registry order (#1094; endpoint-identity.js says when two
// URLs are one provider). Every member is counted on its own, so one
// provider listed twice (with a trailing slash, on two paths, with two API
// keys, or as `localhost` and `127.0.0.1`) agreed with itself and reached
// m = 2 alone. The quorum takes this list, a range-capped log scan's rounds
// and the votes they carry included. A user
// source sorts ahead of every builtin, so a provider the user added keeps
// the user's URL and its `user-configured` trust.
function quorumEndpoints(chainId) {
  return distinctEndpoints(registry.getEndpoints(chainId, 'rpc'));
}

// The error a quorum read gets when the chain lists fewer providers than
// the quorum needs. Ant's logScanQuorumMissing matches its opening words
// ("RPC quorum needs <m> endpoints"); the rest says that listed URLs at one
// provider count once, so a user who sees two URLs in Settings knows why
// two aren't enough. Counts only, never URLs: this reaches Ant and dApps,
// and a URL can carry an API key.
function quorumShortError(chainId, m, distinct) {
  const listed = registry.getEndpoints(chainId, 'rpc').length;
  const detail =
    listed === distinct
      ? `${listed} listed`
      : `${listed} listed, from ${distinct} distinct provider${distinct === 1 ? '' : 's'}`;
  return new SourceUnavailableError(
    `RPC quorum needs ${m} endpoints at distinct providers (${detail})`
  );
}

// The two-second budget is a *fall-through* allowance, not a global ceiling.
// Spending it only pays off when a later source can still answer and a page
// the user is watching is waiting on the result. Applied unconditionally it
// silently downgrades a verified answer to an unverified single-endpoint one
// (any wallet read on a network slower than 2s), and where the source is the
// last one configured it turns a read that would have succeeded into a
// failure. So: cap only an app-driven read that still has somewhere to fall
// through to; everyone else keeps the chain's configured timeout.
function sourceDeadlineMs(chainId, { interactive, hasFallbackSource }) {
  const configured = configuredSourceTimeoutMs(chainId);
  return interactive && hasFallbackSource
    ? Math.min(configured, INTERACTIVE_SOURCE_DEADLINE_MS)
    : configured;
}

function withSourceDeadline(promise, source, timeoutMs = INTERACTIVE_SOURCE_DEADLINE_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SourceDeadlineError(source, timeoutMs)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function clearAdaptiveRoutingForTest() {
  adaptiveSourceState.clear();
  myotisSlots.clear();
  colibriInFlight.clear();
  colibriInFlightByRoute.clear();
  colibriFaults.clear();
  logRangeState.clear();
}

function blockNumberOf(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
  const number = Number.parseInt(value, 16);
  return Number.isSafeInteger(number) ? number : null;
}

// The block span an eth_getLogs filter covers (both ends inclusive), or null
// when either end is a tag (`latest`) or missing: such a query is never
// filtered or learned from.
function logQuerySpan(method, params) {
  if (method !== 'eth_getLogs') return null;
  const from = blockNumberOf(params?.[0]?.fromBlock);
  const to = blockNumberOf(params?.[0]?.toBlock);
  return from === null || to === null || to < from ? null : to - from + 1;
}

// A silently truncated eth_getLogs answer (#496, measured 2026-10-04): once a
// query matches more than ~50k logs, public Gnosis RPCs answer with only the latest ~474 blocks'
// logs and no error. Nothing in the answer says so, and a genuinely sparse
// result can look the same (a wallet funded minutes ago, scanned from the
// token's deployment), so the shape alone only makes an answer suspect: every
// log falls in the last LOG_TRUNCATION_TAIL_BLOCKS blocks of a range at least
// LOG_TRUNCATION_MIN_SPAN wide. A suspect answer is checked with one more query
// over the blocks before its oldest log, from the same source. Logs there
// prove the first answer incomplete and the request fails; none (or a failed
// check) accepts it as it is. Only a numeric range is checked: a range ending
// at a tag (`latest`) has no known end without another request.
// The cut depends on how many logs a query matches, not on its span: a window
// halved after one -32005 can still match too many and be cut the same way.
// So the minimum span is only what leaves the tail shape meaningful (at least
// a tail's worth of blocks before it to check), not a size below which
// truncation is assumed away. A range narrower than that is not checked; the
// shape cannot tell a cut answer from a complete one there.
const LOG_TRUNCATION_TAIL_BLOCKS = 1000;
const LOG_TRUNCATION_MIN_SPAN = 2 * LOG_TRUNCATION_TAIL_BLOCKS;

class TruncatedLogsError extends Error {
  constructor({ count, oldestBlock, toBlock, span }) {
    // Worded as a result-count limit (code and "too many logs ... range"), so
    // a caller that narrows its window on one (Ant's log scan, via the
    // bridge's rankLogScanError) does so here too.
    super(
      `query matched too many logs: the RPC returned only the ${count} logs in the last ` +
        `${toBlock - oldestBlock + 1} blocks of the ${span}-block range asked, and earlier ` +
        'blocks match more; narrow the block range'
    );
    this.name = 'TruncatedLogsError';
    this.code = -32005;
  }
}

// The re-query that checks a suspect answer, or null when the answer is not
// suspect.
function logTruncationProbe(method, params, result) {
  const span = logQuerySpan(method, params);
  if (span === null || span < LOG_TRUNCATION_MIN_SPAN) return null;
  if (!Array.isArray(result) || result.length === 0) return null;
  const toBlock = blockNumberOf(params[0].toBlock);
  let oldestBlock = Infinity;
  for (const entry of result) {
    const block = blockNumberOf(entry?.blockNumber);
    if (block === null || block > toBlock) return null;
    oldestBlock = Math.min(oldestBlock, block);
  }
  if (toBlock - oldestBlock >= LOG_TRUNCATION_TAIL_BLOCKS) return null;
  return {
    params: [{ ...params[0], toBlock: `0x${(oldestBlock - 1).toString(16)}` }, ...params.slice(1)],
    span: oldestBlock - blockNumberOf(params[0].fromBlock),
    evidence: { count: result.length, oldestBlock, toBlock, span },
  };
}

const logRangeKey = (chainId, url) => `${Number(chainId)} ${url}`;

// The widest span an endpoint is expected to serve right now: 0 while it
// cools down, Infinity while no cap is known.
function servableLogSpan(chainId, url, now) {
  const entry = logRangeState.get(logRangeKey(chainId, url));
  if (!entry) return Infinity;
  if (entry.coolUntil > now) return 0;
  let span = Infinity;
  if (entry.refusedFrom !== null && entry.capUntil > now) span = entry.refusedFrom - 1;
  if (entry.slowFrom !== null && entry.slowUntil > now) span = Math.min(span, entry.slowFrom - 1);
  return span;
}

// The widest span `m` endpoints can serve together: what a quorum can still
// verify. 0 when fewer than `m` endpoints can serve any span now.
function quorumLogSpan(chainId, urls, m, now) {
  const spans = urls.map((url) => servableLogSpan(chainId, url, now)).sort((a, b) => b - a);
  return spans.length >= m ? spans[m - 1] : 0;
}

// Whether `m` of `urls` have answered a span at least `span` wide (and named
// no smaller cap since): a span a quorum is known to verify. When its quorum
// fails anyway (members disagreeing, or down or hanging), the span is refused
// as in a read order without Direct, never handed to Direct (#596): one
// endpoint's word settles only a span no quorum is known to serve. Every
// member that answered in the failed request counts, so two that disagree
// always make the span one a quorum serves.
function quorumServesLogSpan(chainId, urls, m, span) {
  const served = urls.filter(
    (url) => (logRangeState.get(logRangeKey(chainId, url))?.servedSpan || 0) >= span
  );
  return served.length >= m;
}

const newLogRangeEntry = () => ({
  refusedFrom: null,
  capUntil: 0,
  slowFrom: null,
  slowUntil: 0,
  coolUntil: 0,
  servedSpan: 0,
});

// An answer ends a cooldown, and an answer at or above a cap clears it: the
// provider raised its limit, or its upstream is no longer slow. It also
// records the widest span the endpoint has served.
function noteLogRangeAnswer(chainId, url, span) {
  const key = logRangeKey(chainId, url);
  const entry = logRangeState.get(key) || newLogRangeEntry();
  entry.coolUntil = 0;
  if (entry.refusedFrom !== null && span >= entry.refusedFrom) entry.refusedFrom = null;
  if (entry.slowFrom !== null && span >= entry.slowFrom) entry.slowFrom = null;
  entry.servedSpan = Math.max(entry.servedSpan || 0, span);
  logRangeState.set(key, entry);
}

// Learn from one endpoint's failed log query. A block-range cap the caller's
// capOf reads from the reply (a number it names, or the span below the one
// asked for a range limit without one) bounds the endpoint for
// LOG_RANGE_CAP_TTL_MS. An upstream query timeout (TIMEOUT-ranked, not this
// client's own) bounds it below the span asked, but only for
// LOG_SCAN_COOLDOWN_MS: the server may have been busy, and a timeout is no
// range limit to hold a scan to for half an hour. A failure that does not
// depend on the range (a hang, refused connection, throttle, missing method,
// lagging node) cools it down instead. Anything else (a reply that may be a
// throttle, or a result-count cap, which depends on the filter rather than
// the endpoint's range) is not learned from. Returns true when the reply
// taught the endpoint's block-range cap (see createErrorKeeper's endpointCap).
function noteLogRangeFailure(chainId, url, span, error, { capOf, rank, learn = true }, now) {
  // A truncation check (checkLogTruncation) is the router's own query, not
  // the caller's: its failure is swallowed, and must not cool endpoints down
  // or bound them for the caller's next window either.
  if (!learn) return false;
  const key = logRangeKey(chainId, url);
  const entry = logRangeState.get(key) || newLogRangeEntry();
  let cap;
  try {
    cap = capOf(error, span);
  } catch {
    cap = null;
  }
  let errorRank;
  try {
    errorRank = Number(rank?.(error));
  } catch {
    errorRank = ERROR_RANK.ENDPOINT;
  }
  const clientTimeout = failureKind(error) === 'timeout';
  if (Number.isSafeInteger(cap) && cap > 0) {
    entry.refusedFrom =
      entry.refusedFrom === null || entry.capUntil <= now
        ? cap + 1
        : Math.min(entry.refusedFrom, cap + 1);
    entry.capUntil = now + LOG_RANGE_CAP_TTL_MS;
    // A provider that lowered its limit no longer serves what it once did.
    entry.servedSpan = Math.min(entry.servedSpan || 0, cap);
    logRangeState.set(key, entry);
    return true;
  } else if (!clientTimeout && errorRank === ERROR_RANK.TIMEOUT) {
    entry.slowFrom =
      entry.slowFrom === null || entry.slowUntil <= now ? span : Math.min(entry.slowFrom, span);
    entry.slowUntil = now + LOG_SCAN_COOLDOWN_MS;
  } else if (clientTimeout || !(errorRank > ERROR_RANK.ENDPOINT)) {
    entry.coolUntil = now + LOG_SCAN_COOLDOWN_MS;
  } else {
    return false;
  }
  logRangeState.set(key, entry);
  return false;
}

// The widest span any one of `urls` can serve now: what Direct can still
// answer. 0 when every one cools down.
function widestLogSpan(chainId, urls, now) {
  return Math.max(0, ...urls.map((url) => servableLogSpan(chainId, url, now)));
}

// What a range-capped log scan gets when no source can serve its span: a
// range limit naming the widest span one can (a quorum, or with Direct in the
// order a single endpoint), so the caller (Ant) narrows its window to it.
// Ranked REQUEST by the bridge, so it ends the request.
function logRangeRefusal(span) {
  const error = new Error(`query exceeds max block range ${span}`);
  error.code = -32005;
  return error;
}

function isReadMethod(method) {
  return READ_METHODS.has(method) || SINGLE_NODE_METHODS.has(method);
}

function quantity(value) {
  if (typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)) {
    return `0x${BigInt(value).toString(16)}`;
  }
  return `0x${BigInt(value || 0).toString(16)}`;
}

// Numeric fields of a JSON-RPC call object are QUANTITYs and have to travel as
// hex. Internal callers work in decimal wei (ethers' parseUnits output), and a
// raw decimal makes strict nodes answer -32602, which silently drops the read
// out of the quorum tier. Normalise once here — the boundary every source
// shares — so all endpoints also see a byte-identical body to agree on.
// `chainId` and `type` are QUANTITYs too, and since ABI 34/35 the Myotis
// engine applies them instead of dropping them: its parser accepts only
// 0x-hex, and its -32602 refusal is final (no fallback), so a dApp's
// `{ chainId: 1 }` or `{ type: 2 }` has to be hex by the time it gets there.
const CALL_OBJECT_METHODS = new Set(['eth_call', 'eth_estimateGas']);
const CALL_QUANTITY_FIELDS = [
  'value',
  'gas',
  'gasPrice',
  'maxFeePerGas',
  'maxPriorityFeePerGas',
  'nonce',
  'chainId',
  'type',
];

// `input` is the standardised calldata field of a call object and `data` the
// legacy alias; libraries send one or the other (web3.js v4 sends `input`).
// Sources read `data` — the Myotis path most of all, where a missing alias
// would execute empty calldata against head state and return that answer as
// verified. Canonicalise the alias into `data` here so every tier, including
// the byte-identical quorum bodies, sees the same calldata.
function calldata(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === '0x') return null;
  return trimmed;
}

function normalizeCallObject(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return call;
  let normalized = call;
  const data = calldata(call.data);
  const input = calldata(call.input);
  if (input && !data) {
    normalized = { ...call };
    normalized.data = call.input;
  }
  for (const field of CALL_QUANTITY_FIELDS) {
    const value = call[field];
    if (value == null || value === '') continue;
    if (!['string', 'number', 'bigint'].includes(typeof value)) continue;
    let hex;
    try {
      hex = quantity(value);
    } catch {
      // Not a number we can encode; leave it for the node to reject.
      continue;
    }
    if (hex === value) continue;
    if (normalized === call) normalized = { ...call };
    normalized[field] = hex;
  }
  return normalized;
}

function normalizeParams(method, params) {
  if (!CALL_OBJECT_METHODS.has(method) || !Array.isArray(params) || !params.length) return params;
  const call = normalizeCallObject(params[0]);
  if (call === params[0]) return params;
  return [call, ...params.slice(1)];
}

// Myotis refusals that name a limit of this engine build rather than anything
// wrong with the request: an executor whose fork table disagrees with the
// verified header (ABI 33, EIP-7843 slot number), its own eth_call gas budget,
// and blob transactions it does not execute. Another source can serve these.
const MYOTIS_CAPABILITY_REFUSAL =
  /EIP-7843|fork table|node's \d+-gas call budget|not supported by this node/i;
const MAX_MYOTIS_REFUSAL_MESSAGE = 300;

function myotisRefusalMessage(value, fallback) {
  return typeof value === 'string' && value.trim()
    ? value.trim().replace(/\s+/g, ' ').slice(0, MAX_MYOTIS_REFUSAL_MESSAGE)
    : fallback;
}

// A definite answer from verified state, served to the caller instead of being
// retried elsewhere. `myotisRefusal` tells request() not to fall through.
function myotisRefusal(kind, code, message) {
  const error = new Error(message);
  error.code = code;
  error.myotisRefusal = kind;
  return error;
}

// Throws for every Myotis payload that is not a served answer.
function assertMyotisAnswer(payload) {
  if (payload?.status === 'revert') {
    const error = new Error('execution reverted');
    error.code = 3;
    error.data = typeof payload.dataHex === 'string' ? payload.dataHex : '0x';
    throw error;
  }
  // ABI 33+: -32602 is a permanent refusal; no retry and no sync progress
  // changes it. A refusal of the request itself (malformed or contradictory
  // transaction object, chainId for another chain, bad address) goes to the
  // caller as invalid params: a remote RPC that accepted it would do so by
  // ignoring a field, which is how an estimate ends up too low to mine.
  if (payload?.error && payload.code === -32602) {
    const message = myotisRefusalMessage(payload.error, 'invalid params');
    if (MYOTIS_CAPABILITY_REFUSAL.test(message)) {
      throw new SourceUnavailableError(`Myotis cannot execute this request: ${message}`);
    }
    throw myotisRefusal('invalid-params', -32602, message);
  }
  // ABI 34/35: the call or estimate cannot succeed within the caller's own
  // gas, fee cap or funds — geth's -32000 with its wording, like a revert an
  // answer from verified state rather than a failure to answer.
  if (payload?.status === 'infeasible') {
    throw myotisRefusal('infeasible', -32000, myotisRefusalMessage(payload.reason, 'transaction is infeasible'));
  }
  if (!payload || payload.error || ['error', 'unavailable'].includes(payload.status)) {
    throw new SourceUnavailableError('Myotis native read unavailable');
  }
}

function nativeResult(payload, ...keys) {
  assertMyotisAnswer(payload);
  for (const key of keys) {
    if (payload[key] != null) return payload[key];
  }
  throw new Error('Myotis returned an unexpected response');
}

// The state reads (account, code, storage) answer with a full object even
// when nothing was verified: their data keys are an answer only when
// `verifyMethod` is set (myotis-node README, "Serve a state read only with its
// verdict"). Without one there is no answer yet, so another source serves.
function verifiedStateRead(payload) {
  assertMyotisAnswer(payload);
  if (typeof payload.verifyMethod !== 'string' || !payload.verifyMethod) {
    throw new SourceUnavailableError(
      `Myotis read has no verdict (${myotisRefusalMessage(payload.failReason, 'unverified')})`
    );
  }
  return payload;
}

function optionalNativeResult(payload, ...keys) {
  for (const key of keys) {
    if (payload?.[key] != null) return payload[key];
  }
  return null;
}

// The smallest tip a quote signs with. A tip of a few thousand wei is no
// reason for a builder to include a transaction, and a quote whose fee cap
// sits on the base fee is dropped as soon as the base fee rises (#749).
// 0.05 gwei is far below what a congested mainnet asks and still a real tip.
const MIN_PRIORITY_FEE_WEI = 50_000_000n;
// A legacy gasPrice is paid in full, so it gets a smaller margin than the 2x
// base-fee cap of a type-2 quote: 25% covers two blocks of maximum EIP-1559
// base-fee growth (1.125^2), or a market move on a chain without one.
const LEGACY_GAS_PRICE_HEADROOM_PERCENT = 125n;

function maxBigInt(a, b) {
  return a > b ? a : b;
}

// The block's base fee, or null when the block has none (a chain without
// EIP-1559). Anything else is an invalid answer, not a missing feature.
function blockBaseFee(block) {
  if (!block || typeof block !== 'object') {
    throw new SourceUnavailableError('latest block is missing');
  }
  if (block.baseFeePerGas == null) return null;
  const baseFee = BigInt(block.baseFeePerGas);
  if (baseFee < 0n) throw new SourceUnavailableError('latest block has a negative base fee');
  return baseFee;
}

function eip1559Quote(baseFee, priority, metadata) {
  const tip = maxBigInt(priority, MIN_PRIORITY_FEE_WEI);
  return {
    type: 'eip1559',
    baseFee: baseFee.toString(),
    maxPriorityFeePerGas: tip.toString(),
    // The base fee can rise 12.5% per block between quoting and inclusion, so
    // the signed cap needs headroom the quoted gas price does not have. Two
    // full blocks of growth is the market preset the wallet has always used.
    maxFeePerGas: (baseFee * 2n + tip).toString(),
    effectiveGasPrice: (baseFee + tip).toString(),
    ...metadata,
  };
}

function legacyQuote(gasPrice, metadata) {
  const signed = gasPrice * LEGACY_GAS_PRICE_HEADROOM_PERCENT / 100n + MIN_PRIORITY_FEE_WEI;
  return {
    type: 'legacy',
    gasPrice: signed.toString(),
    // A legacy transaction pays its whole gasPrice, headroom included.
    effectiveGasPrice: signed.toString(),
    ...metadata,
  };
}

// Builds a fee quote from one source's answers. `getBlock` is asked for that
// source's latest block only when the priority-fee hint is missing or cannot
// form a valid type-2 transaction: the block's base fee then prices a type-2
// quote itself, and only a block without one (a chain without EIP-1559) makes
// the quote legacy. A legacy quote always carries headroom; signing the raw
// eth_gasPrice put the fee cap on the base fee, and the transaction was
// dropped the moment the base fee rose (#749).
async function feeQuote(chainId, source, gasPriceValue, priorityValue = null, getBlock = null) {
  const gasPrice = BigInt(gasPriceValue);
  if (gasPrice <= 0n) throw new Error(`${source} returned a non-positive gas price`);

  // Not Colibri: it can't prove eth_gasPrice, so any quote it made would
  // rest on one public RPC's word (#1046), and it doesn't serve the method.
  // A quorum with m = 1 quotes from one endpoint's answers, its last resort
  // included (#1092).
  const metadata = {
    source,
    verified: source === 'myotis' || (source === 'quorum' && quorumVerifies(chainId)),
  };

  const priority = priorityValue == null ? null : BigInt(priorityValue);
  // A provider can implement both methods yet return fee hints that cannot
  // form a valid type-2 transaction (Colibri's verified priority fee was
  // 1 gwei while mainnet's gas price was a fraction of that, when it still
  // quoted). Never combine the hint with another provider's gas price. The
  // block that prices an unusable hint comes from `getBlock`: the same
  // source for the quorum and Direct, but the router's other sources for
  // Myotis, which serves no blocks (see getFeeQuote).
  if (priority != null && priority >= 0n && priority <= gasPrice) {
    return eip1559Quote(gasPrice - priority, priority, metadata);
  }
  if (priority != null) {
    log.verbose(
      `[chain-data] ${source} returned an inconsistent fee quote ` +
        `(gasPrice=${gasPrice}, priorityFee=${priority}); pricing from the latest block`
    );
  }
  if (!getBlock) throw new SourceUnavailableError(`${source} has no priority fee and no block to price from`);

  let baseFee;
  try {
    baseFee = blockBaseFee(await getBlock());
  } catch (err) {
    // Whether the chain has a base fee is unknown, so this is not a quote to
    // prefer over another source's. The caller keeps it as the last resort.
    const fallback = new SourceUnavailableError(
      `${source} has no usable priority fee and its latest block failed: ${err.message}`
    );
    fallback.legacyFallback = legacyQuote(gasPrice, metadata);
    throw fallback;
  }
  if (baseFee == null) return legacyQuote(gasPrice, metadata);
  // The source's own gas price minus the base fee is its tip suggestion.
  const suggested = gasPrice > baseFee ? gasPrice - baseFee : 0n;
  return eip1559Quote(baseFee, suggested, metadata);
}

// Freedom requests Myotis account reads at the verified head. Although ABI 32
// also accepts finalized reads, any explicit tag other than `latest` — notably the `pending` nonce
// a new transaction needs — has to come from a source that honours the tag.
function assertMyotisBlockTag(method, blockTag) {
  if (blockTag == null || blockTag === 'latest') return;
  throw new SourceUnavailableError(`Myotis cannot serve ${method} at block "${blockTag}"`);
}

// ABI 34/35: the engine takes the whole transaction object and applies every
// field (gas, fees, nonce, accessList, authorizationList, chainId, type) or
// refuses the request as a permanent -32602 — nothing is dropped any more, so
// the object goes through as the caller sent it (after normalizeParams).
//
// What stays with other sources is what the engine cannot honour: a block
// selector other than `latest` (assertMyotisBlockTag), state overrides (the
// addon takes them, but Freedom has not adopted that path yet), and blob
// transactions, which the engine refuses as unsupported rather than invalid.
const MYOTIS_BLOB_FIELDS = [
  'blobVersionedHashes',
  'maxFeePerBlobGas',
  'blobs',
  'commitments',
  'proofs',
  'sidecar',
];

function assertMyotisCallShape(method, params) {
  assertMyotisBlockTag(method, params[1]);
  if (params[2] != null) {
    throw new SourceUnavailableError(`Myotis cannot serve ${method} with state overrides`);
  }
  const call = params[0];
  if (!call || typeof call !== 'object' || Array.isArray(call)) return;
  for (const field of MYOTIS_BLOB_FIELDS) {
    const value = call[field];
    if (value == null || (Array.isArray(value) && value.length === 0)) continue;
    throw new SourceUnavailableError(`Myotis cannot serve ${method} for a blob transaction ("${field}")`);
  }
}

async function requestMyotis(chainId, method, params) {
  if (!myotis.isReady(chainId)) throw new SourceUnavailableError('Myotis is not ready');

  if (method === 'eth_getBalance' || method === 'eth_getTransactionCount') {
    assertMyotisBlockTag(method, params[1]);
    const account = verifiedStateRead(await myotis.getAccount(params[0], chainId));
    // A proven-absent account has `balanceWei: null` and `nonce: -1`.
    if (account.exists === false) return '0x0';
    const value = method === 'eth_getBalance'
      ? nativeResult(account, 'balanceWei', 'balance')
      : nativeResult(account, 'nonce');
    return quantity(value);
  }

  if (method === 'eth_getCode') {
    assertMyotisBlockTag(method, params[1]);
    const code = verifiedStateRead(await myotis.getCode(params[0], chainId));
    const hex = nativeResult(code, 'codeHex');
    if (typeof hex !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(hex)) {
      throw new SourceUnavailableError('Myotis returned invalid code');
    }
    return hex.toLowerCase();
  }

  if (method === 'eth_getStorageAt') {
    assertMyotisBlockTag(method, params[2]);
    const slot = verifiedStateRead(await myotis.getStorageAt(params[0], params[1], chainId));
    // `valueHex` drops leading zeros and is null for an empty slot; a JSON-RPC
    // answer is the 32-byte word.
    const value = slot.valueHex == null ? '0x0' : slot.valueHex;
    if (typeof value !== 'string' || !/^0x[0-9a-f]{0,64}$/i.test(value)) {
      throw new SourceUnavailableError('Myotis returned an invalid storage value');
    }
    return `0x${value.slice(2).toLowerCase().padStart(64, '0')}`;
  }

  if (method === 'eth_call') {
    assertMyotisCallShape(method, params);
    const result = await myotis.ethCallTx({ chainId, tx: params[0] || {}, block: 'latest' });
    return nativeResult(result, 'resultHex', 'result');
  }

  if (method === 'eth_estimateGas') {
    // Same constraint as the account reads and `eth_call`: the estimate is
    // taken against the verified head, so an explicit tag or state overrides
    // go to a source that can honour them.
    assertMyotisCallShape(method, params);
    const result = await myotis.estimateGas({ chainId, tx: params[0] || {}, block: 'latest' });
    const gas = nativeResult(result, 'gas');
    if (!Number.isSafeInteger(gas) || gas < 0) throw new SourceUnavailableError('Myotis returned invalid gas');
    return quantity(gas);
  }

  if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') {
    const result = await myotis.feeEstimate(chainId);
    return quantity(
      method === 'eth_gasPrice'
        ? nativeResult(result, 'gasPriceWei', 'gasPrice')
        : nativeResult(result, 'maxPriorityFeePerGasWei', 'maxPriorityFeePerGas')
    );
  }

  throw new SourceUnavailableError(`Myotis does not support ${method}`);
}

function myotisSlotsFor(chainId) {
  if (!myotisSlots.has(chainId)) myotisSlots.set(chainId, { inFlight: 0, waiters: [] });
  return myotisSlots.get(chainId);
}

function releaseMyotisSlot(chainId) {
  const slots = myotisSlotsFor(chainId);
  const next = slots.waiters.shift();
  // Hand the slot straight over rather than counting it down and back up.
  if (next) next();
  else slots.inFlight = Math.max(0, slots.inFlight - 1);
}

// Returns null when the queue is full. `granted` is null when the slot was
// free, so an uncontended read never pays for a timer it cannot need.
function acquireMyotisSlot(chainId, { queue = true } = {}) {
  const slots = myotisSlotsFor(chainId);
  if (slots.inFlight < MAX_MYOTIS_IN_FLIGHT) {
    slots.inFlight += 1;
    return { granted: null, abandon: () => {} };
  }
  if (!queue || slots.waiters.length >= MAX_MYOTIS_QUEUED) return null;
  let grant;
  const granted = new Promise((resolve) => {
    grant = resolve;
  });
  slots.waiters.push(grant);
  return {
    granted,
    abandon: () => {
      const index = slots.waiters.indexOf(grant);
      if (index >= 0) slots.waiters.splice(index, 1);
      // The slot was handed over as the deadline fired: pass it along rather
      // than leaking it to a caller that has already fallen through.
      else granted.then(() => releaseMyotisSlot(chainId));
    },
  };
}

async function requestViaMyotis(
  chainId,
  method,
  params,
  { includeTrust = false, deadlineMs = null, background = false } = {}
) {
  const budgetMs = deadlineMs || configuredSourceTimeoutMs(chainId);
  // Background work (the bundled Ant node's polling) only takes an idle slot
  // of a serialized source and never queues, so it cannot sit ahead of
  // wallet/app reads.
  const slot = acquireMyotisSlot(chainId, {
    queue: !(background && SOURCE_CAPABILITIES.myotis.cost === COST.SERIALIZED),
  });
  if (!slot) {
    throw new SourceUnavailableError(
      background
        ? 'Myotis is busy with interactive reads'
        : 'Myotis has too many reads queued for this workload'
    );
  }
  const startedAt = Date.now();
  if (slot.granted) {
    // One budget covers the queue wait *and* the read, so serializing never
    // costs a caller more than a solo read against the same source would.
    try {
      await withSourceDeadline(slot.granted, 'Myotis', budgetMs);
    } catch (err) {
      slot.abandon();
      throw err;
    }
  }

  const requestPromise = Promise.resolve().then(async () => {
    // Sample the head inside the tracked promise: a native binding that throws
    // synchronously must reject this request (which releases the slot below)
    // rather than escape before the release handler is attached.
    const beforeStatus = includeTrust ? myotis.getStatus?.(chainId) || {} : null;
    const result = await requestMyotis(chainId, method, params);
    if (!includeTrust) return result;
    const afterStatus = myotis.getStatus?.(chainId) || {};
    return { result, trust: myotisTrust(beforeStatus, afterStatus) };
  });
  // A routing deadline limits caller patience, not native health. Keep this
  // slot until the manager settles; its own deadline retains native admission
  // until completion or verified child exit. Fallback can answer meanwhile.
  requestPromise.then(() => releaseMyotisSlot(chainId), () => releaseMyotisSlot(chainId));
  return withSourceDeadline(
    requestPromise,
    'Myotis',
    Math.max(1, budgetMs - (Date.now() - startedAt))
  );
}

// What a caller (a dApp through wallet:chain-request, an onchain app, Ant)
// may see of a Colibri failure. The SDK's transport errors carry the server
// URL (the prover's, or a beacon/RPC endpoint's) and the request payload in
// their text ("Error in rpc call eth_call[…] : Request to https://… with
// payload {…} failed: fetch failed"), and a prover URL can hold credentials
// once it is user-entered or keyed (#681). Its `request()` gives every failure
// it cannot classify a catch-all code: -32603 for a transport or prover
// failure, 4900 for an HTTP error or "All nodes failed". Those, and errors
// with no numeric code at all (the worker host's own), become a fixed message.
// That includes text Colibri forwarded from an upstream RPC under -32603
// without revert data (e.g. eth_estimateGas's "insufficient funds"): the SDK
// gives no way to tell it apart from its own transport text, so it goes too.
// An error with its own code (3 revert, 4200 unsupported, …) or with revert
// `data` is an answer the caller can act on and passes through unchanged.
//
// The detail goes to the log at `verbose` (console with DEBUG only, never the
// on-disk main.log a bug report attaches), with every URL replaced by <url>
// (a prover URL can carry user:token or a key path) and capped like every
// other source failure the router logs. It fires before later sources are
// tried, so it must stay cheap on a prover that is down for every call.
const COLIBRI_CATCH_ALL_CODES = new Set([-32603, 4900]);
const COLIBRI_GENERIC_ERROR = 'Colibri request failed';

function colibriLogDetail(err) {
  return safeErrorMessage({
    message: (err?.message || String(err)).replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>'),
  });
}

function colibriCallerError(err, chainId, method) {
  if (typeof err?.data === 'string') return err;
  if (typeof err?.code === 'number' && !COLIBRI_CATCH_ALL_CODES.has(err.code)) return err;
  log.verbose(`[chain-data] ${chainId} ${method} colibri error replaced for the caller: ${colibriLogDetail(err)}`);
  const safe = new Error(COLIBRI_GENERIC_ERROR);
  if (typeof err?.code === 'number') safe.code = err.code;
  // The adaptive routing reads the raw text (an execution limit demotes
  // Colibri for the route), so carry its verdict instead of the text.
  const kind = failureKind(err);
  if (kind) safe.failureKind = kind;
  return safe;
}

const colibriFaultKey = (chainId, method) => `${Number(chainId)} ${method}`;

// A request the worker host failed only because another one trapped or
// overran on its worker (colibri-worker-host.js marks it) is no fault of its
// own method's.
function isColibriFault(err) {
  if (err?.colibriBystander) return false;
  return err?.name === 'RuntimeError' ||
    COLIBRI_FAULT_PATTERN.test(String(err?.message || ''));
}

function colibriBackedOff(chainId, method, now = Date.now()) {
  return (colibriFaults.get(colibriFaultKey(chainId, method))?.coolUntil || 0) > now;
}

function noteColibriAnswer(chainId, method) {
  colibriFaults.delete(colibriFaultKey(chainId, method));
}

function noteColibriFault(chainId, method, now = Date.now()) {
  const key = colibriFaultKey(chainId, method);
  const state = colibriFaults.get(key) || { faults: [], strikes: 0, coolUntil: 0 };
  // Requests already in flight when the backoff started still land here.
  if (state.coolUntil > now) return;
  state.faults = state.faults.filter((at) => now - at < COLIBRI_FAULT_WINDOW_MS);
  state.faults.push(now);
  if (state.faults.length >= COLIBRI_FAULT_THRESHOLD) {
    const cooldownMs = COLIBRI_FAULT_COOLDOWNS_MS[
      Math.min(state.strikes, COLIBRI_FAULT_COOLDOWNS_MS.length - 1)
    ];
    state.strikes += 1;
    state.faults = [];
    state.coolUntil = now + cooldownMs;
    log.warn(`[chain-data] chain ${Number(chainId)} ${method}: the Colibri verifier faulted ` +
      `${COLIBRI_FAULT_THRESHOLD} times within ${COLIBRI_FAULT_WINDOW_MS / 1000}s; ` +
      `not asking Colibri for it for ${cooldownMs / 1000}s`);
  }
  colibriFaults.set(key, state);
}

async function requestColibri(chainId, method, params, routeKey = null, deadlineMs = null) {
  if (!sourceServesMethod('colibri', method)) {
    throw new SourceUnavailableError(`Colibri does not support ${method}`);
  }
  const asked = colibriRequestParams(method, params);
  if (asked.refusal) {
    throw new SourceUnavailableError(`Colibri cannot prove ${method} ${asked.refusal}`);
  }
  if (colibriBackedOff(chainId, method)) {
    throw new SourceUnavailableError(
      `Colibri backed off for ${method} after repeated verifier faults`
    );
  }
  if (!registry.getEndpoints(chainId, 'prover').length) {
    throw new SourceUnavailableError('No Colibri prover configured');
  }
  const inFlightKey = routeKey || JSON.stringify([
    'colibri',
    Number(chainId),
    method,
    requestTarget(method, params),
  ]);
  const routeInFlight = colibriInFlightByRoute.get(inFlightKey) || 0;
  if (colibriInFlight.size >= MAX_COLIBRI_IN_FLIGHT ||
      routeInFlight >= MAX_COLIBRI_IN_FLIGHT_PER_ROUTE) {
    throw new SourceUnavailableError('Colibri is already processing this workload');
  }
  // Keep the WASM-backed verifier lazy; most startup paths do not need it.
  const { requestViaColibri } = require('../ens/colibri-resolver');
  // A prover call is never left unbounded: without a fall-through budget it
  // still has to settle inside the chain's configured timeout.
  const budgetMs = deadlineMs || configuredSourceTimeoutMs(chainId);
  const requestPromise = Promise.resolve()
    .then(() => requestViaColibri(chainId, method, asked.params, { deadlineMs: budgetMs }))
    .then(
      (result) => {
        noteColibriAnswer(chainId, method);
        return result;
      },
      (err) => {
        // Seen here even when the caller's deadline already moved it on: the
        // worker host settles every request, if only when it replaces the
        // worker (colibri-worker-host.js).
        if (isColibriFault(err)) noteColibriFault(chainId, method);
        throw colibriCallerError(err, chainId, method);
      }
    );
  colibriInFlight.add(requestPromise);
  colibriInFlightByRoute.set(inFlightKey, routeInFlight + 1);
  const release = () => {
    colibriInFlight.delete(requestPromise);
    const remaining = (colibriInFlightByRoute.get(inFlightKey) || 1) - 1;
    if (remaining > 0) colibriInFlightByRoute.set(inFlightKey, remaining);
    else colibriInFlightByRoute.delete(inFlightKey);
  };
  // Verification runs in Colibri's worker thread. Past the deadline the worker
  // host terminates a worker still busy verifying (and, later, one merely
  // still waiting on the prover), so the request settles; keep it tracked
  // until then so repeated page calls cannot accumulate background work.
  requestPromise.then(release, release);
  const result = await withSourceDeadline(requestPromise, 'Colibri', budgetMs);
  const unbound = colibriTxLookupUnbound(method, params, result);
  if (unbound) throw new Error(unbound);
  return result;
}

// Why a transaction lookup's answer from Colibri isn't the requested
// transaction's (see TX_LOOKUP_HASH_FIELD), or null when it is, or when it is
// no transaction lookup or no transaction (null).
function colibriTxLookupUnbound(method, params, result) {
  const field = TX_LOOKUP_HASH_FIELD[method];
  if (!field || result === null || result === undefined) return null;
  const requested = Array.isArray(params) ? params[0] : undefined;
  const answered = typeof result === 'object' ? result[field] : undefined;
  if (
    typeof requested === 'string' && typeof answered === 'string' &&
    requested.toLowerCase() === answered.toLowerCase()
  ) {
    return null;
  }
  return `Colibri's proven ${method} answer is not for the requested transaction`;
}

// An answer larger than the caller's maxResponseBytes. Worded and coded as a
// response-size limit, so a caller that narrows its window on one (Ant's log
// scan, via the bridge's rankLogScanError) does so here too.
class OversizedResponseError extends Error {
  constructor(maxBytes) {
    super(`response size exceeds ${maxBytes} bytes; narrow the block range`);
    this.name = 'OversizedResponseError';
    this.code = -32005;
  }
}

// Reads a response body as JSON, giving up as soon as it passes `maxBytes`:
// parsing tens of megabytes blocks the main process for a second or more.
async function readBoundedJson(response, maxBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maxBytes) throw new OversizedResponseError(maxBytes);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

// What a quorum member's oversized answer counts as when the caller asks for
// it (oversizedVotes: the truncation check). It is a vote like any answer, so
// it takes m members saying so, as an answer takes m agreeing: one endpoint
// that sends any large body must not overrule an answer the quorum agreed on.
const OVERSIZED_VOTE = Object.freeze({ oversizedResponse: true });

// How the truncation check's quorum groups votes. The check asks one thing,
// whether the blocks before the answer hold logs, so an oversized answer and
// any non-empty log list are the same vote: members sending the same logs, one
// just over the size limit and one just under, agree. Only an empty list says
// there are none.
function earlierLogsVoteKey(value) {
  if (value === OVERSIZED_VOTE || (Array.isArray(value) && value.length > 0)) {
    return 'earlier-logs';
  }
  return stableValue(value);
}

async function requestRpcUrl(
  url,
  method,
  params,
  timeoutMs,
  { signal, maxResponseBytes = null } = {}
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener?.('abort', abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = maxResponseBytes
      ? await readBoundedJson(response, maxResponseBytes)
      : await response.json();
    if (data.error) {
      const error = new Error(data.error.message || 'RPC request failed');
      error.code = data.error.code;
      error.data = data.error.data;
      throw error;
    }
    return data.result;
  } catch (err) {
    // Name the client timeout in the message: callers such as Ant's log scan
    // key on "query timeout" to shrink their window instead of giving up.
    if (timedOut && !signal?.aborted) {
      const error = new Error(`RPC query timeout after ${timeoutMs}ms`);
      error.failureKind = 'timeout';
      throw error;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', abort);
  }
}

function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function endpointHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function isUserConfiguredRpc(chainId, url) {
  const cid = String(chainId);
  const source = registry.getEndpointSources(chainId, 'rpc').find(
    (entry) => !entry.keyed && entry.coverage?.[cid] === url
  );
  if (!source) return false;
  const metadata = registry.getEndpointSourceList().find((entry) => entry.id === source.id);
  return Boolean(metadata && !metadata.builtin && !metadata.removed && !metadata.keyed);
}

function myotisTrust(beforeStatus = {}, afterStatus = {}) {
  const beforeBlock = beforeStatus.optimisticBlockNumber ?? null;
  const afterBlock = afterStatus.optimisticBlockNumber ?? null;
  // The generic Myotis call executes at its optimistic head. Only label the
  // answer with a block when that head stayed stable around the call; a
  // separately sampled newer head must never be presented as the call's block.
  const block = beforeBlock !== null && beforeBlock === afterBlock ? afterBlock : null;
  return {
    level: 'verified',
    method: 'myotis',
    finality: 'optimistic',
    proof: 'P2P light client (optimistic beacon root — attested, not finalized)',
    block,
    agreed: ['myotis-p2p'],
    dissented: [],
    queried: ['myotis-p2p'],
    quorum: { k: 1, m: 1, achieved: true },
  };
}

function colibriTrust(chainId) {
  const [proverUrl] = registry.getEndpoints(chainId, 'prover');
  const prover = endpointHost(proverUrl);
  return {
    level: 'verified',
    method: 'colibri',
    prover,
    proof: registry.getNetwork(chainId)?.zkProof === false
      ? 'Sync-committee proof'
      : 'ZK sync-committee proof',
    block: null,
    agreed: prover ? [prover] : [],
    dissented: [],
    queried: prover ? [prover] : [],
    quorum: { k: 1, m: 1, achieved: true },
  };
}

// One quorum round: ask `urls` and settle on the first m that agree.
function requestQuorumRound(
  chainId,
  method,
  params,
  {
    urls,
    includeTrust = false,
    allowDirectFallback = false,
    deadlineMs = null,
    keeper = createErrorKeeper(null),
    quorumTimeoutMs = null,
    maxResponseBytes = null,
    oversizedVotes = false,
    logRange = null,
    // Answers earlier rounds of the same range-capped log scan got
    // ({ url, result }): they count as votes, so an endpoint asked now can
    // agree with one asked before without asking that one again. The
    // endpoints those rounds asked (priorQueried) join the trust evidence.
    priorAnswers = [],
    priorQueried = [],
  }
) {
  // What this round's evidence names: every endpoint asked in the scan so far.
  const queriedUrls = [...new Set([...priorQueried, ...urls])];
  const priorAnsweredUrls = priorAnswers.map(({ url }) => url);
  const { m } = quorumSize(chainId);
  const configuredTimeoutMs = configuredSourceTimeoutMs(chainId);
  // A background caller (Ant's log scans) may widen the budget; it is never
  // narrowed below the configured timeout, and an interactive deadline below
  // that still applies.
  const budgetMs = Number.isFinite(quorumTimeoutMs)
    ? Math.max(configuredTimeoutMs, quorumTimeoutMs)
    : configuredTimeoutMs;
  const timeoutMs = deadlineMs && deadlineMs < configuredTimeoutMs ? deadlineMs : budgetMs;
  // Members are cut at the configured timeout when Direct follows, so a
  // widened Direct can retry the ones that did not answer. A range-capped log
  // scan keeps the whole budget: Direct reuses a lone answer rather than
  // asking again, and its filter leaves out an endpoint the quorum timed out.
  const endpointTimeoutMs = allowDirectFallback && !logRange ? configuredTimeoutMs : timeoutMs;

  const voteKey = oversizedVotes ? earlierLogsVoteKey : stableValue;

  return new Promise((resolve, reject) => {
    const controllers = urls.map(() => new AbortController());
    const groups = new Map();
    const fulfilledUrls = [];
    const directCandidates = [];
    const errors = [];
    priorAnswers.forEach(({ url, result }, index) => {
      directCandidates.push({ index: index - priorAnswers.length, url, result });
      const key = voteKey(result);
      const group = groups.get(key) || { count: 0, value: result, urls: [] };
      group.count += 1;
      group.urls.push(url);
      groups.set(key, group);
    });
    // Per member: whether it answered at all (a result or an RPC-level error,
    // as opposed to timing out or still being in flight when quorum gave up).
    const answered = new Array(urls.length).fill(false);
    let pending = urls.length;
    let finished = false;
    let verificationImpossible = false;
    let verificationTimer;

    const abortPending = () => controllers.forEach((controller) => controller.abort());
    const finish = () => {
      finished = true;
      clearTimeout(verificationTimer);
      abortPending();
    };
    const succeed = (group) => {
      if (finished) return;
      finish();
      if (logRange) {
        for (const url of fulfilledUrls) noteLogRangeAnswer(chainId, url, logRange.span);
      }
      if (!includeTrust) {
        resolve(group.value);
        return;
      }
      const agreedUrls = new Set(group.urls);
      // m = 1 is one endpoint's answer: Direct's level for it (#1092).
      const level = quorumVerifies(chainId)
        ? 'verified'
        : group.urls.some((url) => isUserConfiguredRpc(chainId, url))
          ? 'user-configured'
          : 'unverified';
      resolve({
        result: group.value,
        trust: {
          level,
          method: 'quorum',
          block: null,
          agreed: group.urls.map(endpointHost).filter(Boolean),
          dissented: [...priorAnsweredUrls, ...fulfilledUrls]
            .filter((url) => !agreedUrls.has(url))
            .map(endpointHost)
            .filter(Boolean),
          queried: queriedUrls.map(endpointHost).filter(Boolean),
          quorum: { k: queriedUrls.length, m, achieved: true },
        },
      });
    };
    const fail = ({ deadline = false } = {}) => {
      if (finished) return;
      // Members still in flight when quorum's own deadline fires were cut off
      // by a timeout; a ranked caller (Ant's log scan) counts that as one.
      if (deadline && pending > 0) {
        const cut = new Error(`RPC query timeout after ${timeoutMs}ms`);
        cut.failureKind = 'timeout';
        keeper.note(cut);
        if (logRange) {
          urls.forEach((url, index) => {
            if (!answered[index]) {
              noteLogRangeFailure(chainId, url, logRange.span, cut, logRange, Date.now());
            }
          });
        }
      }
      finish();
      if (logRange) {
        for (const url of fulfilledUrls) noteLogRangeAnswer(chainId, url, logRange.span);
      }
      const capacityFailures = errors.filter(isCapacityFailure).length;
      const timedOut = errors.some((error) => failureKind(error) === 'timeout');
      const error = new SourceUnavailableError(
        `RPC quorum did not reach ${m} matching responses`,
        capacityFailures >= m ? 'capacity' : timedOut ? 'timeout' : null
      );
      // Members that never answered were cut at quorum's budget. A caller that
      // widened Direct's per-URL budget may try them again; ones that did
      // answer would only repeat the same reply.
      error.directUnansweredUrls = urls.filter((_, index) => !answered[index]);
      // Direct would accept one endpoint's answer without agreement. Preserve
      // the highest-priority successful quorum member so the next configured
      // Direct tier can reuse it rather than issuing the same RPC again.
      const directFallback = directCandidates.sort((a, b) => a.index - b.index)[0];
      if (directFallback) {
        const fallbackKey = voteKey(directFallback.result);
        error.directFallback = {
          ...directFallback,
          agreedUrls: directCandidates
            .filter((candidate) => voteKey(candidate.result) === fallbackKey)
            .map((candidate) => candidate.url),
          dissentedUrls: directCandidates
            .filter((candidate) => voteKey(candidate.result) !== fallbackKey)
            .map((candidate) => candidate.url),
          queriedUrls,
          quorum: { k: queriedUrls.length, m, achieved: false },
        };
      }
      error.directAttemptedUrls = urls;
      // Every answer so far, earlier rounds' first, for the next round.
      error.answers = directCandidates
        .sort((a, b) => a.index - b.index)
        .map(({ url, result }) => ({ url, result }));
      reject(error);
    };
    const rejectIfImpossible = () => {
      if (finished) return;
      const largestGroup = Math.max(0, ...[...groups.values()].map((group) => group.count));
      if (largestGroup + pending >= m) return;
      verificationImpossible = true;
      // If every completed member failed, let an already-running member finish
      // within Direct's compatibility budget. Its answer cannot restore
      // quorum, but it can satisfy the Direct tier without a duplicate request.
      // A request-dependent failure (a range limit) ends the request, so there
      // is nothing for that member's answer to feed.
      if (!allowDirectFallback || directCandidates.length || pending === 0 || keeper.final) {
        fail();
      }
    };

    verificationTimer = setTimeout(() => {
      if (finished) return;
      verificationImpossible = true;
      if (!allowDirectFallback || directCandidates.length || pending === 0) {
        fail({ deadline: true });
      }
    }, timeoutMs);

    urls.forEach((url, index) => {
      const answer = requestRpcUrl(url, method, params, endpointTimeoutMs, {
        signal: controllers[index].signal,
        maxResponseBytes,
      });
      (oversizedVotes
        ? answer.catch((error) => {
          if (error instanceof OversizedResponseError) return OVERSIZED_VOTE;
          throw error;
        })
        : answer
      )
        .then(
          (value) => {
            if (finished) return;
            pending -= 1;
            answered[index] = true;
            fulfilledUrls.push(url);
            directCandidates.push({ index, url, result: value });
            const key = voteKey(value);
            const group = groups.get(key) || { count: 0, value, urls: [] };
            group.count += 1;
            group.urls.push(url);
            groups.set(key, group);
            if (group.count >= m) succeed(group);
            else if (verificationImpossible) fail();
            else rejectIfImpossible();
          },
          (error) => {
            if (finished) return;
            pending -= 1;
            errors.push(error);
            const endpointCap = logRange
              ? noteLogRangeFailure(chainId, url, logRange.span, error, logRange, Date.now())
              : false;
            keeper.note(error, { endpointCap });
            if (failureKind(error) !== 'timeout') answered[index] = true;
            rejectIfImpossible();
          }
        );
    });
  });
}

async function requestQuorum(chainId, method, params, options = {}) {
  const { k, m } = quorumSize(chainId);
  const endpoints = quorumEndpoints(chainId);
  const { logRange = null, keeper = createErrorKeeper(null) } = options;
  const askQuorum = (urls) =>
    requestQuorumRound(chainId, method, params, { ...options, keeper, urls });

  if (endpoints.length < m) throw quorumShortError(chainId, m, endpoints.length);
  if (!logRange) return askQuorum(endpoints.slice(0, k));

  // A range-capped log scan asks the first k endpoints able to serve its span.
  // A round whose members failed has just taken them out (capped, cooling, or
  // failed in this scan); while another quorum with an endpoint not asked yet
  // can serve the same span, it is asked straight away, within the scan's
  // quorum budget (LOG_SCAN_QUORUM_BUDGETS). When none can, a span no quorum
  // is known to serve (fewer than m endpoints have answered one this wide:
  // quorumServesLogSpan) goes on to Direct (#596) if it follows in the read
  // order, with the first answer a member gave, so Direct need not ask that
  // endpoint again. A span a quorum serves, and every span without Direct,
  // stays the quorum's: when members disagree, or are down or hanging, one
  // endpoint's word does not settle it. The caller is then told the widest
  // span a quorum can still verify, so it narrows to it instead of giving up
  // (one full-range endpoint down shrinks the scan to windows the capped ones
  // serve). Only when no quorum can serve any span does the caller get no
  // quorum.
  const { allowDirectFallback = false } = options;
  let directFallback = null;
  const directAttempted = new Set();
  const directUnanswered = new Set();
  const handOff = (error) => {
    if (directFallback && !error.directFallback) error.directFallback = directFallback;
    error.directAttemptedUrls = [...directAttempted];
    error.directUnansweredUrls = [...directUnanswered];
    return error;
  };
  // Marks the quorum's failure as final for the span: request() asks no
  // Direct after it, and it carries no member answer for Direct to reuse.
  const keepVerified = (error) => {
    delete error.directFallback;
    error.quorumServesSpan = true;
    return error;
  };
  const noQuorum = (lastError) => {
    const servable = quorumLogSpan(chainId, endpoints, m, Date.now());
    const toDirect =
      allowDirectFallback && !quorumServesLogSpan(chainId, endpoints, m, logRange.span);
    if (servable > 0 && servable < logRange.span) {
      if (toDirect) {
        return handOff(
          new SourceUnavailableError(`No RPC quorum can verify ${logRange.span} blocks`)
        );
      }
      const refusal = logRangeRefusal(servable);
      keeper.note(refusal);
      return allowDirectFallback ? keepVerified(refusal) : refusal;
    }
    const error = lastError || new SourceUnavailableError(`No RPC quorum available for ${method}`);
    if (toDirect) return handOff(error);
    return allowDirectFallback ? keepVerified(error) : error;
  };
  // The rounds share one deadline: a later round runs only on what is left of
  // it, and not at all once less than the configured quorum timeout is left
  // (requestQuorumRound never runs a round shorter than that).
  const configuredMs = configuredSourceTimeoutMs(chainId);
  const roundBudgetMs = Math.max(configuredMs, Number(options.quorumTimeoutMs) || 0);
  const endsAt = Date.now() + LOG_SCAN_QUORUM_BUDGETS * roundBudgetMs;
  // Endpoints that answered an earlier round, with a result or an error: not
  // asked again in this scan. Their results stay votes (priorAnswers). One
  // still in flight when its round gave up, or cut at its deadline, may be.
  const asked = new Set();
  const queried = [];
  // Groups prior answers the way requestQuorumRound will (an oversized vote
  // and a non-empty log list agree on the truncation check), so a round that
  // could still reach m is not skipped.
  const voteKey = options.oversizedVotes ? earlierLogsVoteKey : stableValue;
  let answers = [];
  let lastError = null;
  for (let round = 1; round <= endpoints.length; round += 1) {
    const now = Date.now();
    const urls = endpoints
      .filter((url) => !asked.has(url) && servableLogSpan(chainId, url, now) >= logRange.span)
      .slice(0, k);
    const votes = new Map();
    for (const { result } of answers) {
      const key = voteKey(result);
      votes.set(key, (votes.get(key) || 0) + 1);
    }
    const leading = Math.max(0, ...votes.values());
    if (urls.length === 0 || leading + urls.length < m) break;
    let roundOptions = options;
    if (round > 1) {
      const leftMs = endsAt - now;
      if (leftMs < configuredMs) break;
      roundOptions = { ...options, quorumTimeoutMs: leftMs };
    }
    try {
      return await requestQuorumRound(chainId, method, params, {
        ...roundOptions,
        keeper,
        urls,
        priorAnswers: answers,
        priorQueried: queried,
      });
    } catch (err) {
      for (const url of urls) if (!queried.includes(url)) queried.push(url);
      const unanswered = new Set(err.directUnansweredUrls || []);
      for (const url of urls) if (!unanswered.has(url)) asked.add(url);
      if (Array.isArray(err.answers)) answers = err.answers;
      lastError = err;
      // Each round's fallback carries every answer and endpoint so far: keep
      // the latest, whose evidence names them all.
      if (err.directFallback) directFallback = err.directFallback;
      for (const url of err.directAttemptedUrls || []) directAttempted.add(url);
      for (const url of err.directUnansweredUrls || []) directUnanswered.add(url);
    }
  }
  throw noQuorum(lastError);
}

function directResponse(chainId, url, result, includeTrust, evidence = null) {
  if (!includeTrust) return result;
  const host = endpointHost(url);
  const userConfigured = isUserConfiguredRpc(chainId, url);
  const agreed = evidence?.agreedUrls?.map(endpointHost).filter(Boolean) || (host ? [host] : []);
  const dissented = evidence?.dissentedUrls?.map(endpointHost).filter(Boolean) || [];
  const queried = evidence?.queriedUrls?.map(endpointHost).filter(Boolean) || (host ? [host] : []);
  return {
    result,
    trust: {
      level: userConfigured ? 'user-configured' : 'unverified',
      method: 'direct',
      block: null,
      agreed,
      dissented,
      queried,
      quorum: evidence?.quorum || { k: 1, m: 1, achieved: false },
    },
  };
}

function configuredDirectTimeoutMs(chainId) {
  const network = registry.getNetwork(chainId) || {};
  return Math.max(500, Number(network.quorum?.timeoutMs) || 5000);
}

// A background caller (Ant's log scans) may widen the per-URL budget; it is
// never narrowed below the configured timeout.
function directUrlTimeoutMs(chainId, requestedTimeoutMs) {
  const configuredTimeoutMs = configuredDirectTimeoutMs(chainId);
  return Number.isFinite(requestedTimeoutMs)
    ? Math.max(configuredTimeoutMs, requestedTimeoutMs)
    : configuredTimeoutMs;
}

async function requestDirect(
  chainId,
  method,
  params,
  {
    includeTrust = false,
    directFallback = null,
    attemptedUrls = [],
    unansweredUrls = [],
    keeper = createErrorKeeper(null),
    signal,
    timeoutMs: requestedTimeoutMs = null,
    maxResponseBytes = null,
    // Optional sink: set to { url } of the endpoint whose answer is returned,
    // so a follow-up query (checkLogTruncation) can go back to that endpoint.
    answeredBy = null,
    // A range-capped log scan (request()'s rangeCapOf): ask only endpoints
    // whose learned cap covers the span, and learn from each reply as the
    // quorum does (logRangeState).
    logRange = null,
  } = {}
) {
  const configuredTimeoutMs = configuredDirectTimeoutMs(chainId);
  const timeoutMs = directUrlTimeoutMs(chainId, requestedTimeoutMs);
  const urls = rpcEndpoints(chainId);
  if (!urls.length) throw new SourceUnavailableError('No RPC endpoint configured');
  if (directFallback && urls.includes(directFallback.url) &&
      Object.prototype.hasOwnProperty.call(directFallback, 'result')) {
    if (answeredBy) answeredBy.url = directFallback.url;
    return directResponse(
      chainId,
      directFallback.url,
      directFallback.result,
      includeTrust,
      directFallback
    );
  }
  const attempted = new Set(attemptedUrls);
  // Endpoints quorum never asked go first, in registry order. With a widened
  // budget, the ones quorum cut off at the configured timeout then get their
  // longer attempt. They go last: they already failed to answer once, and a
  // caller's overall deadline (the Ant bridge's) may only fit one or two long
  // attempts, which must not all be spent on endpoints that are likely down.
  // Any failure short of a request-dependent one (see createErrorKeeper)
  // falls through to the next endpoint, so a healthy later endpoint stays
  // reachable whatever the earlier ones answered.
  const retried = timeoutMs > configuredTimeoutMs ? new Set(unansweredUrls) : new Set();
  const untried = urls.filter((url) => !attempted.has(url));
  const retries = urls.filter((url) => attempted.has(url) && retried.has(url));
  const serves = (url) => !logRange || servableLogSpan(chainId, url, Date.now()) >= logRange.span;
  let lastError;
  for (const url of [...untried, ...retries].filter(serves)) {
    signal?.throwIfAborted();
    try {
      const result = await requestRpcUrl(url, method, params, timeoutMs, {
        signal,
        maxResponseBytes,
      });
      if (logRange) noteLogRangeAnswer(chainId, url, logRange.span);
      if (answeredBy) answeredBy.url = url;
      return directResponse(chainId, url, result, includeTrust);
    } catch (err) {
      signal?.throwIfAborted();
      lastError = err;
      const endpointCap = logRange
        ? noteLogRangeFailure(chainId, url, logRange.span, err, logRange, Date.now())
        : false;
      keeper.note(err, { endpointCap });
      if (keeper.final) throw keeper.error;
    }
  }
  if (logRange) {
    // No endpoint serves the span: tell the caller the widest one does, as
    // the quorum does for its own spans, so it narrows instead of giving up.
    const widest = widestLogSpan(chainId, urls, Date.now());
    if (widest > 0 && widest < logRange.span) {
      const refusal = logRangeRefusal(widest);
      keeper.note(refusal);
      throw refusal;
    }
  }
  throw lastError || new SourceUnavailableError('All RPC endpoints failed');
}

async function requestDirectFeeQuote(chainId) {
  const network = registry.getNetwork(chainId) || {};
  const timeoutMs = Math.max(500, Number(network.quorum?.timeoutMs) || 5000);
  const urls = rpcEndpoints(chainId);
  if (!urls.length) throw new SourceUnavailableError('No RPC endpoint configured');
  let lastError;
  let legacyFallback = null;
  for (const url of urls) {
    try {
      const gasPrice = await requestRpcUrl(url, 'eth_gasPrice', [], timeoutMs);
      let priority = null;
      try {
        // Deliberately use the same URL as eth_gasPrice. Falling through the
        // endpoint list independently is what produced mixed, invalid quotes.
        priority = await requestRpcUrl(url, 'eth_maxPriorityFeePerGas', [], timeoutMs);
      } catch {
        // Legacy transactions remain valid when this endpoint does not expose
        // an EIP-1559 priority-fee hint.
      }
      return await feeQuote(chainId, 'direct', gasPrice, priority, () =>
        requestRpcUrl(url, 'eth_getBlockByNumber', ['latest', false], timeoutMs)
      );
    } catch (err) {
      lastError = err;
      legacyFallback ||= err.legacyFallback || null;
    }
  }
  if (legacyFallback && lastError) lastError.legacyFallback ||= legacyFallback;
  throw lastError || new SourceUnavailableError('All RPC endpoints failed');
}

async function requestSource(
  source,
  chainId,
  method,
  params,
  {
    includeTrust = false,
    routeKey = null,
    directFallback = null,
    directAttemptedUrls = [],
    directUnansweredUrls = [],
    keeper,
    allowDirectFallback = false,
    deadlineMs = null,
    signal,
    background = false,
    directTimeoutMs = null,
    quorumTimeoutMs = null,
    maxResponseBytes = null,
    oversizedVotes = false,
    logRange = null,
    directAnsweredBy = null,
  } = {}
) {
  if (source === 'myotis') {
    return requestViaMyotis(chainId, method, params, {
      includeTrust,
      deadlineMs,
      background,
    });
  }
  if (source === 'colibri') {
    const result = await requestColibri(chainId, method, params, routeKey, deadlineMs);
    return includeTrust ? { result, trust: colibriTrust(chainId) } : result;
  }
  if (source === 'quorum') {
    return requestQuorum(chainId, method, params, {
      includeTrust,
      allowDirectFallback,
      deadlineMs,
      keeper,
      quorumTimeoutMs,
      maxResponseBytes,
      oversizedVotes,
      logRange,
    });
  }
  if (source === 'direct') {
    return requestDirect(chainId, method, params, {
      includeTrust,
      directFallback,
      attemptedUrls: directAttemptedUrls,
      unansweredUrls: directUnansweredUrls,
      keeper,
      signal,
      timeoutMs: directTimeoutMs,
      maxResponseBytes,
      answeredBy: directAnsweredBy,
      logRange,
    });
  }
  throw new SourceUnavailableError(`Unknown chain source: ${source}`);
}

// Throws TruncatedLogsError when `source` answered `params` with a suspect
// eth_getLogs result (logTruncationProbe) and the same source finds logs in
// the blocks before the answer's oldest one. The check is best effort: when it
// fails, the answer is accepted as before, and nothing is learned from the
// failure (a check that timed out must not cool the endpoints down for the
// caller's next window).
//
// Myotis, Colibri and the quorum bound themselves by `deadlineMs`; Direct only
// bounds each endpoint, and would try every configured URL in turn. So a
// Direct check asks only the endpoint that gave the answer (`directUrl`) — the
// one whose cut is in question, and the only one known to be answering — and
// gets one attempt's worth of wall clock (the source deadline, or the caller's
// wider per-URL budget): an answer already in hand must not wait on N slow
// endpoints just to be double-checked, and a hung endpoint ahead of the
// answering one in the registry must not use up the check's one attempt.
async function checkLogTruncation(source, chainId, method, params, result, options) {
  const probe = logTruncationProbe(method, params, result);
  if (!probe) return;
  const { logRange, directUrl, ...rest } = options;
  let checkSignal = options.signal;
  let releaseBound = () => {};
  if (source === 'direct') {
    const boundMs = Math.max(
      Number(options.deadlineMs) || configuredSourceTimeoutMs(chainId),
      Number(options.directTimeoutMs) || 0
    );
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, boundMs);
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener?.('abort', abort, { once: true });
    checkSignal = controller.signal;
    releaseBound = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener?.('abort', abort);
    };
  }
  let earlier;
  try {
    earlier = source === 'direct' && directUrl
      ? await requestRpcUrl(
        directUrl,
        method,
        probe.params,
        directUrlTimeoutMs(chainId, options.directTimeoutMs),
        { signal: checkSignal, maxResponseBytes: options.maxResponseBytes }
      )
      : await requestSource(source, chainId, method, probe.params, {
        ...rest,
        // A member's oversized answer counts as a vote (OVERSIZED_VOTE), the same
        // vote as a non-empty log list (earlierLogsVoteKey).
        oversizedVotes: true,
        signal: checkSignal,
        logRange: logRange && SOURCE_CAPABILITIES[source]?.logSpan === 'learned-per-endpoint'
          ? { ...logRange, span: probe.span, learn: false }
          : null,
      });
  } catch (err) {
    options.signal?.throwIfAborted();
    // Too many earlier logs to read is still earlier logs.
    if (err instanceof OversizedResponseError) {
      throw new TruncatedLogsError(probe.evidence);
    }
    log.verbose(
      `[chain-data] ${chainId} ${method} via ${source}: truncation check failed, ` +
        `answer accepted: ${safeErrorMessage(err)}`
    );
    return;
  } finally {
    releaseBound();
  }
  if (earlier === OVERSIZED_VOTE || (Array.isArray(earlier) && earlier.length > 0)) {
    throw new TruncatedLogsError(probe.evidence);
  }
}

// A transaction lookup Colibri is in the read order for (TX_LOOKUP_METHODS)
// moves Colibri to the end of the order (see request()), so the sources after
// it answer first. Nothing proves an absence or a pending transaction, so
// their null (not found) or pending (no block yet) answer is final, labelled
// with the source that gave it. A mined transaction is then asked of Colibri,
// whose proof replaces that answer; if Colibri fails, the answer already in
// hand is returned instead of asking the later sources a second time. When
// every later source failed, Colibri is simply the last source left; its null
// or pending answer then is served `verified: false`, as is one in a
// Colibri-only order: it proves nothing either.
//
// Trust model (#750): before, Colibri answered first and a null it could not
// prove fell through to the RPCs anyway (after a 4-10 s trap). A null or
// pending answer is now whatever the first later source to answer says. From
// the quorum that is m-of-k agreement; from Direct it is one endpoint's word,
// labelled `verified: false`, so with the quorum unavailable a lagging Direct
// endpoint can report a mined transaction as unknown until it catches up,
// where Colibri used to prove the receipt. A caller polling for a receipt
// (the usual reason to ask) gets it on a later poll; one that must not act on
// an unverified absence checks `verified`.
function txLookupNeedsProof(method, result) {
  if (result === null || result === undefined) return false;
  if (method === 'eth_getTransactionByHash') {
    return result.blockNumber != null && result.blockHash != null;
  }
  return true;
}

async function request(
  chainId,
  method,
  rawParams = [],
  {
    includeTrust = false,
    routingContext = null,
    signal,
    background = false,
    directTimeoutMs = null,
    // Widens the quorum tier's budget for background work (never narrows it).
    quorumTimeoutMs = null,
    // Refuses an RPC answer larger than this (OversizedResponseError) without
    // reading the rest of it or parsing it. Only for a caller that can ask for
    // less. Null: no limit.
    maxResponseBytes = null,
    // Optional error -> ERROR_RANK classifier. When set, the most useful
    // failure across every tier and retry is kept and reported, and a
    // REQUEST-ranked one ends the request (see createErrorKeeper).
    rankError = null,
    // Sources this caller must never be routed to, e.g. Myotis and Colibri
    // for Ant's log scans.
    excludeSources = [],
    // Optional (error, span) -> the widest block span the refusing endpoint
    // serves (a cap it named, or span - 1 for a range limit without one), or
    // null when the reply is no block-range limit (a result-count cap, a
    // throttle). With rankError, it makes an eth_getLogs over a numeric block
    // range a range-capped log scan: the quorum and Direct learn each
    // endpoint's cap and ask only endpoints that can serve the span (see
    // logRangeState), and a span no quorum can verify goes on to Direct when
    // it follows the quorum in the read order.
    rangeCapOf = null,
  } = {}
) {
  if (!isReadMethod(method)) throw new Error(`Unsupported read method: ${method}`);
  const network = registry.getNetwork(chainId);
  if (!network) throw new Error(`Unsupported chain ID: ${chainId}`);
  const params = normalizeParams(method, rawParams);
  const supportsMyotis = myotis.NETWORKS?.has(Number(chainId)) === true;
  const readOrder = network.access?.readOrder ||
    (supportsMyotis ? DEFAULT_READ_ORDER : DEFAULT_NON_MYOTIS_READ_ORDER);
  const span =
    typeof rangeCapOf === 'function' && typeof rankError === 'function'
      ? logQuerySpan(method, params)
      : null;
  const logRange = span === null ? null : { span, capOf: rangeCapOf, rank: rankError };
  const configuredOrder = readOrder;
  // The caller's policy and each source's capability (SOURCE_CAPABILITIES)
  // both take a source out before it is tried.
  const excluded = new Set(excludeSources);
  for (const source of configuredOrder) {
    if (!sourceServesMethod(source, method)) excluded.add(source);
  }
  const order = configuredOrder.filter((source) => !excluded.has(source));
  const dropped = configuredOrder.filter((source) => excluded.has(source));
  const excludedNote = dropped.length ? `excluded for this request: ${dropped.join(', ')}` : null;
  if (order.length === 0) {
    throw new Error(
      `No chain source left for ${method} on chain ${chainId}: read order ` +
        `[${configuredOrder.join(', ')}], ${excludedNote}`
    );
  }
  // Only a page-driven read (an app supplies its routing context) trades
  // verification for interactive latency. Wallet-internal reads have no user
  // watching a frame and keep the chain's configured timeout.
  const interactive = normalizeRoutingOrigin(routingContext) !== null;
  const failures = [];
  let lastRpcError = null;
  let directFallback = null;
  let directAttemptedUrls = [];
  let directUnansweredUrls = [];
  // Set when the quorum failed a log span it is known to serve
  // (requestQuorum's quorumServesSpan): Direct is not asked to settle it.
  let quorumKeepsSpan = false;
  const keeper = createErrorKeeper(rankError);
  // A transaction lookup's deferred Colibri, and the unproven answer of a
  // later source waiting for its proof (see txLookupNeedsProof).
  const txLookup = { colibriDeferred: false, unverified: null };
  for (let sourceIndex = 0; sourceIndex < order.length; sourceIndex += 1) {
    signal?.throwIfAborted();
    const source = order[sourceIndex];
    const routeKey = source === 'myotis' || source === 'colibri' || source === 'quorum'
      ? adaptiveRouteKey(source, chainId, method, params, routingContext)
      : null;
    if (source === 'direct' && quorumKeepsSpan) {
      failures.push('direct: not asked, a quorum verifies this log span');
      continue;
    }
    if (adaptiveSourceUnavailable(routeKey)) {
      failures.push(`${source}: temporarily bypassed for this app workload`);
      continue;
    }
    if (
      source === 'colibri' && TX_LOOKUP_METHODS.has(method) &&
      !txLookup.colibriDeferred && sourceIndex + 1 < order.length
    ) {
      // Ask the later sources first; Colibri is asked last (see
      // txLookupNeedsProof), and every failure lands in this one request's
      // report.
      txLookup.colibriDeferred = true;
      order.splice(sourceIndex, 1);
      order.push('colibri');
      sourceIndex -= 1;
      continue;
    }
    const directAnsweredBy = {};
    try {
      const sourceResult = await requestSource(source, Number(chainId), method, params, {
        directAnsweredBy: source === 'direct' ? directAnsweredBy : null,
        signal,
        background,
        directTimeoutMs,
        quorumTimeoutMs,
        maxResponseBytes,
        logRange: SOURCE_CAPABILITIES[source]?.logSpan === 'learned-per-endpoint' ? logRange : null,
        includeTrust,
        routeKey,
        directFallback: source === 'direct' ? directFallback : null,
        directAttemptedUrls: source === 'direct' ? directAttemptedUrls : [],
        directUnansweredUrls: source === 'direct' ? directUnansweredUrls : [],
        keeper,
        allowDirectFallback: source === 'quorum' && order[sourceIndex + 1] === 'direct',
        deadlineMs: sourceDeadlineMs(Number(chainId), {
          interactive,
          // A deferred Colibri at the end of the order is no fallback for the
          // sources before it: it is only asked to prove a mined transaction
          // they report, and asked for an unknown or pending one it traps.
          // Cutting their budget for it would trade an RPC answer for that.
          hasFallbackSource: (txLookup.colibriDeferred && source !== 'colibri'
            ? sourceIndex + 2 < order.length
            : sourceIndex + 1 < order.length) || txLookup.unverified !== null,
        }),
      });
      signal?.throwIfAborted();
      const result = includeTrust ? sourceResult.result : sourceResult;
      if (
        source === 'colibri' && TX_LOOKUP_METHODS.has(method) &&
        !txLookupNeedsProof(method, result)
      ) {
        // Colibri reports the transaction unknown or pending. Nothing proves
        // an absence (Colibri 3.2.5's verify_pap_tx.c answers success with
        // no data for a hash its prover holds as pending): asked to prove a
        // transaction a source reported as mined, the mined answer in hand
        // stands, labelled as its source's. With none in hand (every later
        // source failed, or a Colibri-only order), Colibri's answer is
        // served as the unproven word it is: `verified: false`, without its
        // proof's trust. Either way this is an answer, not a Colibri failure,
        // so no adaptive failure is recorded for it.
        if (txLookup.unverified) return txLookup.unverified;
        return { result, source, verified: false };
      }
      if (
        txLookup.colibriDeferred && source !== 'colibri' &&
        txLookupNeedsProof(method, result)
      ) {
        // Mined: hold this answer and go straight to Colibri for its proof.
        recordAdaptiveSuccess(routeKey);
        txLookup.unverified = {
          result,
          source,
          verified: sourceVerifies(source, Number(chainId)),
          ...(includeTrust && sourceResult.trust ? { trust: sourceResult.trust } : {}),
        };
        sourceIndex = order.length - 2;
        continue;
      }
      if (SOURCE_CAPABILITIES[source]?.logResults === 'may-truncate') {
        await checkLogTruncation(source, Number(chainId), method, params, result, {
          signal,
          background,
          directTimeoutMs,
          quorumTimeoutMs,
          maxResponseBytes,
          logRange,
          directUrl: directAnsweredBy.url || null,
          deadlineMs: sourceDeadlineMs(Number(chainId), {
            interactive,
            hasFallbackSource: sourceIndex + 1 < order.length,
          }),
        });
        signal?.throwIfAborted();
      }
      recordAdaptiveSuccess(routeKey);
      return {
        result,
        source,
        verified: sourceVerifies(source, Number(chainId)),
        ...(includeTrust && sourceResult.trust ? { trust: sourceResult.trust } : {}),
      };
    } catch (err) {
      signal?.throwIfAborted();
      // A revert, a permanent -32602 refusal or an infeasible call is
      // Myotis's answer from verified state: serve it, never retry it at a
      // source that would have to ignore part of the request to differ.
      if (source === 'myotis' && (err.code === 3 || err.myotisRefusal)) throw err;
      if (source === 'quorum' && err.quorumServesSpan) {
        quorumKeepsSpan = true;
      } else if (source === 'quorum') {
        if (err.directFallback) directFallback = err.directFallback;
        if (Array.isArray(err.directAttemptedUrls)) {
          directAttemptedUrls = err.directAttemptedUrls;
        }
        if (Array.isArray(err.directUnansweredUrls)) {
          directUnansweredUrls = err.directUnansweredUrls;
        }
      }
      recordAdaptiveFailure(routeKey, err);
      const message = safeErrorMessage(err);
      failures.push(`${source}: ${message}`);
      // A deferred Colibri keeps the precedence it had when it was asked
      // first: a later source's own error is what the caller sees.
      if (
        !(err instanceof SourceUnavailableError) &&
        !(source === 'colibri' && txLookup.colibriDeferred && lastRpcError)
      ) {
        lastRpcError = err;
      }
      // Quorum already reported each member's failure; its own aggregate is
      // not an upstream error. Direct reports its endpoints' failures itself
      // too, and its own range refusal is already noted.
      if (source !== 'quorum' && source !== 'direct') keeper.note(err);
      log.verbose(`[chain-data] ${chainId} ${method} via ${source} failed: ${message}`);
      // A truncated answer depends on how many logs the query matches, not on
      // the source: the RPCs behind every later source cut it the same way.
      if (err instanceof TruncatedLogsError) throw err;
      // A request-dependent failure (a range limit) is final: later sources
      // would only repeat it or delay it. The one exception is a quorum
      // member's result Direct reuses without a new request: an answer beats
      // any error.
      if (keeper.final && !(directFallback && order[sourceIndex + 1] === 'direct')) break;
    }
  }
  // Colibri could not prove the mined transaction a later source reported.
  if (txLookup.unverified) return txLookup.unverified;
  if (keeper.error) throw keeper.error;
  if (lastRpcError) throw lastRpcError;
  throw new Error(
    `All chain sources failed for ${method} ` +
      `(${[...failures, excludedNote].filter(Boolean).join('; ')})`
  );
}

async function getFeeQuote(chainId) {
  const network = registry.getNetwork(chainId);
  if (!network) throw new Error(`Unsupported chain ID: ${chainId}`);
  const order = network.access?.readOrder ||
    (myotis.NETWORKS?.has(Number(chainId)) === true
      ? DEFAULT_READ_ORDER
      : DEFAULT_NON_MYOTIS_READ_ORDER);
  const failures = [];
  let lastRpcError = null;
  let legacyFallback = null;

  for (const source of order) {
    try {
      if (source === 'myotis') {
        if (!myotis.isReady(chainId)) throw new SourceUnavailableError('Myotis is not ready');
        const result = await myotis.feeEstimate(chainId);
        const gasPrice = nativeResult(result, 'gasPriceWei', 'gasPrice');
        const priority = optionalNativeResult(
          result,
          'maxPriorityFeePerGasWei',
          'maxPriorityFeePerGas'
        );
        // Myotis serves no blocks, so this is the one source whose quote can
        // mix providers: Myotis's gas price with a base fee read through the
        // router's other sources (Colibri, quorum, Direct). That is safe to
        // sign: maxFeePerGas = 2 * baseFee + tip covers the base fee doubling,
        // so a block a little behind or ahead of Myotis's head still prices a
        // transaction that can be included; only the tip derives from Myotis.
        // A complete Myotis quote (priority within gas price) uses no block.
        // When one is used, the quote names the source that read it and is
        // only as verified as that read.
        let blockRead = null;
        const quote = await feeQuote(chainId, source, gasPrice, priority, async () => {
          blockRead = await request(chainId, 'eth_getBlockByNumber', ['latest', false]);
          return blockRead.result;
        });
        if (!blockRead) return quote;
        return {
          ...quote,
          baseFeeSource: blockRead.source,
          verified: quote.verified && blockRead.verified === true,
        };
      }

      if (source === 'direct') return await requestDirectFeeQuote(chainId);

      const gasPrice = await requestSource(source, chainId, 'eth_gasPrice', []);
      let priority = null;
      try {
        priority = await requestSource(source, chainId, 'eth_maxPriorityFeePerGas', []);
      } catch {
        // Preserve source coherence: this source's own latest block prices
        // the quote rather than the next source's half of one.
      }
      return await feeQuote(chainId, source, gasPrice, priority, () =>
        requestSource(source, chainId, 'eth_getBlockByNumber', ['latest', false])
      );
    } catch (err) {
      // A source whose block could not be read leaves a headroomed legacy
      // quote; it is used only if no source can price a type-2 one.
      legacyFallback ||= err.legacyFallback || null;
      failures.push(`${source}: ${err.message}`);
      // Keep a real node error (with its JSON-RPC code/data) so the caller
      // sees it rather than a stringified aggregate — same as request().
      if (!(err instanceof SourceUnavailableError)) lastRpcError = err;
      log.verbose(`[chain-data] ${chainId} fee quote via ${source} failed: ${err.message}`);
    }
  }

  if (legacyFallback) {
    log.verbose(`[chain-data] ${chainId} fee quote fell back to legacy fees (${failures.join('; ')})`);
    return legacyFallback;
  }
  if (lastRpcError) throw lastRpcError;
  throw new Error(`All chain sources failed for fee quote (${failures.join('; ')})`);
}

async function broadcastRawTransaction(chainId, rawTransaction, { signal } = {}) {
  const network = registry.getNetwork(chainId);
  if (!network) throw new Error(`Unsupported chain ID: ${chainId}`);
  const order = network.access?.broadcastOrder ||
    (myotis.NETWORKS?.has(Number(chainId)) === true ? DEFAULT_BROADCAST_ORDER : ['direct']);
  const failures = [];
  let lastRpcError = null;
  for (const source of order) {
    signal?.throwIfAborted();
    try {
      let result;
      if (source === 'myotis') {
        if (!myotis.isReady(chainId)) throw new SourceUnavailableError('Myotis is not ready');
        const payload = await myotis.sendRawTransaction(rawTransaction, chainId);
        try { result = nativeResult(payload, 'txHash', 'result'); }
        catch {
          const error = new Error('Myotis broadcast outcome uncertain; reconcile the original signed transaction');
          error.code = 'MYOTIS_BROADCAST_UNCERTAIN';
          throw error;
        }
      } else if (source === 'direct') {
        result = await requestDirect(chainId, 'eth_sendRawTransaction', [rawTransaction], { signal });
      } else {
        throw new SourceUnavailableError(`${source} cannot broadcast transactions`);
      }
      return { result, source };
    } catch (err) {
      signal?.throwIfAborted();
      // Uncertain: the transaction may be out there. Rejected (ABI 36): Myotis
      // judged it unpayable or its nonce used on verified state and sent
      // nothing; another broadcaster would only add an unverified second opinion.
      if (err.code === 'MYOTIS_BROADCAST_UNCERTAIN' || err.myotisRefusal) throw err;
      failures.push(`${source}: ${err.message}`);
      // A node rejection (`nonce too low`, `already known`, …) carries a
      // JSON-RPC code/data the wallet needs — surface the real error rather
      // than the stringified aggregate, matching request().
      if (!(err instanceof SourceUnavailableError)) lastRpcError = err;
      log.verbose(`[chain-data] ${chainId} transaction broadcast via ${source} failed: ${err.message}`);
    }
  }
  if (lastRpcError) throw lastRpcError;
  throw new Error(`All transaction broadcasters failed (${failures.join('; ')})`);
}

module.exports = {
  isReadMethod,
  request,
  getFeeQuote,
  broadcastRawTransaction,
  requestRpcUrl,
  SourceUnavailableError,
  ERROR_RANK,
  SOURCE_CAPABILITIES,
  LOG_TRUNCATION_TAIL_BLOCKS,
  LOG_TRUNCATION_MIN_SPAN,
  LOG_RANGE_CAP_TTL_MS,
  LOG_SCAN_COOLDOWN_MS,
  clearAdaptiveRoutingForTest,
};

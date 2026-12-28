/**
 * x402 navigation interception — main-process plumbing.
 *
 * Dispatcher handlers + state stores. No UI; the interstitial + signing
 * wiring lives in WP4.
 *
 *   `x402-capture` (onBeforeSendHeaders): records `{method, range,
 *     custodyVersion}` per `details.id` for every resource type (any
 *     resource can be paywalled), so the detector (which only sees
 *     response headers) can derive a retry key for shape-keyed bucketing
 *     and check that the request started under unbroken user custody.
 *     `custodyVersion` is stamped once, on the request's first hop; a
 *     redirect hop (same `details.id`) refreshes method/range but keeps
 *     the start stamp. Bounded at `MAX_REQUEST_CONTEXT` entries (oldest
 *     evicted) plus a `REQUEST_CONTEXT_TTL_MS` sweep; a request whose
 *     capture is gone fails closed to the approval card.
 *
 *   `x402-cleanup` (onCompleted, onErrorOccurred): drops the captured
 *     entry; a TTL backstop on `requestContext.set` covers lifecycle
 *     events Electron silently drops.
 *
 *   `x402-detect` (onHeadersReceived): parses `PAYMENT-REQUIRED` /
 *     `X-PAYMENT-REQUIRED` on 402 responses. V1 servers that ship the
 *     payment requirements in the response *body* are not supported by
 *     this path — webRequest cannot read response bodies.
 *
 *   `x402-inject` (onBeforeSendHeaders): attaches the signed PAYMENT-
 *     SIGNATURE / X-PAYMENT header to the followed retry. Re-derives
 *     the retry key from the request's own headers (Chromium preserves
 *     them across the 307); FIFO-shifts the matching bucket so
 *     concurrent same-URL Range retries can't cross-feed.
 *
 *   `x402-receipt` (onHeadersReceived): logs settlement responses.
 *     Keyed by `details.id` (stable inject → response), so receipt
 *     attribution stays exact across concurrent retries; same id
 *     serves the detector's loop guard (server-rejected retry).
 *
 * All stores expose `clear*` helpers for test isolation.
 */

const { webContents } = require('electron');
const crypto = require('crypto');

const log = require('../logger');
const { parsePaymentRequired } = require('@x402/core/schemas');
const { registerWebRequestHandler } = require('../webrequest-dispatcher');
const { isGatewayTransportRequest } = require('../ipfs/gateway-transport');
const paymentHistory = require('../payment-history');
const { KINDS: PAYMENT_KINDS, STATUSES: PAYMENT_STATUSES } = paymentHistory;
const { findCoveringPermission } = require('./payment-utils');
// The caps are the identity core's (X402-2): it charges one as it signs, and
// gives a charge back for a payment main withheld (`x402.settle`).
const { settle: settlePayment, settleSent, getPermission } = require('./caps');
const { isVaultLockedError } = require('../wallet/vault-errors');
const {
  userPageCustodyVersion,
  hasUserPageCustodyVersion,
} = require('../wallet/agent-tab-custody');
const { normalizeOrigin } = require('../../shared/origin-utils');
const { chromeWindowIdOf } = require('../windows/request-window');

// Header names used on the wire. V2 uses the un-prefixed names; V1 (Coinbase
// original) ships with the `X-` prefix. Centralised so WP4 callers reference
// the same constants the dispatch path checks.
const X402_HEADERS = Object.freeze({
  REQUIRED_V2: 'PAYMENT-REQUIRED',
  REQUIRED_V1: 'X-PAYMENT-REQUIRED',
  SIGNATURE_V2: 'PAYMENT-SIGNATURE',
  SIGNATURE_V1: 'X-PAYMENT',
  RESPONSE_V2: 'PAYMENT-RESPONSE',
  RESPONSE_V1: 'X-PAYMENT-RESPONSE',
});

// Source of consent for a pending payment. `CAP` = auto-pay against an
// active per-origin allowance (the cap IS the consent: it is charged
// before the payment is signed, and if that cap has gone by inject time
// the signature is withheld). `MANUAL` = user explicitly clicked Pay in
// the sidebar (the click is the consent, independent of cap state). Used
// by `injectPaymentSignatureHandler`'s withhold gate.
const AUTHORIZED_BY = Object.freeze({
  CAP: 'cap',
  MANUAL: 'manual',
});

const VALID_SIGNATURE_HEADERS = new Set([
  X402_HEADERS.SIGNATURE_V2,
  X402_HEADERS.SIGNATURE_V1,
]);

/**
 * Outgoing signature header name for a given protocol version. Lives next
 * to the constants so callers don't accidentally pair the wrong header
 * with the wrong version. Unknown versions default to V2 — zod-validated
 * input can only be 1 or 2, so the default just keeps a malformed payload
 * from crashing the renderer mid-flow.
 */
function outgoingHeaderForVersion(version) {
  return version === 1 ? X402_HEADERS.SIGNATURE_V1 : X402_HEADERS.SIGNATURE_V2;
}

// === State stores ========================================================

// "Server said this URL needs a payment." Keyed by webContentsId because
// the interstitial UI looks up "the latest detection for the tab the user
// is on." Replacing on each detection (rather than appending) matches a
// typical Chromium navigation: one 402 → one interstitial → one approval.
const detectedPayments = new Map();

// Signed headers waiting to attach to a followed retry. Keyed by request
// shape: `${webContentsId}|${method}|${url}|${range ?? ''}`. FIFO buckets
// so two concurrent same-URL requests with different Range headers each
// pick up their own signature. Value: signed[].
const pendingPayments = new Map();

// Receipt context for a specific in-flight signed request. Keyed by the
// followed request's `details.id` — stable through to the response, so
// receipt attribution is exact even when multiple same-URL retries are
// in flight. The `awaitingResponse.has(details.id)` check on every
// response is the fast-path miss for the 99.99% of responses that aren't
// settlement responses (no header iteration needed). It also tightens
// security: PAYMENT-RESPONSE headers are only honoured for requests we
// armed ourselves, never arbitrary server-side headers.
const awaitingResponse = new Map();
// A cap's payment taken out of `pendingPayments` for a request and waiting
// for the core's answer to `sent` (sendIfCapStands), by request id: `{
// webContentsId, ended }`. Its request's end, or its tab's, marks it
// `ended` meanwhile, so the answer attaches nothing to a request already
// over.
const settlingPayments = new Map();

// Captured outgoing request shape, keyed by `details.id`. The detector
// on `onHeadersReceived` reads this to derive a retry key — the response
// event doesn't carry request headers. Cleared on lifecycle end; TTL on
// `set()` backstops lifecycle events Electron drops (SW shims, proxy
// chains). Every resource type is captured; MAX_REQUEST_CONTEXT bounds
// the working set. Value: { webContentsId, method, range, capturedAt,
// custodyVersion }.
//
// The capture is also the cap's consent record: `custodyVersion` is the
// user-custody version at request start, and the detector only pays from
// a cap when that still matches. So the TTL is a consent bound too. A 402
// arriving more than REQUEST_CONTEXT_TTL_MS after the request started (a
// slow seller, or a redirect chain that long), or a capture evicted by
// the size bound, finds no capture: the charge goes to the approval card
// (with a synthetic `range: null` shape) instead of auto-paying. That is
// deliberate fail-closed behaviour, not a bug to paper over by raising
// the TTL. The capture-time sweep is lazy, so the detector also checks
// `capturedAt` itself rather than trusting that a stale entry is gone.
const requestContext = new Map();
const REQUEST_CONTEXT_TTL_MS = 60_000;
const MAX_REQUEST_CONTEXT = 10000;
// Ids whose capture the TTL sweep or size bound dropped while the request may still be
// alive. A later redirect hop of such a request must not mint a fresh
// (post-hop) custody stamp, so it is re-captured with custodyVersion
// null. Same bound as requestContext; cleared on lifecycle end.
const sweptRequestIds = new Set();
// Amortize the lazy TTL sweep so a busy session doesn't pay an O(n)
// scan on every captured request. One sweep per second is plenty given
// the TTL is 60s.
const REQUEST_CONTEXT_SWEEP_INTERVAL_MS = 1000;
let requestContextLastSweepAt = 0;

// "Auto-pay tried to sign but the vault was locked; the user will unlock
// via the sidebar and the dedicated x402:resume-unlock IPC will fire to
// resume." Keyed by webContentsId. The value carries a snapshot of the
// original detection PLUS its authorizedBy marker, so the resume signs
// the right charge with the right consent — even if a newer 402 has
// since replaced `detectedPayments[id]` while the unlock dialog was open.
// Source-separated from x402:approve so a manual approval click on a
// different charge cannot consume this token.
const pendingUnlockResume = new Map();

// Vault unlocks should be quick (Touch ID is instant; password is
// seconds). 5 minutes is generous and matches "user walked away then
// came back" — beyond that the page would normally have lost state too.
const UNLOCK_RESUME_TTL_MS = 5 * 60 * 1000;

// "A non-cap-covered subresource 402 is parked here, holding the
// dispatcher's onHeadersReceived callback open until the sidebar tells
// us the user approved or rejected." Keyed by detectionId (per-detection
// identity, distinct from webContentsId so a newer 402 on the same tab
// can't redirect the user's eventual click to a different charge — the
// P2b "approved A, paid B" race fix). Single-card UI: a newer detection
// supersedes any older entries for the same webContents.
//
// Each value: { resolve, reject, webContentsId, url, requirements,
// resourceType, createdAt, timer }. resolve/reject are the Promise
// handles the detector awaits.
const pendingApprovals = new Map();
const PENDING_APPROVAL_TTL_MS = 5 * 60 * 1000;

// "The user's approval of this detection is being, or has been, signed."
// Keyed by detectionId; value: `{ webContentsId }`. `x402:approve`
// claims a detection in the same turn as its confirmation token checks out,
// before it settles the detector or starts a sign, and refuses (burning the
// token) any approval of a claimed detection: a second token minted for the
// same card cannot sign it again, whether it arrives while the first sign is
// on the device or after it. A claim is released only to re-arm a retry
// after a failed sign (the detector's loop below; a paywall whose detection
// is still unsigned in ipc.js), and dropped with the tab, or when a newer
// card detection supersedes the tab's older ones.
const approvalClaims = new Map();

// "Cap-covered subresource detector hit `Vault is locked`; the original
// page fetch is being held open while the sidebar prompts the user to
// unlock." Keyed by webContentsId. Value: { resolve, reject, timer }.
// The detector awaits this Promise; x402:resume-unlock settles it after
// the user unlocks, and the detector then retries sign + returns 307
// inline. No resume token is needed on this path — the detection
// snapshot lives in the detector's closure. Distinct from
// `pendingUnlockResume`, which serves the mainFrame setImmediate path
// where the original detector closure is already gone by the time the
// user unlocks.
const pendingUnlockWaits = new Map();

// Retry key bridges the original 402-bearing request and the followed
// retry: same (tab, method, URL, range) → same FIFO bucket. Empty-string
// fallbacks keep the key shape stable so identical requests collapse
// rather than spraying across `undefined`-laden keys. Assumes `url` does
// not contain a literal `|`; Chromium percent-encodes pipes in URLs.
function computeRetryKey({ webContentsId, method, url, range }) {
  return `${webContentsId ?? ''}|${method ?? 'GET'}|${url}|${range ?? ''}`;
}

// Pending signatures expire after `PENDING_TTL_MS`. EIP-3009 carries its
// own `validAfter`/`validBefore` window (typically the requirements'
// `maxTimeoutSeconds`, default 60s), so even if a stale signature were
// somehow attached the facilitator would reject it; this is hygiene to
// keep the Map from accumulating stranded signatures across long-lived
// sessions and to avoid attaching a long-stale signature to a same-URL
// request that happens to fire much later. Each entry has its own timer:
// at its TTL it is settled `withheld` whether or not the tab makes another
// request, so an idle tab never keeps a cap charged for a payment that
// never went out.
const PENDING_TTL_MS = 60_000;

/**
 * Stash a signed header for the dispatcher to attach on the matching
 * retry. Pushed to a FIFO bucket keyed by request shape; the injector
 * shifts the bucket on the first matching request.
 *
 * Validates `header` + `value` strictly — typos would silently fail the
 * payment. Receipt-context fields (`origin`, `chainId`, `asset`,
 * `amount`, `payTo`, `fromAddress`) ride along to the injector and from
 * there into the receipt; the receipts module validates its own input.
 *
 * `authorizedBy` distinguishes the consent source for the inject-time
 * gate; see `AUTHORIZED_BY`. A cap signature carries the reservation of
 * the charge the identity core took as it signed (`x402.authorize`) and
 * MUST NOT attach without one, or once that cap has gone; manual ones
 * proceed regardless. Undefined → MANUAL for backward-compat. An entry
 * dropped without being attached is settled `withheld`, which gives its
 * charge back (#1024); one attached is settled `sent`. An entry is
 * dropped at its TTL (its own timer), when the tab navigates elsewhere
 * (`settlePendingPaymentsOnNavigation`), or when the tab is destroyed.
 *
 * `requestShape` defaults to `{ method: 'GET', range: null }` —
 * preserves no-Range behaviour for callers that predate request-shape
 * keying. Sign-flow passes the captured shape so concurrent Range
 * requests bucket correctly.
 *
 * @param {number} webContentsId
 * @param {string} url
 * @param {{
 *   header: 'PAYMENT-SIGNATURE' | 'X-PAYMENT',
 *   value: string,
 *   authorizedBy?: 'cap' | 'manual',
 *   reservation?: string, charged?: boolean,
 *   origin?: string, chainId?: number, asset?: string, amount?: string,
 *   payTo?: string, fromAddress?: string,
 * }} signed
 * @param {{ method?: string, range?: string | null }} [requestShape]
 */
function setPendingPayment(webContentsId, url, signed, requestShape) {
  if (!signed || !VALID_SIGNATURE_HEADERS.has(signed.header)) {
    throw new Error(`x402: invalid pending-payment header: ${signed?.header}`);
  }
  if (typeof signed.value !== 'string' || signed.value.length === 0) {
    throw new Error('x402: pending-payment value must be a non-empty string');
  }
  const now = Date.now();
  sweepExpiredPendingPayments(now);
  const key = computeRetryKey({
    webContentsId,
    method: requestShape?.method,
    url,
    range: requestShape?.range,
  });
  const bucket = pendingPayments.get(key) ?? [];
  const entry = {
    ...signed,
    webContentsId,
    retryKey: key,
    retryUrl: withoutFragment(url),
    expiresAt: now + PENDING_TTL_MS,
  };
  // Settled `withheld` at its TTL even if the tab never makes another
  // request. `unref` so a waiting signature never holds the process open.
  entry.timer = setTimeout(() => expirePendingPayment(entry), PENDING_TTL_MS);
  entry.timer.unref?.();
  bucket.push(entry);
  pendingPayments.set(key, bucket);
}

// A URL as the network sees it: webRequest's URLs carry no fragment, a
// navigation's can.
function withoutFragment(url) {
  const at = typeof url === 'string' ? url.indexOf('#') : -1;
  return at === -1 ? url : url.slice(0, at);
}

/**
 * Take one entry out of `pendingPayments` and stop its timer. Returns
 * false if it had already gone (attached, or settled `withheld`): an entry
 * is settled once.
 */
function takePendingPayment(entry) {
  clearTimeout(entry.timer);
  const bucket = pendingPayments.get(entry.retryKey);
  const at = bucket ? bucket.indexOf(entry) : -1;
  if (at === -1) return false;
  bucket.splice(at, 1);
  if (bucket.length === 0) pendingPayments.delete(entry.retryKey);
  return true;
}

// The entry's timer: past its TTL and never attached, it is settled
// `withheld`, and its charge goes back.
function expirePendingPayment(entry) {
  if (!takePendingPayment(entry)) return;
  log.info(
    `[x402:pending] signature for ${sanitizeUrlForLog(entry.retryUrl)} expired unsent; settling it withheld`
  );
  giveBackCharge(entry);
}

/**
 * A main-frame navigation of a tab committed (`did-navigate`, wired in
 * webcontents-setup.js): the document whose retry a pending signature was
 * waiting for is gone, so that retry will never come. Each of the tab's
 * pending signatures is settled `withheld`, and its charge goes back,
 * except one waiting for the URL navigated to: that navigation is the paid
 * retry itself (sign-flow's `loadURL` of a paywalled page, or the 402 page
 * committing after its auto-pay has already signed), whose request
 * attaches it. A navigation that fails, or stays within the page, commits
 * no new document and settles nothing.
 */
// Each tab's main-frame commits: how many so far, and the last one's URL
// and HTTP status. A payment carries the count from when its 402 came
// (`navigationMark`), so one that waited (a device's auto-pay behind a
// Ledger send, sign-flow.js) can tell whether its page is still the one
// that asked (`navigatedAwaySince`).
const commitCounts = new Map(); // webContentsId -> count
const lastCommits = new Map(); // webContentsId -> { url, status }
// And each tab's main-frame navigation starts (cross-document only): a
// commit count alone can't tell a page still idle from one whose next
// navigation has started and not committed yet. A payment carries the
// count from when its 402 came too (`startMark`), its own navigation's
// start already in it (#1599).
const startCounts = new Map(); // webContentsId -> count
// webContentsId -> the main-frame detection whose card waits for its 402's
// own commit (`requestManualApprovalForAutoPay`): an auto-pay that failed
// before the 402 it was for had committed.
const cardsAwaitingCommit = new Map();

/** Tab `webContentsId`'s main-frame commits so far: a payment's mark. */
function navigationMark(webContentsId) {
  return commitCounts.get(webContentsId) ?? 0;
}

/** Tab `webContentsId`'s main-frame navigation starts so far: a payment's `startMark`. */
function navigationStarts(webContentsId) {
  return startCounts.get(webContentsId) ?? 0;
}

/**
 * A main-frame cross-document navigation of a tab started
 * (`did-start-navigation`, wired in webcontents-setup.js): whatever
 * payment the tab's page asked for before it is no longer that page's to
 * pay, or to step back from, even before the new page commits.
 */
function noteNavigationStart(webContentsId) {
  startCounts.set(webContentsId, navigationStarts(webContentsId) + 1);
  // A newer navigation: a card waiting for the old one's commit is dropped.
  dropCardAwaitingCommit(webContentsId);
}

/** Where tab `webContentsId`'s navigations stand: the marks a payment carries from its 402. */
function pageMarks(webContentsId) {
  return { navigationMark: navigationMark(webContentsId), startMark: navigationStarts(webContentsId) };
}

/**
 * Whether tab `webContentsId` is no longer on the navigation that brought
 * `detection`'s 402, `mark` its count of commits then (`navigationMark`).
 * A main-frame 402 commits its own document once: that one commit, to the
 * paywalled URL with status 402, is the page that asked. Any other commit
 * since (elsewhere, a second 402 of the same URL from a reload, or the same
 * URL without a 402) is a newer navigation, and the payment is no longer
 * the page's. A subresource's page is left by any commit.
 */
function navigatedAwaySince(webContentsId, detection, mark) {
  // A navigation started since its 402, committed or not: the page is being
  // left (a reload under way, a link followed).
  if (Number.isInteger(detection?.startMark) && navigationStarts(webContentsId) > detection.startMark) return true;
  if (!Number.isInteger(mark)) return false;
  const since = navigationMark(webContentsId) - mark;
  if (since <= 0) return false;
  if (since > 1 || detection?.resourceType !== 'mainFrame' || typeof detection.url !== 'string') return true;
  const last = lastCommits.get(webContentsId);
  return !(last && last.url === withoutFragment(detection.url) && last.status === 402);
}

/**
 * Whether tab `webContentsId` is no longer on the page snapshot `detection`
 * (a page's own 402) was for: a navigation since (`navigatedAwaySince`), or
 * another page's 402 having taken the tab's record (at its headers, before
 * any start or commit counts). A subresource's on the same page leaves it
 * the page's. The catches that would reload or ask after a failed auto-pay
 * use the same test as sign-flow does before it signs (#1599).
 */
function pageSnapshotLeft(webContentsId, detection) {
  if (navigatedAwaySince(webContentsId, detection, detection?.navigationMark)) return true;
  if (detection?.resourceType !== 'mainFrame') return false;
  const current = detectedPayments.get(webContentsId);
  const chargeOf = (record) => record?.chargeId ?? record?.detectionId ?? null;
  return Boolean(current) && current.resourceType === 'mainFrame' && chargeOf(current) !== chargeOf(detection);
}

function settlePendingPaymentsOnNavigation(webContentsId, url, httpResponseCode = null) {
  const target = withoutFragment(url);
  commitCounts.set(webContentsId, navigationMark(webContentsId) + 1);
  lastCommits.set(webContentsId, { url: target, status: Number.isInteger(httpResponseCode) ? httpResponseCode : null });
  // A card waiting for its 402's commit: this one is it, or a newer page.
  const waiting = cardsAwaitingCommit.get(webContentsId);
  if (waiting) {
    cardsAwaitingCommit.delete(webContentsId);
    if (pageSnapshotLeft(webContentsId, waiting)) dropCardAwaitingCommit(webContentsId, waiting);
    else deliverManualApproval(webContentsId, waiting);
  }
  if (pendingPayments.size === 0) return;
  const prefix = `${webContentsId}|`;
  for (const [key, bucket] of [...pendingPayments]) {
    if (!key.startsWith(prefix)) continue;
    for (const entry of [...bucket]) {
      if (entry.retryUrl === target) continue;
      takePendingPayment(entry);
      log.info(
        `[x402:pending] tab ${webContentsId} navigated away; settling the unsent signature for ` +
        `${sanitizeUrlForLog(entry.retryUrl)} withheld`
      );
      giveBackCharge(entry);
    }
  }
}

/**
 * A pending signature dropped without being attached: its payment never
 * went out, so it is settled `withheld` and the core gives its cap charge
 * back (#1024), and the sidebar's spend counter is told.
 */
function giveBackCharge(entry) {
  // No record will be written for it: its history slot goes back too.
  releaseSlotOf(entry);
  if (!entry?.reservation) return;
  const { webContentsId, origin } = entry;
  settlePayment(entry.reservation, 'withheld', origin).then((refunded) => {
    if (refunded) sendToHost(webContentsId, 'x402:cap-consumed', { origin });
  });
}

// The history slot sign-flow reserved for a payment's record
// (payment-history's reserveHistorySlot), given back once the payment ends
// without one, and given back once only.
function releaseSlotOf(entry) {
  if (!entry?.historySlot) return;
  paymentHistory.releaseHistorySlot(entry.historySlot);
  entry.historySlot = null;
}

// Backstop to each entry's timer, run whenever this Map is touched: a
// timer counts monotonic time, so after a system sleep the wall clock can
// be past an entry's `expiresAt` before its timer fires. What it drops was
// never attached: its charge goes back.
function sweepExpiredPendingPayments(now = Date.now()) {
  for (const [k, bucket] of pendingPayments) {
    while (bucket.length > 0 && bucket[0].expiresAt && now > bucket[0].expiresAt) {
      const entry = bucket.shift();
      clearTimeout(entry.timer);
      giveBackCharge(entry);
    }
    if (bucket.length === 0) pendingPayments.delete(k);
  }
}

function getDetectedPayment(webContentsId) {
  return detectedPayments.get(webContentsId) ?? null;
}

function clearDetectedPayment(webContentsId) {
  detectedPayments.delete(webContentsId);
}

function clearAllPendingPayments() {
  for (const bucket of pendingPayments.values()) {
    for (const entry of bucket) {
      clearTimeout(entry.timer);
      releaseSlotOf(entry);
    }
  }
  pendingPayments.clear();
}

function clearAllDetectedPayments() {
  detectedPayments.clear();
  cardsAwaitingCommit.clear();
}

function clearAllAwaitingResponse() {
  for (const entry of awaitingResponse.values()) releaseSlotOf(entry);
  awaitingResponse.clear();
}

function clearAllRequestContext() {
  requestContext.clear();
  sweptRequestIds.clear();
  requestContextLastSweepAt = 0;
}

// Capture outgoing request shape so the detector (which gets only
// response headers) can derive the same retry key the injector will
// compute on the followed retry. Runs on every request — must stay
// cheap. Range is the only discriminator we track today; add others
// (Accept, Origin, custom headers) when a real endpoint demands it.
// Drop a capture whose request may still be alive (TTL sweep, size
// bound), remembering the id so a later hop re-captures fail-closed.
function forgetRequestContext(id) {
  requestContext.delete(id);
  if (sweptRequestIds.size >= MAX_REQUEST_CONTEXT) {
    sweptRequestIds.delete(sweptRequestIds.values().next().value);
  }
  sweptRequestIds.add(id);
}

function captureRequestContextHandler(details) {
  if (typeof details?.id !== 'number') return null;
  const now = Date.now();
  // Amortized lazy TTL sweep. The lifecycle handlers do the bulk of
  // the cleanup; this scan is a backstop for events Electron drops
  // (SW shims, proxy chains).
  if (now - requestContextLastSweepAt > REQUEST_CONTEXT_SWEEP_INTERVAL_MS) {
    requestContextLastSweepAt = now;
    for (const [id, entry] of requestContext) {
      if (now - entry.capturedAt > REQUEST_CONTEXT_TTL_MS) {
        forgetRequestContext(id);
      }
    }
  }
  // A redirect hop reuses `details.id`. Its method/range describe the
  // request now in flight, but custody is fixed at the first hop: a
  // navigation begun under Agent custody must not become cap-payable
  // because the user took control mid-chain. `capturedAt` likewise keeps
  // measuring from request start, so the TTL bounds the whole chain.
  const previous = requestContext.get(details.id);
  let custodyVersion;
  let capturedAt = now;
  if (previous) {
    custodyVersion = previous.custodyVersion;
    capturedAt = previous.capturedAt;
    // Re-insert so the size bound evicts by last activity, not first.
    requestContext.delete(details.id);
  } else if (sweptRequestIds.has(details.id)) {
    custodyVersion = null; // Start stamp lost to the sweep: fail closed.
  } else {
    custodyVersion = userPageCustodyVersion(details.webContentsId);
  }
  // Any resource can be paywalled. Bound the cache rather than guessing
  // from MIME/resource type; evicted requests fail closed to approval.
  if (requestContext.size >= MAX_REQUEST_CONTEXT)
    forgetRequestContext(requestContext.keys().next().value);
  requestContext.set(details.id, {
    webContentsId: details.webContentsId,
    method: details.method ?? 'GET',
    range: getHeaderValue(details.requestHeaders, 'Range'),
    capturedAt,
    custodyVersion,
  });
  return null;
}

// onCompleted and onErrorOccurred. A request whose payment header went out
// and that ended with no response headers seen (a network error, say) was
// paid for all the same, as far as main can tell: its record is written
// `no-receipt`, with why, as a tab's teardown writes one, and a response
// arriving for it later adds nothing.
function clearRequestContextHandler(details) {
  if (typeof details?.id === 'number') {
    const settling = settlingPayments.get(details.id);
    if (settling) settling.ended = true;
    const failed = typeof details.error === 'string' && details.error;
    finalizeAwaitingResponse(
      details.id,
      failed ? 'request failed' : 'completed without response headers',
      failed ? { requestError: details.error } : {}
    );
    requestContext.delete(details.id);
    sweptRequestIds.delete(details.id);
  }
  return null;
}

/**
 * Stash a snapshot+authorizedBy for the unlock-resume path. Single slot
 * per tab — a second locked-vault auto-pay before unlock replaces the
 * first (consistent with how `detectedPayments` itself is single-slot).
 */
function setPendingUnlockResume(webContentsId, { detection, authorizedBy }) {
  pendingUnlockResume.set(webContentsId, {
    detection,
    authorizedBy,
    createdAt: Date.now(),
  });
}

/**
 * One-shot read of the unlock-resume token for `webContentsId`. Returns
 * `null` if absent or past TTL.
 */
function consumePendingUnlockResume(webContentsId) {
  const entry = pendingUnlockResume.get(webContentsId);
  if (!entry) return null;
  pendingUnlockResume.delete(webContentsId);
  if (Date.now() - entry.createdAt > UNLOCK_RESUME_TTL_MS) return null;
  return entry;
}

function clearAllPendingUnlockResume() {
  pendingUnlockResume.clear();
}

/**
 * Register a wait for the cap-covered subresource locked-vault retry
 * loop. The detector awaits the returned Promise; `x402:resume-unlock`
 * settles it after the user unlocks. One wait per webContents — a fresh
 * locked-vault aborts the older entry so the previous detector returns
 * cleanly instead of hanging. An expiry timer mirrors the resume-token
 * TTL so a same-tab navigation (or any path that doesn't fire
 * `cleanupWebContents`) can't strand the entry.
 */
function setPendingUnlockWait(webContentsId) {
  abortPendingUnlockWait(webContentsId, new Error('superseded by newer locked-vault wait'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => abortPendingUnlockWait(webContentsId, new Error('unlock-wait expired')),
      UNLOCK_RESUME_TTL_MS,
    );
    timer.unref?.();
    pendingUnlockWaits.set(webContentsId, { resolve, reject, timer });
  });
}

function hasPendingUnlockWait(webContentsId) {
  return pendingUnlockWaits.has(webContentsId);
}

function settlePendingUnlockWait(webContentsId) {
  const entry = pendingUnlockWaits.get(webContentsId);
  if (!entry) return false;
  pendingUnlockWaits.delete(webContentsId);
  clearTimeout(entry.timer);
  entry.resolve();
  return true;
}

function abortPendingUnlockWait(webContentsId, reason = new Error('aborted')) {
  const entry = pendingUnlockWaits.get(webContentsId);
  if (!entry) return false;
  pendingUnlockWaits.delete(webContentsId);
  clearTimeout(entry.timer);
  entry.reject(reason);
  return true;
}

function clearAllPendingUnlockWaits() {
  for (const [id] of pendingUnlockWaits) {
    abortPendingUnlockWait(id, new Error('cleared'));
  }
}

/**
 * Mint a detectionId. Prefers Electron's stable per-request `details.id`
 * (a non-negative integer) so the id is greppable in logs.
 */
function mintDetectionId(details) {
  if (typeof details?.id === 'number' && details.id >= 0) {
    return `req-${details.id}`;
  }
  return `gen-${crypto.randomUUID()}`;
}

/**
 * Create a pending approval entry and return a Promise the detector
 * awaits. Resolves with `{ approved, grant?, selectedAcceptIndex?,
 * walletIndex? }` when the user decides (IPC), or rejects when the entry
 * is aborted (tab destroyed, superseded by a newer detection).
 */
function setPendingApproval(detectionId, ctx) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => expirePendingApproval(detectionId), PENDING_APPROVAL_TTL_MS);
    timer.unref?.();
    pendingApprovals.set(detectionId, {
      resolve,
      reject,
      detectionId,
      webContentsId: ctx.webContentsId,
      url: ctx.url,
      requirements: ctx.requirements,
      resourceType: ctx.resourceType ?? null,
      navigationMark: ctx.navigationMark,
      startMark: ctx.startMark,
      // Bound while the webview is alive so the TTL message still reaches
      // the sidebar if the tab has gone in the meantime.
      notifyHost: ctx.notifyHost ?? hostSenderFor(ctx.webContentsId),
      timer,
    });
  });
}

// A held request's record on its tab, once it is refused: it goes, while it
// is still that request's (#1599).
function retireHeldRecord(webContentsId, detectionId) {
  if (detectedPayments.get(webContentsId)?.detectionId === detectionId) detectedPayments.delete(webContentsId);
}

function hasPendingApproval(detectionId) {
  return pendingApprovals.has(detectionId);
}

function getPendingApproval(detectionId) {
  return pendingApprovals.get(detectionId) ?? null;
}

function deletePendingApprovalEntry(detectionId) {
  const entry = pendingApprovals.get(detectionId);
  if (!entry) return null;
  pendingApprovals.delete(detectionId);
  clearTimeout(entry.timer);
  return entry;
}

function settlePendingApproval(detectionId, decision) {
  const entry = deletePendingApprovalEntry(detectionId);
  if (!entry) return false;
  entry.resolve(decision);
  return true;
}

function abortPendingApproval(detectionId, reason) {
  const entry = deletePendingApprovalEntry(detectionId);
  if (!entry) return false;
  entry.reject(reason);
  return true;
}

function expirePendingApproval(detectionId) {
  const entry = deletePendingApprovalEntry(detectionId);
  if (!entry) return false;
  const current = detectedPayments.get(entry.webContentsId);
  if (current?.detectionId === detectionId) {
    detectedPayments.delete(entry.webContentsId);
  }
  const reason = new Error('approval expired');
  entry.reject(reason);
  entry.notifyHost('x402:approval-result', {
    detectionId,
    success: false,
    error: 'Approval expired. Reload the resource to retry.',
    code: EXPIRED_PAYMENT,
  });
  return true;
}

function abortPendingApprovalsForTab(webContentsId, reason) {
  for (const [id, entry] of pendingApprovals) {
    if (entry.webContentsId === webContentsId) {
      abortPendingApproval(id, reason);
    }
  }
}

function clearAllPendingApprovals() {
  for (const [, entry] of pendingApprovals) {
    clearTimeout(entry.timer);
    entry.reject(new Error('cleared'));
  }
  pendingApprovals.clear();
}

/**
 * Claim a detection for the approval about to sign it. Synchronous, so a
 * caller that checks `isApprovalClaimed` and claims in one turn is atomic.
 * Returns false if it was already claimed.
 */
function claimApproval(detectionId, webContentsId) {
  if (approvalClaims.has(detectionId)) return false;
  approvalClaims.set(detectionId, { webContentsId });
  return true;
}

function isApprovalClaimed(detectionId) {
  return approvalClaims.has(detectionId);
}

/** Re-arm a detection whose sign failed before anything was queued. */
function releaseApprovalClaim(detectionId) {
  return approvalClaims.delete(detectionId);
}

function releaseApprovalClaimsForTab(webContentsId) {
  deleteByWebContents(approvalClaims, webContentsId);
}

function clearAllApprovalClaims() {
  approvalClaims.clear();
}

/**
 * Drop any state held for a webContents that is going away. Called from
 * the `'destroyed'` handler in `webcontents-setup.js` — without it, a tab
 * that hits a 402 (or gets an interstitial-approved pending payment) and
 * then closes leaks one Map entry per such tab over the session.
 */
// For Maps whose VALUES carry `webContentsId` (awaitingResponse,
// requestContext — keys are numeric details.id). Snapshot before mutating;
// V8's Map iteration is safe under delete but the snapshot keeps the
// invariant explicit.
function deleteByWebContents(map, webContentsId) {
  for (const [k, entry] of [...map]) {
    if (entry?.webContentsId === webContentsId) map.delete(k);
  }
}

// The payment's record, sent to the identity core, which keeps the history
// (design 0013, PRF-6(c)), in this turn: the caller (a webRequest handler,
// a tab's teardown) doesn't wait for the answer. payment-history's
// appendOnce keeps a record the core didn't answer until it has landed,
// exactly once, recognised by the authorization's nonce kept in its
// metadata. A failure to hand it over is logged as `failure`.
function appendX402PaymentRecord(
  expected,
  status,
  { txHash = null, metadata = undefined } = {},
  failure = 'receipt append'
) {
  const nonce = expected.authorizationNonce ?? null;
  // The payment's history slot becomes this record.
  const slot = expected.historySlot ?? null;
  expected.historySlot = null;
  try {
    const handed = paymentHistory.appendOnce({
      kind: PAYMENT_KINDS.X402,
      url: expected.url,
      origin: expected.origin,
      chainId: expected.chainId,
      asset: expected.asset,
      amount: expected.amount,
      fromAddress: expected.fromAddress,
      toAddress: expected.payTo,
      txHash,
      status,
      metadata: nonce ? { ...(metadata || {}), authorizationNonce: nonce } : metadata,
    }, slot);
    Promise.resolve(handed).catch((err) => {
      log.error(`[x402:settled] ${failure} failed: ${err.message}`);
    });
  } catch (err) {
    paymentHistory.releaseHistorySlot(slot);
    log.error(`[x402:settled] ${failure} failed: ${err.message}`);
  }
}

// The nonce of the authorization a payment header carries (EIP-3009's
// random 32 bytes, or Permit2's), which names the payment, or null.
function authorizationNonceOf(headerValue) {
  try {
    const inner = JSON.parse(Buffer.from(String(headerValue), 'base64').toString('utf8'))?.payload;
    const nonce = inner?.authorization?.nonce ?? inner?.permit2Authorization?.nonce;
    if (typeof nonce === 'string' && nonce) return nonce;
    return Number.isSafeInteger(nonce) ? String(nonce) : null;
  } catch {
    return null;
  }
}

function finalizeAwaitingResponsesForWebContents(webContentsId, cleanupReason) {
  for (const [requestId, entry] of [...awaitingResponse]) {
    if (entry?.webContentsId !== webContentsId) continue;
    finalizeAwaitingResponse(requestId, cleanupReason);
  }
}

// A request whose header went out ends with no response main saw: its
// record is written `no-receipt`, with `cleanupReason` (and `extra`), and
// its history slot becomes that record. Once only: the entry goes.
function finalizeAwaitingResponse(requestId, cleanupReason, extra = {}) {
  const entry = awaitingResponse.get(requestId);
  if (!entry) return;
  awaitingResponse.delete(requestId);
  appendX402PaymentRecord(
    entry,
    PAYMENT_STATUSES.NO_RECEIPT,
    { metadata: { cleanupReason, ...extra } },
    'cleanup receipt append'
  );
}

/**
 * Tell the sidebar that every approval card bound to this tab is dead.
 *
 * Aborting the pending-approval entries is not enough: a card whose Pay
 * click already went through has NO entry left (the IPC settled it) and
 * is sitting on an open-ended device confirmation, holding the sidebar's
 * signature-flight lock. That lock is released only by an
 * `x402:approval-result`, so if the tab dies mid-signature the sidebar
 * stays locked for the rest of the session. `cancelled` tells the card
 * the request itself is gone — tear down rather than offer a retry
 * against a detection nothing can settle.
 */
function notifyApprovalCardsCancelled(webContentsId, error) {
  const detectionIds = new Set();
  const detected = detectedPayments.get(webContentsId);
  if (detected?.detectionId) detectionIds.add(detected.detectionId);
  for (const [detectionId, entry] of pendingApprovals) {
    if (entry.webContentsId === webContentsId) detectionIds.add(detectionId);
  }
  if (detectionIds.size === 0) return;
  const notify = hostSenderFor(webContentsId);
  for (const detectionId of detectionIds) {
    notify('x402:approval-result', {
      detectionId,
      success: false,
      cancelled: true,
      error,
    });
  }
}

function cleanupWebContents(webContentsId) {
  commitCounts.delete(webContentsId);
  startCounts.delete(webContentsId);
  cardsAwaitingCommit.delete(webContentsId);
  lastCommits.delete(webContentsId);
  notifyApprovalCardsCancelled(webContentsId, 'The tab that requested this payment was closed.');
  detectedPayments.delete(webContentsId);
  pendingUnlockResume.delete(webContentsId);
  // Abort any in-flight awaits for this tab — without this the detector
  // would hang forever and dispatcher callbacks would never release.
  abortPendingApprovalsForTab(webContentsId, new Error('tab destroyed'));
  releaseApprovalClaimsForTab(webContentsId);
  abortPendingUnlockWait(webContentsId, new Error('tab destroyed'));
  for (const settling of settlingPayments.values()) {
    if (settling.webContentsId === webContentsId) settling.ended = true;
  }
  // `pendingPayments` keys start with `${webContentsId}|` (the retry-key
  // format), so prefix match drops them in one pass.
  const prefix = `${webContentsId}|`;
  for (const [key, bucket] of [...pendingPayments]) {
    if (!key.startsWith(prefix)) continue;
    pendingPayments.delete(key);
    // Signed and never attached: their charges go back.
    for (const entry of bucket) {
      clearTimeout(entry.timer);
      giveBackCharge(entry);
    }
  }
  finalizeAwaitingResponsesForWebContents(webContentsId, 'tab destroyed');
  deleteByWebContents(requestContext, webContentsId);
  // Last event for this tab has gone out — drop the host binding so the
  // map doesn't grow one entry per tab over the session. A signature
  // still on the device keeps its own reference to the bound sender, so
  // its result event survives this.
  hostSenders.delete(webContentsId);
  hostWindows.delete(webContentsId);
}

// === Header parsing ======================================================

// Electron's response headers come as `{ Name: ['value', ...] }` and
// request headers as `{ Name: 'value' }`, both with arbitrary casing.
// Match case-insensitively, return the first value, handle either shape.
function getHeaderValue(headers, name) {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const v = headers[key];
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return null;
}

function originKeyForUrl(url) {
  try {
    const parsed = new URL(url);
    return normalizeOrigin(parsed.origin === 'null' ? url : parsed.origin);
  } catch {
    return null;
  }
}

/**
 * Decode a base64-encoded JSON PaymentRequired header and validate it
 * against `@x402/core`'s zod schema (handles V1 + V2 via a discriminated
 * union on `x402Version`). Returns `null` on any parse, base64, or schema
 * failure so the caller can fail open and just render the 402 page.
 *
 * @param {string} value
 * @returns {object | null}
 */
function parsePaymentRequiredHeader(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  let decoded;
  try {
    decoded = Buffer.from(value, 'base64').toString('utf-8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return null;
  }
  const result = parsePaymentRequired(parsed);
  return result.success ? result.data : null;
}

// Strip query + fragment for logs; the URL might carry tokens the user
// would rather not see in logfiles.
function sanitizeUrlForLog(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

// Electron exposes `statusLine` as e.g. "HTTP/1.1 402 Payment Required"
// or "HTTP/2 402 …". `statusCode` is not in the details object Electron
// 30+ ships, so we match the space-padded code inside the line — fast
// (no array allocation) and tolerant of an HTTP/2 status line that
// drops the reason phrase entirely (just "HTTP/2 402"). Same shape as
// `isStatus2xx` below.
function isStatus402(statusLine) {
  return typeof statusLine === 'string' && / 402(?: |$)/.test(statusLine);
}

// 2xx detection for the receipt logger. "HTTP/1.1 200 OK" / "HTTP/2 204"
// both qualify; non-2xx responses (auth failures, server errors) land as
// receipts with status:'failed' so the user can see "I signed but got
// nothing back."
function isStatus2xx(statusLine) {
  if (typeof statusLine !== 'string') return false;
  return / 2\d\d(?: |$)/.test(statusLine);
}

// Fire an event at the HOST window's renderer (the browser shell that
// owns the sidebar). The webview that hit the 402 is a child of the
// host webContents; sending to host puts the event in front of the
// wallet sidebar UI.
//
// The host is resolved THROUGH the webview, so once the tab is closed
// `webContents.fromId()` returns nothing and every later event for that
// tab is dropped — including `x402:approval-result`, the sidebar's only
// release for a signature already sitting on the device. The shell that
// owns the card outlives its tabs, so we remember the host we resolved
// while the webview was alive and fall back to it once the live lookup
// fails. Remembered hosts are dropped in `cleanupWebContents`, after the
// tab's last event has gone out; a sender bound earlier (the detector's,
// for a signature still on the device) keeps its own reference.
const hostSenders = new Map();

function resolveHost(webviewWebContentsId) {
  return webContents.fromId(webviewWebContentsId)?.hostWebContents ?? null;
}

/**
 * Bind a sender for one webview. Call it while the webview is still alive
 * (the detector does, at detection time) and the events it fires later
 * survive the tab being closed.
 */
function hostSenderFor(webviewWebContentsId) {
  let remembered = resolveHost(webviewWebContentsId) ?? hostSenders.get(webviewWebContentsId);
  if (remembered) hostSenders.set(webviewWebContentsId, remembered);
  // And its window, for a payment signed after the tab has gone.
  hostWindowIdOf(webviewWebContentsId);
  return (channel, payload) => {
    // Live lookup wins — the remembered host is only a fallback for a
    // webview that has since gone away.
    const live = resolveHost(webviewWebContentsId);
    if (live) {
      remembered = live;
      hostSenders.set(webviewWebContentsId, live);
    }
    const host = live ?? remembered;
    if (!host || host.isDestroyed?.()) {
      log.warn(`[x402] no host webContents for ${webviewWebContentsId}; ${channel} dropped`);
      return;
    }
    host.send(channel, payload);
  };
}

function sendToHost(webviewWebContentsId, channel, payload) {
  hostSenderFor(webviewWebContentsId)(channel, payload);
}

// The chrome window each tab was last seen in, by the tab's webContents id:
// the window a payment for it runs for (`hostWindowIdOf`).
const hostWindows = new Map();

/**
 * The id of the chrome window that hosts this tab, or null when main has
 * never seen it in one (freedom-core design 0011, APS-5). A phone
 * account's job for an x402 payment goes to that window, as a wallet
 * handler's goes to the window that called it (`windows/request-window.js`).
 * The id is remembered, so a window that has closed since is still the one
 * named, and its job fails rather than going to another window.
 */
// A device's auto-pay that waited and is no longer the user's to make: its
// tab left the page, or the account it was for is no longer the active one
// (sign-flow.js `waitOutLedgerSend`). Nothing is paid or reloaded.
const STALE_AUTO_PAY = 'X402_STALE_AUTO_PAY';
// A card's payment that another 402 on its tab replaced before it was
// signed (x402/ipc.js): refused, at the approvals panel or at Pay, so the
// card hands over to the tab's own payment now (#1599).
const SUPERSEDED_PAYMENT = 'X402_SUPERSEDED';
// A held request whose wait ran out: it has ended, unpaid, and nothing can
// pay it now, so its card offers no Pay (dapp-x402.js, #1599).
const EXPIRED_PAYMENT = 'X402_EXPIRED';

function hostWindowIdOf(webviewWebContentsId) {
  const live = resolveHost(webviewWebContentsId);
  const windowId = live ? chromeWindowIdOf(live) : null;
  if (windowId !== null) hostWindows.set(webviewWebContentsId, windowId);
  return windowId ?? hostWindows.get(webviewWebContentsId) ?? null;
}

function clearAllHostSenders() {
  hostSenders.clear();
  hostWindows.clear();
}

// === Dispatcher handlers =================================================

// Fire the sidebar's vault-unlock event. Single call site so the payload
// shape and log call stay consistent across the subresource self-307
// path (detector holds the response open via pendingUnlockWaits) and the
// mainFrame setImmediate path (detector closure is gone, resume token is
// stashed instead).
function notifyVaultUnlockNeeded(webContentsId, url) {
  sendToHost(webContentsId, 'x402:unlock-needed', {
    webContentsId,
    origin: originKeyForUrl(url) ?? url,
  });
}

// mainFrame helper: the setImmediate dispatch has already lost its
// closure to the sign-throw, so the detection snapshot has to be stashed
// for x402:resume-unlock to consume. Subresource path doesn't call this
// — its detector keeps the snapshot in scope and awaits a wait entry
// instead. See `setPendingUnlockResume` / `X402_RESUME_UNLOCK`.
function requestVaultUnlockForAutoPay(webContentsId, detection, url) {
  setPendingUnlockResume(webContentsId, { detection, authorizedBy: AUTHORIZED_BY.CAP });
  notifyVaultUnlockNeeded(webContentsId, url);
}

// A held main-frame auto-payment whose custody changed becomes an ordinary
// exact approval. Never overwrite a newer charge's card on the same tab.
// The tab must be on the page that asked: its 402's document. One whose
// 402 hasn't committed yet (a navigation to it, an auto-pay that failed
// before its response did) keeps the charge for that commit
// (`cardsAwaitingCommit`): the card goes up then, and a newer navigation,
// another charge on the tab or its close drops it (Codex on #1648). The
// commit is read before the URL: a reload's old document has the 402's URL
// too, and is not the page that asked.
function requestManualApprovalForAutoPay(webContentsId, detection) {
  const current = getDetectedPayment(webContentsId);
  if (!current || current.chargeId !== detection.chargeId) return false;
  const guest = webContents.fromId(webContentsId);
  if (!guest || guest.isDestroyed?.()) {
    clearDetectedPayment(webContentsId);
    return false;
  }
  if (awaitsOwnCommit(webContentsId, detection)) {
    cardsAwaitingCommit.set(webContentsId, detection);
    return true;
  }
  // webRequest URLs never carry a #fragment; the guest's committed URL
  // does. Compare without it so /article#intro is still "this page".
  if (withoutFragment(guest.getURL?.()) !== withoutFragment(detection.url)) {
    clearDetectedPayment(webContentsId);
    return false;
  }
  return deliverManualApproval(webContentsId, detection);
}

// Whether `detection`, a main-frame 402, is still the tab's navigation
// with no commit since it came: its own document is still to commit.
function awaitsOwnCommit(webContentsId, detection) {
  return (
    detection?.resourceType === 'mainFrame' &&
    Number.isInteger(detection.navigationMark) &&
    navigationMark(webContentsId) === detection.navigationMark &&
    !pageSnapshotLeft(webContentsId, detection)
  );
}

// The card waiting for a commit dropped: its charge is the tab's no more.
function dropCardAwaitingCommit(webContentsId, waiting = cardsAwaitingCommit.get(webContentsId)) {
  cardsAwaitingCommit.delete(webContentsId);
  if (waiting && getDetectedPayment(webContentsId)?.chargeId === waiting.chargeId) clearDetectedPayment(webContentsId);
}

// The card for `detection`'s charge, on the page that asked.
function deliverManualApproval(webContentsId, detection) {
  const current = getDetectedPayment(webContentsId);
  if (!current || current.chargeId !== detection.chargeId) return false;
  const guest = webContents.fromId(webContentsId);
  if (!guest || guest.isDestroyed?.()) {
    clearDetectedPayment(webContentsId);
    return false;
  }
  cardsAwaitingCommit.delete(webContentsId);
  const detectionId = mintDetectionId({});
  abortPendingApprovalsForTab(webContentsId, new Error('superseded by manual approval'));
  releaseApprovalClaimsForTab(webContentsId);
  detectedPayments.set(webContentsId, {
    ...detection,
    detectionId,
    authorizedBy: AUTHORIZED_BY.MANUAL,
    detectedAt: Date.now(),
  });
  sendToHost(webContentsId, 'x402:approval-needed', {
    webContentsId,
    detectionId,
    url: detection.url,
    requirements: detection.requirements,
    resourceType: detection.resourceType,
  });
  return true;
}

/**
 * Detect 402+PAYMENT-REQUIRED in a response and either auto-pay (cap
 * covers) or surface an approval card. Async so the cap-covered
 * subresource path can sign inline and return a same-URL 307 directive.
 *
 * Test contract: many tests in `intercept.test.js` and `ipc.test.js`
 * call this handler without awaiting and rely on the side effects
 * (`detectedPayments.set`, `sendToHost`, `setImmediate` scheduling)
 * happening synchronously before the first `await`. Preserve that
 * ordering when modifying this function.
 */
async function detectPaymentRequiredHandler(details) {
  if (!isStatus402(details.statusLine)) return null;

  // The app's own gateway / CCIP-Read dials (`ipfs/gateway-transport.js`) are
  // not page traffic: nothing to pay for and — for a CCIP GET, whose path is
  // `{sender}/{data}`, the name being resolved — nothing we may log.
  if (isGatewayTransportRequest(details)) return null;

  // Electron sets `webContentsId` undefined (or -1) for requests not tied
  // to a renderer — service workers, favicon discovery, Chromium-internal
  // metadata fetches. We can't re-navigate those, so even if they 402
  // there's nothing useful we can do.
  if (typeof details.webContentsId !== 'number' || details.webContentsId < 0) {
    log.info(
      `[x402:detect] 402 on ${sanitizeUrlForLog(details.url)} not tied to a webContents; ignoring`
    );
    return null;
  }

  const v2 = getHeaderValue(details.responseHeaders, X402_HEADERS.REQUIRED_V2);
  const v1 = getHeaderValue(details.responseHeaders, X402_HEADERS.REQUIRED_V1);
  const headerValue = v2 ?? v1;
  if (!headerValue) {
    log.info(
      `[x402:detect] 402 on ${sanitizeUrlForLog(details.url)} with no payment header — server is not x402, or uses body-only V1`
    );
    return null;
  }

  const requirements = parsePaymentRequiredHeader(headerValue);
  if (!requirements) {
    log.warn(
      `[x402:detect] PAYMENT-REQUIRED on ${sanitizeUrlForLog(details.url)} could not be parsed; ignoring`
    );
    return null;
  }

  // Retry-key shape used by sign-flow → setPendingPayment. Missing
  // capture falls back to a synthetic shape — covers SW-originated
  // requests, proxy chains, and tests driving the detector directly.
  // The sweep above is lazy (it runs only when a request is captured,
  // at most once per second), so on an idle session an expired capture
  // can still be here. Enforce the TTL at the read too: past it, the
  // capture is treated as gone and the charge fails closed to approval.
  let captured = requestContext.get(details.id);
  if (captured && Date.now() - captured.capturedAt > REQUEST_CONTEXT_TTL_MS) {
    forgetRequestContext(details.id);
    captured = undefined;
  }
  // Derived once, for a charge that goes to its card later too: a
  // vault-unlock hold can outlast the TTL, and the manual signature must
  // still match the followed request (its Range included).
  const requestShape = {
    method: captured?.method ?? details.method ?? 'GET',
    range: captured?.range ?? null,
  };

  // The data's own x402Version field is the canonical protocol version
  // (zod's discriminated union routed parsing through V1 or V2 already).
  // The header name we found it under is correlated but redundant.
  //
  // `resourceType` decides whether the retry can use `wc.loadURL` (a top-
  // level navigation; correct for `mainFrame`) or has to leave the tab
  // alone (subresource fetches — wc.loadURL would yank the user off the
  // page that initiated the fetch). See sign-flow.js for the gate.
  const detectionId = mintDetectionId(details);
  const marks = pageMarks(details.webContentsId);
  // `chargeId` names this charge on the tab's record from the start; its
  // `detectionId` goes on only with its card (below), so that a charge the
  // cap pays, which no card shows, can't be approved through one.
  detectedPayments.set(details.webContentsId, {
    chargeId: detectionId,
    url: details.url,
    requirements,
    resourceType: details.resourceType,
    requestShape,
    detectedAt: Date.now(),
    // Where the tab's navigations stood when this 402 came: a manual
    // payment, or a cancel's Back, acts only while the tab is still on the
    // page that asked (`navigatedAwaySince`, #1599).
    ...marks,
  });
  log.info(
    `[x402:detect] v${requirements.x402Version} payment required for ${sanitizeUrlForLog(details.url)}`
  );

  // Loop guard: 402 on a `details.id` we already armed means the server
  // rejected our signed retry — pass through, let the receipt handler
  // log a `failed` row. Sits ABOVE the cap-coverage check so a depleted
  // cap doesn't push a known-rejected charge into the approval flow.
  if (awaitingResponse.has(details.id)) {
    log.warn(
      `[x402:detect] 402 on a request we already signed (server rejected); ` +
      `not re-signing ${sanitizeUrlForLog(details.url)}`
    );
    return null;
  }

  // Auto-pay branch — if an active cap covers this charge, sign and
  // either (subresource) return a same-URL 307 redirect so Chromium
  // re-issues the request transparently with PAYMENT-SIGNATURE, or
  // (mainFrame) sign via setImmediate + wc.loadURL so we don't block
  // Chromium on the vault round-trip. The subresource path was
  // validated against the test rig end-to-end (lazy paragraphs +
  // fragmented MP4 video with Range headers); Chromium preserves
  // request headers, cookies, and credentials across the same-origin
  // redirect, so no custom protocol or paid-cache is needed.
  // Multi-accept-aware cap coverage: iterate accepts[] in server order
  // and pay against the first entry whose (chainId, asset) matches an
  // active cap with enough headroom. With single-accept requirements
  // this reduces to the legacy `accepts[0]` behavior; with multi-accept
  // it picks the auto-pay-covered entry even if it's not first in the
  // array. See `research/x402-multi-accept-ux.md` §3 for the policy.
  // A tab in Agent custody never pays from a cap: the charge goes to the
  // approval card below, the same refusal wallet-ipc applies to dApp
  // auto-approve rules. Nor does a request main cannot attribute to a live
  // user tab (the id names no guest, or one already gone): custody cannot
  // be read for it, so it fails closed to the card as well. Custody must be
  // the user's, unbroken, from the request's start (its capture), and it is
  // read again as the auto-pay is charged and signed (sign-flow.js) and as
  // it is attached, so one held for an unlock or a device doesn't pay once
  // its tab has been the Agent's, or back with the user (#1044).
  //
  // The identity core charges the cap as it signs (`x402.authorize`,
  // #1024): two auto-pays can't both be signed against headroom for one,
  // and the one the core refuses goes to the approval card. The caps main
  // reads here are the core's, as it last reported them: they only say
  // whether the core is worth asking.
  const origin = originKeyForUrl(details.url);
  const custodyVersion = captured?.custodyVersion;
  const covering =
    origin && hasUserPageCustodyVersion(details.webContentsId, custodyVersion)
      ? findCoveringPermission(origin, requirements.accepts)
      : null;
  if (covering) {
    log.info(`[x402:detect] active cap covers ${sanitizeUrlForLog(details.url)} — auto-paying`);
    const id = details.webContentsId;
    const url = details.url;
    // Tag the stored detection with the consent provenance. The
    // selected accept survives via the `detection` snapshot below —
    // sign-flow consumes it from the snapshot (auto-pay path) or from
    // the pendingUnlockResume token (cap-locked unlock-resume path),
    // not from the map slot, so we don't duplicate it here.
    detectedPayments.set(id, {
      ...detectedPayments.get(id),
      authorizedBy: AUTHORIZED_BY.CAP,
      custodyVersion,
    });
    // Snapshot the detection at the point of decision. The mainFrame
    // path captures it for the setImmediate closure (so a second 402 on
    // the same tab firing between schedule and run can't replace
    // detectedPayments[id] and redirect the auto-pay to a different
    // charge). The subresource path uses it inline. The IPC approve path
    // has a parallel latent gap tracked separately; full request-keyed
    // state for both is future work.
    const detection = {
      chargeId: detectionId,
      detectionId,
      custodyVersion,
      url,
      requirements,
      resourceType: details.resourceType,
      requestShape,
      // Where the tab's navigations stood at its 402: a payment that waits
      // learns whether its page was left meanwhile (`navigatedAwaySince`).
      ...marks,
    };

    let overCap = false;
    if (details.resourceType !== 'mainFrame') {
      // SUBRESOURCE PATH: sign + return a same-URL 307; Chromium follows
      // it and the injector attaches PAYMENT-SIGNATURE on the followed
      // request. The page's fetch resolves with paid bytes — never sees
      // the 402.
      //
      // On `Vault is locked` the loop holds this onHeadersReceived
      // callback open across user unlock: fire unlock-needed, await
      // the wait entry, retry sign. The closure carries the detection
      // snapshot, so no resume token. Wait abort (tab destroyed, newer
      // locked-vault on same tab, TTL) bails to null.
      // Lazy require to dodge the intercept ↔ sign-flow circular dep;
      // hoisted out of the loop so we hit the module cache once.
      const { signAndQueueRetry, isCapNotCoveredError, isCustodyChangedError, isPayerChangedError } = require('./sign-flow');
      // This request no longer the tab's to ask about: its page left since
      // its 402, or a newer charge (another fetch's card, another page's
      // 402) holding the tab's record. Its fetch ends unpaid, and nothing of
      // the newer one's is written over or aborted (#1599).
      const obsolete = () =>
        navigatedAwaySince(id, detection, detection.navigationMark) || getDetectedPayment(id)?.chargeId !== detectionId;
      // Each attempt is the core's: a failed one took no charge, or gave
      // it back, and a retry is charged again.
      while (true) {
        try {
          await signAndQueueRetry(id, { detection, authorizedBy: AUTHORIZED_BY.CAP });
          log.info(`[x402:auto-pay] subresource signed; returning 307 → ${sanitizeUrlForLog(url)}`);
          return {
            statusLine: 'HTTP/1.1 307 Temporary Redirect',
            responseHeaders: { Location: [url] },
          };
        } catch (err) {
          // The page that asked was left (before or while it was signed, an
          // unlock waited on included): nothing was paid, and the request
          // ends unpaid (#1599).
          if (err?.code === STALE_AUTO_PAY) {
            log.info(`[x402:auto-pay] not paid: ${err.message} (${sanitizeUrlForLog(url)})`);
            return null;
          }
          const custodyChanged = isCustodyChangedError(err);
          const askUser = custodyChanged || isCapNotCoveredError(err) || isPayerChangedError(err);
          // A refusal answering after the page was left, or after a newer
          // charge took the tab: no card for it, and no unlock asked.
          if ((askUser || isVaultLockedError(err)) && obsolete()) {
            log.info(`[x402:auto-pay] not paid, and no longer the tab's to ask about (${err.message}): ${sanitizeUrlForLog(url)}`);
            return null;
          }
          if (askUser) {
            // The cap no longer covers it (spent while the vault was
            // being unlocked, say), the tab left the user's custody since
            // the request started, or another account is active than the
            // one it first tried: nothing was signed, and it goes to the
            // approval card below, a new decision, like any other charge.
            log.info(`[x402:auto-pay] not paid from the cap (${err.message}): ${sanitizeUrlForLog(url)}; asking the user`);
            overCap = true;
            break;
          }
          if (!isVaultLockedError(err)) {
            // A failed auto-payment must not be silent (#1590): the page
            // would just get its 402 back with the reason only in the
            // log. The charge goes to the approval card below instead,
            // where the user sees it and any error a retry hits, unless
            // the request is no longer the tab's to ask about.
            log.error(`[x402:auto-pay] sign failed: ${err.message}\n  stack: ${err.stack}`);
            if (obsolete()) return null;
            overCap = true;
            break;
          }
          log.info(`[x402:auto-pay] vault locked — holding subresource open, requesting unlock for ${sanitizeUrlForLog(url)}`);
          notifyVaultUnlockNeeded(id, url);
          try {
            await setPendingUnlockWait(id);
          } catch (waitErr) {
            log.info(`[x402:auto-pay] unlock-wait aborted (${waitErr?.message ?? waitErr}); passing 402 through`);
            return null;
          }
        }
      }
    }

    if (!overCap) {
      // MAINFRAME PATH. setImmediate so we don't
      // block Chromium on the vault round-trip; original 402 renders
      // briefly while wc.loadURL kicks off the retry.
      setImmediate(() => {
        // Lazy require to dodge the intercept ↔ sign-flow circular dep.
        const { signAndQueueRetry, isCapNotCoveredError, isCustodyChangedError, isPayerChangedError } = require('./sign-flow');
        signAndQueueRetry(id, { detection, authorizedBy: AUTHORIZED_BY.CAP }).catch((err) => {
          // The tab has left this page (or the payer changed) while the
          // payment waited: nothing was paid, and nothing reloads it.
          if (err?.code === STALE_AUTO_PAY || pageSnapshotLeft(id, detection)) {
            log.info(`[x402:auto-pay] not paid: ${err?.message || 'the tab left the page'} (${sanitizeUrlForLog(url)})`);
            return;
          }
          // The tab left the user's custody before the signature could be
          // stashed (#1044): nothing went out and the charge is back. The
          // card asks for this very charge: loading the page again could
          // pay it from the cap, once the user has the tab back.
          // So does one for which another account is active than the one it
          // first tried: a new decision, never the cap from that account
          // (#1599).
          if (isCustodyChangedError(err) || isPayerChangedError(err)) {
            requestManualApprovalForAutoPay(id, detection);
            return;
          }
          // The cap no longer covers it: loading the page again brings its
          // 402 back, which now goes to the approval card, as
          // x402:resume-unlock does.
          if (isCapNotCoveredError(err)) {
            log.info(`[x402:auto-pay] not paid from the cap (${err.message}); reloading ${sanitizeUrlForLog(url)} for the card`);
            webContents.fromId(id)?.loadURL(url).catch((navErr) => {
              log.error(`[x402:auto-pay] reload failed: ${navErr.message}`);
            });
            return;
          }
          // Vault auto-locked between detection and sign: the cap already
          // authorised the charge, so we don't need a fresh approval —
          // just a vault unlock. Stash a resume token carrying THIS
          // detection's snapshot + CAP authorization so the unlock-resume
          // signs the right charge even if a newer 402 replaced
          // detectedPayments[id] while the unlock dialog was open. The
          // core charged nothing for it (a locked vault signs nothing);
          // the resume asks the core again.
          if (isVaultLockedError(err)) {
            log.info(`[x402:auto-pay] vault locked — requesting unlock for ${sanitizeUrlForLog(url)}`);
            requestVaultUnlockForAutoPay(id, detection, url);
            return;
          }
          log.error(`[x402:auto-pay] failed: ${err.message}\n  cause: ${err.cause?.message || '(none)'}\n  stack: ${err.stack}`);
          // Not silent (#1590): the same charge goes to the approval card.
          requestManualApprovalForAutoPay(id, detection);
        });
      });
      return null;
    }
    // Over the cap after all: the tab's detection is this one, untagged,
    // for the card below, still marked from its 402 (#1599).
    detectedPayments.set(id, {
      chargeId: detectionId,
      url,
      requirements,
      resourceType: details.resourceType,
      requestShape,
      detectedAt: Date.now(),
      ...marks,
    });
  }

  // Not cap-covered. The sidebar will pop an approval card. Two flows
  // from here:
  //
  // - mainFrame: fire the event and return null. The page renders the
  //   402 while the user decides; the sidebar's Approve button calls
  //   x402:approve with a confirmation token, which signs + wc.loadURL
  //   via signAndQueueRetry.
  //
  // - Subresource: hold onHeadersReceived open (await the approval
  //   Promise). On approve → sign + return 307; Chromium follows the
  //   redirect and our injector attaches PAYMENT-SIGNATURE on the
  //   followed request. The page's fetch resolves with paid bytes —
  //   never sees the 402. On reject → return null; the page sees the
  //   402. This is WP7.1 Option α (transparent).
  //
  // detectionId identifies THIS specific 402 across event payload, IPC
  // approve/reject, and the pendingApprovals Map. P2b fix: a newer 402
  // arriving on the same tab while the user is still deciding aborts
  // the older entry — the sidebar will have replaced the card anyway.
  abortPendingApprovalsForTab(details.webContentsId, new Error('superseded by newer 402'));
  // The tab's older detections can no longer be approved (their entries are
  // aborted, and the tab-keyed record is about to name this one), so their
  // claims go. A retry of an in-flight request whose signature never rode
  // out reaches here with the same `req-<id>`, and must not find it claimed.
  releaseApprovalClaimsForTab(details.webContentsId);
  detectedPayments.set(details.webContentsId, {
    ...detectedPayments.get(details.webContentsId),
    detectionId,
  });
  // Bind the sidebar's host once, here, while the webview is certainly
  // alive: the sign below is an open-ended device confirmation and the
  // card holds the sidebar's signature lock until its result event
  // arrives, so that event must not be addressed through a tab the user
  // can close in the meantime.
  const notifyHost = hostSenderFor(details.webContentsId);
  // Event payload includes `resourceType` so the renderer can pick the
  // right teardown IPC (subresource → x402:reject; mainFrame → x402:cancel
  // which also goBacks the webview).
  notifyHost('x402:approval-needed', {
    webContentsId: details.webContentsId,
    detectionId,
    url: details.url,
    requirements,
    resourceType: details.resourceType,
  });

  // Predicate kept inline rather than a shared helper because there are
  // only two callers (here and dapp-x402.js#reject). If a third appears,
  // extract.
  const isSubresource = details.resourceType && details.resourceType !== 'mainFrame';
  if (!isSubresource) {
    return null;
  }

  // Retry loop: on sign failure (most commonly "Vault is locked"
  // between render and click), we send the failure event AND re-arm
  // pendingApproval so the user's next Pay click — after unlocking
  // inline — settles cleanly and signs. The original held-open fetch
  // stays open across attempts; on eventual success Chromium follows
  // the 307 and the page resolves with paid bytes transparently. Reject
  // or abort (tab destroyed, superseded) exits with null.
  while (true) {
    let decision;
    try {
      decision = await setPendingApproval(detectionId, {
        webContentsId: details.webContentsId,
        url: details.url,
        requirements,
        resourceType: details.resourceType,
        // Its 402's marks: a panel asked after the page was left asks
        // nothing (x402/ipc.js, #1599).
        ...marks,
        notifyHost,
      });
    } catch (err) {
      if (err?.message && /aborted|cancelled/i.test(err.message)) {
        log.warn(`[x402:approval] response aborted while waiting for user; webContentsId=${details.webContentsId}: ${err.message}`);
      } else {
        log.info(`[x402:approval] subresource approval aborted: ${err?.message ?? err}`);
      }
      // Aborted: a newer 402 holds the tab's record by now, the tab has
      // gone, or the wait expired (which retires the record itself).
      return null;
    }

    if (!decision.approved) {
      log.info(`[x402:approval] subresource ${sanitizeUrlForLog(details.url)} rejected; passing 402 through`);
      // Refused, its fetch ended: nothing of it is offered or paid again,
      // its id matching the tab's record notwithstanding (#1599).
      retireHeldRecord(details.webContentsId, detectionId);
      return null;
    }

    try {
      const { signAndQueueRetry } = require('./sign-flow');
      // Pay click never blocks on a balance RPC — fundability gating
      // is the chooser's job (off cached balances), and the seller's
      // facilitator is the real settlement-time gate. If the cache
      // was stale and signing succeeds against insufficient funds,
      // the response logger writes a `failed` payment-history row.
      // x402:approve settles only after checking the user's confirmation
      // token against this entry, account and grant (ipc.js); the
      // account rides on the decision so the signature uses it.
      // The snapshot keeps its 402's marks: a page left while the user
      // decided, or while it is signed, is paid nothing (#1599).
      await signAndQueueRetry(details.webContentsId, {
        detection: { url: details.url, requirements, detectionId, resourceType: details.resourceType, requestShape, ...marks },
        authorizedBy: AUTHORIZED_BY.MANUAL,
        confirmation: decision.confirmation,
        walletIndex: decision.walletIndex,
      });
      log.info(`[x402:approval] subresource ${sanitizeUrlForLog(details.url)} signed; returning 307`);
      notifyHost('x402:approval-result', {
        detectionId,
        success: true,
      });
      return {
        statusLine: 'HTTP/1.1 307 Temporary Redirect',
        responseHeaders: { Location: [details.url] },
      };
    } catch (err) {
      // Nothing was queued (signAndQueueRetry throws only before it stashes
      // a signature), so the detection is unpaid: release x402:approve's
      // claim on it, in this same turn as the re-arm below, so the user's
      // next Pay can approve it again.
      releaseApprovalClaim(detectionId);
      // The page that asked was left (`navigatedAwaySince`): nothing was
      // paid, and nothing is offered again. Its card hands over to the tab's
      // own payment now (dapp-x402.js), and the request ends (#1599).
      if (err?.code === STALE_AUTO_PAY) {
        log.info(`[x402:approval] not paid: ${err.message} (${sanitizeUrlForLog(details.url)})`);
        notifyHost('x402:approval-result', { detectionId, success: false, error: err.message, code: STALE_AUTO_PAY });
        return null;
      }
      // Any other failure is offered again only while it is still the
      // page's and the tab's: a page left while it was signed, or a newer
      // charge on the tab since, ends it, and its card hands over (#1599).
      const left = navigatedAwaySince(
        details.webContentsId,
        { resourceType: details.resourceType, url: details.url, startMark: marks.startMark },
        marks.navigationMark
      );
      if (left || getDetectedPayment(details.webContentsId)?.detectionId !== detectionId) {
        const code = left ? STALE_AUTO_PAY : SUPERSEDED_PAYMENT;
        log.info(`[x402:approval] not paid, and not offered again (${code}): ${sanitizeUrlForLog(details.url)}`);
        notifyHost('x402:approval-result', { detectionId, success: false, error: err.message, code });
        return null;
      }
      // Vault auto-locked between render and click is the expected
      // recoverable case — the retry loop re-arms pendingApproval so
      // the user can unlock + retry. Anything else is likely a real
      // bug; user can still click Reject to exit.
      if (isVaultLockedError(err)) {
        log.warn(`[x402:approval] sign blocked (${err.message}) for ${sanitizeUrlForLog(details.url)}; awaiting retry`);
      } else {
        log.error(
          `[x402:approval] sign failed AFTER user approved ${sanitizeUrlForLog(details.url)}: ` +
          `${err.message}\n  stack: ${err.stack}`
        );
      }
      notifyHost('x402:approval-result', {
        detectionId,
        success: false,
        error: err.message,
      });
      // fall through to next iteration
    }
  }
}

// An EVM transaction hash. The receipt row links it to a block explorer,
// so anything else a server puts in the header is not stored as one.
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

// onHeadersReceived (chained after detect). On a successful retry the
// server sends a PAYMENT-RESPONSE header carrying a base64-encoded x402
// SettleResponse (`success`, `transaction` = the tx hash, `network`,
// `payer`). The receipt logger persists this to the Payments-tab ledger.
//
// Gated on `awaitingResponse` so we don't touch headers on every
// subresource fetch — the Map.has check is the fast-path miss for
// 99.99% of responses.
function paymentResponseLoggingHandler(details) {
  // Keyed by `details.id` — armed by the injector; matches on the
  // response side without ambiguity across concurrent retries.
  const expected = awaitingResponse.get(details.id);
  if (!expected) return null;
  awaitingResponse.delete(details.id);

  let success = isStatus2xx(details.statusLine);
  let txHash = null;
  // V1 servers ship the settlement header as `X-PAYMENT-RESPONSE`; V2 drops
  // the `X-` prefix. Prefer the version matching what we signed, fall back
  // to the other so we don't miss a receipt because of header-name drift.
  const isV1 = expected.signedHeader === X402_HEADERS.SIGNATURE_V1;
  const canonical = isV1 ? X402_HEADERS.RESPONSE_V1 : X402_HEADERS.RESPONSE_V2;
  const fallback = isV1 ? X402_HEADERS.RESPONSE_V2 : X402_HEADERS.RESPONSE_V1;
  const value = getHeaderValue(details.responseHeaders, canonical)
    ?? getHeaderValue(details.responseHeaders, fallback);
  if (value) {
    try {
      const decoded = JSON.parse(Buffer.from(value, 'base64').toString('utf-8'));
      // An x402 `SettleResponse` names the hash `transaction` (V1 and V2
      // alike); `txHash` is kept as a fallback for servers that used it.
      // A failed settlement says `success: false` (and may carry an empty
      // `transaction`): never a settled receipt, even on a 2xx.
      if (decoded?.success === false) success = false;
      const hash = decoded?.transaction || decoded?.txHash;
      if (typeof hash === 'string' && TX_HASH_RE.test(hash)) txHash = hash;
    } catch {
      log.warn(
        `[x402:settled] PAYMENT-RESPONSE on ${sanitizeUrlForLog(details.url)} could not be decoded`
      );
    }
  }

  // A refused payment keeps what it took from the auto-pay cap (the core
  // charged it as it signed). The server still holds a valid signed
  // authorization until `validBefore`, and a 402 or `success: false` does
  // not prove it was never settled: a server can settle and still refuse.
  // Giving the amount back safely needs, after `validBefore`, an on-chain
  // read of the token's `authorizationState(from, nonce)`, persisted across
  // restarts (#1595). Until then the cap errs on the user's side.
  let status;
  if (!success) status = PAYMENT_STATUSES.FAILED;
  else if (txHash) status = PAYMENT_STATUSES.SETTLED;
  else status = PAYMENT_STATUSES.NO_RECEIPT;

  appendX402PaymentRecord(expected, status, { txHash });

  if (txHash) {
    log.info(`[x402:settled] ${sanitizeUrlForLog(details.url)} txHash=${txHash}`);
  }
  return null;
}

// Decide whether a pending signature is still authorized to go out. The
// identity core charged the cap as it signed (sign-flow.js), so nothing is
// charged here. Returns `true` to withhold it:
//   - an auto-pay (authorizedBy CAP) whose tab has left the user's custody
//     since its request started, without the core's charge, or whose cap has
//     since been revoked or has expired (as the core last reported
//     it), is withheld, and settled `withheld` (the core gives the charge
//     back only to a cap that still stands);
//   - a payment the user approved goes out regardless.
// See `AUTHORIZED_BY` for the consent model. `undefined` authorizedBy
// is intentionally treated as `MANUAL` — backward-compat with callers
// that predate the field.
function withholdAtInject(signed, urlForLog) {
  if (signed.authorizedBy !== AUTHORIZED_BY.CAP) return false;
  // One unbroken period of the user's custody, from the request that met
  // the paywall to this one (#1044).
  if (!hasUserPageCustodyVersion(signed.webContentsId, signed.custodyVersion)) {
    log.info(`[x402:inject] tab custody changed; withholding the automatic payment for ${urlForLog}`);
    giveBackCharge(signed);
    return true;
  }
  if (!signed.charged || !signed.reservation) {
    log.warn(
      `[x402:inject] cap-authorized signature for ${urlForLog} carries no cap charge; ` +
      'withholding signature so cap accounting cannot be bypassed'
    );
    giveBackCharge(signed);
    return true;
  }
  // The cap as the core last reported it: revoked or expired since the
  // core charged it, the signature stays unsent.
  if (!getPermission(signed.origin, signed.chainId, signed.asset)) {
    log.warn(
      `[x402:inject] the cap ${urlForLog} was signed against has gone (authorizedBy=cap); ` +
      'withholding signature'
    );
    giveBackCharge(signed);
    return true;
  }
  return false;
}

function injectPaymentSignatureHandler(details) {
  if (pendingPayments.size === 0) return null;
  // Signatures that expired unsent go, and their charges back, on the
  // next request rather than only on the next stash.
  sweepExpiredPendingPayments();
  // Re-derive the retry key from THIS request's headers. Chromium
  // preserves them across the same-origin 307, so method + URL + Range
  // match what the detector computed and stashed.
  const key = computeRetryKey({
    webContentsId: details.webContentsId,
    method: details.method,
    url: details.url,
    range: getHeaderValue(details.requestHeaders, 'Range'),
  });
  const bucket = pendingPayments.get(key);
  if (!bucket || bucket.length === 0) return null;

  const signed = bucket.shift();
  clearTimeout(signed.timer);
  if (bucket.length === 0) pendingPayments.delete(key);

  // EIP-3009 carries its own validAfter/validBefore; facilitator would
  // reject a stale signature, but don't even attach it. It never went
  // out, so its charge goes back.
  if (signed.expiresAt && Date.now() > signed.expiresAt) {
    log.warn(`[x402:inject] pending signature expired for ${sanitizeUrlForLog(details.url)}; dropping`);
    giveBackCharge(signed);
    return null;
  }

  if (withholdAtInject(signed, sanitizeUrlForLog(details.url))) return null; // one-shot drop already happened via shift()

  // A cap's payment goes out only once the core accepts `sent` for it: the
  // cap it was charged to may have been revoked, or revoked and granted
  // again, since (`cap_changed`, cored 0.19.0), which the mirror can't see.
  if (signed.authorizedBy === AUTHORIZED_BY.CAP) return sendIfCapStands(signed, details);

  // From here the header goes out: its charge stays, whatever the server
  // answers, since the seller holds the signed authorization.
  if (signed.reservation) settlePayment(signed.reservation, 'sent', signed.origin);
  return attachPayment(signed, details);
}

/**
 * A cap's payment, at its retry: `x402.settle { sent }` first, and the
 * header attached only once the core accepts it. The core refuses it for a
 * cap revoked, or revoked and granted again, since the charge
 * (`cap_changed`): the reservation is spent there, the charge stays where
 * it was taken, and the header is withheld, as main's own store withheld
 * it (#1028). Any other failure to settle it withholds the header too (an
 * auto-pay goes out only on the core's word), and its charge is offered
 * back (`withheld`), which the core gives only for a reservation it still
 * holds.
 */
async function sendIfCapStands(signed, details) {
  const url = sanitizeUrlForLog(details.url);
  const key = typeof details.id === 'number' ? details.id : Symbol('request');
  const settling = { webContentsId: details.webContentsId, ended: false };
  settlingPayments.set(key, settling);
  let settled;
  try {
    settled = await settleSent(signed.reservation, signed.origin);
  } finally {
    if (settlingPayments.get(key) === settling) settlingPayments.delete(key);
  }
  const tabLeft = !hasUserPageCustodyVersion(signed.webContentsId, signed.custodyVersion);
  if (settled.sent && (settling.ended || tabLeft)) {
    // Its request, or its tab, ended while the core answered, or the tab
    // left the user's custody (#1044): the header
    // was never attached, so the seller holds nothing, and no record is
    // written. The core spent the reservation as `sent`, so the cap's
    // charge stays where it was taken (as for `cap_changed`); its history
    // slot goes back.
    releaseSlotOf(signed);
    log.warn(`[x402:inject] the request for ${url} ended, or its tab's custody changed, before its signature could be attached; nothing was sent`);
    return null;
  }
  if (settled.sent) return attachPayment(signed, details);
  if (settled.reason === 'cap_changed') {
    releaseSlotOf(signed);
    log.warn(`[x402:inject] the cap ${url} was charged to has changed since (cap_changed); withholding signature`);
  } else {
    log.warn(`[x402:inject] the core didn't accept the payment for ${url} as sent (${settled.reason}); withholding signature`);
    giveBackCharge(signed);
  }
  return null;
}

// Attach a pending signature to this request, and arm the receipt logger.
function attachPayment(signed, details) {
  // Arm the receipt logger by `details.id` — stable through to the
  // matching response. `webContentsId` rides along for cleanup-by-tab, and
  // the payment's history slot until its record takes it. An earlier
  // payment attached to the same request went out with no response seen
  // for it: it is recorded `no-receipt`, not dropped as unsent.
  finalizeAwaitingResponse(details.id, 'request reissued');
  awaitingResponse.set(details.id, {
    webContentsId: details.webContentsId,
    url: details.url,
    origin: signed.origin,
    chainId: signed.chainId,
    asset: signed.asset,
    amount: signed.amount,
    payTo: signed.payTo ?? null,
    fromAddress: signed.fromAddress ?? null,
    signedHeader: signed.header,
    authorizationNonce: authorizationNonceOf(signed.value),
    historySlot: signed.historySlot ?? null,
  });

  log.info(
    `[x402:inject] attaching ${signed.header} to ${sanitizeUrlForLog(details.url)}`
  );
  return {
    requestHeaders: {
      ...details.requestHeaders,
      [signed.header]: signed.value,
    },
  };
}

// === Installation ========================================================

function installX402Interception() {
  // Capture runs alongside inject on onBeforeSendHeaders; the consumer
  // (the detector on onHeadersReceived) doesn't read until the response
  // round-trips, so their relative order on the chain is irrelevant.
  // Capture is read-only and returns null — it does not interfere with
  // the inject handler that runs next.
  registerWebRequestHandler('onBeforeSendHeaders', 'x402-capture', captureRequestContextHandler);
  registerWebRequestHandler('onBeforeSendHeaders', 'x402-inject', injectPaymentSignatureHandler);
  registerWebRequestHandler('onHeadersReceived', 'x402-detect', detectPaymentRequiredHandler);
  registerWebRequestHandler('onHeadersReceived', 'x402-receipt', paymentResponseLoggingHandler);
  registerWebRequestHandler('onCompleted', 'x402-cleanup', clearRequestContextHandler);
  registerWebRequestHandler('onErrorOccurred', 'x402-cleanup', clearRequestContextHandler);
}

module.exports = {
  X402_HEADERS,
  AUTHORIZED_BY,
  sendToHost,
  requestManualApprovalForAutoPay,
  outgoingHeaderForVersion,
  installX402Interception,
  captureRequestContextHandler,
  clearRequestContextHandler,
  detectPaymentRequiredHandler,
  injectPaymentSignatureHandler,
  paymentResponseLoggingHandler,
  parsePaymentRequiredHeader,
  setPendingPayment,
  settlePendingPaymentsOnNavigation,
  navigationMark,
  navigationStarts,
  noteNavigationStart,
  navigatedAwaySince,
  pageSnapshotLeft,
  STALE_AUTO_PAY,
  SUPERSEDED_PAYMENT,
  EXPIRED_PAYMENT,
  getDetectedPayment,
  clearDetectedPayment,
  clearAllPendingPayments,
  clearAllDetectedPayments,
  clearAllAwaitingResponse,
  clearAllRequestContext,
  consumePendingUnlockResume,
  clearAllPendingUnlockResume,
  setPendingUnlockWait,
  hasPendingUnlockWait,
  settlePendingUnlockWait,
  clearAllPendingUnlockWaits,
  hasPendingApproval,
  getPendingApproval,
  settlePendingApproval,
  abortPendingApproval,
  abortPendingApprovalsForTab,
  clearAllPendingApprovals,
  claimApproval,
  isApprovalClaimed,
  releaseApprovalClaim,
  clearAllApprovalClaims,
  clearAllHostSenders,
  hostWindowIdOf,
  originKeyForUrl,
  cleanupWebContents,
};

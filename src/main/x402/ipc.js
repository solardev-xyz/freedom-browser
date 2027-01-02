/**
 * x402 IPC.
 *
 * Five channels driven by the wallet sidebar (running in the host
 * browser-shell webContents, NOT in the webview that hit the 402).
 * All channels that operate on a specific tab take `webContentsId`
 * explicitly — the sender is the sidebar, not the paying webview.
 * Reading a payment, approving it, declining it and resuming it after
 * an unlock are for the chrome window that hosts its tab alone: another
 * window's sidebar is refused, and its payment stays as it was.
 *
 *   x402:get-details(webContentsId) — return the parsed PaymentRequired
 *     the detector stashed for that webContents, plus asset metadata
 *     for amount formatting and the auto-pay state for cap rendering.
 *
 *   x402:approve({webContentsId, detectionId, selectedAcceptIndex?,
 *     grant?, confirmation}) — have the identity core sign the payment
 *     (`x402.authorize`, X402-2), stash the signed header for the
 *     dispatcher to inject, and re-issue the original navigation. The core
 *     signs nothing without `confirmation`: the 'x402-payment' token it
 *     minted through `wallet:confirm-signing` when the user pressed Pay,
 *     which it spends against exactly this detection, entry, account and
 *     grant, and it writes the per-origin allowance the token binds.
 *
 *   x402:cancel({webContentsId, detectionId?, navigate?}) — discard the
 *     detected payment and step the webview back one history entry (or
 *     about:blank if no back stack). `navigate: false` only discards.
 *     With `detectionId`, never while the tab holds another detection: a
 *     newer one (another page's 402 on the tab) is left, nothing
 *     navigates, and the answer says `stale`. Main navigates only while
 *     the tab is still on the page that asked, checked in the same step
 *     as the Back itself, and says so as `current`. The renderer marks the
 *     Back as a history traversal before it asks (dapp-x402.js `reject`).
 *
 *   x402:get-receipts({limit?}) — recent payments for the Payments tab.
 *
 *   x402:get-all-permissions / x402:revoke-permission — allowance UI,
 *     over the caps the identity core holds (caps.js); a revoke is the
 *     core's (`approval.revoke`).
 *
 *   x402:update-permission({origin, chainId, asset, capAmount?,
 *     windowSeconds?, token?}) — lowers an allowance's amount or shortens
 *     its window, through the core's narrowing (`x402.update`, cored
 *     0.19.0). Widening one needs the core's decision, a payment's token
 *     that binds the new cap (X402-2): anything not strictly narrower is
 *     refused. A new amount names the token its units were computed with
 *     (`token`), refused unless that is the wallet's now (freedom-core #784).
 *
 * Auto-pay (active cap covers the charge) doesn't go through these —
 * the detector calls signAndQueueRetry directly. See sign-flow.js.
 */

const { ipcMain, webContents } = require('electron');
const log = require('../logger');
const IPC = require('../../shared/ipc-channels');
const { getToken, getTokenKey } = require('../token-registry');
const { isVaultLockedError } = require('../wallet/vault-errors');
const {
  requestManualApprovalForAutoPay,
  getDetectedPayment,
  clearDetectedPayment,
  navigatedAwaySince,
  pageSnapshotLeft,
  STALE_AUTO_PAY,
  SUPERSEDED_PAYMENT,
  consumePendingUnlockResume,
  hasPendingUnlockWait,
  settlePendingUnlockWait,
  getPendingApproval,
  settlePendingApproval,
  claimApproval,
  isApprovalClaimed,
  releaseApprovalClaim,
  sendToHost,
} = require('./intercept');
const { guestHostedBy } = require('../wallet/agent-tab-custody');
const {
  revoke: revokePermission,
  revokeAllForOrigin,
  getAllPermissions,
  readOriginPermissions,
  narrow: narrowPermission,
} = require('./caps');
const paymentHistory = require('../payment-history');
const {
  signAndQueueRetry,
  isCapNotCoveredError,
  isCustodyChangedError,
  isPayerChangedError,
  assertPayableAccept,
  assertValidGrant,
} = require('./sign-flow');
const { tupleFromAccept, coverageForAccept } = require('./payment-utils');
const {
  KINDS: CONFIRM_KINDS,
  confirmationFor,
  discardConfirmation,
} = require('../wallet/signing-confirmation');
const { getBalancesWithCache, getAllBalances, clearBalanceCache } = require('../wallet/balance-service');
const { normalizeOrigin } = require('../../shared/origin-utils');

// Cancel fallback when the webview has no back history. `about:blank` is
// safe everywhere — the user gets an empty page and the address bar so
// they can navigate away.
const CANCEL_FALLBACK_URL = 'about:blank';

// Resolve the asset entry the sidebar uses to format the amount as
// e.g. "0.01 USDC" instead of "10000 of 0x8335…". Returns null when
// the asset isn't in the (strict) tokens allowlist. Caller passes the
// specific `accepts[]` entry being displayed (today: always position 0
// pre-chooser; WP-MA.2 plumbs the selected index through).
function lookupAsset(accept) {
  const tuple = tupleFromAccept(accept);
  if (!tuple) return null;
  return getToken(getTokenKey(tuple.chainId, tuple.asset)) ?? null;
}

// Sidebar consumes this to decide between "render Approve UI" vs
// "render Allow-extra UI" (over-cap branch is the same UX as 'none'
// today, but the sidebar surfaces the existing-but-insufficient cap
// for transparency). Takes the explicit accept entry being displayed —
// over-cap state belongs to that entry, not whichever entry is at
// position 0 of the requirements blob.
function autoPayStateFor(origin, accept) {
  if (!origin) return { kind: 'none' };
  const coverage = coverageForAccept(origin, accept);
  if (!coverage) return { kind: 'none' };
  return {
    kind: coverage.covers ? 'cover' : 'over-cap',
    remaining: coverage.remaining.toString(),
    capAmount: coverage.perm.capAmount,
    expiresAt: coverage.perm.expiresAt,
  };
}

// Per-entry shape the chooser renders: each accepts[] entry annotated
// with asset metadata + balance + fundability + per-entry auto-pay
// state. Caller resolves the origin once and passes it in (URL parse
// would otherwise repeat per entry). Balance comes from the wallet's
// balance-service shape: `balances[chainId:asset] = { raw, formatted,
// symbol, decimals }`. We surface `balance` to the renderer as the
// raw atomic-unit string so the chooser can render its own formatting.
function enrichAcceptForDisplay(accept, origin, balances) {
  const tuple = tupleFromAccept(accept);
  // `balanceKey` lets renderer-side reactive refresh look up balances
  // without re-deriving from the tuple shape — `applyFreshBalances`
  // treats `tuple` as opaque after we hand off.
  const balanceKey = tuple ? `${tuple.chainId}:${tuple.asset}` : null;
  const raw = balanceKey ? balances?.[balanceKey]?.raw : null;
  const balance = typeof raw === 'string' ? raw : null;
  let fundable = false;
  if (tuple && balance) {
    try { fundable = BigInt(balance) >= BigInt(tuple.amount); } catch { /* leave fundable=false */ }
  }
  return {
    accept,
    tuple,
    balanceKey,
    asset: lookupAsset(accept),
    balance,
    fundable,
    autoPay: autoPayStateFor(origin, accept),
  };
}

// Find the first index whose entry is fundable; falls back to 0 so the
// renderer always has a valid initial selection. The single-fundable
// rule (locked decision §2) means a chooser is hidden when only one
// row qualifies — the renderer picks that one even if it's not at 0.
function initialSelectionIndex(enrichedAccepts) {
  const idx = enrichedAccepts.findIndex((e) => e.fundable);
  return idx >= 0 ? idx : 0;
}

// Single source of truth for the `x402:balances-updated` event shape.
// Both the card-open background refresh and the user-initiated
// `x402:refresh-balances` handler dispatch through this, so the two
// surfaces can't drift on payload structure.
function broadcastBalances(webContentsId, address, balances) {
  sendToHost(webContentsId, 'x402:balances-updated', {
    webContentsId,
    address,
    balances: balances ?? {},
  });
}

function originKeyForUrl(url) {
  try {
    const parsed = new URL(url);
    return normalizeOrigin(parsed.origin === 'null' ? url : parsed.origin);
  } catch {
    return null;
  }
}

// Background-refresh broadcast: fire a balance refresh after
// x402:get-details serves the (cached) approval card data; when it
// lands, push to the host renderer so the chooser rows update
// fundability in place. Pinned-selection semantics live on the
// renderer side. Failures are logged and ignored — cached balances
// stay on screen and the user can hit the Refresh button on the
// insufficient-funds card if they need explicit re-fetch.
function refreshAndBroadcastBalances(webContentsId, address) {
  if (!address) return;
  getAllBalances(address)
    .then((balances) => {
      broadcastBalances(webContentsId, address, balances);
    })
    .catch((err) => {
      log.warn(`[x402:get-details] background balance refresh failed: ${err.message}`);
    });
}

// Main's `x402-cap-update` confirmation, refused (wallet-ipc.js): a cap is
// lowered through the core's narrowing, and raised only by a payment's
// token that binds the new cap (X402-2, X402-2b).
const CAP_EDIT_REFUSED =
  "An auto-pay cap can only be lowered here: to raise one, set a new cap when you approve a payment";

// What a window is told when it names a payment on a tab it doesn't host.
const NOT_THIS_WINDOW = 'This payment is not on a tab of this window';

/**
 * Which payment an approval names, from main's record (`x402:approve`, and
 * the approvals panel's prompt for it). The subresource path: the detector
 * is awaiting the approval Promise for this detectionId. The mainFrame
 * approval card: the tab-keyed detection, only while it still carries the
 * same detectionId.
 *
 * P1: a stale detectionId must NOT fall through to the tab-keyed record.
 * If A's card click arrives after B's 402 has superseded A in main, we
 * MUST refuse — falling through would sign B (whatever's currently in
 * detectedPayments[id]) and re-create the "approved A, paid B" race we
 * designed against.
 *
 * @returns {{ awaiting: object|null, record: object|null }}
 */
function approvalRecord(webContentsId, detectionId) {
  const awaiting = detectionId ? getPendingApproval(detectionId) : null;
  if (awaiting) {
    return {
      awaiting,
      record: { webContentsId: awaiting.webContentsId, url: awaiting.url, requirements: awaiting.requirements },
    };
  }
  if (detectionId) {
    const stored = getDetectedPayment(webContentsId);
    // A page's own payment only: a subresource is approved only while its
    // fetch waits for the decision (above). Its record outliving the wait
    // (refused, aborted) is never approvable (#1599).
    if (stored && stored.detectionId === detectionId && !isSubresource(stored)) {
      return {
        awaiting: null,
        record: {
          webContentsId,
          url: stored.url,
          requirements: stored.requirements,
          // Defence in depth: a cap tag rides through so the inject
          // handler still withholds on a raced-over cap.
          authorizedBy: stored.authorizedBy,
        },
        stored,
      };
    }
  }
  return { awaiting: null, record: null };
}

// A subresource's payment, as the detector tells them (a record with no kind
// is a page's).
const isSubresource = (record) => Boolean(record?.resourceType) && record.resourceType !== 'mainFrame';

const PAGE_LEFT_ERROR = 'Not paid: the tab left the page that asked for this payment';
const SUPERSEDED_ERROR = 'Approval is stale — the detection has been superseded';

/**
 * A page's own payment (its tab-keyed record) whose tab has left that page
 * since its 402 (`navigatedAwaySince`): no longer the page's to pay. Its
 * record goes, while it is still the tab's, so it is offered to nobody
 * again (#1599).
 */
function pageLeftBy(webContentsId, stored) {
  if (!stored || stored.resourceType !== 'mainFrame' || !navigatedAwaySince(webContentsId, stored, stored.navigationMark)) {
    return false;
  }
  if (getDetectedPayment(webContentsId) === stored) clearDetectedPayment(webContentsId);
  return true;
}

/**
 * A held request (`awaiting`) whose page was left since its 402: no longer
 * the page's to pay, so nothing is asked of the user for it. Its wait ends
 * refused, and its fetch unpaid (#1599).
 */
function heldPageLeft(awaiting) {
  if (!awaiting || !navigatedAwaySince(awaiting.webContentsId, awaiting, awaiting.navigationMark)) return false;
  settlePendingApproval(awaiting.detectionId, { approved: false });
  return true;
}

/** An allowance granted with a payment, as the panel shows it: none, or a whole cap and window. */
function grantOf(grant) {
  if (grant === undefined || grant === null) return null;
  if (
    typeof grant !== 'object' ||
    Array.isArray(grant) ||
    typeof grant.capAmount !== 'string' ||
    !/^\d{1,78}$/.test(grant.capAmount) ||
    !Number.isSafeInteger(grant.windowSeconds) ||
    grant.windowSeconds <= 0
  ) {
    throw new Error('Invalid auto-pay allowance');
  }
  return { capAmount: grant.capAmount, windowSeconds: grant.windowSeconds };
}

/**
 * The payment a chrome's Pay names, as main holds it, for the approvals
 * panel's prompt (freedom-core design 0011, APS-5): the detection's tab,
 * URL and the `accepts[]` entry at the chosen index from main's record,
 * never the chrome's copy of them, with the allowance the card grants with
 * it. Refused, with nothing asked, as `x402:approve` would refuse it: a
 * stale or unknown detection, a tab another window hosts, a payment
 * already approved, no entry at that index, or a malformed allowance.
 * The `x402-payment` token the panel's approval mints binds exactly this,
 * and `x402:approve` rebuilds it from the same record.
 *
 * @param {object} sender the chrome webContents asking
 * @param {{ webContentsId: number, detectionId: string, acceptIndex?: number, grant?: object }} payload
 */
function paymentApprovalRequest(sender, payload = {}, { asset } = {}) {
  return paymentApproval(sender, payload, { asset }).request;
}

/**
 * The token an x402 entry is paid in (`tuple`, main's reading of its own
 * record's entry: chain and contract) is still `asset`, the one the card
 * computed its figures and the allowance's atomic cap with (chain,
 * address, decimals, symbol), in the wallet's snapshot now; or the
 * `ASSET_CHANGED` refusal is thrown (freedom-core #784). A V1 entry, which
 * takes no allowance, has no token of the list to name (`tuple` null).
 */
function assertPaymentAsset(tuple, asset) {
  if (!tuple) return;
  const { assetCurrent, assetChangedError } = require('../token-registry');
  if (!assetCurrent(asset, { chainId: tuple.chainId, contract: tuple.asset })) throw assetChangedError();
}

/**
 * `paymentApprovalRequest`'s request, with `assetCheck`: the same check of
 * the card's token against main's own entry, to run again right before the
 * prompt is shown, while it is up and right before its token is minted
 * (wallet-approvals.js `confirm`; Codex on freedom-browser #1663, B1).
 */
function paymentApproval(sender, payload = {}, { asset } = {}) {
  const detectionId = payload?.detectionId;
  const { awaiting, record, stored } = approvalRecord(payload?.webContentsId, detectionId);
  // Refused as `x402:approve` refuses them, with its codes: the card hands
  // over to the tab's own payment now (dapp-x402.js, #1599).
  if (pageLeftBy(payload?.webContentsId, stored) || heldPageLeft(awaiting)) {
    throw Object.assign(new Error(PAGE_LEFT_ERROR), { code: STALE_AUTO_PAY });
  }
  if (!record) {
    // One already approved (its wait settled): said so, not as replaced.
    if (detectionId && isApprovalClaimed(detectionId)) throw new Error('This payment has already been approved');
    if (detectionId) throw Object.assign(new Error(SUPERSEDED_ERROR), { code: SUPERSEDED_PAYMENT });
    throw new Error('No pending x402 payment to approve');
  }
  if (!guestHostedBy(sender, record.webContentsId)) throw new Error(NOT_THIS_WINDOW);
  if (isApprovalClaimed(detectionId)) throw new Error('This payment has already been approved');
  const acceptIndex = payload.acceptIndex ?? 0;
  const accept = Number.isInteger(acceptIndex) && acceptIndex >= 0 ? record.requirements?.accepts?.[acceptIndex] : undefined;
  if (!accept) throw new Error('No such payment option for this payment');
  // Refused as sign-flow.js refuses them before the core is asked (#1589,
  // #1590), by the requirements' version: a V2 entry off EIP-155 or outside
  // the token list, and an allowance that is no valid cap for this charge
  // (none is, on a V1 entry).
  const version = record.requirements?.x402Version;
  const tuple = assertPayableAccept(accept, version);
  // The token the card computed its figures with, and the allowance's
  // atomic cap (`asset`: chain, address, decimals), is the wallet's for
  // this entry now, or nothing is asked (freedom-core #784).
  const assetCheck = () => assertPaymentAsset(tuple, asset);
  assetCheck();
  const grant = grantOf(payload.grant);
  if (grant) assertValidGrant(grant, tuple, version);
  return {
    request: {
      webContentsId: record.webContentsId,
      detectionId,
      url: record.url,
      acceptIndex,
      accept,
      grant,
    },
    assetCheck,
  };
}

const CAP_ASSET_CHANGED =
  "This token's details changed since the cap was shown, so the cap was not changed. Check it again.";

/**
 * The account the identity core has active, and its address, from one
 * answer (`accounts.resolve {}`, freedom-browser #1566): `{ index, address }`
 * (the vault's key for an unlocked vault account, the record's otherwise),
 * or null when the core can't name one account there (two records at the
 * index, accounts it can't read now) or names no address. A record the list
 * lacks at the active index is asked for by that index, so the address is
 * always that index's (Codex's review of #1566 after the 0.48.0 merge).
 */
async function activePayer(label) {
  const resolve = require('../wallet/account-resolve');
  try {
    const { accounts, activeIndex } = await resolve.resolveAll();
    if (!Number.isSafeInteger(activeIndex) || activeIndex < 0) return null;
    const here = accounts.filter((entry) => entry?.index === activeIndex);
    let account = null;
    if (here.length === 1 && here[0].duplicate !== true && here[0].shadowed !== true) account = here[0];
    else if (here.length === 0) ({ account } = await resolve.resolveIndex(activeIndex));
    const address = account?.address ?? account?.recorded_address;
    return typeof address === 'string' && address ? { index: activeIndex, address } : null;
  } catch (err) {
    log.warn(`[x402:${label}] active account lookup failed: ${err.message}`);
    return null;
  }
}

function registerX402Ipc() {
  // The tab-scoped handlers accept an explicit `webContentsId` from the
  // sidebar (which is the host webContents and doesn't know which
  // webview the 402 came from). Only x402:refresh-balances, which acts on
  // no payment, also falls back to `event.sender.id`.
  //
  // Every handler that acts on a payment (x402:get-details, x402:approve,
  // x402:reject, x402:cancel, x402:resume-unlock) serves only the chrome
  // window that hosts the payment's tab (`guestHostedBy`), and only while
  // that tab lives: the sender policy admits any Freedom chrome renderer,
  // and one window must not read, pay, decline, navigate or resume the
  // payment on another window's card. A refused call changes nothing: the
  // payment stays pending for its own window. A renderer can still act on
  // payments on its own window's tabs (approving one with a token it
  // minted for it).
  ipcMain.handle(IPC.X402_GET_DETAILS, async (event, args = {}) => {
    // When detectionId is provided, the lookup is strict — refusing to
    // serve a different detection's data avoids "user sees A's details
    // but actually approves B" if a newer 402 replaced the map slot
    // between the event and this round-trip. Falls back to the
    // tab-keyed entry only when the tab-keyed entry's detectionId still
    // matches the request (mainFrame approval-card path).
    //
    // When detectionId is not provided (legacy / mainFrame callers
    // that haven't been updated), fall back to the tab-keyed entry.
    const { detectionId } = args;
    let id = args.webContentsId;

    let detected;
    if (detectionId) {
      detected = getPendingApproval(detectionId);
      if (detected) {
        id = detected.webContentsId;
      } else {
        const stored = getDetectedPayment(id);
        // A subresource's record without its wait is no payment to offer
        // (`approvalRecord`, #1599).
        if (stored && stored.detectionId === detectionId && !isSubresource(stored)) {
          detected = stored;
        }
      }
      if (!detected) {
        return { success: false, error: 'No pending x402 payment for this detectionId' };
      }
    } else {
      detected = getDetectedPayment(id);
      // The tab's subresource payment only while its fetch still waits.
      if (detected && isSubresource(detected) && !(detected.detectionId && getPendingApproval(detected.detectionId))) {
        detected = null;
      }
      if (!detected) {
        return { success: false, error: 'No pending x402 payment for this tab' };
      }
    }
    if (!guestHostedBy(event.sender, id)) {
      return { success: false, error: NOT_THIS_WINDOW };
    }

    // Resolve origin + active address once for the whole enrichment
    // pass. Vault-locked / no-active-wallet → null address → balance
    // fields come back as null and the renderer paints a "balance
    // unknown" state until the post-paint refresh lands.
    const origin = originKeyForUrl(detected.url);
    // The payer the card is enriched for, said with the answer: Pay names it
    // to main, which asks for nothing on another account (#1599). The
    // account the core has active and its address, from one answer
    // (`activePayer`, freedom-browser #1566); none when the core can't name
    // one account there, and the card is read again.
    const account = await activePayer('get-details');
    const address = account?.address ?? null;

    let balances = {};
    if (address) {
      try {
        const result = await getBalancesWithCache(address, false);
        balances = result?.balances ?? {};
      } catch (err) {
        log.warn(`[x402:get-details] balance lookup failed: ${err.message}`);
      }
    }

    // Still the payment it was read for, after the waits above: a fetch
    // refused, or a record replaced or retired, meanwhile is offered to
    // nobody (#1599).
    const stillHeld =
      getPendingApproval(detected.detectionId) === detected ||
      (getDetectedPayment(id) === detected && (!isSubresource(detected) || Boolean(getPendingApproval(detected.detectionId))));
    if (!stillHeld) {
      return { success: false, error: 'This payment is no longer pending' };
    }

    const accepts = (detected.requirements?.accepts ?? []).map((accept) =>
      enrichAcceptForDisplay(accept, origin, balances)
    );

    // Kick a balance refresh in the background so the chooser can
    // update fundability in place once it lands. Awaiting would delay
    // the approval card open; the cached balances are good-enough for
    // initial paint. The seller's facilitator is the settlement-time
    // correctness gate — if our cached balance was stale and signing
    // succeeds against insufficient funds, the response logger writes
    // a `failed` payment-history row. Users with reason to believe the
    // cache is stale (just bridged / received) can force-fetch via the
    // Refresh button on the insufficient-funds card.
    refreshAndBroadcastBalances(id, address);

    // Legacy single-accept fields kept for the not-yet-migrated
    // renderer; WP-MA.2 will read everything from `accepts[]`. Once
    // the renderer migrates these can be dropped. Pull from the
    // already-enriched accepts[0] to avoid duplicate token-registry
    // lookups.
    const head = accepts[0];
    return {
      success: true,
      url: detected.url,
      requirements: detected.requirements,
      detectionId: detected.detectionId ?? detectionId ?? null,
      // The detection's own kind (a page's 402, or a subresource's): a card
      // offered for the tab's newer detection answers it as itself (#1599).
      resourceType: detected.resourceType ?? null,
      accepts,
      initialSelectionIndex: initialSelectionIndex(accepts),
      account,
      asset: head?.asset ?? null,
      autoPay: head?.autoPay ?? { kind: 'none' },
    };
  });

  // Gated by a signing confirmation (O-7), like the wallet's other
  // signing handlers. The card mints an 'x402-payment' token through
  // `wallet:confirm-signing` when the user presses Pay, for the payment
  // as it shows it; this handler rebuilds that binding from main's own
  // record of the detection named (its tab, detectionId and URL, and the
  // `accepts[]` entry at the chosen index), with the active account and
  // the grant passed, and signs only if the token matches exactly. A
  // token is single use, lives two minutes and is burnt by any call that
  // presents it. A detection without a detectionId was never put on a
  // card (an allowance covered it) and can't be approved here. Auto-pay
  // within an allowance doesn't come through this handler: the detector
  // evaluates the cap in main and signs (intercept.js).
  //
  // Only the window hosting the payment's tab can approve it, and each
  // detection is approved once: the token that checks out claims it in
  // the same turn, before anything is settled or signed, and any later
  // approval of it is refused with its token burnt — a second token
  // minted for the same card included, while the first sign is on the
  // device or after. A failed sign that queued nothing hands the claim
  // back for the retry the card offers (below, and the detector's loop).
  ipcMain.handle(IPC.X402_APPROVE, async (event, args = {}) => {
    const id = args.webContentsId;
    const { detectionId, grant, selectedAcceptIndex, confirmation } = args;

    // The account that signs is the one the token was minted for: the
    // active account as the core has it (Codex's eighth look at #1566),
    // asked first, so the record's check and its claim below stay in one
    // turn. Accounts the core can't read now pay nothing.
    let walletIndex;
    try {
      walletIndex = await require('../wallet/account-resolve').resolveActiveIndex();
    } catch (err) {
      discardConfirmation(confirmation);
      if (!require('../wallet/account-resolve').isAccountRefusal(err)) return { success: false, error: err.message, code: err.code };
      return { success: false, error: "Freedom couldn't read the wallet's accounts right now, so nothing was paid. Try again." };
    }

    // Which payment this approves, from main's record (`approvalRecord`):
    // the WP7.1 subresource path's awaiting detection, or the mainFrame
    // card's tab-keyed one, never a stale detection's successor.
    const { awaiting, record, stored } = approvalRecord(id, detectionId);
    // A payment whose tab has left its page (a navigation started or
    // committed since the 402, the panel up meanwhile): nothing is asked or
    // signed, and the old detection, or the held request, goes, so it isn't
    // offered again (#1599).
    if (pageLeftBy(id, stored) || heldPageLeft(awaiting)) {
      discardConfirmation(confirmation);
      return { success: false, code: STALE_AUTO_PAY, error: PAGE_LEFT_ERROR };
    }
    if (!record) {
      discardConfirmation(confirmation);
      // Another 402 on its tab replaced it before it was signed (or it
      // ended): said with its code, so the card hands over to the tab's own
      // payment now rather than offering Pay again on one that can't be
      // paid (#1599).
      // One already approved (its wait settled) is said so, not as replaced.
      if (detectionId && isApprovalClaimed(detectionId)) {
        return { success: false, error: 'This payment has already been approved' };
      }
      return detectionId
        ? { success: false, code: SUPERSEDED_PAYMENT, error: SUPERSEDED_ERROR }
        : { success: false, error: 'No pending x402 payment to approve' };
    }
    if (!guestHostedBy(event.sender, record.webContentsId)) {
      discardConfirmation(confirmation);
      return { success: false, error: NOT_THIS_WINDOW };
    }
    if (isApprovalClaimed(detectionId)) {
      discardConfirmation(confirmation);
      return { success: false, error: 'This payment has already been approved' };
    }

    const acceptIndex = selectedAcceptIndex ?? 0;
    const accept = Number.isInteger(acceptIndex) && acceptIndex >= 0
      ? record.requirements?.accepts?.[acceptIndex]
      : undefined;
    if (!accept) {
      discardConfirmation(confirmation);
      return { success: false, error: 'No such payment option for this payment' };
    }

    // The active account read above, handed down so the signature can't
    // use another. The token is read as the core binds it, from main's
    // record; the core spends it at the payment's `x402.authorize`, against
    // what it binds.
    let held;
    try {
      held = confirmationFor(confirmation, CONFIRM_KINDS.X402_PAYMENT, walletIndex, {
        webContentsId: record.webContentsId,
        detectionId,
        url: record.url,
        acceptIndex,
        accept,
        grant,
      });
    } catch (err) {
      return { success: false, error: err.message, code: err.code };
    }
    // Checked as unclaimed above, in this same turn: nothing in between
    // awaits, so no other approval can have claimed it since.
    claimApproval(detectionId, record.webContentsId);

    // Subresource: settle the detector's pending approval (it signs +
    // 307s). Returns `pending: true` so the renderer keeps the card in
    // "Signing..." state and waits for the x402:approval-result event —
    // the actual sign happens inside the detector after this IPC
    // returns. The entry, account and grant confirmed ride through on
    // the decision so the detector signs exactly those.
    if (awaiting) {
      settlePendingApproval(detectionId, {
        approved: true,
        grant,
        selectedAcceptIndex: acceptIndex,
        walletIndex,
        confirmation: held,
      });
      return { success: true, pending: true };
    }

    try {
      // Manual approve path (mainFrame) — user clicked Pay on the
      // sidebar card. `pendingUnlockResume` is intentionally NOT
      // consumed here; that token is dedicated to the locked-vault
      // auto-pay flow and only X402_RESUME_UNLOCK touches it. Mixing
      // the two would let a click on B's approval card consume A's
      // resume token and sign A.
      //
      // signAndQueueRetry reads the tab-keyed detection synchronously,
      // in this same turn, so it signs the record checked above. Pay
      // click never blocks on a balance RPC — fundability gating is the
      // chooser's job (cached balances) and the seller's facilitator is
      // the real settlement-time gate.
      await signAndQueueRetry(id, {
        authorizedBy: record.authorizedBy,
        confirmation: held,
        walletIndex,
      });
      return { success: true };
    } catch (err) {
      // The card offers Pay again after a failed sign. While the detection
      // is still the tab's current one it was never signed (the sign
      // clears it as it queues the signature), so it can be approved
      // again; one that has since gone or been replaced keeps the claim.
      if (getDetectedPayment(id)?.detectionId === detectionId) {
        releaseApprovalClaim(detectionId);
      }
      // Vault locked / unparseable URL / the core's refusal all surface
      // verbatim so the sidebar can prompt the right next step.
      return { success: false, error: err.message, ...(err.code ? { code: err.code } : {}) };
    }
  });

  ipcMain.handle(IPC.X402_REJECT, async (event, args = {}) => {
    // Subresource approval-card reject. Settles the pending Promise with
    // approved:false; the detector returns null and the page sees the
    // 402. mainFrame paywall cancel still goes through X402_CANCEL.
    //
    // Judged by the awaiting detection's own tab: the caller names only
    // the detection. Another window's refusal leaves it awaiting.
    const { detectionId } = args;
    if (!detectionId) {
      return { success: false, error: 'detectionId required' };
    }
    const awaiting = getPendingApproval(detectionId);
    if (!awaiting) {
      return { success: true, settled: false };
    }
    if (!guestHostedBy(event.sender, awaiting.webContentsId)) {
      return { success: false, error: NOT_THIS_WINDOW };
    }
    const settled = settlePendingApproval(detectionId, { approved: false });
    return { success: true, settled };
  });

  ipcMain.handle(IPC.X402_RESUME_UNLOCK, async (event, args = {}) => {
    // Two resume shapes converge here: (1) subresource — settle the
    // wait, the detector's closure retries sign + 307 inline; (2)
    // mainFrame — consume the resume token and dispatch via
    // signAndQueueRetry (closure is gone). Discard any orphan resume
    // token alongside the wait — they pair to different paths and a
    // surviving token would be consumed by a stale future call.
    //
    // Both are keyed by the tab, so the tab named is the one judged.
    // Another window's call leaves the wait and the token in place.
    //
    // Neither shape pays from the cap for a tab that has gone into Agent
    // custody while the payment was held, back with the user or not (#1044).
    // Both reach sign-flow with nothing awaited on the way (the wait's
    // detector resumes in a microtask), and sign-flow reads custody again
    // there, before it charges the cap or opens the vault. The wait and the
    // token are spent either way: the subresource goes to the approval card
    // in the detector, and the paywall's card shows below.
    const id = args.webContentsId;
    if (!guestHostedBy(event.sender, id)) {
      return { success: false, error: NOT_THIS_WINDOW };
    }
    if (hasPendingUnlockWait(id)) {
      consumePendingUnlockResume(id);
      settlePendingUnlockWait(id);
      return { success: true };
    }
    let resume = null;
    try {
      resume = consumePendingUnlockResume(id);
      if (!resume) {
        return { success: false, error: 'No pending unlock-resume for this tab' };
      }
      await signAndQueueRetry(id, {
        detection: resume.detection,
        authorizedBy: resume.authorizedBy,
      });
      return { success: true };
    } catch (err) {
      // The tab left the page that asked while the vault was locked (a
      // navigation started or committed since its 402, another page's 402):
      // nothing was paid, and nothing is asked or reloaded over the page it
      // is on now, whatever the core answered (#1599).
      const left = err?.code === STALE_AUTO_PAY || (resume && pageSnapshotLeft(id, resume.detection));
      if (left) {
        log.info(`[x402:resume-unlock] not paid: the tab left the page (${err?.message || 'navigated'})`);
      } else if ((isCustodyChangedError(err) || isPayerChangedError(err)) && resume) {
        // The tab left the user's custody while the vault was locked, or
        // another account is active than the one the payment first tried:
        // nothing was charged or signed, and the card asks for this very
        // charge, a new decision (a reload could pay it from the cap once
        // the user has the tab back) (#1599).
        requestManualApprovalForAutoPay(id, resume.detection);
      } else if (isCapNotCoveredError(err) && resume?.detection?.url) {
        // The cap no longer covers it (spent while the vault was locked).
        // Loading the page again brings its 402 back, which now goes to the
        // approval card.
        webContents.fromId(id)?.loadURL(resume.detection.url).catch((navErr) => {
          log.error(`[x402:resume-unlock] reload failed: ${navErr.message}`);
        });
      } else if (resume && !isVaultLockedError(err)) {
        // Any other failure but a vault that locked again hands the charge
        // to the approval card, so a failed auto-payment is never silent
        // (#1590).
        requestManualApprovalForAutoPay(id, resume.detection);
      }
      return { success: false, error: err.message, ...(err.code ? { code: err.code } : {}) };
    }
  });

  // Renderer-initiated balance refresh — user clicked "Refresh
  // balances" on the insufficient-funds card because they think the
  // cached state is stale (just bridged / received / etc.). Bypass
  // the 30s in-memory cache so the user's deliberate request actually
  // hits the chain, then broadcast `x402:balances-updated` so the
  // open card reactively re-renders fundability. Awaits the fetch
  // before resolving so the broadcast is guaranteed to have landed
  // (Electron IPC is ordered per channel) by the time the renderer
  // gets `{success: true}` back — the caller's `finally` block that
  // re-enables the button runs only after the card has already
  // re-rendered.
  ipcMain.handle(IPC.X402_REFRESH_BALANCES, async (event, args = {}) => {
    const id = args.webContentsId ?? event.sender.id;
    try {
      // The same account the card's details name (`activePayer`).
      const address = (await activePayer('refresh-balances'))?.address ?? null;
      if (!address) return { success: false, error: 'No active wallet' };
      clearBalanceCache(address);
      const balances = await getAllBalances(address);
      broadcastBalances(id, address, balances);
      // The account read: a card read for another one reads itself again
      // (dapp-x402.js, #1599).
      return { success: true, address };
    } catch (err) {
      log.warn(`[x402:refresh-balances] failed: ${err.message}`);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.X402_CANCEL, async (event, args = {}) => {
    // Clears the tab's detection and may navigate the tab, so another
    // window's call is refused before either: the detection stays.
    const id = args.webContentsId;
    if (!guestHostedBy(event.sender, id)) {
      return { success: false, error: NOT_THIS_WINDOW };
    }
    // The card's own detection only: a Reject on an older card never ends
    // the tab's newer detection, nor steps its page back (#1599).
    const current = getDetectedPayment(id);
    if (args.detectionId != null && current && (current.detectionId ?? null) !== args.detectionId) {
      return { success: false, stale: true, error: 'This payment is no longer the page\'s' };
    }
    // Navigating needs positive evidence that the tab is still on the page
    // that asked: its detection, still there, with no commit past its own
    // 402 since (`navigatedAwaySince`). Without it the detection is still
    // cleared, and nothing navigates (#1599).
    const onItsPage =
      Boolean(current) && current.resourceType === 'mainFrame' && !navigatedAwaySince(id, current, current.navigationMark);
    clearDetectedPayment(id);
    // The check above and the Back below are one step: nothing awaits in
    // between, so no commit or start can land after the check and have the
    // Back leave it (#1599). The renderer counted the Back as a history
    // traversal before it asked (dapp-x402.js `reject`).
    if (args.navigate === false) return { success: true, current: onItsPage };
    if (!onItsPage) return { success: true, current: false };
    const wc = webContents.fromId(id);
    if (!wc) return { success: true, current: true };
    if (wc.canGoBack && wc.canGoBack()) {
      wc.goBack();
    } else {
      wc.loadURL(CANCEL_FALLBACK_URL).catch((err) => {
        log.error(`[x402:cancel] fallback navigation failed: ${err.message}`);
      });
    }
    return { success: true, current: true };
  });

  ipcMain.handle(IPC.X402_GET_ALL_PERMISSIONS, async () => {
    return { success: true, permissions: getAllPermissions() };
  });

  // One site's caps, said whether they could be read (`readOriginPermissions`):
  // a failed Disconnect shows what still stands, or that it can't tell.
  ipcMain.handle(IPC.X402_READ_PERMISSIONS, async (_event, { origin } = {}) => readOriginPermissions(origin));

  // Legacy x402-only receipts channel. Now a thin alias over the unified
  // payment-history store; new callers should use the `payments:*` IPC.
  // The chrome's read, relayed to the core, which keeps the history
  // (design 0013, PRF-6(c)); a core that can't answer is a failure.
  ipcMain.handle(IPC.X402_GET_RECEIPTS, async (_event, { limit } = {}) => {
    try {
      return {
        success: true,
        receipts: await paymentHistory.getRecent(
          { kind: paymentHistory.KINDS.X402, limit },
          'chrome'
        ),
      };
    } catch (err) {
      log.error(`[x402] receipts read failed: ${err.message}`);
      return { success: false, error: err.message };
    }
  });

  // A revoke narrows: the core's (`approval.revoke`, as the chrome).
  ipcMain.handle(IPC.X402_REVOKE_PERMISSION, async (_event, { origin, chainId, asset } = {}) => {
    try {
      await revokePermission(origin, chainId, asset);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle(IPC.X402_REVOKE_ALL_FOR_ORIGIN, async (_event, { origin } = {}) => {
    try {
      await revokeAllForOrigin(origin);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // A cap's amount and window are the identity core's (X402-2): main writes
  // neither. The pane lowers one through the core's narrowing (`x402.update`,
  // as the chrome), which needs no confirmation: it can only take auto-pay
  // away. Widening one needs the core's decision, a payment's `x402-payment`
  // token that binds the new cap, which replaces main's `x402-cap-update`
  // token. A change that isn't strictly narrower is refused here, unasked,
  // and by the core (`forbidden`), with nothing written.
  //
  // A new amount names the token the editor computed its atomic units with
  // (`token`: chain, address, decimals, symbol): main narrows only while
  // that is the wallet's token at the cap's own chain and asset, checked
  // right before the core is asked, or refuses with ASSET_CHANGED and the
  // pane reads the caps again (freedom-core #784; Codex on
  // freedom-browser #1663, B5). A shorter window carries no amount.
  ipcMain.handle(IPC.X402_UPDATE_PERMISSION, async (_event, { origin, chainId, asset, capAmount, windowSeconds, token } = {}) => {
    try {
      if (capAmount !== undefined) {
        const { assetCurrent, assetChangedError } = require('../token-registry');
        const contract = typeof asset === 'string' ? asset : '';
        if (!assetCurrent(token, { chainId, contract })) throw assetChangedError(CAP_ASSET_CHANGED);
      }
      const reply = await narrowPermission(origin, chainId, asset, { capAmount, windowSeconds });
      return reply?.saved === false ? { success: true, saved: false } : { success: true };
    } catch (err) {
      return { success: false, error: err.message, ...(err.code ? { code: err.code } : {}) };
    }
  });
}

module.exports = {
  registerX402Ipc,
  paymentApproval,
  paymentApprovalRequest,
  CAP_EDIT_REFUSED,
};

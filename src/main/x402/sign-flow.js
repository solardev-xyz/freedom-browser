/**
 * Shared "sign + queue retry" flow.
 *
 * Two call sites:
 *   - Auto-pay path in the detector, fired when an active cap covers
 *     the charge — silent, no UI.
 *   - The x402:approve IPC handler, fired when the user clicks Approve
 *     in the sidebar.
 *
 * Both want the same sequence: pick up the latest detected payment
 * for the webContents, have the identity core authorize and sign it
 * (`x402.authorize`, freedom-core design 0012 "x402"; X402-2), stash the
 * signed header for the dispatcher to inject, then re-issue the original
 * navigation. The core checks the `x402-payment` token or the cap, charges
 * a cap before it signs, writes the cap a payment grants, and builds the
 * payment byte for byte as `@x402/evm` builds it, with the account's vault
 * key. Main signs no x402 payment itself with a key. A Ledger or phone
 * account takes the core's device path: `x402.authorize { device }` checks
 * the token or charges the cap and gives the typed data to sign. A phone
 * signs it through its core job (`phone.job`), and `x402.settle {
 * reservation, signature }` checks the phone's signature and gives the
 * payment (cored 0.19.0, freedom-core #392). A Ledger (freedom-core design
 * 0016, "x402 from a Ledger account", D2 option A; LDG-3's PR 9) sends
 * main's clock with it (`now_s`), checks the core's typed data against
 * main's own rebuild before anything reaches the device, and has the core
 * sign main's copy on its device lane through main's relay (`x402.settle {
 * reservation, typed_data }`); it never takes the `{ signature }` form.
 * Extracting here keeps that sequence in one place and dodges a circular
 * ipc.js ↔ intercept.js dependency.
 */

const crypto = require('crypto');
const { webContents } = require('electron');
const { TypedDataEncoder } = require('ethers');
const log = require('../logger');
const { getActiveWalletIndex, getWalletRecord } = require('../identity-manager');
const accountResolve = require('../wallet/account-resolve');
const { normalizeOrigin } = require('../../shared/origin-utils');
const {
  X402_HEADERS,
  AUTHORIZED_BY,
  outgoingHeaderForVersion,
  getDetectedPayment,
  clearDetectedPayment,
  setPendingPayment,
  sendToHost,
  hostWindowIdOf,
  navigationMark,
  navigatedAwaySince,
  STALE_AUTO_PAY,
} = require('./intercept');
const { runInWindow } = require('../windows/request-window');
const { withHashOnlyTarget } = require('../wallet/ledger/hash-only-warning');
const {
  authorize: authorizePayment,
  settle: settlePayment,
  settleSignature,
  settleTypedData,
  rereadCaps,
} = require('./caps');
const { checkLedgerAuthorization, nonceOf } = require('./ledger-authorization');
const { tupleFromAccept } = require('./payment-utils');
const { getToken, getTokenKey, getTokens } = require('../token-registry');
const { holdIfCovered, releaseHold, awaitSpend } = require('./cap-holds');
const { createLedgerError } = require('../wallet/ledger/errors');
const {
  hasUserPageCustodyVersion,
  isAgentPageId,
  userPageCustodyVersion,
} = require('../wallet/agent-tab-custody');
const { withVaultAccount } = require('../wallet/vault-access');
const { discardConfirmation } = require('../wallet/signing-confirmation');
const { reserveHistorySlot, releaseHistorySlot } = require('../payment-history');

// An auto-pay whose cap no longer covers it, at the moment it would be
// signed: nothing is signed, and the charge goes to the approval card.
const CAP_NOT_COVERED = 'X402_CAP_NOT_COVERED';
// An auto-pay whose tab left the user's custody since its request started
// (#1044), with the Agent still or back with the user: nothing is signed,
// and the charge goes to the approval card, never to the cap again.
const CUSTODY_CHANGED = 'X402_CUSTODY_CHANGED';
// Too many x402 records wait to land in the payment history, which the
// identity core keeps (design 0013, PRF-6(c)): nothing more is signed, so
// no money leaves without a place in the history.
const PAYMENT_HISTORY_FULL = 'X402_PAYMENT_HISTORY_FULL';
// An auto-pay that waited (for an unlock, say) and finds another account
// active than the one it first tried to pay from: nothing is asked or
// signed, and the charge goes to the approval card for a new decision, never
// to the cap from the other account (#1599).
const PAYER_CHANGED = 'X402_PAYER_CHANGED';

function capNotCoveredError(message = "This payment is no longer within the site's auto-pay allowance") {
  const err = new Error(message);
  err.code = CAP_NOT_COVERED;
  return err;
}

function custodyChangedError() {
  const err = new Error('Tab control changed. This payment needs a fresh approval.');
  err.code = CUSTODY_CHANGED;
  return err;
}

// An allowance pays only for a live tab the user controls, and has
// controlled without a break since the request that met the paywall
// started (`custodyVersion`, stamped then; #1044). Detection reads custody
// as the 402 arrives (intercept.js); an auto-pay is signed later, after an
// unlock the user may take minutes over, or a confirmation on a hardware
// wallet, and the tab can have gone into Agent custody meanwhile. So
// custody is read again as the auto-pay is charged and signed. Nothing is
// signed for a tab that left the user's, as at detection, and the charge
// goes to the approval card.
function refuseUnlessUserTab(webContentsId, custodyVersion) {
  if (!hasUserPageCustodyVersion(webContentsId, custodyVersion)) throw custodyChangedError();
}

function isCustodyChangedError(err) {
  return err?.code === CUSTODY_CHANGED;
}

function isCapNotCoveredError(err) {
  return err?.code === CAP_NOT_COVERED;
}

function isPayerChangedError(err) {
  return err?.code === PAYER_CHANGED;
}

/**
 * A cap's payment is for the account it first tried to pay from: the first
 * attempt binds it on the detection's snapshot, which every later attempt
 * (an unlock's resume, a held request retried) carries, and an attempt
 * finding another account active, or another record at its index, is
 * refused (#1599).
 */
function bindCapPayer(detection, walletIndex, record) {
  const payer = { index: walletIndex, address: typeof record?.address === 'string' ? record.address.toLowerCase() : null };
  if (!detection.payer) {
    detection.payer = payer;
    return;
  }
  if (detection.payer.index !== payer.index || detection.payer.address !== payer.address) {
    throw Object.assign(new Error('Not paid: another account is active than the one this payment was for'), {
      code: PAYER_CHANGED,
    });
  }
}

// The core's refusals of a cap's payment (`not_authorized`): no cap covers
// it, the tab is in Agent custody, or main couldn't attribute the request.
const CAP_REFUSALS = new Set(['cap', 'custody', 'no_rule']);

// The core's refusals of a phone's signature (`x402.settle { signature }`):
// the reservation is spent, and its charge given back (`data.refunded`).
const SIGNATURE_REFUSALS = new Set(['wrong_account', 'bad_response']);

/**
 * The device a payment is signed on, as the core's device path names it
 * (`x402.authorize { device: { kind, address } }`): a Ledger or a phone,
 * its address the one its record holds as the core reads it, or
 * null for an account of the vault's, which the core signs with. Refuses,
 * before the core is asked, an account that can't pay: a Safe (it has no
 * key; its owners sign through the Safe flow) and an index in the device
 * range that no account holds any more (the vault would derive a key the
 * user never saw there). `account` is the core's answer for the index
 * (`accounts.resolve`, wallet/account-resolve.js; freedom-browser #1566),
 * asked once for the payment: any other record signing would refuse (a
 * path the vault refuses, a device record no device signs with, one of two
 * at the index) is refused here too.
 */
function paymentDevice(account) {
  if (account?.kind === 'safe') throw new Error("A Safe account can't pay an x402 payment: switch to one of its owners");
  const refused = accountResolve.signingRefusal(account);
  if (refused) throw refused;
  switch (account.kind) {
    case 'vault':
      return null;
    case 'ledger':
      return { kind: 'ledger', address: account.recorded_address ?? account.address };
    case 'phone':
      return { kind: 'phone', address: account.recorded_address ?? account.address };
    default:
      throw new Error("This account can't pay an x402 payment");
  }
}

/**
 * A phone's signature over the typed data the core gave (`typed_data`),
 * which must hash to the core's `hash`: the signer factory checks that
 * with the core before the phone is asked, and the phone's signature must
 * recover over it (wallet/signers.js). It goes through the phone's core
 * job (`phone.job`, main's own), relayed to the window's chrome. No token
 * goes with it: the core already checked the payment's
 * (`x402.authorize`). The phone the payment was authorized for goes with
 * it as `expect` (freedom-core #702): a manual payment's, the account the
 * user approved; an auto-pay's, the device the core answered for. A
 * Ledger's payment never comes here (`settledByLedger`).
 */
async function signOnPhone(walletIndex, device, expect) {
  const { getSigner } = require('../wallet/signers');
  return (await getSigner(walletIndex, expect ? { expect } : {})).signTypedData(device?.typed_data, { expectedHash: device?.hash });
}


// The paying account's address, from the authorization the core signed.
function payerOf(payload) {
  const inner = payload?.payload;
  const from = inner?.authorization?.from ?? inner?.permit2Authorization?.from;
  return typeof from === 'string' ? from : null;
}

/**
 * Runway an EIP-3009 authorization must still have when we hand it to the
 * dispatcher. `@x402/evm`'s exact facilitator rejects anything with
 * `validBefore < now + 6`, so a payload with less than that left is dead on
 * arrival however valid the signature is. We gate on the *client's* clock at
 * sign-completion, but the facilitator re-checks the same rule on *its* clock
 * seconds later — after the mainFrame re-navigation, the server round-trip and
 * the server→facilitator verify hop — so matching the bare 6 leaves no margin
 * for transit or clock skew and can still be refused server-side (the exact
 * burned-charge case this gate exists to prevent). Keep comfortably above it;
 * a false positive only re-shows the same "try again" card.
 */
const MIN_AUTHORIZATION_RUNWAY_SECONDS = 20;

/**
 * Seconds left on the signed authorization, or `null` when the payload has
 * no `validBefore` to check (non-EIP-3009 scheme, or a test double).
 *
 * Both the V1 and V2 exact schemes nest the authorization the same way:
 * `{ payload: { authorization: { validBefore } } }`.
 */
function authorizationRunwaySeconds(payload) {
  const validBefore = Number(payload?.payload?.authorization?.validBefore);
  if (!Number.isFinite(validBefore)) return null;
  return validBefore - Math.floor(Date.now() / 1000);
}

/**
 * The wallet's ERC-20 tokens, as `getTokenKey` writes them
 * (`"<chain id>:<address>"`): the assets a cap's payment may be in
 * (freedom-core #763, `x402.authorize`'s `cap.assets`). A chain's native
 * asset is no x402 asset, and is left out.
 */
function walletAssets() {
  // None on a chain Freedom pays nothing on (freedom-browser #1665).
  const { chainSendable } = require('../networks/network-registry');
  return Object.keys(getTokens()).filter((key) => !key.endsWith(':native') && chainSendable(key.split(':')[0]));
}

/**
 * Freedom's own spending check on the entry a payment's token names, run
 * in main before the core is asked (#1590), by the requirements' x402
 * version (`version`): a V2 entry is payable only on EIP-155 and in an
 * asset from the wallet's token list (the approval card shows nothing else
 * as payable either); any other V2 entry (another CAIP-2 network, or no
 * tuple at all) is refused, as on main. An x402 V1 entry (a string network
 * and `maxAmountRequired`, no tuple here) stays the core's to judge by its
 * V1 rules: the core pays one (freedom-core design 0016's Ledger vectors
 * do), where main refuses it. The core builds the payment from the entry,
 * so the amount, recipient and asset it signs are the ones approved
 * (design 0012, "x402"), and it charges a cap only while the cap covers
 * it, read when it signs. Returns the entry's tuple, or null for V1.
 */
function assertPayableAccept(accept, version) {
  if (version === 1) return null;
  const tuple = version === 2 ? tupleFromAccept(accept) : null;
  if (!tuple) throw new Error('Refusing to pay: unsupported payment network');
  // Nothing is paid on a chain whose currency doesn't have 18 decimals
  // (freedom-browser #1665), as nothing is sent on one.
  const registry = require('../networks/network-registry');
  if (!registry.chainSendable(tuple.chainId)) throw new Error(registry.CHAIN_NOT_SENDABLE);
  if (!getToken(getTokenKey(tuple.chainId, tuple.asset))) {
    throw new Error('Refusing to pay: this site asks for an asset Freedom does not recognise');
  }
  return tuple;
}

/**
 * Refuse an auto-pay grant that is not exactly a cap the user could have
 * typed for this charge (#1589): a positive atomic amount (digit string)
 * that covers the payment being approved, and a positive window. Checked
 * before the core is asked, so a bad grant stops the payment with a
 * message on the card instead of the core signing it and adding no cap.
 * No grant goes with an x402 V1 payment (`version`), which no cap covers.
 * Takes the grant as the card sends it (`capAmount`, `windowSeconds`) or
 * as the token binds it (`cap_amount`, `window_seconds`).
 */
function assertValidGrant(grant, tuple, version) {
  if (version !== 2 || !tuple) throw new Error('Refusing to pay: auto-pay is not available for this payment');
  const capAmount = grant?.capAmount ?? grant?.cap_amount;
  const windowSeconds = grant?.windowSeconds ?? grant?.window_seconds;
  if (typeof capAmount !== 'string' || !/^\d+$/.test(capAmount) || BigInt(capAmount) === 0n) {
    throw new Error('Refusing to pay: the spend cap must be more than 0');
  }
  if (BigInt(capAmount) < BigInt(tuple.amount)) {
    throw new Error('Refusing to pay: the spend cap must cover this payment');
  }
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw new Error('Refusing to pay: invalid auto-pay window');
  }
}

/**
 * Sign the currently-detected payment for `webContentsId` and queue a
 * retry of the original URL. Throws on any failure (vault locked, URL
 * unparseable, client error, an authorization that expired while it was
 * being confirmed). Caller decides how to surface the error.
 *
 * `opts.detection` lets the caller pass an explicit snapshot of the
 * detection to sign — used by the auto-pay path so a second 402 firing
 * between setImmediate-schedule and setImmediate-run can't redirect the
 * sign to a different charge. When omitted (IPC approve path) we fall
 * back to looking up the current detection by webContentsId.
 *
 * `opts.authorizedBy` rides through to the pending payment so the inject
 * handler can withhold the signature if a cap-authorized auto-pay races
 * over the cap. Defaults to MANUAL — callers that aren't auto-pay should
 * omit it. The auto-pay path must pass CAP explicitly.
 *
 * Which `accepts[]` entry is paid is the core's to pick under a cap (the
 * first one a cap covers, in the seller's order, as
 * `findCoveringPermission` picks it), and the token's under an approval
 * (the entry its `accept_index` binds). The reply names it.
 *
 * `detection.requestShape` (captured `{ method, range }`) threads
 * through to setPendingPayment for shape-keyed FIFO bucketing.
 *
 * `opts.walletIndex` is the account to sign with: the one an approval's
 * confirmation token was minted for (x402:approve). Auto-pay omits it and
 * signs with the active account. A device account (a Ledger, a phone)
 * pays through the core's device path: the core checks the token or
 * charges the cap first. A phone then signs, and the core checks its
 * signature (`x402.settle { reservation, signature }`): a signature the
 * core refuses spends the reservation and gives the charge back there; a
 * phone that refuses or fails leaves the reservation to be settled
 * `withheld` here. A Ledger sends `now_s` with the authorize, and its
 * reservation is settled `withheld` here before its payment is signed only
 * when main refused the core's authorization, or the settle, before the
 * settle was sent: once `x402.settle { reservation, typed_data }` is sent,
 * any end but a signed payment spends it (`settledByLedger`).
 *
 * The identity core charges a cap as it signs (#1024, design 0012
 * `x402-at-sign`): an auto-pay (`authorizedBy: CAP`) is signed only if the
 * core's `x402.authorize` finds a cap that covers it, outside Agent custody
 * and for a request main attributes to a live tab, and charges it first.
 * Otherwise nothing is signed and this throws CAP_NOT_COVERED, as it does
 * for a tab that is not a live one the user controls, read before the core
 * is asked and again just before the stash (#1044). A payment the user
 * approved presents its `x402-payment` token (`opts.confirmation`, the
 * core's), which the core spends against exactly the tab, detection, URL,
 * entry, account and grant it binds; the core writes the cap granted with it
 * and charges a cap that covers it, as accounting. The reservation of a
 * charge rides on the pending payment: settled `withheld` if the signature
 * is withheld (intercept.js), and here if this throws before stashing it,
 * and `sent` once the header has been attached, whatever the server
 * answers: the seller holds the signed authorization.
 *
 * @param {number} webContentsId
 * @param {{
 *   detection?: { url: string, requirements: object, detectionId?: string, resourceType?: string, requestShape?: { method: string, range: string | null } },
 *   authorizedBy?: 'cap' | 'manual',
 *   walletIndex?: number,
 *   confirmation?: { token: string, payload: { accept_index: number, grant?: object } },
 * }} [opts]
 */
async function signAndQueueRetry(webContentsId, opts = {}) {
  // `webContents.fromId` is native and throws a cryptic ABI-style error
  // for non-integer input. Reject early with something the caller can act on.
  if (typeof webContentsId !== 'number' || webContentsId < 0) {
    throw new Error(`x402: invalid webContentsId: ${webContentsId}`);
  }
  // The reservation of a charge this call holds until the pending payment
  // takes it over: settled `withheld` if nothing is stashed. And the slot
  // reserved for the payment's history record: released if nothing is.
  const held = { reservation: null, origin: null, historySlot: null };
  // It runs for the window that hosts the tab (freedom-core design 0011,
  // APS-5): an auto-pay within a cap, which asks nothing, goes there too.
  // A Ledger's hash-only warning shows over that tab
  // (freedom-core design 0016, Q23; LDG-3's PR 11, hash-only-warning.js).
  return runInWindow(hostWindowIdOf(webContentsId), () =>
    withHashOnlyTarget({ guest: webContentsId }, async () => {
      try {
        return await signAndStash(webContentsId, opts, held);
      } catch (err) {
        if (held.reservation) settleAndTell(webContentsId, held.reservation, held.origin);
        releaseHistorySlot(held.historySlot);
        held.historySlot = null;
        throw err;
      }
    })
  );
}

function settleAndTell(webContentsId, reservation, origin) {
  settlePayment(reservation, 'withheld', origin).then((refunded) => {
    if (refunded) sendToHost(webContentsId, 'x402:cap-consumed', { origin });
  });
}

async function signAndStash(webContentsId, opts, held) {
  const token = opts.confirmation?.token;
  // A token not presented to the core is burnt: the request ended first.
  let presented = false;
  try {
    return await authorizeAndStash(webContentsId, opts, held, () => {
      presented = true;
    });
  } finally {
    if (token && !presented) discardConfirmation(token);
  }
}

/**
 * An auto-payment within a cap, which asks nothing, from a device account
 * (a Ledger's or a phone's) waits while a wallet send's Ledger signs in the
 * tab's window (approvals-document.js `whenLedgerHoldEnds`), before it is
 * authorized: the payment's deadline starts at its authorization, from
 * the seller's timeout, so it starts when the payment can be signed, and a
 * phone's code never covers the send's Cancel. The account it is for is
 * the one the core has active as it waits, pinned: if the core has another
 * active after, or the tab left the page meanwhile (intercept.js
 * `navigatedAwaySince`), nothing is paid (STALE_AUTO_PAY), never from
 * another account unasked. Returns the options to go on with.
 */
function waitsForLedger(opts) {
  if ((opts.authorizedBy ?? AUTHORIZED_BY.MANUAL) !== AUTHORIZED_BY.CAP) return false;
  // Whether to wait at all is read from the list, in this same turn (the
  // core's answer would take a turn of its own): a device account's
  // auto-pay waits. Which account pays, and whether it can, is the core's
  // answer afterwards (`authorizeAndStash`), as for every payment. A list
  // main can't read waits for nothing.
  let type;
  try {
    type = getWalletRecord(opts.walletIndex ?? getActiveWalletIndex())?.type;
  } catch {
    // The core's answer below decides, and waits then if it must.
    return false;
  }
  return type === 'ledger' || type === 'remote';
}

const staleAutoPay = (why) =>
  Object.assign(new Error(`Not paid: ${why} while the payment waited for your Ledger`), { code: STALE_AUTO_PAY });

/**
 * The wait itself: until no wallet send's Ledger holds the tab's window,
 * then refused (STALE_AUTO_PAY) if the tab left the page meanwhile or the
 * core has another account active than `walletIndex` (unless the payment
 * names its own, `pinned`).
 */
async function waitTheHold(webContentsId, detection, mark, walletIndex, pinned, address) {
  await require('../approvals/approvals-document').whenLedgerHoldEnds(hostWindowIdOf(webContentsId));
  if (navigatedAwaySince(webContentsId, detection, mark)) throw staleAutoPay('the tab left the page');
  if ((pinned ?? (await accountResolve.resolveActiveIndex())) !== walletIndex) throw staleAutoPay('the active account changed');
  if ((await recordedAddress(walletIndex)) !== address) throw staleAutoPay('the active account changed');
}

async function waitOutLedgerSend(webContentsId, opts) {
  // The detection and its page, read in this turn; the account the core
  // has active, and the address it records for it, before and after the
  // wait. Another record at the same index after the wait (an account
  // removed and another added) is another account too (#1599).
  const detection = opts.detection ?? getDetectedPayment(webContentsId);
  const mark = Number.isInteger(detection?.navigationMark) ? detection.navigationMark : navigationMark(webContentsId);
  const walletIndex = opts.walletIndex ?? (await accountResolve.resolveActiveIndex());
  const address = await recordedAddress(walletIndex);
  await waitTheHold(webContentsId, detection, mark, walletIndex, opts.walletIndex, address);
  return { ...opts, walletIndex };
}

// The address the record at `walletIndex` holds, as the core reads it
// (`accounts.resolve`'s `recorded_address`, the same locked or not),
// lowercased; null for none.
async function recordedAddress(walletIndex) {
  const { account } = await accountResolve.resolveIndex(walletIndex);
  const address = account?.recorded_address;
  return typeof address === 'string' ? address.toLowerCase() : null;
}

/**
 * Whether tab `webContentsId` has left the page payment `detected` is for:
 * a navigation started or committed since its 402 (intercept.js
 * `navigatedAwaySince`), or, for a page's own 402, another page's 402
 * having taken the tab's record (at its headers, before its commit counts).
 * Read from the record, any change of it is that; from a snapshot (an
 * auto-pay, an unlock's resume), only another page's 402 is: a subresource's
 * on the same page leaves it the page's (#1599).
 */
function pageLeft(webContentsId, detected, pageMark, opts) {
  // A tab closed is a page gone, whatever its records say: its counters and
  // detection go with it, and nothing could take the payment's retry
  // (Codex's second look at #1566 after the 0.48.0 merge).
  let tab;
  try {
    tab = webContents.fromId(webContentsId);
  } catch {
    return true;
  }
  if (!tab || tab.isDestroyed?.() === true) return true;
  if (navigatedAwaySince(webContentsId, detected, pageMark)) return true;
  if (detected.resourceType !== 'mainFrame') return false;
  const current = getDetectedPayment(webContentsId);
  if (!opts.detection) return current !== detected;
  const chargeOf = (record) => record?.chargeId ?? record?.detectionId ?? null;
  return Boolean(current) && current.resourceType === 'mainFrame' && chargeOf(current) !== chargeOf(detected);
}

async function authorizeAndStash(webContentsId, given, held, presenting) {
  // Only a device's auto-pay yields here: anything else reads its detection
  // in this same turn, as ever (x402/ipc.js relies on it).
  const waited = waitsForLedger(given);
  const opts = waited ? await waitOutLedgerSend(webContentsId, given) : given;
  const detected = opts.detection ?? getDetectedPayment(webContentsId);
  if (!detected) throw new Error('No pending x402 payment for this tab');
  // The page that asked: its mark from the 402 (every record and snapshot
  // the detector makes carries one), else the tab's commits now, read in
  // this same turn as the Pay. A tab that moves on before or while the
  // payment is signed gets neither the header nor the old page reloaded
  // over the new one (#1599).
  const pageMark = Number.isInteger(detected.navigationMark) ? detected.navigationMark : navigationMark(webContentsId);
  // Left already (an unlock's resume, a held request decided late): nothing
  // is asked of the core, so a cap's refusal can't reload the old page
  // either (x402/ipc.js `x402:resume-unlock`).
  if (pageLeft(webContentsId, detected, pageMark, opts)) {
    if (!opts.detection && getDetectedPayment(webContentsId) === detected) clearDetectedPayment(webContentsId);
    throw Object.assign(new Error('Not paid: the tab left the page that asked for this payment'), { code: STALE_AUTO_PAY });
  }
  // A slot for its history record, reserved in this turn, before the core
  // is asked: with none left, nothing is charged, signed or spent.
  held.historySlot = reserveHistorySlot();
  if (!held.historySlot) {
    throw Object.assign(new Error('Payment history is unavailable; try again shortly'), {
      code: PAYMENT_HISTORY_FULL,
    });
  }

  let origin;
  try {
    const parsed = new URL(detected.url);
    origin = normalizeOrigin(parsed.origin === 'null' ? detected.url : parsed.origin);
  }
  catch { throw new Error('Refusing to pay: unparseable URL'); }
  if (!origin) throw new Error('Refusing to pay: unnormalisable origin');

  const authorizedBy = opts.authorizedBy ?? AUTHORIZED_BY.MANUAL;
  // The account that pays: the one the payment names (a manual payment's,
  // which its token binds), else the one the core has active (Codex's
  // eighth look at #1566), never main's own reading of the file.
  const walletIndex = opts.walletIndex ?? (await accountResolve.resolveActiveIndex());
  // The core's answer for the account (freedom-browser #1566): two records
  // at the index, a device account gone, or accounts it can't read now
  // refuse here, before anything is asked.
  let { account } = await accountResolve.resolveIndex(walletIndex);
  // A cap's payment from its snapshot stays with its first account: its
  // index and the address its record holds, as the core reads the record
  // (`recorded_address`, the same locked or not), #1599.
  if (authorizedBy === AUTHORIZED_BY.CAP && opts.detection) {
    bindCapPayer(opts.detection, walletIndex, { address: account?.recorded_address });
  }
  // A manual payment pays from the account the user approved, as they saw
  // it: a vault account unlocked since may be another key (Codex's ninth
  // look at #1566).
  if (authorizedBy !== AUTHORIZED_BY.CAP && opts.confirmation?.token) {
    require('../wallet/approved-accounts').stillApproved(opts.confirmation.token, account);
  }
  // A Ledger's or a phone's, or null for the vault's: an account that can't
  // pay (a Safe, a device account deleted) is refused here, unasked.
  let device = paymentDevice(account);
  // The same-turn guess missed a device the core answers for (a failed
  // read of main's list): its auto-pay waits out a wallet send's Ledger
  // now, as it would have (Codex's eighth look at #1566). The account is
  // the core's answer after the hold, never the one before it: one that
  // changed meanwhile (a second record at its index, another device) pays
  // nothing (Codex's ninth look at #1566).
  const heldBack = Boolean(device && authorizedBy === AUTHORIZED_BY.CAP && !waited);
  if (heldBack) {
    const before = account?.recorded_address;
    await waitTheHold(webContentsId, detected, pageMark, walletIndex, given.walletIndex, typeof before === 'string' ? before.toLowerCase() : null);
    ({ account } = await accountResolve.resolveIndex(walletIndex));
    const after = paymentDevice(account);
    if (after?.kind !== device.kind || after?.address !== device.address) throw staleAutoPay('the account changed');
    device = after;
  }
  // A Ledger (design 0016, D2 option A): main's own wall-clock reading in
  // whole seconds, taken once for this payment, which every time in the
  // authorization is built on, the record's address as the core answered
  // it, and its path as the list holds it now (the core checks both again).
  const ledger =
    device?.kind === 'ledger'
      ? { walletIndex, address: device.address, path: getWalletRecord(walletIndex)?.path, nowS: Math.floor(Date.now() / 1000) }
      : null;
  const params = {
    account: walletIndex,
    detection: {
      tab: webContentsId,
      id: detected.detectionId ?? `gen-${crypto.randomUUID()}`,
      url: detected.url,
    },
    requirements: detected.requirements,
  };
  if (device) params.device = device;
  if (ledger) params.now_s = ledger.nowS;
  // An auto-pay is for a tab the user controls now, before the core is
  // asked: one resumed after an unlock included. The core is told the
  // same, and refuses a cap's payment for a tab in custody. With it go the
  // wallet's ERC-20 tokens as the list reads now (`assets`, freedom-core
  // #763, cored 0.51.0): the core picks the entry, from all of them, and
  // only an entry in a listed asset is a candidate, so a cap a site holds
  // for a token since removed from the list pays nothing. Read each time
  // the core is asked, never when the 402 came.
  const capAuthorization = () => {
    refuseUnlessUserTab(webContentsId, detected.custodyVersion);
    const agent = isAgentPageId(webContentsId);
    const attributable = agent || userPageCustodyVersion(webContentsId) !== null;
    return { cap: { agent, attributable, assets: walletAssets() } };
  };
  if (authorizedBy === AUTHORIZED_BY.CAP) {
    params.authorization = capAuthorization();
  } else {
    const confirmation = opts.confirmation;
    if (!confirmation || typeof confirmation.token !== 'string') {
      throw new Error('Signing was not confirmed: no confirmation token');
    }
    params.authorization = { token: confirmation.token };
    // The account the user approved (wallet/approved-accounts.js), sent as
    // `expect` (freedom-cored 0.48.0, freedom-core #702): the core refuses
    // `signer_changed` if it would pay as another.
    const expect = require('../wallet/approved-accounts').expectFor(confirmation.token);
    if (expect) params.expect = expect;
    params.accept_index = confirmation.payload?.accept_index;
    // The entry the token names: payable, and any allowance granted with it
    // a valid cap for it, before the core is asked (#1589, #1590).
    const version = detected.requirements?.x402Version;
    const tuple = assertPayableAccept(detected.requirements?.accepts?.[params.accept_index], version);
    if (confirmation.payload?.grant) {
      assertValidGrant(confirmation.payload.grant, tuple, version);
      params.grant = confirmation.payload.grant;
    }
  }
  // The entry a Ledger's payment may pay (`ledgerEntry`): a cap's, or the
  // one the token binds.
  if (ledger) {
    ledger.byCap = authorizedBy === AUTHORIZED_BY.CAP;
    ledger.acceptIndex = ledger.byCap ? null : params.accept_index;
  }

  const ask = () => {
    // A cap's custody, checked and said again in the very turn the core is
    // asked: the vault's account check before it (withVaultAccount) waits
    // on the core, and the tab may change hands meanwhile (Codex's eighth
    // look at #1566).
    if (authorizedBy === AUTHORIZED_BY.CAP) params.authorization = capAuthorization();
    // The page, checked again in the very turn the core is asked, for every
    // payment: the account lookups awaited, and a page left meanwhile (a
    // reload, a navigation, another page's 402) gets no authorization, and
    // no allowance installed with it. As the first check: a replacement
    // detection stays, and the token, unpresented, is burnt
    // (`signAndStash`). Codex's review of #1566 after the 0.48.0 merge.
    if (pageLeft(webContentsId, detected, pageMark, opts)) {
      if (!opts.detection && getDetectedPayment(webContentsId) === detected) clearDetectedPayment(webContentsId);
      throw Object.assign(new Error('Not paid: the tab left the page that asked for this payment'), { code: STALE_AUTO_PAY });
    }
    // Only a token sent to the core is spent there: one the payment
    // doesn't present (a cap's) is burnt here, as one never asked.
    if (params.authorization.token) presenting();
    return authorizePayment(params);
  };
  // A device's auto-pay, at its dispatch: a wallet send's Ledger that took
  // the window's hold while the account was read (after any earlier wait)
  // is waited out again, then the payer is read again and the page and
  // custody checked again (`ask`), with a fresh clock reading for a
  // Ledger's authorization. The last check of the hold and the request are
  // in one turn (Codex's review of #1566 after the 0.48.0 merge).
  const dispatchDevice = async () => {
    const windowId = hostWindowIdOf(webContentsId);
    while (authorizedBy === AUTHORIZED_BY.CAP && require('../approvals/approvals-document').ledgerHeldNow(windowId)) {
      const before = account?.recorded_address;
      // Pinned only by the caller's own index (`given.walletIndex`): the
      // one inferred before the first wait is the payer to compare with,
      // never a pin, so a switch of the active account while this hold
      // waits stops it (Codex's second look at #1566 after the 0.48.0 merge).
      await waitTheHold(webContentsId, detected, pageMark, walletIndex, given.walletIndex, typeof before === 'string' ? before.toLowerCase() : null);
      ({ account } = await accountResolve.resolveIndex(walletIndex));
      const after = paymentDevice(account);
      if (after?.kind !== device.kind || after?.address !== device.address) throw staleAutoPay('the account changed');
      device = after;
      params.device = device;
      if (ledger) {
        ledger.address = device.address;
        ledger.nowS = Math.floor(Date.now() / 1000);
        params.now_s = ledger.nowS;
      }
    }
    return ask();
  };
  let reply;
  try {
    // A device's payment uses no key of the vault's, so it needs no unlock.
    // A vault account's runs through withVaultAccount, which refuses a
    // device's index before the core is asked: the core would sign with the
    // vault's key at it, an address the user never saw.
    reply = device ? await dispatchDevice() : await withVaultAccount(walletIndex, ask);
  } catch (err) {
    if (authorizedBy === AUTHORIZED_BY.CAP && err?.code === 'not_authorized' && CAP_REFUSALS.has(err.data?.reason)) {
      throw err.data.reason === 'custody' ? custodyChangedError() : capNotCoveredError();
    }
    if (err?.code === 'not_authorized' || err?.code === 'forbidden') {
      const { confirmationError } = require('../wallet/signing-confirmation');
      throw confirmationError(err);
    }
    throw err;
  }
  held.reservation = typeof reply?.reservation === 'string' ? reply.reservation : null;
  held.origin = origin;
  if (reply?.charged) sendToHost(webContentsId, 'x402:cap-consumed', { origin });
  if (ledger) reply = await settledByLedger(webContentsId, detected, reply, held, ledger);
  else if (device) {
    reply = await signedByPhone(webContentsId, walletIndex, reply, held, params.expect ?? { address: device.address, kind: 'phone' });
  }
  // The core authorized the payment whatever became of its allowance: said
  // so, with what couldn't be done (Codex on #1648). Authorized, not sent:
  // the runway and the page are checked after this.
  if (reply?.grant && reply.grant.added === false) {
    log.warn(`[x402:sign] the payment was authorized, but its auto-pay allowance could not be saved (${reply.grant.reason ?? 'unknown'})`);
  }
  // A token's payment whose caps file the core couldn't read (freedom-core
  // #701, cored 0.48.0): paid, its cap not charged (`caps_unread: true`,
  // `charged: false`, `durable: false`). Said as such, never as a failed
  // flush of a charge that was never made.
  if (reply?.caps_unread === true) {
    log.warn(
      "[x402:sign] the payment was authorized, but the site's auto-pay allowance could not be checked or saved: the identity core couldn't read the caps file"
    );
  } else if (reply?.durable === false) {
    log.warn('[x402:sign] the cap change may not survive a power loss yet (the flush after the rename failed)');
  }

  // The core's payment, the device's signature in it exactly as the device
  // answered (its case and last byte) on the device path.
  const payload = reply?.payload;
  const selectedAccept = detected.requirements?.accepts?.[reply?.accept_index];
  if (!payload || typeof payload !== 'object' || !selectedAccept) {
    throw new Error('The identity core gave no payment to send');
  }
  const tuple = tupleFromAccept(selectedAccept);

  // A payment with too little life left is refused by the facilitator, and
  // the core refuses to sign one (the 20 s runway); a stash delayed past it
  // is dropped here, before anything is stashed or navigated.
  const runway = authorizationRunwaySeconds(payload);
  if (runway !== null && runway < MIN_AUTHORIZATION_RUNWAY_SECONDS) {
    log.warn(
      `[x402:sign] authorization expired during signing (${runway}s of runway left); ` +
      `not dispatching a payment the facilitator will refuse`
    );
    throw new Error(
      'Payment authorization expired while it was being confirmed. Please try again.'
    );
  }

  // And again once it is signed: the tab can have gone into Agent custody
  // meanwhile. Nothing awaits from here to the stash, so a signature made
  // for such a tab is dropped unsent, and its charge given back.
  if (authorizedBy === AUTHORIZED_BY.CAP) refuseUnlessUserTab(webContentsId, detected.custodyVersion);
  // And whether the tab is still on the navigation that asked: one that
  // moved on while the device signed gets neither the header nor a reload
  // of the old page, and the charge goes back (withheld, by the caller).
  if (pageLeft(webContentsId, detected, pageMark, opts)) {
    // The old page's detection goes with it, while it is still the tab's:
    // it is offered to nobody again (#1599).
    if (!opts.detection && getDetectedPayment(webContentsId) === detected) clearDetectedPayment(webContentsId);
    throw Object.assign(new Error('Not paid: the tab left the page while the payment was signed'), { code: STALE_AUTO_PAY });
  }

  const headerValue = Buffer.from(JSON.stringify(payload)).toString('base64');
  const headerName = outgoingHeaderForVersion(detected.requirements.x402Version);
  const payTo = selectedAccept.payTo ?? null;

  setPendingPayment(
    webContentsId,
    detected.url,
    {
      header: headerName,
      value: headerValue,
      origin,
      chainId: tuple?.chainId,
      asset: tuple?.asset,
      amount: tuple?.amount,
      payTo,
      fromAddress: payerOf(payload),
      authorizedBy,
      reservation: held.reservation,
      historySlot: held.historySlot,
      charged: reply.charged === true,
      custodyVersion: detected.custodyVersion,
    },
    detected.requestShape,
  );
  // Stashed: the pending payment holds the reservation now, and
  // intercept.js settles it.
  held.reservation = null;
  held.historySlot = null;
  // Only clear the map when we sourced FROM it. With a snapshot we used
  // our own copy and clearing here would erase whatever detection has
  // since taken its place (e.g. a second 402 that fired during our async
  // sign and is now showing in the sidebar).
  // And only while the tab's record is still the one signed: a newer 402
  // that came while the device signed stays for its own card (#1599).
  if (!opts.detection && getDetectedPayment(webContentsId) === detected) {
    clearDetectedPayment(webContentsId);
  }

  const wc = webContents.fromId(webContentsId);
  if (!wc) {
    log.warn(`[x402:sign] webContents ${webContentsId} vanished before re-navigation`);
    return;
  }
  // `wc.loadURL` is a tab-level navigation — correct when the 402 came
  // from a top-level navigation (the tab was *between pages*), but for
  // subresource 402s (xhr/fetch/media/image/...) it would evict the page
  // that initiated the fetch and replace it with the raw subresource URL.
  // Subresources don't navigate here at all; the detector's self-307
  // path (and the approval-card retry loop) returns the 307 directly
  // from onHeadersReceived. This function only stashes the pending
  // signature; the injector attaches it on the followed-redirect request.
  if (detected.resourceType === 'mainFrame') {
    wc.loadURL(detected.url).catch((err) => {
      log.error(`[x402:sign] re-navigation failed: ${err.message}`);
    });
  } else {
    log.info(
      `[x402:sign] subresource ${detected.resourceType ?? '<unknown>'} 402 paid; ` +
      `signature stashed for the self-307 follow-up to ${detected.url}`
    );
  }
}

/**
 * A device's payment as the authorize reply gives it once its settle
 * answered (`signedByPhone`, `settledByLedger`): the settle's payment with
 * the reservation kept, charged if either reply charged, its grant, and
 * `durable: false` and `caps_unread: true` (a token's payment whose caps
 * file the core couldn't read, freedom-core #701: its cap not charged) if
 * either reply said so.
 */
function settledReply(reply, settled, held) {
  return {
    payload: settled?.payload,
    reservation: held.reservation,
    accept_index: reply.accept_index,
    charged: reply.charged === true || settled?.charged === true,
    ...(settled?.grant ? { grant: settled.grant } : {}),
    ...(settled?.durable === false || reply.durable === false ? { durable: false } : {}),
    ...(settled?.caps_unread === true || reply.caps_unread === true ? { caps_unread: true } : {}),
  };
}

/**
 * A phone's payment, after `x402.authorize { device }` answered: the phone
 * signs the core's typed data, and `x402.settle { reservation, signature
 * }` checks the signature and gives the payment, `{ payload, charged,
 * grant?, durable? }`, the reservation then waiting for `sent` or
 * `withheld`. Returns the authorize reply with the payment in it.
 *
 * A phone that refuses or fails throws, and the caller settles the
 * reservation `withheld` (the charge goes back). A signature the core
 * refuses (`wrong_account`, `bad_response`) has spent the reservation and
 * given its charge back already (`data.refunded`), so nothing is left to
 * settle.
 */
async function signedByPhone(webContentsId, walletIndex, reply, held, expect) {
  const typed = reply?.device;
  if (!typed || typeof typed.hash !== 'string' || !typed.typed_data || !held.reservation) {
    throw new Error('The identity core gave no payment for the device to sign');
  }
  const signature = await signOnPhone(walletIndex, typed, expect);
  let settled;
  try {
    settled = await settleSignature(held.reservation, signature, held.origin);
  } catch (err) {
    if (err?.code === 'not_authorized' && SIGNATURE_REFUSALS.has(err.data?.reason)) {
      held.reservation = null;
      if (err.data?.refunded === true) sendToHost(webContentsId, 'x402:cap-consumed', { origin: held.origin });
      throw new Error(
        err.data.reason === 'wrong_account'
          ? 'The device signed with another account: nothing was paid'
          : "The device's signature couldn't be read: nothing was paid",
        { cause: err }
      );
    }
    throw err;
  }
  // A token's payment writes its grant and charges a cap only now.
  if (settled?.charged && !reply.charged) sendToHost(webContentsId, 'x402:cap-consumed', { origin: held.origin });
  return settledReply(reply, settled, held);
}

/**
 * What a Ledger's payment showed about its record, kept by the identity
 * core (`accounts.record_address_check`) as main keeps it for a Ledger's
 * signature (wallet/signers.js `keepAddressCheck`; the LDG-3 plan's point
 * 8), without holding up the payment: a failure is logged.
 */
function keepLedgerAddressCheck(walletIndex, matched) {
  const warn = (err) => {
    log.warn(`[x402:sign] account ${walletIndex}'s address check was not kept: ${err?.message}`);
  };
  try {
    const { recordLedgerAddressCheck } = require('../identity-manager');
    Promise.resolve(recordLedgerAddressCheck(walletIndex, matched)).catch(warn);
  } catch (err) {
    warn(err);
  }
}

/**
 * The core's error for a Ledger payment as the caller shows it: a device's
 * failure (`device_failed` with its `LEDGER_*` code in `data.ledger`,
 * design 0016's API) with ledger/errors.js's text and code, the core's error
 * as its cause; any other as it is.
 */
function ledgerPaymentError(err) {
  const code = err?.code === 'device_failed' ? err.data?.ledger : null;
  if (typeof code !== 'string' || !/^LEDGER_[A-Z_]+$/.test(code)) return err;
  const failure = createLedgerError(code);
  failure.cause = err;
  return failure;
}

/**
 * The entry a Ledger's payment is rebuilt from (`settledByLedger`): main's
 * own copy of the `accepts[]` entry the core's reply names, only if it is
 * one main asked the core to pay, as `{ accept, hold }`; null otherwise. A
 * payment the user approved pays the entry its token binds, the
 * `accept_index` main sent: the reply must name that very index (`hold`
 * null). An auto-pay pays the entry the core picked under a cap (the first
 * a cap covers, in the seller's order) only if main's own view shows a cap
 * covering it: its mirror of the caps as main's auto-pay selector reads it
 * (payment-utils.js `coverageForAccept`: the site's cap for that entry's
 * chain and asset answers now and has room for its amount), less what main
 * already holds against that cap for the Ledger's other auto-pays in
 * flight, whose charges the mirror can't show yet; the entry's amount is
 * then held in the same synchronous step (cap-holds.js `holdIfCovered`),
 * so two auto-pays can't both pass on the same room. So a core can't move
 * a payment onto another entry (another amount, asset, chain or
 * recipient), nor have the Ledger sign more than main's cap.
 */
function ledgerEntry(detected, reply, ledger, origin) {
  const index = reply?.accept_index;
  if (!Number.isSafeInteger(index) || index < 0) return null;
  const accepts = detected.requirements?.accepts;
  const accept = Array.isArray(accepts) && index < accepts.length ? accepts[index] : null;
  if (!accept) return null;
  if (ledger.byCap) {
    const hold = holdIfCovered(origin, accept);
    return hold ? { accept, hold } : null;
  }
  return index === ledger.acceptIndex ? { accept, hold: null } : null;
}

/**
 * A Ledger's payment (freedom-core design 0016, "x402
 * from a Ledger account", D2 option A, and LDG-2's L5 as built; the LDG-3
 * plan's point 13), after `x402.authorize { device, now_s }` answered `{
 * device: { typed_data, hash }, reservation, accept_index, charged }`.
 * Returns the authorize reply with the payment in it, as `signedByPhone`.
 *
 * - **Checked before the device:** the reply must name an entry main asked
 *   for (`ledgerEntry`: the token's, or one a cap covers in main's own
 *   view beyond its other auto-pays' holds; an auto-pay's that isn't is
 *   CAP_NOT_COVERED, for the card). Main
 *   rebuilds the authorization from what it holds (its parsed requirements'
 *   copy of that entry, the record's address, the `now_s` it sent) and the
 *   core's nonce, and
 *   requires the core's typed data, and its hash, to equal its own
 *   (ledger-authorization.js `checkLedgerAuthorization`). A refusal throws
 *   before anything is sent to the device, with the reservation untouched,
 *   and the caller settles it `withheld`, which drops its hold.
 * - **Signed on the device lane:** `x402.settle { reservation, typed_data }`
 *   with main's own frozen copy, through main's relay under the device
 *   watchdog (caps.js `settleTypedData`). Never the `{ signature }` form.
 * - **Spent once sent:** from the moment that settle is written to the
 *   core, the reservation is the core's to spend, whatever the outcome. A
 *   signed payment's is kept again, for `sent` or `withheld`; any other end
 *   spends it, so this throws with nothing left for the caller to settle,
 *   and `data.refunded` says whether the charge's room is back on its cap.
 *   A settle main refused unsent (a stream it can't derive, no core) leaves
 *   the reservation as it was, for the caller to settle `withheld`.
 * - **The address check** is kept as a signature's is (wallet/signers.js):
 *   `matched` after a signed payment, `mismatched` on LEDGER_WRONG_DEVICE.
 * - **An auto-pay's hold** (cap-holds.js) is let go at once only when the
 *   device's signature never left main, as main's relay saw it
 *   (`handle.signed`: refused before the device or unsent, then settled
 *   `withheld`; rejected on the device; failed or ended before the
 *   signature was handed to the core, a signature its cancel overtook
 *   included), whatever the core says of its charge. Otherwise (a signed
 *   payment, or one the core failed after the signature) it stays until
 *   main's mirror accounts for the spend or another cap takes its key
 *   (`awaitSpend`), checked once a mirror read asked after the end lands
 *   and at every later check of that cap: so the charge is never counted
 *   by neither, and a core that never reports it leaves its room held.
 */
async function settledByLedger(webContentsId, detected, reply, held, ledger) {
  const typed = reply?.device;
  if (!typed || typeof typed.hash !== 'string' || !typed.typed_data || !held.reservation) {
    throw new Error('The identity core gave no payment for the device to sign');
  }
  const entry = ledgerEntry(detected, reply, ledger, held.origin);
  if (!entry) {
    log.warn("[x402:sign] the identity core's payment for a Ledger names an entry main didn't ask for: nothing reaches the device");
    if (ledger.byCap) throw capNotCoveredError();
    throw new Error("The payment the identity core prepared isn't the one you approved: nothing was paid");
  }
  // The settle's progress (caps.js `settleTypedData`): whether it was sent,
  // and whether the device's signature may have left main.
  const track = { sent: false, signed: false };
  try {
    return await settleLedgerEntry(webContentsId, detected, reply, held, ledger, entry.accept, track);
  } finally {
    if (track.signed) awaitSpend(entry.hold, rereadCaps(held.origin));
    else releaseHold(entry.hold);
  }
}

/** `settledByLedger`'s check and settle of `accept`, the entry main asked for, filling `track`. */
async function settleLedgerEntry(webContentsId, detected, reply, held, ledger, accept, track) {
  const typed = reply.device;
  const checked = checkLedgerAuthorization({
    x402Version: detected.requirements?.x402Version,
    accept,
    from: ledger.address,
    nowS: ledger.nowS,
    nonce: nonceOf(typed.typed_data),
    authorization: typed.typed_data,
  });
  const ownHash = checked.accepted
    ? TypedDataEncoder.hash(checked.typedData.domain, checked.typedData.types, checked.typedData.message)
    : null;
  if (!checked.accepted || typed.hash !== ownHash) {
    log.warn(
      `[x402:sign] the identity core's authorization for a Ledger isn't main's ` +
      `(${checked.accepted ? 'hash' : checked.reason}): nothing reaches the device`
    );
    throw new Error("The payment the identity core prepared isn't the one this site asked for: nothing was paid");
  }
  let settled;
  try {
    settled = await settleTypedData(held.reservation, checked.typedData, {
      path: ledger.path,
      expectedHash: ownHash,
      origin: held.origin,
      track,
    });
  } catch (err) {
    if (track.sent) {
      held.reservation = null;
      if (err?.data?.refunded === true) sendToHost(webContentsId, 'x402:cap-consumed', { origin: held.origin });
    }
    const failure = ledgerPaymentError(err);
    if (failure?.code === 'LEDGER_WRONG_DEVICE') keepLedgerAddressCheck(ledger.walletIndex, false);
    throw failure;
  }
  keepLedgerAddressCheck(ledger.walletIndex, true);
  // A token's payment writes its grant and charges a cap only now.
  if (settled?.charged && !reply.charged) sendToHost(webContentsId, 'x402:cap-consumed', { origin: held.origin });
  return settledReply(reply, settled, held);
}

module.exports = {
  signAndQueueRetry,
  assertPayableAccept,
  assertValidGrant,
  isCapNotCoveredError,
  isCustodyChangedError,
  isPayerChangedError,
  CAP_NOT_COVERED,
  CUSTODY_CHANGED,
  PAYER_CHANGED,
  PAYMENT_HISTORY_FULL,
  X402_HEADERS,
};

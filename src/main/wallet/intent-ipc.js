/**
 * The wallet's intent records over IPC (freedom-core design 0005, "Retrying
 * an intent"), for the chrome only: none of these channels is open to a
 * page (ipc-sender-policy.js).
 *
 * - `wallet:intents-list`: the held intents, as summaries. The signed bytes
 *   never leave main.
 * - `wallet:intent-resend(intentId, authorization)`: send a held intent's
 *   bytes again. Nothing is signed, and the intent keeps its one nonce.
 *   The authorization is an `intent-resend` confirmation of the intent
 *   itself: its id, chain, sender, nonce and the hash of the bytes. The
 *   handler builds what the confirmation must match from main's own record
 *   of the intent, never from fields the caller submits. Unlike a send, no
 *   request fields are taken at all. A refusal of any kind (a lapsed or
 *   stale confirmation, a refused broadcast, a failed write) still says
 *   where the intent stands: its current summary, so the chrome keeps
 *   offering that payment, at that nonce, and never a new one. Only an
 *   intent main doesn't know (`INTENT_UNKNOWN`) comes without one.
 * - `wallet:intent-replacement-fees(intentId)` and
 *   `wallet:intent-replace(intentId, fees, authorization)`: sign a held
 *   intent again at its nonce, paying the same thing with fees at least
 *   10% higher. The authorization is an `intent-replace` confirmation of
 *   the intent and those fees; the payment it binds comes from main's
 *   record, and only the fees from the caller. Offered for a refusal over
 *   fees, and as "speed up" for a payment that may be stuck. Refusals
 *   carry the intent's current summary, as a resend's do.
 * - A Safe's held deployment (`safe-deploy:<chain>:<address>`; freedom-core
 *   design 0016, SAFE-3's C1): the
 *   journal's intent-replace can't re-sign it (under the hello's `safe3`
 *   the core signs a deployment only with its `executor-send` token), so
 *   its summary names its Safe (`safeActivation`, the Safe's wallet index)
 *   and its speed-up is the activation's own, `wallet:activate-safe` with
 *   `speedUp` (safe/core-accounts.js): `safe.deploy`'s send at the core's
 *   quote, signed with its token at the held nonce.
 * - `wallet:intent-close(intentId, authorization)`: close by hand a held
 *   intent shown as Couldn't confirm (design 0005, "State history", #94),
 *   only once a verified read showed its nonce used at a finalized block,
 *   so none of its transactions can be mined. The authorization is an
 *   `intent-close` confirmation of the intent and every hash it has, built
 *   from main's record. Under the account's reservation lock, and only for
 *   those hashes: a replacement committed meanwhile closes nothing. The
 *   intent is retired durably, and its history row says its payment is
 *   unconfirmed. Refusals carry the intent's current summary.
 * - A Safe's execution (`safe-exec:<chain>:<safeTxHash>`) is sent again or
 *   replaced only under its Safe's step (`safe/safe-approvals.js`), held
 *   through the broadcast as its execution's is, so a deletion of the Safe
 *   can't run alongside: refused (SAFE_BUSY) while the Safe is being deleted
 *   or another step of it runs. Once the Safe is no longer in the wallet
 *   list it goes again with no step to take. Closing one needs no step: it
 *   sends nothing.
 * - `wallet:intents-changed`: to the chrome windows whenever the records
 *   change, or what the finality tracker saw of a held intent does.
 */

const { ipcMain } = require('electron');
const { closedText, getIntentStore } = require('./intent-store');
const { resendAndRecord, replaceAndRecord, recordSettlement } = require('./tx-recorder');
const { replacementFees } = require('./transaction-service');
const { getSigner } = require('./signers');
const paymentHistory = require('../payment-history');
const {
  KINDS: CONFIRM_KINDS,
  confirmationFor,
  spendConfirmation,
  withConfirmation,
} = require('./signing-confirmation');
const { getIntentTracker } = require('./intent-tracker');
const { OBSERVED } = require('./intent-labels');
const { withAccountLock } = require('./nonce-reservations');
const { getTxExplorerUrl } = require('./chains');
const { redactedHandler } = require('./rpc-errors');
const { forSenderWindow } = require('../windows/request-window');
const { beginStep, endStep, refuseWhileDeleting } = require('./safe/safe-approvals');
const { codedError } = require('./safe/errors');

const OUTCOME_ATTENTION = Object.freeze({
  rejected: 'refused',
  not_sent: 'not-sent',
  uncertain: 'uncertain',
  sent: 'sent',
});

/**
 * A view's last handoff this run, or null: a summary's `lastHandoff` (the
 * store's paged listing, intent-store.js `held`), or the last of a whole
 * view's `handoffs` (`get`).
 */
function lastHandoffOf(view) {
  if (Object.hasOwn(view, 'lastHandoff')) return view.lastHandoff ?? null;
  return view.handoffs?.[view.handoffs.length - 1] ?? null;
}

/**
 * Where a held intent stands, for display: `sending` (a handoff is under
 * way), the last outcome of this run (`sent`, `uncertain`, `refused`,
 * `not-sent`), `not-sent` for one never handed off, or, for one recovered
 * from disk, whose earlier outcomes are only summarized, what the finality
 * tracker's reads saw: `absent` when verified evidence shows none of its
 * transactions on chain, else `pending`. (One on chain is not waiting:
 * see `receipt`.)
 */
function attentionOf(view, observation = null) {
  const last = lastHandoffOf(view);
  if (last) return last.outcome ? OUTCOME_ATTENTION[last.outcome.outcome] : 'sending';
  if (view.handoffCount === 0) return 'not-sent';
  if (!view.possiblySent) return 'not-sent';
  return observation?.observed === OBSERVED.ABSENT ? 'absent' : 'pending';
}

// Refusals a higher fee answers (design 0005, "Refusals").
const FEE_REFUSALS = new Set([
  'transaction underpriced',
  'replacement transaction underpriced',
  'max fee per gas less than block base fee',
]);

/**
 * What replacement a held intent is offered: `replace` after a refusal over
 * fees, `speed-up` for one that may be sitting unmined, else null. Only
 * when the account that would sign it is one the core answers for: the
 * same answer the replacement's token and the replacement itself take
 * (`replacementAccountOf`; Codex's eighth look at #1566), so the button is
 * never there for a replacement that would be refused, nor missing for one
 * that would sign. A deployment's is its Safe's (its speed-up).
 */
async function replacementOffer(view, attention) {
  let offer = null;
  if (attention === 'refused') {
    const reason = lastHandoffOf(view)?.outcome?.reasonClass;
    offer = FEE_REFUSALS.has(reason) ? 'replace' : null;
  } else if (['uncertain', 'pending', 'absent'].includes(attention)) {
    offer = 'speed-up';
  }
  if (offer === null) return null;
  if ((await safeActivationOf(view)) !== null) return offer;
  try {
    return (await replacementAccountOf(view)) === null ? null : offer;
  } catch {
    // No one account the core can name signs it now: nothing offered.
    return null;
  }
}

// A Safe deployment's intent key (safe/core-accounts.js's deployIntentKey).
const SAFE_DEPLOY_KEY = /^safe-deploy:(\d+):(0x[0-9a-f]{40})$/;

/**
 * The Safe whose held deployment `view` is, by its wallet index (its
 * speed-up is the activation's, safe/core-accounts.js), or null for any
 * other intent, as the core reads the records (`accounts.resolve {}`): the
 * one Safe at the deployment's address, at an index no other record names.
 * A Safe two records claim, or accounts the core can't read now, is none:
 * no speed-up is offered that the activation would refuse (Codex's ninth
 * look at #1566).
 */
async function safeActivationOf(view) {
  const match = SAFE_DEPLOY_KEY.exec(view.context?.key ?? '');
  if (!match || Number(match[1]) !== view.chainId) return null;
  let accounts;
  try {
    ({ accounts } = await require('./account-resolve').resolveAll());
  } catch {
    return null;
  }
  const safes = accounts.filter(
    (account) => account?.kind === 'safe' && String(account.recorded_address ?? '').toLowerCase() === match[2].toLowerCase()
  );
  if (safes.length !== 1 || safes[0].duplicate === true || !Number.isSafeInteger(safes[0].index)) return null;
  return safes[0].index;
}

/**
 * A held intent for the renderer: what it pays and where it stands, with
 * what the finality tracker last saw of it (`observation`), if anything.
 */
async function intentSummary(view, observation = null) {
  const last = lastHandoffOf(view);
  const attention = attentionOf(view, observation);
  return {
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    hash: view.hash,
    state: view.state,
    kind: view.context?.kind ?? null,
    origin: view.context?.origin ?? null,
    walletIndex: view.context?.walletIndex ?? null,
    fields: view.fields,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    handoffCount: view.handoffCount,
    possiblySent: view.possiblySent,
    lastOutcome: last?.outcome
      ? { outcome: last.outcome.outcome, reasonClass: last.outcome.reasonClass }
      : null,
    attention,
    replacement: await replacementOffer(view, attention),
    safeActivation: await safeActivationOf(view),
  };
}

// What an intent-resend confirmation of `view` binds.
function resendBinding(view) {
  return {
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    hash: view.hash,
  };
}

/** The intent fields a failed send or resend reports, from its error. */
async function intentFailure(err) {
  const fields = {};
  if (typeof err?.code === 'string') fields.code = err.code;
  if (err?.outcome) fields.outcome = err.outcome;
  if (err?.reasonClass) fields.reasonClass = err.reasonClass;
  if (err?.intentId) {
    fields.intentId = err.intentId;
    // The summary is optional: a read that fails (a view too large for one
    // frame, freedom-core #697; the core gone) leaves the failure as it is.
    try {
      const view = await getIntentStore().get(err.intentId);
      if (view) fields.intent = await intentSummary(view);
    } catch (readErr) {
      console.warn('[IntentIPC] a failed send\'s intent could not be read:', readErr?.code || readErr?.message);
    }
  }
  return fields;
}

// The receipts payment history has seen for intents, by intent id: a held
// intent whose transaction is already mined needs no attention, though it
// stays held until its label is read at the finalized block.
const RECEIPT_LOOKBACK = 500;

// Main's own read (the core keeps the history: design 0013, PRF-6(c)),
// not the chrome's request relayed, so it goes as `shell`.
async function receiptsByIntent() {
  const receipts = new Map();
  try {
    for (const row of await paymentHistory.getRecent({ limit: RECEIPT_LOOKBACK })) {
      const intentId = row.metadata?.intentId;
      if (intentId && (row.status === 'confirmed' || row.status === 'failed')) {
        receipts.set(intentId, row.status);
      }
    }
  } catch (err) {
    console.warn('[WalletIPC] Payment history unavailable for held payments:', err.message);
  }
  return receipts;
}

/**
 * Main's current word on an intent a request named: its id and summary
 * (whose `state` says whether it is still held), or nothing for an intent
 * main doesn't know.
 */
async function currentIntent(intentId) {
  if (typeof intentId !== 'string') return {};
  try {
    const view = await getIntentStore().get(intentId);
    return view ? { intentId: view.intentId, intent: await intentSummary(view) } : {};
  } catch {
    // The records aren't loaded: no word either way.
    return {};
  }
}

/**
 * What Couldn't confirm shows of a held intent shown as Couldn't confirm
 * (`state`, the tracker's): `hashes`, each with a block-explorer link,
 * and whether it may be closed by hand.
 */
function couldntConfirmOf(view, state, hashes) {
  return {
    since: state.since,
    closable: state.closable,
    hashes: hashes.map(({ hash }) => ({
      hash,
      explorerUrl: getTxExplorerUrl(view.chainId, hash) ?? null,
    })),
  };
}

/**
 * A held intent's hashes as its summary (intent-store.js `held`) has
 * them, oldest first: its history read in pages (intent-store.js
 * `hashes`) up to the summary's `hashCount`, so a replacement committed
 * since, which only adds to the history, isn't shown with the summary's
 * transaction and fees. Null when that part of the history doesn't end
 * at the summary's `hash`: it is not the summary's, and the intent isn't
 * listed until a next list reads it again.
 */
async function summaryHashes(view, store) {
  if (view.hashes) return view.hashes;
  const prefix = (await store.hashes(view.intentId)).slice(0, view.hashCount);
  const last = prefix[prefix.length - 1];
  return prefix.length === view.hashCount && last?.hash === view.hash ? prefix : null;
}

/**
 * A summary's fields (intent-store.js `held`) as a whole view gives them,
 * `data` its calldata in place of `dataBytes`.
 */
function wholeFields(fields, data) {
  return {
    type: fields.type,
    to: fields.to,
    value: fields.value,
    data,
    gasLimit: fields.gasLimit,
    maxFeePerGas: fields.maxFeePerGas,
    maxPriorityFeePerGas: fields.maxPriorityFeePerGas,
    gasPrice: fields.gasPrice,
  };
}

/**
 * A held intent's summary (intent-store.js `held`) with its fields as a
 * whole view gives them, its calldata read in pages where it has any
 * (intent-store.js `fields`); or null for one whose fields went or whose
 * pages didn't add up to the summary's `dataBytes` (it closed between the
 * listing and these reads, its fields cleared), or that the core no longer
 * knows (`INTENT_UNKNOWN`): it isn't listed. Only the calldata is taken
 * from that read: the fees and the rest stay the summary's, the
 * transaction it lists, though a replacement committed since has fees of
 * its own. Its calldata is the same: the core refuses a replacement with
 * other calldata, recipient or value.
 */
async function listedView(summary, store) {
  const fields = summary.fields;
  if (!fields) return { ...summary, fields: null };
  if (!(fields.dataBytes > 0)) return { ...summary, fields: wholeFields(fields, '0x') };
  let read;
  try {
    read = await store.fields(summary.intentId, { expectedBytes: fields.dataBytes });
  } catch (err) {
    if (err?.code === 'INTENT_UNKNOWN') return null;
    throw err;
  }
  return read ? { ...summary, fields: wholeFields(fields, read.data) } : null;
}

/**
 * The held intents, each with where it stands and the receipt seen for it,
 * if any (`receipt`: a payment on chain no longer waits on the user), and
 * `couldntConfirm` for one whose label couldn't be read for a day. That
 * one waits on the user whatever a receipt said, since nothing verified
 * it: it has no `receipt`. Once its nonce is seen used, none of its
 * transactions can be mined, so it is offered no replacement.
 */
async function listHeldIntents() {
  const store = getIntentStore();
  await store.ready;
  const receipts = await receiptsByIntent();
  const tracker = getIntentTracker();
  const listed = [];
  // The listing's pages hold summaries (freedom-core #700): each intent's
  // calldata and, for one shown as Couldn't confirm, its hashes are read
  // after them, one intent at a time, and each row is its summary's
  // revision, a replacement committed meanwhile shown by the next list.
  // The list is a snapshot: an intent that needs no such read and closes
  // meanwhile is listed held until the next list (`wallet:intents-changed`
  // asks for one).
  for (const held of await store.held()) {
    const view = await listedView(held, store);
    if (!view) continue;
    const observation = tracker.observation(view.intentId);
    const mined = observation?.observed === OBSERVED.INCLUDED ? 'mined' : null;
    const state = tracker.couldntConfirm(view);
    let couldntConfirm = null;
    if (state) {
      let hashes;
      try {
        hashes = await summaryHashes(view, store);
      } catch (err) {
        if (err?.code === 'INTENT_UNKNOWN') continue;
        throw err;
      }
      if (!hashes) continue;
      couldntConfirm = couldntConfirmOf(view, state, hashes);
    }
    const summary = await intentSummary(view, observation);
    listed.push({
      ...summary,
      observed: observation?.observed ?? null,
      // On chain, though not final yet: it no longer waits on the user.
      receipt: couldntConfirm ? null : (receipts.get(view.intentId) ?? mined),
      couldntConfirm,
      replacement: couldntConfirm?.closable ? null : summary.replacement,
    });
  }
  return listed;
}

/**
 * The held intents Payments waiting lists: those no receipt has shown
 * mined (the renderer's list applies the same rule, held-payments.js).
 * "Always allow" pauses for a site while one of these is its own
 * (auto-approve-pause.js, D12).
 */
async function waitingIntents() {
  return (await listHeldIntents()).filter((intent) => !intent.receipt);
}

// A held intent, or the error that says why there is none.
async function heldView(store, intentId) {
  const view = typeof intentId === 'string' ? await store.get(intentId) : null;
  if (!view) {
    const error = new Error("This payment is not in the wallet's records.");
    error.code = 'INTENT_UNKNOWN';
    throw error;
  }
  if (view.state !== 'held') {
    const error = new Error(closedText(view.state));
    error.code = 'INTENT_NOT_HELD';
    throw error;
  }
  return view;
}

// The intent keys of a Safe's execution (safe/core-sends.js's execIntentKey).
const SAFE_EXEC_KEY = /^safe-exec:/;

/**
 * The Safe's step for a held Safe execution (`safe-exec:<chain>:<hash>`),
 * taken before its confirmation is spent and held until its broadcast has
 * ended, as the execution's own is (`safe-approvals.js`): a deletion of the
 * Safe is refused while it runs, and it is refused (SAFE_BUSY) while one
 * runs or another step of the Safe does. Its Safe is the account its
 * transaction calls (`execTransaction` goes to the Safe), as the core reads
 * the records. With none, the Safe was removed from the wallet since:
 * nothing of it runs to exclude, and its execution, whose bytes the journal
 * holds and whose executor signs a replacement, still goes again (Codex
 * round 4 on #1563). Taken in the same run as the deletion check after that
 * lookup. Returns the step's end, or a no-op.
 */
async function takeSafeStep(view) {
  if (!SAFE_EXEC_KEY.test(view.context?.key ?? '')) return () => {};
  const to = view.fields?.to;
  // Its Safe being deleted, by address, through the record's removal too.
  refuseWhileDeleting(to);
  // The Safe as the core reads the wallet's records (`accounts.resolve`,
  // freedom-browser #1566): accounts it can't read now are no answer (Codex
  // round 5 on #1563), never taken as the Safe removed, and a Safe at an
  // index another record names is no one Safe.
  let safe;
  try {
    const { accounts } = await require('./account-resolve').resolveAll();
    const wanted = typeof to === 'string' ? to.toLowerCase() : null;
    const safes = accounts.filter(
      (account) => account?.kind === 'safe' && wanted !== null && String(account.recorded_address ?? '').toLowerCase() === wanted
    );
    if (safes.some((account) => account.duplicate === true) || safes.length > 1) throw codedError(SAFE_AMBIGUOUS, 'ACCOUNT_UNKNOWN');
    safe = safes[0] ?? null;
  } catch (err) {
    if (err?.code === 'ACCOUNT_UNKNOWN') throw err;
    if (!require('./account-resolve').isAccountRefusal(err)) throw err;
    throw codedError(ACCOUNTS_UNREADABLE, 'ACCOUNT_UNKNOWN');
  }
  if (!safe) return () => {};
  // In the same run as the step: a removal that began meanwhile refuses it.
  refuseWhileDeleting(to);
  beginStep(safe.index);
  return () => endStep(safe.index);
}

const ACCOUNTS_UNREADABLE = "Freedom couldn't read the wallet's accounts right now, so nothing was sent. Try again.";
const SAFE_AMBIGUOUS = "Two accounts in your wallet have this Safe's number, so nothing was sent.";

/**
 * The account that signs a held intent again, as the core answers it
 * (`accounts.resolve { address: sender, prefer_index: recorded }`,
 * ./account-resolve.js; freedom-browser #1566, option B): the payment's
 * recorded index while the account there signs for its sender, else the
 * one account that does, an account removed and added again at another
 * index included. Null when the wallet has none (or it is a Safe, which
 * has no key). Throws account-resolve.js's refusal when the core can't say:
 * two records claim it, the vault is locked and a record only it could
 * give an address to may be it, a record signing would refuse, or accounts
 * it can't read now. For the replacement's token (wallet-ipc.js
 * `intentAccount`), which says it as its own refusal.
 */
async function replacementAccountOf(view) {
  if (/^safe-deploy:/.test(view?.context?.key ?? '')) return null;
  const sender = typeof view?.sender === 'string' ? view.sender : null;
  if (!sender) return null;
  const recorded = view?.context?.walletIndex;
  const resolve = require('./account-resolve');
  const account = await resolve.resolveAddress(sender, {
    preferIndex: Number.isSafeInteger(recorded) && recorded >= 0 ? recorded : null,
  });
  if (!account || account.kind === 'safe') return null;
  const refused = resolve.signingRefusal(account);
  if (refused) throw refused;
  // A phone signs and sends its own payments: a replacement here is a raw
  // signature, which a phone never gives (remote/signer.js). Refused before
  // anything is asked (Codex's eighth look at #1566).
  if (account.kind === 'phone') {
    throw Object.assign(new Error("This payment's account is a phone, which sends its own payments, so Freedom can't replace it."), {
      code: 'ACCOUNT_REFUSED',
    });
  }
  return account.index;
}

/**
 * `replacementAccountOf`, for the replacement itself: a refusal is
 * ACCOUNT_UNKNOWN, and nothing is signed or sent.
 */
async function replacementSignerOf(view) {
  const resolve = require('./account-resolve');
  try {
    return await replacementAccountOf(view);
  } catch (err) {
    if (!resolve.isAccountRefusal(err)) throw err;
    throw codedError(
      err.code === 'ACCOUNTS_UNAVAILABLE' ? ACCOUNTS_UNREADABLE : resolve.withSentence(err.message, 'Nothing was sent.'),
      'ACCOUNT_UNKNOWN'
    );
  }
}

/**
 * Refuses a held deployment whose Safe two records claim, as the core reads
 * them: its resend would be marked deployed at the first of them (Codex's
 * ninth look at #1566). A Safe since removed isn't one: its bytes still go.
 */
async function refuseAmbiguousDeployment(view) {
  const match = SAFE_DEPLOY_KEY.exec(view.context?.key ?? '');
  if (!match) return;
  let accounts;
  try {
    ({ accounts } = await require('./account-resolve').resolveAll());
  } catch (err) {
    if (!require('./account-resolve').isAccountRefusal(err)) throw err;
    throw codedError(ACCOUNTS_UNREADABLE, 'ACCOUNT_UNKNOWN');
  }
  const named = new Set(
    accounts.filter((account) => String(account?.recorded_address ?? '').toLowerCase() === match[2]).map((account) => account.index)
  );
  if (accounts.some((account) => named.has(account?.index) && account.duplicate === true)) {
    throw codedError(SAFE_AMBIGUOUS, 'ACCOUNT_UNKNOWN');
  }
}

async function resendHeldIntent(intentId, authorization) {
  const token = authorization?.confirmation;
  // The token is burnt however the resend ends, from the moment it arrives:
  // a read of the intent or of the accounts that fails, a deployment no one
  // Safe holds, or a Safe whose step another window took meanwhile
  // (SAFE_BUSY) leaves no confirmation outstanding (Codex's review of
  // #1566 after the 0.48.0 merge). A spent one is burnt harmlessly.
  return withConfirmation(token, async () => {
    const store = getIntentStore();
    await store.ready;
    const view = await heldView(store, intentId);
    await refuseAmbiguousDeployment(view);
    // A Safe's execution: its Safe's step, through the broadcast.
    const endSafeStep = await takeSafeStep(view);
    try {
      // The user confirmed this intent as main records it; nothing the caller
      // submits takes part.
      // Nothing is signed: the identity core spends the token (design 0012,
      // `approval.spend`, advised).
      await spendConfirmation(confirmationFor(token, CONFIRM_KINDS.INTENT_RESEND, null, resendBinding(view)));
      return await resendAndRecord(view.intentId, { hash: view.hash });
    } finally {
      endSafeStep();
    }
  });
}

/**
 * A held payment sent again on main's own step (a held Safe activation
 * retried, safe/core-accounts.js): the same `intent-resend` prompt and
 * confirmation the held-payments list asks for, in the approvals panel of
 * the asking chrome's window (`sender`), the token minted on its approval
 * and spent as the resend goes (`resendHeldIntent`). A rejection throws,
 * its code kept, and nothing is sent.
 */
async function resendWithApproval(intentId, { sender = null } = {}) {
  const store = getIntentStore();
  await store.ready;
  const payload = resendBinding(await heldView(store, intentId));
  const { issueConfirmation } = require('./signing-confirmation');
  const outcome = await require('../approvals/wallet-approvals')
    .getWalletApprovals()
    .confirm({ sender, kind: CONFIRM_KINDS.INTENT_RESEND, index: null, payload, feeChecked: false }, () =>
      issueConfirmation(CONFIRM_KINDS.INTENT_RESEND, null, payload)
    );
  if (!outcome?.approved) {
    // A token minted for an approval that didn't stand is burnt too.
    if (outcome?.token) await require('./signing-confirmation').discardConfirmation(outcome.token);
    throw codedError(outcome?.error ?? 'User rejected the request', outcome?.code);
  }
  return resendHeldIntent(intentId, { confirmation: outcome.token });
}

// What an intent-replace confirmation binds: the payment from main's
// record, the fees as submitted.
function replaceBinding(view, fees) {
  return {
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    to: view.fields.to,
    value: view.fields.value,
    data: view.fields.data,
    gasLimit: view.fields.gasLimit,
    maxFeePerGas: fees?.maxFeePerGas,
    maxPriorityFeePerGas: fees?.maxPriorityFeePerGas,
    gasPrice: fees?.gasPrice,
  };
}

async function replaceHeldIntent(intentId, fees, authorization) {
  const token = authorization?.confirmation;
  // The account that signs it again, the intent and its new transaction, as
  // the identity core binds them: the signature presents the token with the
  // intent's id, and the core spends it there (design 0012, "Replacing an
  // intent"). Burnt once the replacement has ended, whatever became of it,
  // from the moment it arrives: a read that fails, a signer the wallet
  // can't name, or a Safe whose step another window took meanwhile
  // (SAFE_BUSY) leaves no confirmation outstanding (Codex's review of
  // #1566 after the 0.48.0 merge).
  return withConfirmation(token, async () => {
    const store = getIntentStore();
    await store.ready;
    const view = await heldView(store, intentId);
    const walletIndex = await replacementSignerOf(view);
    if (!Number.isSafeInteger(walletIndex)) {
      const error = new Error("This payment's account isn't in your wallet: add it again to replace the payment.");
      error.code = 'INTENT_SIGNER_UNKNOWN';
      throw error;
    }
    const submitted = {
      maxFeePerGas: fees?.maxFeePerGas,
      maxPriorityFeePerGas: fees?.maxPriorityFeePerGas,
      gasPrice: fees?.gasPrice,
    };
    const confirmation = {
      ...confirmationFor(token, CONFIRM_KINDS.INTENT_REPLACE, walletIndex, replaceBinding(view, submitted)),
      intent: { id: view.intentId },
    };
    const confirmed = Object.fromEntries(
      Object.entries(submitted).filter(([, value]) => value !== undefined && value !== null)
    );
    // A Safe's execution: its Safe's step, through the replacement's
    // broadcast, ended in its own `finally`.
    const endSafeStep = await takeSafeStep(view);
    try {
      return await replaceAndRecord(
        view.intentId,
        confirmed,
        await getSigner(walletIndex, { confirmation, expect: require('./approved-accounts').expectFor(confirmation.token) })
      );
    } finally {
      endSafeStep();
    }
  });
}

// What an intent-close confirmation of `view` binds: the intent, and every
// hash it has, in order (the revision the user saw).
function closeBinding(view) {
  return {
    intentId: view.intentId,
    chainId: view.chainId,
    sender: view.sender,
    nonce: view.nonce,
    hashes: view.hashes.map((entry) => entry.hash),
  };
}

/**
 * Close a held intent by hand (design 0005, "State history"). The tracker
 * must show it as Couldn't confirm, with a verified read in this run that
 * saw its nonce past N at a finalized block: N is used on the finalized
 * chain, so none of its signed versions can be mined. Then, under the
 * account's lock, the store retires it, only if it still has the hashes
 * the user confirmed.
 */
async function closeHeldIntent(intentId, authorization) {
  const store = getIntentStore();
  await store.ready;
  const view = await heldView(store, intentId);
  const binding = closeBinding(view);
  await spendConfirmation(confirmationFor(authorization?.confirmation, CONFIRM_KINDS.INTENT_CLOSE, null, binding));
  const evidence = await getIntentTracker().closeEvidence(view.intentId);
  if (!evidence) {
    const error = new Error(
      "This payment can't be closed: the network hasn't shown that its place in the queue " +
        'was used.'
    );
    error.code = 'INTENT_CLOSE_REFUSED';
    throw error;
  }
  const closed = await withAccountLock({ chainId: view.chainId, sender: view.sender }, (lock) =>
    store.retire({ intentId: view.intentId, block: evidence.block, hashes: binding.hashes }, lock)
  );
  console.log(
    `[WalletIPC] Closed intent ${view.intentId} by hand; its nonce ${view.nonce} was used ` +
      `by finalized block ${evidence.block}`
  );
  await recordSettlement(view, { label: 'closed', hash: null, block: evidence.block });
  return { intentId: closed.intentId, intent: await intentSummary(closed) };
}

// A failed send's text can quote an RPC error; it reaches the renderer
// redacted, as every wallet handler's does (wallet-ipc.js, #1040).
function handle(channel, listener) {
  // Run for the window of the chrome that called: a phone account's job
  // shows its QR in that window's sidebar (APS-4, `request-window.js`).
  ipcMain.handle(channel, redactedHandler(forSenderWindow(listener)));
}

/**
 * @param {object} [options]
 * @param {() => Electron.BrowserWindow[]} [options.windows] the chrome
 *   windows to tell about changes
 */
function registerIntentIpc({
  windows = () => require('../windows/mainWindow').getMainWindows(),
} = {}) {
  handle('wallet:intents-list', async () => {
    try {
      return { success: true, intents: await listHeldIntents() };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  handle('wallet:intent-resend', async (_event, intentId, authorization) => {
    try {
      return { success: true, ...(await resendHeldIntent(intentId, authorization)) };
    } catch (err) {
      console.error('[WalletIPC] Sending a payment again failed:', err);
      return {
        success: false,
        error: err.message,
        ...(await intentFailure(err)),
        ...(await currentIntent(intentId)),
      };
    }
  });

  handle('wallet:intent-replacement-fees', async (_event, intentId) => {
    try {
      return { success: true, fees: await replacementFees(intentId) };
    } catch (err) {
      return {
        success: false,
        error: err.message,
        ...(await intentFailure(err)),
        ...(await currentIntent(intentId)),
      };
    }
  });

  handle('wallet:intent-replace', async (_event, intentId, fees, authorization) => {
    try {
      return { success: true, ...(await replaceHeldIntent(intentId, fees, authorization)) };
    } catch (err) {
      console.error('[WalletIPC] Replacing a payment failed:', err);
      return {
        success: false,
        error: err.message,
        ...(await intentFailure(err)),
        ...(await currentIntent(intentId)),
      };
    }
  });

  handle('wallet:intent-close', async (_event, intentId, authorization) => {
    try {
      return { success: true, ...(await closeHeldIntent(intentId, authorization)) };
    } catch (err) {
      console.error('[WalletIPC] Closing a payment failed:', err);
      return {
        success: false,
        error: err.message,
        ...(await intentFailure(err)),
        ...(await currentIntent(intentId)),
      };
    }
  });

  const changed = () => {
    for (const win of windows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send('wallet:intents-changed');
      } catch {
        // The window is closing.
      }
    }
  };
  getIntentStore().onChange(changed);
  getIntentTracker().onChange(changed);
}

module.exports = {
  attentionOf,
  replacementAccountOf,
  replacementSignerOf,
  closeBinding,
  currentIntent,
  intentFailure,
  intentSummary,
  registerIntentIpc,
  replaceBinding,
  replacementOffer,
  resendBinding,
  resendWithApproval,
  waitingIntents,
};

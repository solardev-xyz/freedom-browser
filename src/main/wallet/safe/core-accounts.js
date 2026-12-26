/**
 * A Safe account, run by freedom-cored (freedom-core design 0016, SAFE-3's
 * PR 3): its record, its status and its activation, through the core's
 * `safe.*` (`wallet:create-safe`, `wallet:get-safe-status` and
 * `wallet:activate-safe`, wallet-ipc.js).
 *
 * - **Create** is `safe.create`: the core reads the owners' addresses from
 *   their records, draws the salt and computes the address, and writes the
 *   record on its vault queue. Main reads no chain and computes nothing.
 * - **Status** is `safe.status`: `getSafeStatus`'s fields, and `setup`,
 *   what the core's reads show of the Safe's setup, as data (design 0016,
 *   API). It refuses nothing a signing step would: a changed or unverified
 *   setup, or a Safe not deployed, is reported, never thrown. A Safe the
 *   core reports deployed from an unverified answer has `setup` naming the
 *   code read unverified, and its record stays unmarked
 *   (renderer/lib/wallet/safe-status.js says so). What it shows of the
 *   setup also goes on the Safe's pending transaction's board
 *   (core-sends.js `noteSetup`).
 * - **Activate:** `safe.deploy` reads the code and the executor's balance,
 *   prices the deployment and judges its fee, and answers `{ deployed:
 *   true }`, `{ send }` or `{ fee_check }`.
 *   - `{ send: { kind: "executor-send", account, tx, token } }`: main signs
 *     exactly `tx` from `account` with `sign.transaction` presenting `{
 *     token, kind: "executor-send" }`, the nonce the only field it adds
 *     (under the account's lock); the signed bytes are journaled under
 *     `deployIntentKey` (below) before the broadcast; and after
 *     the receipt `safe.deployed { safe, hash }`, on whose verified evidence
 *     alone the core marks the record. The token is burnt once the send
 *     ends, spent or not.
 *   - Either way the deployment is the user's to approve first, in the
 *     approvals panel of the asking chrome's window (wallet-approvals.js
 *     `confirmActivation`, `wallet.safe_activate`), a fee the core's check
 *     passed on its own included: main signs with the token only on that
 *     approval, and burns it on a rejection.
 *   - `{ fee_check }`, the core's verdict on a fee its check didn't approve
 *     on its own (the SAFE-3 plan's point 8): asked in that panel with the
 *     verdict, twice for a fee above the threshold, and on its approval
 *     `safe.deploy { fee_ack: true }` mints the token for exactly the
 *     offered transaction, which must then be the offer shown: its
 *     executor, and the verdict's most it can cost. A fee that changed by
 *     then is asked again, up to MAX_FEE_ASKS times.
 *   - A deployment already journaled under the key (an activation retried
 *     after its first send) is sent again as it was, at its nonce, on the
 *     approval of the same `intent-resend` prompt a held payment's resend
 *     asks (intent-ipc.js `resendWithApproval`): nothing is signed, and no
 *     new fee is paid.
 *
 * - **A held deployment's speed-up** (SAFE-3's PR 7; design 0016, C1):
 *   under the hello's `safe3` `sign.transaction` signs a deployment only
 *   with its `executor-send` token, so the journal's intent-replace, main's
 *   word, can't re-sign one. `activateSafe(index, { speedUp: true })`
 *   instead asks `safe.deploy` again, asked in the panel as an activation
 *   is (above), its `{ send }` at the core's own quote checked as above, and
 *   then signed with its token at the held deployment's nonce, nothing
 *   else changed (the token leaves the nonce to main), as a replacement of
 *   the held intent: it must pay what the held one pays, and each fee must
 *   be at least 10% above its fees, or nothing is signed (a node would
 *   refuse it). Then the receipt and `safe.deployed`, as above. With no
 *   held deployment there is nothing to speed up.
 *
 * - **The Safe's own account** (safe-accounts.js; Codex's eighth look at
 *   #1566): the core deploys the first record at the Safe's index, so an
 *   activation, its speed-up or a held deployment's resend goes on only
 *   while that index is one record, a Safe's at the address main's record
 *   holds, as the core reads it: checked before anything is asked or
 *   deployed, again right before the executor signs, and again right
 *   before a held deployment's resend is asked (Codex's ninth look at
 *   #1566). Otherwise ACCOUNT_UNKNOWN, nothing asked, deployed or sent.
 *
 * Main never mints `executor-send` here (the plan's point 2): the token is
 * the core's, from `safe.deploy`, used only on the panel's approval. A refusal of the core's keeps its code
 * (wallet/safe/errors.js). The
 * token is a bearer secret: never logged, and never in an error.
 */

const { getWalletRecord, WALLET_TYPES } = require('../../identity-manager');
const { codedError, SAFE_UNVERIFIED } = require('./errors');
const safeAccounts = require('./safe-accounts');

/** v1: Safes deploy on Gnosis only (design 0016, Q24). */
const DEPLOY_CHAIN_ID = 100;

/**
 * A Safe deployment's intent key (transaction-service's
 * signAndSendTransaction): a retry of the same Safe's deployment sends the
 * held intent's own bytes again at its one nonce instead of signing anew,
 * and its speed-up replaces that intent (intent-ipc.js reads the key back).
 */
const deployIntentKey = (chainId, safeAddress) => `safe-deploy:${chainId}:${safeAddress.toLowerCase()}`;

/**
 * The Safe's executor, which pays its activation's and executions' gas: its
 * first vault (mnemonic) owner, the core's choice too. Throws when none of
 * the owners is one.
 */
function pickDefaultExecutor(ownerIndexes) {
  for (const index of ownerIndexes) {
    if (getWalletRecord(index)?.type === WALLET_TYPES.MNEMONIC) {
      return index;
    }
  }
  throw new Error('No browser account among the owners to act as executor — choose one that can pay gas');
}

/** The core's prepared executor send (cored 0.32.0, `safe::methods`). */
const SEND_KIND = 'executor-send';

/** How many fees one activation asks about in the panel before it stops. */
const MAX_FEE_ASKS = 3;

/** `confirmDeployment`'s text, the core's own for `safe.deployed`. */
const DEPLOYMENT_UNVERIFIED_TEXT =
  "Freedom sent the activation, but couldn't verify on Gnosis that it went through. " +
  'It checks again the next time you open this account. ' +
  'If it stays unverified, add an RPC provider in Settings.';

function vault() {
  return require('../../core/vault-backend').vaultBackend;
}

function signing() {
  return require('../signing-confirmation');
}

/** The approvals document's wallet prompts. */
function walletApprovals() {
  return require('../../approvals/wallet-approvals').getWalletApprovals();
}

function getSafeRecord(index) {
  const record = getWalletRecord(index);
  if (!record || record.type !== WALLET_TYPES.SAFE) {
    throw new Error(`Wallet ${index} is not a Safe account`);
  }
  return record;
}

/** Burnt, its outcome unread: the core burns it at its life's end anyway. */
function burn(token) {
  try {
    Promise.resolve(signing().discardConfirmation(token)).catch(() => {});
  } catch {
    // Burnt by the core at its life's end all the same.
  }
}

/**
 * Create a Safe account record through the core (`safe.create`).
 *
 * @param {{ name: string, ownerIndexes: number[], threshold: number }} params
 * @returns {Promise<Object>} the stored record
 */
async function createSafeAccount({ name, ownerIndexes, threshold }) {
  const { wallet } = await vault().safe.create({ name, owners: ownerIndexes, threshold });
  return wallet;
}

/**
 * The Safe's status (`safe.status`), as the core gives it: `deployed`,
 * `chainId`, `executorIndex`, `executorAddress`, `executorBalance`,
 * `estimatedCost`, `needsFunds` and `setup`.
 *
 * @param {number} index - Wallet index of the Safe record
 */
async function getSafeStatus(index) {
  getSafeRecord(index);
  const status = await vault().safe.status({ safe: index });
  // What the reads show of its setup goes on its pending transaction's
  // board too (core-sends.js, SAFE-3's PR 9): a changed Safe's offers
  // only the discard.
  require('./core-sends').noteSetup(index, status?.setup);
  return status;
}

/**
 * The core's `{ send }` checked as main signs it: the executor's send, from
 * a vault account that owns this Safe, on Gnosis, with its token. After a
 * fee the user confirmed (`shown`, the ask), it must also be the offer
 * shown: from the executor named, at the verdict's most it can cost.
 * Anything else is refused before a key is touched, its token burnt.
 */
function checkedSend(record, send, shown = null) {
  const token = typeof send?.token === 'string' && send.token.length > 0 ? send.token : null;
  const tx = send?.tx;
  const account = send?.account;
  const owner = Number.isSafeInteger(account) && record.owners.includes(account);
  const vaultAccount = owner && getWalletRecord(account)?.type === WALLET_TYPES.MNEMONIC;
  const valid =
    token &&
    send.kind === SEND_KIND &&
    vaultAccount &&
    tx !== null &&
    typeof tx === 'object' &&
    String(tx.chain_id) === String(DEPLOY_CHAIN_ID);
  if (!valid) {
    if (token) burn(token);
    throw new Error("The core's activation isn't one Freedom signs: nothing was sent");
  }
  if (shown && (account !== shown.executor || !costs(tx, shown.verdict.maxCost))) {
    burn(token);
    throw notShown();
  }
  return { token, account, tx };
}

/** Whether `tx` (the core's form) costs at most exactly `maxCost`, a verdict's. */
function costs(tx, maxCost) {
  try {
    const perGas = tx.type === 2 ? tx.max_fee_per_gas : tx.gas_price;
    return typeof maxCost === 'string' && BigInt(tx.gas_limit) * BigInt(perGas) === BigInt(maxCost);
  } catch {
    return false;
  }
}

/** Whether `safe.deploy` answered `{ fee_check }`: a fee for the user. */
function feeAsked(answer) {
  return (
    answer !== null &&
    typeof answer === 'object' &&
    Object.hasOwn(answer, 'fee_check') &&
    answer.deployed !== true
  );
}

/**
 * A locked vault refused before anything is asked or minted: the vault's
 * own lock state (`vault.status`), which, unlike a key's use, leaves the
 * auto-lock timer alone, for every kind of executor (a default path's,
 * whose address needs the vault, or an explicit path's, whose stored
 * address doesn't).
 */
async function requireUnlocked() {
  const status = await vault().status();
  if (status?.unlocked !== true) {
    const { VAULT_LOCKED_MESSAGE } = require('../vault-errors');
    throw Object.assign(new Error(VAULT_LOCKED_MESSAGE), { code: 'vault_locked' });
  }
}

/** A deployment that isn't the one the panel showed. */
function notShown() {
  return codedError(
    "This activation isn't the one shown for this account. Nothing was sent: try again.",
    signing().NOT_CONFIRMED
  );
}

/** The core's transaction's fee fields, as the panel shows a send's. */
function feeOf(tx) {
  return tx.type === 2
    ? { gasLimit: String(tx.gas_limit), maxFeePerGas: String(tx.max_fee_per_gas), maxPriorityFeePerGas: String(tx.max_priority_fee_per_gas) }
    : { gasLimit: String(tx.gas_limit), gasPrice: String(tx.gas_price) };
}

/**
 * The activation (or its speed-up) asked in the window's approvals panel
 * (wallet-approvals.js `confirmActivation`): the executor that pays, the
 * Safe, and the fee, the core's verdict (`verdict`, asked again above the
 * threshold) or its transaction's own (`fee`). `onApproved` runs on the
 * approval, before the decision is answered. Resolves with what it
 * answered; a rejection throws, its code kept.
 */
async function askActivation({ approvals, sender, record, executor, verdict = null, fee = null, speedUp }, onApproved) {
  const outcome = await approvals.confirmActivation(
    { sender, index: executor, safe: record.address, chainId: DEPLOY_CHAIN_ID, verdict, fee, speedUp },
    async () => ({ answer: await onApproved() })
  );
  if (!outcome?.approved) throw codedError(outcome?.error ?? 'User rejected the request', outcome?.code);
  return outcome.answer;
}

/**
 * The Safe's own index one record, a Safe's at the address main's record
 * holds, as the core reads it now (safe-accounts.js; Codex's eighth look at
 * #1566), or ACCOUNT_UNKNOWN: the core deploys, and marks deployed, the
 * first record at the index.
 */
function safeHolds(record) {
  return safeAccounts.check(record.index, { address: record.address });
}

/**
 * A deployment journaled before, sent again as it was, on the approval of
 * the same `intent-resend` prompt the held-payments list asks
 * (intent-ipc.js `resendWithApproval`): no signature and no token, only
 * the user's word that it goes again. Asked only while the Safe's index is
 * one record (`safeHolds`), read again here: a deployment found held after
 * a fee's prompt, or under the key's lock, comes after a wait (Codex's
 * ninth look at #1566).
 */
async function resendHeld(record, held, sender) {
  await safeHolds(record);
  const { resendWithApproval } = require('../intent-ipc');
  const sent = await resendWithApproval(held.intentId, { sender });
  return finishDeployment(record, sent.hash);
}

/**
 * Activate (deploy) the Safe through the core, as this module's header
 * says. Every deployment, speed-up and resend asks in the window's
 * approvals panel first, a fee the core's check passed on its own
 * included: main signs with the core's token only on that approval.
 * Resolves `{ safeAddress, hash }`, or `{ safeAddress, alreadyDeployed:
 * true }` for a Safe the core finds deployed.
 *
 * @param {number} index - Wallet index of the Safe record
 * @param {object} [options]
 * @param {object} [options.sender] - The asking chrome's webContents: its
 *   window's approvals panel asks
 * @param {boolean} [options.speedUp] - The held deployment re-signed at its
 *   nonce with `safe.deploy`'s send (`speedUpHeld`), not sent again as it
 *   was; refused when none is held
 *
 * The Safe's activation hold (safe-approvals.js `beginActivation`) spans
 * it all, the panel's prompt through the broadcast: the Safe's deletion is
 * refused meanwhile, and an activation refused while a deletion runs.
 */
async function activateSafe(index, options = {}) {
  const record = getSafeRecord(index);
  const hold = require('./safe-approvals').beginActivation(index);
  try {
    return await activateHeld(index, record, options);
  } finally {
    hold.release();
  }
}

async function activateHeld(index, record, { sender = null, speedUp = false } = {}) {
  // The Safe's own index one record, a Safe's at its address, as the core
  // reads it (Codex's eighth look at #1566): before anything is asked or
  // deployed, and again once the panel's wait is over.
  await safeHolds(record);
  const intentKey = deployIntentKey(DEPLOY_CHAIN_ID, record.address);
  const transactions = require('../transaction-service');
  // The deployment to speed up: the one journaled under its key, read
  // before anything is asked, and again (`speedUpHeld`) under its lock.
  const toSpeedUp = speedUp === true ? await transactions.heldIntentFor(intentKey) : null;
  if (speedUp === true && !toSpeedUp) {
    throw new Error('This account has no activation waiting to speed up');
  }
  const approvals = walletApprovals();
  // Journaled already (an activation retried after its first send): its
  // bytes go again, once the panel approves sending it again.
  const heldNow = async () => (toSpeedUp ? null : transactions.heldIntentFor(intentKey));
  const held = await heldNow();
  if (held) return resendHeld(record, held, sender);

  // `expect`: the Safe, as it is known (safe-accounts.js `expectFor`).
  const deploy = (feeAck) =>
    vault().safe.deploy({ safe: index, ...(feeAck ? { fee_ack: true } : {}), expect: require('./safe-accounts').expectFor(index) });
  const speeding = toSpeedUp !== null;
  // A locked vault is unlocked before anything is asked or minted, not
  // after the user approved the activation in the panel.
  await requireUnlocked();
  // The fee the panel showed and the user approved, which the send must then be.
  let shown = null;
  let asked = 0;
  let answer = await deploy(false);
  while (feeAsked(answer)) {
    const journaled = await heldNow();
    if (journaled) return resendHeld(record, journaled, sender);
    asked += 1;
    if (asked > MAX_FEE_ASKS) {
      throw new Error("The activation's network fee kept changing. Nothing was sent: try again.");
    }
    shown = { executor: pickDefaultExecutor(record.owners), verdict: answer.fee_check };
    answer = await askActivation(
      { approvals, sender, record, executor: shown.executor, verdict: shown.verdict, speedUp: speeding },
      () => deploy(true)
    );
  }
  if (answer?.deployed === true) return { safeAddress: record.address, alreadyDeployed: true };
  if (!answer?.send) {
    throw new Error("The core's activation isn't one Freedom signs: nothing was sent");
  }
  const send = checkedSend(record, answer.send, shown);
  if (shown === null) {
    // The core's check passed its fee on its own: the deployment is still
    // the user's to approve, with that fee, before main signs it.
    try {
      await askActivation({ approvals, sender, record, executor: send.account, fee: feeOf(send.tx), speedUp: speeding }, () => null);
    } catch (err) {
      burn(send.token);
      throw err;
    }
  }
  // Right before the executor signs, after the panel's wait.
  try {
    await safeHolds(record);
  } catch (err) {
    burn(send.token);
    throw err;
  }
  let sent;
  try {
    sent = await signing().withConfirmation(send.token, () =>
      toSpeedUp ? speedUpHeld(record, send, toSpeedUp) : sendDeployment(record, send, intentKey)
    );
  } catch (err) {
    // Another window's activation of this Safe committed its deployment
    // while this one's prompt waited: the fee approved here no longer
    // describes what would go out. Nothing was signed; that deployment goes
    // again only on the resend prompt, which names its Safe and its fee.
    if (err?.code === 'INTENT_HELD') {
      const held = await transactions.heldIntentFor(intentKey);
      if (held) return resendHeld(record, held, sender);
    }
    throw err;
  }
  return finishDeployment(record, sent.hash);
}

/**
 * The core's prepared deployment (`send`, its token's) signed at the held
 * deployment's nonce as its replacement, nothing else changed: under the
 * executor's lock, `sign.transaction` with `{ token, kind: "executor-send"
 * }` (never the journal's intent-replace, which `safe3` refuses for a
 * deployment), the signed bytes committed as a replacement of the held
 * intent, then broadcast. It must pay what the held deployment pays, from
 * its account, and raise each fee at least 10%; otherwise nothing is
 * signed (transaction-service.js `replaceIntentWith`).
 */
async function speedUpHeld(record, { token, account, tx }, held) {
  const { getSigner } = require('../signers');
  const { replaceWithAndRecord } = require('../tx-recorder');
  const executor = await getSigner(account, { confirmation: { token, kind: SEND_KIND } });
  return replaceWithAndRecord(held.intentId, sendParamsOf(tx), executor);
}

/** The payment-history row of the deployment: the executor paid gas to create the Safe. */
function historyOf(record, executor) {
  const { KINDS } = require('../tx-recorder');
  return {
    kind: KINDS.SAFE_DEPLOY,
    toAddress: record.address,
    amount: '0',
    metadata: { safeAddress: record.address, executor },
  };
}

/**
 * The core's prepared deployment, signed with its token and sent: under
 * the executor's lock its nonce added and nothing else changed;
 * `sign.transaction` with `{ token, kind: "executor-send" }`; the signed
 * bytes committed to the journal under the deployment's key; the
 * broadcast. A deployment already held under the key is refused under its
 * lock (INTENT_HELD), nothing signed: it goes again only on its own resend
 * prompt (`resendHeld`), never under this approval.
 */
async function sendDeployment(record, { token, account, tx }, intentKey) {
  const { getSigner } = require('../signers');
  const { signAndRecord } = require('../tx-recorder');
  const executor = await getSigner(account, { confirmation: { token, kind: SEND_KIND } });
  const from = await executor.getAddress();
  // A new deployment, at the fee the user approved: a held one that another
  // window's activation committed meanwhile is refused under the key's lock
  // (INTENT_HELD), and goes again only on its own resend prompt.
  return signAndRecord(sendParamsOf(tx), executor, historyOf(record, from), { intentKey, freshOnly: true });
}

/**
 * The core's transaction (`sign.transaction`'s form, no nonce) as main's
 * send parameters, the same fields, which `buildTransaction` and
 * `toCoreTransaction` give back unchanged with the nonce the only one
 * added (as page-core-sends.js `mainTxOf` reads a page's prepared send).
 */
function sendParamsOf(tx) {
  const params = {
    to: tx.to,
    value: tx.value,
    data: tx.data,
    chainId: Number(tx.chain_id),
    gasLimit: tx.gas_limit,
  };
  if (tx.type === 2) {
    params.maxFeePerGas = tx.max_fee_per_gas;
    params.maxPriorityFeePerGas = tx.max_priority_fee_per_gas;
  } else {
    params.gasPrice = tx.gas_price;
  }
  return params;
}

/**
 * After the broadcast: the receipt, then `safe.deployed { safe, hash }`,
 * which marks the record only on verified evidence (design 0016, D4). One
 * the core reports for the session only (`verified: false`), or doesn't
 * find deployed, marks nothing, and the activation says so
 * (SAFE_UNVERIFIED): the next status check reads again.
 */
async function finishDeployment(record, hash) {
  const { waitForTransaction } = require('../transaction-service');
  const receipt = await waitForTransaction(hash, DEPLOY_CHAIN_ID);
  if (receipt?.status !== 'confirmed') {
    throw new Error('Safe deployment transaction failed on chain');
  }
  // The hash tells this SAFE_UNVERIFIED (sent) apart from one thrown before
  // anything was sent: the status card must not offer Activate again while
  // a sent deployment is unverified (#1077).
  const sent = (err) => (err?.code === SAFE_UNVERIFIED ? Object.assign(err, { hash }) : err);
  let outcome;
  try {
    outcome = await vault().safe.deployed({ safe: record.index, hash });
  } catch (err) {
    throw sent(err);
  }
  if (outcome?.deployed !== true || outcome.verified === false) {
    throw sent(codedError(DEPLOYMENT_UNVERIFIED_TEXT, SAFE_UNVERIFIED));
  }
  return { safeAddress: record.address, hash };
}

module.exports = {
  DEPLOY_CHAIN_ID,
  MAX_FEE_ASKS,
  deployIntentKey,
  pickDefaultExecutor,
  createSafeAccount,
  getSafeStatus,
  activateSafe,
};

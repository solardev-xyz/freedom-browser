'use strict';

/**
 * The wallet's own approvals in the approvals document (freedom-core design
 * 0011, "The approvals document": "From APS-3 it mints none of the wallet's
 * own kinds on its own either: it opens the request in the approvals
 * document, and the token is returned only when the user approves there").
 *
 * The chrome's `wallet:confirm-signing` for one of the
 * wallet's kinds (a send, an intent's resend, replacement or close, an x402
 * payment) opens a prompt of the window's
 * own in its approvals document (`page-requests.js` `walletPrompt`), with a
 * view main builds from the request it would bind and from its own state:
 * the account, the chain, the fee check's verdict. The token is minted only
 * on the user's approval there. A fee above the threshold is confirmed by a
 * second press, on the prompt main shows again (`feeAskAgain`), as a page's
 * send is: the chrome's own acknowledgement counts for nothing.
 *
 * The chrome's screens still lead up to it (the send form, the held
 * payments, the Safe board's execution); the decision is the document's.
 *
 * A held payment's resend whose approval went stale because the payment was
 * replaced meanwhile (its latest transaction, which the token binds, is
 * another) is asked again by the chrome once (`intent-resend.js`). Main
 * then says why (APS-4): the prompt names the transaction approved before
 * (`replaced`), so the user sees the payment changed, with a higher fee,
 * rather than a second prompt they didn't cause.
 *
 * A sign-in to a site over HTTP (#1152) asks here too: the card picks the
 * account and shows the message, and the document approves main's own
 * message for it (`sign-in`).
 *
 * x402's payment asks here too (APS-5), so that the chrome mints no
 * approval at all: a 402's payment (`x402-payment`), with
 * main's record of its detection (the paid URL, the seller's entry at the
 * chosen index), the active account and the allowance granted with it. An
 * auto-pay within a cap asks nothing, as before. An auto-pay cap's edit asks
 * nothing here: the pane lowers a cap through the core's narrowing, and
 * `wallet:confirm-signing` refuses `x402-cap-update` (X402-2).
 *
 * A Safe execution's executor fee that the core's own check stopped
 * (freedom-core design 0016, SAFE-3) is asked here too, as
 * `wallet.executor_send` (`confirmCoreFee`, from the board's window): the
 * core's verdict shown, and the core's `fee_ack` on the approval, nothing
 * minted by main. A Safe's activation, and its speed-up, are asked here
 * every time, as `wallet.safe_activate` (`confirmActivation`): the fee the
 * core's check passed on its own, or its verdict, asked again above the
 * threshold; main signs the core's deployment only on the approval. An
 * account's removal is asked here too, as `wallet.account_remove`
 * (`confirmAccountRemoval`), from main's record of it: what adds it back,
 * and what of it the journal still holds; the chrome's own confirmation
 * decides nothing (identity-manager.js `deleteDerivedWallet`).
 *
 * What the Swarm node's own wallet spends on storage asks here too, as
 * `wallet.swarm_storage` (`confirmStorage`): a batch bought or extended, or
 * the chequebook deposit topped up (swarm/publish-setup-service.js). The
 * sidebar's storage screens choose it; the view is main's record of the
 * purchase, and the node is told to pay only on the approval here.
 */

// The kinds `confirm` asks, each with its prompt's kind. A `safe-send` is
// only ever the SafeTx the core built, main's own (safe/core-sends.js,
// safe/ledger-owners.js); a Safe activation's executor fee is the core's
// (`confirmCoreFee`), never a token main mints.
const PROMPT_KINDS = Object.freeze({
  'wallet-send': 'wallet.send',
  'safe-send': 'wallet.safe_send',
  'intent-resend': 'wallet.intent_resend',
  'intent-replace': 'wallet.intent_replace',
  'intent-close': 'wallet.intent_close',
  'x402-payment': 'wallet.x402_payment',
  'sign-in': 'wallet.sign_in',
});
const CORE_FEE_PROMPT_KIND = 'wallet.executor_send';
const ACTIVATE_PROMPT_KIND = 'wallet.safe_activate';
const REMOVE_PROMPT_KIND = 'wallet.account_remove';
const STORAGE_PROMPT_KIND = 'wallet.swarm_storage';
const CREDIT_PROMPT_KIND = 'wallet.swarm_credit';
const STORAGE_ACTIONS = new Set(['buy', 'extend', 'deposit']);

const REJECTED = Object.freeze({ approved: false, error: 'User rejected the request', code: 'USER_REJECTED' });
const NO_WINDOW = Object.freeze({ approved: false, error: 'This window has no approvals document', code: 'NO_WINDOW' });
// Past the prompt budget (0011, "Prompt views"): nothing is asked, and no
// token minted.
const LIMITED = Object.freeze({
  approved: false,
  error: 'Too many approvals are waiting in the panel',
  code: 'LIMIT_EXCEEDED',
});
const NO_ACCOUNT = Object.freeze({
  approved: false,
  error: "This request's account isn't in the wallet",
  code: 'ACCOUNT_UNKNOWN',
});

// The kinds whose token binds the index of the account that signs: the
// panel must show that very account, from main's wallet list, or nothing
// is asked. An intent's kinds bind its sender's address instead, which a
// held payment may keep after its account has left the wallet.
const INDEX_BOUND = new Set(['wallet-send', 'safe-send', 'x402-payment', 'sign-in']);
// The kinds whose token signs directly as the account (not a Safe's flow):
// the account must be one the core signs as, at the view and again right
// before the token is minted (Codex's eighth look at #1566). Close, resend
// and a removal only label an account, which may be one that never signs.
const DIRECT_SIGNING = new Set(['wallet-send', 'x402-payment', 'sign-in', 'intent-replace']);

// The core's refusal of a mint for its fee check (`signing-confirmation.js`),
// as fee-check.js codes it: the fee is asked again.
const FEE_CHECK_ASK_AGAIN = 'FEE_CHECK_ASK_AGAIN';

// A fee verdict's fields (the reference's `checkFees`, and the core's).
const VERDICT_FIELDS = Object.freeze([
  'maxCost',
  'comparable',
  'ratio',
  'above',
  'oneEndpoint',
  'basis',
  'autoApprove',
]);

// ERC-20's transfer(address,uint256): the recipient and the amount, read
// from the data main binds, so the panel says what a token send does.
const TRANSFER = /^0xa9059cbb0{24}([0-9a-fA-F]{40})([0-9a-fA-F]{64})$/;

// How long main remembers a resend's approval, to say why it is asked again:
// the life of the token it minted (signing-confirmation.js), within which a
// stale one is refused and asked again at once.
const RESEND_MEMORY_MS = 2 * 60 * 1000;
const RESEND_MEMORY_MAX = 32;

// Whether the E2E test harness is on (test-mode.js), read once.
let harness;
const harnessOn = () => {
  if (harness === undefined) {
    try {
      harness = require('../test-mode').isTestModeRequested() === true;
    } catch {
      harness = false;
    }
  }
  return harness;
};

/**
 * A held payment as the journal holds it (intent-store.js): for a resend's
 * view and a replacement's signer (wallet-ipc.js `intentAccount`), read the
 * same way. The E2E harness's held payments, which its stubs answer for,
 * only with the test harness on (test-mode.js decides, read once).
 */
async function readHeldIntent(intentId) {
  const planted = harnessOn() ? globalThis.__freedomTestHeldIntents?.get?.(intentId) : undefined;
  if (planted) return planted;
  const store = require('../wallet/intent-store').getIntentStore();
  await store.ready;
  return store.get(intentId);
}

const isQuantity = (value) => typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value);

function decimal(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    const n = BigInt(value);
    return n < 0n ? null : n.toString();
  } catch {
    return null;
  }
}

function hexData(value) {
  if (value === undefined || value === null || value === '') return '0x';
  return typeof value === 'string' && /^0x(?:[0-9a-fA-F]{2})*$/.test(value) ? value.toLowerCase() : '0x';
}

/** A transaction's fee fields as main binds them, decimal. */
function feeOf(payload) {
  const fee = { gasLimit: decimal(payload?.gasLimit) };
  const maxFee = decimal(payload?.maxFeePerGas);
  const tip = decimal(payload?.maxPriorityFeePerGas);
  if (maxFee !== null && tip !== null) {
    fee.maxFeePerGas = maxFee;
    fee.maxPriorityFeePerGas = tip;
  } else {
    fee.gasPrice = decimal(payload?.gasPrice);
  }
  return Object.values(fee).every(isQuantity) ? fee : null;
}

/**
 * The Safe a held payment is for, by its journal key: a deployment's
 * (`safe-deploy:<chain>:<address>`, safe/core-accounts.js) or an
 * execution's (`safe-exec:…`, whose transaction calls the Safe); else null.
 */
function heldSafeOf(held) {
  const key = typeof held?.context?.key === 'string' ? held.context.key : '';
  const address = key.startsWith('safe-deploy:') ? key.split(':')[2] : key.startsWith('safe-exec:') ? held.fields?.to : null;
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address) ? address : null;
}

function txOf(source) {
  return {
    to: typeof source?.to === 'string' ? source.to : '',
    value: decimal(source?.value) ?? '0',
    data: hexData(source?.data),
  };
}

const textOr = (value, fallback = '') => (typeof value === 'string' ? value : fallback);

function transferOf(tx) {
  const match = TRANSFER.exec(tx.data);
  if (!match) return null;
  return { token: tx.to, recipient: `0x${match[1]}`, amount: BigInt(`0x${match[2]}`).toString() };
}

/**
 * What the wallet's Safe-send approval shows of the SafeTx the core built,
 * beyond its recipient, amount and data (freedom-core design 0016,
 * SAFE-3): its nonce, as "Safe transaction #N". This is
 * the SAFE-3 plan's [U] #15 option (a), built while the user decides; the
 * one place to change, with `wallet.safe_send`'s template in
 * approvals-kinds.js, for (b), all ten fields, or (c), today's view.
 */
function builtSafeTxView(safeTx) {
  return { nonce: safeTx.nonce };
}

/**
 * @param {object} deps
 * @param {(windowId: number, spec: object) => Promise<object>} deps.walletPrompt
 * @param {(contents: object) => number|null} deps.chromeWindowOf
 * @param {object} [deps.accounts] - wallet/account-resolve.js, or a fake of it
 * @param {(chainId: number) => string|null} deps.chainName
 * @param {(chainId: number) => string|null} deps.nativeSymbol
 * @param {(chainId: number) => number|null} [deps.nativeDecimals] the
 *   decimals of the chain's native currency in main's token snapshot, which
 *   the panel formats native amounts with (18 when main has none)
 * @param {(listener: Function) => Function} [deps.onTokensChanged] main's
 *   token snapshot's changes (token-registry.js): `listener` after each,
 *   until the function returned is called
 * @param {(tx: object) => Promise<object>} deps.checkFees
 * @param {(tx: object, options: object) => Promise<object>} deps.checkAtApproval
 * @param {(chainId: number, asset: string) => object|null} [deps.tokenOf] an
 *   asset main knows: `{ symbol, decimals }` from its token list
 * @param {(accept: object) => object|null} [deps.x402Tuple] an x402 entry's
 *   `{ chainId, asset, amount }`, or null for a network main can't pay on
 * @param {(url: string) => string|null} [deps.x402Origin] the paid URL's
 *   origin, the key its allowance is granted under
 * @param {() => number} [deps.now]
 */
function createWalletApprovals({
  walletPrompt,
  chromeWindowOf,
  chainName = () => null,
  nativeSymbol = () => null,
  nativeDecimals = () => null,
  onTokensChanged = () => () => {},
  checkFees,
  checkAtApproval,
  tokenOf = () => null,
  x402Tuple = () => null,
  x402Origin = () => null,
  // A held payment as the journal holds it (intent-store.js), for its
  // resend's view: the Safe it activates or executes for, and its fee.
  heldIntent = readHeldIntent,
  now = () => Date.now(),
  // Which account the core signs as (wallet/account-resolve.js,
  // `accounts.resolve`): every label the panel shows for an account.
  accounts = require('../wallet/account-resolve'),
}) {
  // A held payment's last approved resend, by intent id: the hash it bound.
  const resends = new Map();

  /**
   * The transaction a resend of this payment was approved for moments ago,
   * when that was another than the one now asked about: the payment was
   * replaced since. Read once.
   */
  function replacedSince(payload) {
    const id = typeof payload?.intentId === 'string' ? payload.intentId : null;
    const last = id === null ? null : resends.get(id);
    if (!last) return null;
    resends.delete(id);
    if (now() - last.at > RESEND_MEMORY_MS) return null;
    return typeof payload.hash === 'string' && last.hash.toLowerCase() !== payload.hash.toLowerCase() ? last.hash : null;
  }

  function rememberResend(payload) {
    if (typeof payload?.intentId !== 'string' || typeof payload.hash !== 'string') return;
    resends.delete(payload.intentId);
    resends.set(payload.intentId, { hash: payload.hash, at: now() });
    while (resends.size > RESEND_MEMORY_MAX) resends.delete(resends.keys().next().value);
  }

  const unreadable = () =>
    Object.assign(new Error("Freedom couldn't read the wallet's accounts right now, so nothing was asked. Try again."), {
      code: 'ACCOUNT_UNKNOWN',
    });
  // An account the core answered (`accounts.resolve`), as the panel shows it:
  // the address it signs as, and the one its record holds (`recorded`).
  const labelOf = (account) =>
    Object.defineProperty(
      {
        index: account.index,
        name: typeof account.name === 'string' ? account.name : '',
        address: account.address ?? account.recorded_address ?? null,
        type: require('../wallet/account-resolve').typeOf(account) ?? 'unknown',
      },
      // Main's, never the panel's.
      'recorded',
      { value: account.recorded_address ?? account.address ?? null, enumerable: false }
    );

  // The account as the core signs as it (`accounts.resolve`, freedom-browser
  // #1566): main reads no metadata of its own for a label. By index (the
  // account a token signs with): null when no record names it (a device
  // account gone, or a vault index the wallet doesn't list: the panel shows
  // only the wallet's accounts). By address (an intent's sender;
  // `preferIndex` the index its replacement signs with): the account that
  // signs for it, or the address alone, `unknown`, when no record holds
  // it. Two records at the index, a sender's record that another at its
  // index shadows (signing reads the other), a locked vault that may hold
  // it, or accounts the core can't read now ask nothing (ACCOUNT_UNKNOWN,
  // the reason said).
  async function accountOf({ index = null, address = null, preferIndex = null, signs = false } = {}) {
    const byIndex = index !== null;
    if (byIndex && !Number.isSafeInteger(index)) return null;
    const rules = require('../wallet/account-resolve');
    // `signs`: the account the token signs as directly, which must be one
    // the core signs as (or would once unlocked).
    const refuseUnlessSigns = (account) => {
      const refused = signs ? rules.signingRefusal(account) : null;
      if (refused) throw refused;
    };
    try {
      if (byIndex) {
        const { account } = await accounts.resolveIndex(index);
        if (account.recorded === false) return null;
        refuseUnlessSigns(account);
        return labelOf(account);
      }
      const found = typeof address === 'string' ? await accounts.resolveAddress(address, { preferIndex }) : null;
      if (found?.reason === 'shadowed') throw rules.signingRefusal(found);
      if (found) refuseUnlessSigns(found);
      return found ? labelOf(found) : { index: null, name: '', address: typeof address === 'string' ? address : null, type: 'unknown' };
    } catch (err) {
      if (err?.code === 'ACCOUNT_ABSENT') return null;
      if (err?.code === 'ACCOUNT_AMBIGUOUS' || err?.code === 'ACCOUNTS_LOCKED' || err?.code === 'ACCOUNT_REFUSED') {
        throw Object.assign(new Error(require('../wallet/account-resolve').withSentence(err.message, 'Nothing was asked.')), { code: 'ACCOUNT_UNKNOWN' });
      }
      if (err?.code === 'ACCOUNTS_UNAVAILABLE') throw unreadable();
      throw err;
    }
  }

  function chainOf(chainId) {
    let name;
    let symbol;
    let decimals;
    try {
      name = chainName(chainId) || null;
    } catch {
      name = null;
    }
    try {
      symbol = nativeSymbol(chainId) || null;
    } catch {
      symbol = null;
    }
    // The native currency's decimals as the wallet has them now (a custom
    // chain's may be 6): the panel formats the value and fee with them
    // (Codex on freedom-browser #1663, B8).
    try {
      decimals = nativeDecimals(chainId);
    } catch {
      decimals = null;
    }
    return { id: chainId, name, symbol: symbol || 'ETH', decimals: Number.isInteger(decimals) ? decimals : 18 };
  }

  // An asset as main's token list has it, for amounts in whole units.
  function tokenView(chainId, asset) {
    let token;
    try {
      token = tokenOf(chainId, asset);
    } catch {
      token = null;
    }
    if (!token || typeof token.symbol !== 'string' || !Number.isSafeInteger(token.decimals)) return null;
    return { symbol: token.symbol, decimals: token.decimals };
  }

  function safely(fn, ...args) {
    try {
      return fn(...args) ?? null;
    } catch {
      return null;
    }
  }

  // A 402's payment (APS-5): the seller's entry as main's record of the
  // detection holds it, and what main makes of it (the chain, the asset).
  function x402PaymentView(account, payload) {
    const accept = payload.accept;
    const tuple = safely(x402Tuple, accept);
    const chainId = Number.isSafeInteger(tuple?.chainId) && tuple.chainId > 0 ? tuple.chainId : null;
    const grant = payload.grant ? { capAmount: payload.grant.capAmount, windowSeconds: payload.grant.windowSeconds } : null;
    return {
      account,
      site: textOr(safely(x402Origin, payload.url)),
      url: textOr(payload.url),
      payment: {
        scheme: textOr(accept.scheme),
        network: textOr(accept.network),
        asset: textOr(accept.asset),
        amount: decimal(accept.amount ?? accept.maxAmountRequired) ?? '0',
        payTo: textOr(accept.payTo),
      },
      chain: chainId === null ? null : chainOf(chainId),
      token: chainId === null ? null : tokenView(chainId, tuple.asset),
      grant,
    };
  }


  /**
   * Main's view of the request, for its kind's template in the document.
   * Null for an index-bound kind whose account main can't show.
   */
  async function viewOf(kind, index, payload, { verdict, askAgain, replaced = null }) {
    const feeCheck = verdict ? { ...verdict } : null;
    let account = null;
    if (INDEX_BOUND.has(kind)) {
      account = Number.isSafeInteger(index) ? await accountOf({ index, signs: DIRECT_SIGNING.has(kind) }) : null;
      if (!account) return null;
    }
    switch (kind) {
      case 'wallet-send': {
        const tx = txOf(payload);
        return {
          account,
          chain: chainOf(payload.chainId),
          tx,
          transfer: transferOf(tx),
          fee: feeOf(payload),
          feeCheck,
          feeAskAgain: askAgain,
        };
      }
      case 'safe-send': {
        // The SafeTx the core built (`{ chainId, safeTx, safeTxHash }`,
        // safe/core-sends.js), exactly as its token binds it.
        const { safeTx } = payload;
        if (safeTx === null || typeof safeTx !== 'object' || Array.isArray(safeTx)) {
          throw new Error('wallet-approvals: a Safe send shows only the SafeTx the core built');
        }
        const tx = txOf(safeTx);
        return {
          account,
          chain: chainOf(payload.chainId),
          tx,
          transfer: transferOf(tx),
          safeTx: builtSafeTxView(safeTx),
        };
      }
      case 'intent-resend': {
        // The journal's entry for exactly the hash the token binds: a Safe's
        // activation or execution names its Safe, and every entry its fee.
        // Read now (Codex rounds 4 and 5 on #1563): a journal that can't
        // answer, no entry of that hash, or one without its fee (or a Safe's
        // without its Safe), is no view, and nothing is asked. A payment
        // replaced since the list was read is asked with its current
        // binding (wallet-ipc.js `currentResendBinding`); only an ordinary
        // payment's Safe may be absent.
        const unreadable = Symbol('unreadable');
        const held = await Promise.resolve()
          .then(() => heldIntent(payload.intentId, payload))
          .catch(() => unreadable);
        const bound = held !== unreadable && held && typeof held.hash === 'string' && typeof payload.hash === 'string' && held.hash.toLowerCase() === payload.hash.toLowerCase() ? held : null;
        const fee = bound ? feeOf(bound.fields) : null;
        const safe = bound ? heldSafeOf(bound) : null;
        const ofSafe = /^safe-(?:deploy|exec):/.test(bound?.context?.key ?? '');
        if (held === unreadable || !bound || fee === null || (ofSafe && safe === null)) {
          throw Object.assign(new Error("Freedom couldn't read this payment's record, so nothing was asked. Try again."), { code: 'INTENT_UNREADABLE' });
        }
        return {
          account: await accountOf({ address: payload.sender }),
          chain: chainOf(payload.chainId),
          nonce: payload.nonce,
          hash: payload.hash,
          replaced,
          safe,
          fee,
        };
      }
      case 'intent-replace': {
        const tx = txOf(payload);
        // The account the replacement signs with: the core's answer for the
        // payment's sender, the index main resolved for it preferred
        // (wallet-ipc.js `intentAccount`), so the label and any device
        // instructions are that account's (Codex's sixth look at #1566).
        const account = await accountOf({ address: payload.sender, preferIndex: Number.isSafeInteger(index) ? index : null, signs: true });
        if (Number.isSafeInteger(index) && account?.index !== index) throw unreadable();
        return {
          account,
          chain: chainOf(payload.chainId),
          nonce: payload.nonce,
          tx,
          transfer: transferOf(tx),
          fee: feeOf(payload),
          feeCheck,
          feeAskAgain: askAgain,
        };
      }
      case 'intent-close':
        return {
          account: await accountOf({ address: payload.sender }),
          chain: chainOf(payload.chainId),
          nonce: payload.nonce,
          hashes: Array.isArray(payload.hashes) ? payload.hashes.slice() : [],
        };
      case 'x402-payment':
        return x402PaymentView(account, payload);
      case 'sign-in':
        // Main's own message (siwe-auth/intercept.js), for the site the tab
        // loaded: the site's statement is in it, so the panel shows it as
        // the page's.
        return { account, site: textOr(payload.site), message: textOr(payload.message) };
      default:
        throw new Error(`wallet-approvals: no view for ${kind}`);
    }
  }

  async function verdictFor(payload) {
    try {
      return (await checkFees(payload)) || null;
    } catch {
      return null;
    }
  }

  /**
   * Ask the user in `sender`'s window's approvals document. Resolves with
   * `{ approved: true, ...onApproved() }` only on their approval there, the
   * fee confirmed again when it is above the threshold at the press; with
   * a refusal, and nothing asked, for an index-bound kind whose account
   * main can't show, or when the prompt budget is full (`LIMITED`).
   *
   * Each prompt's decision is released (`page-requests.js` `walletPrompt`)
   * once what it started is done: a rejection at once, an approval whose
   * fee is asked again once main has the verdict that asks, and any other
   * approval once `onApproved` (the token's mint) has run, or thrown. The
   * panel's invocation is answered then. The device step comes after, with
   * the token, on the chrome's screen (design 0011: "Device steps keep
   * today's paths after the decision").
   *
   * An amount in a token's units (`current`, freedom-core #784): the
   * caller's check that the token the amount was computed from is still
   * the wallet's, against main's own record of the operation, which throws
   * (`ASSET_CHANGED`) to ask and mint nothing. It runs right before each
   * prompt is shown, with no await between; on each change to the token
   * snapshot while the prompt is up, closing it on a failure (the
   * request then ends with that refusal, nothing minted); and right
   * before `onApproved`, which mints with no await before the core's
   * `approval.issue` (Codex on freedom-browser #1663, B1).
   *
   * @param {object} request `{ sender, kind, index, payload, feeChecked, current? }`,
   *   or `windowId` in place of `sender` for a step main itself runs in a
   *   window (a Safe owner's signature, safe/ledger-owners.js); a
   *   `safe-send`'s payload is the SafeTx the core built, main's own
   *   (safe/core-sends.js), never a chrome's request
   * @param {(fee: {feeAcknowledged: boolean}) => object} [onApproved] run
   *   on the approval, before it is released, told whether the user
   *   confirmed a fee above the threshold again; what it returns joins the
   *   answer.
   */
  /**
   * Throws unless the account a direct-signing token binds is still one the
   * core signs as, as the user saw it (`shown`, the view's account): the
   * same address and kind. A vault account unlocked while the prompt was up
   * may sign as another key than the address its record stores (Codex's
   * ninth look at #1566): then nothing is minted, and the user asks again.
   */
  async function signerStillSigns(kind, index, payload, shown) {
    const account =
      kind === 'intent-replace'
        ? await accountOf({ address: payload?.sender, preferIndex: Number.isSafeInteger(index) ? index : null, signs: true })
        : await accountOf({ index, signs: true });
    if (!account || account.index === null || (Number.isSafeInteger(index) && account.index !== index)) throw unreadable();
    const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
    if (shown && (!same(account.address, shown.address) || account.type !== shown.type)) {
      throw Object.assign(
        new Error('This account now signs as another address than the one shown, so nothing was asked. Try again to see it.'),
        { code: 'ACCOUNT_UNKNOWN' }
      );
    }
  }

  /**
   * Watches the token snapshot while a prompt is up: on a change that
   * `current` refuses, `signal` aborts (the prompt closes) and `error` is
   * that refusal. `stop()` ends the watch.
   */
  function watchTokens(current) {
    const controller = new AbortController();
    const watch = { signal: controller.signal, error: null, stop: () => {} };
    let stopped = false;
    let unsubscribe = () => {};
    watch.stop = () => {
      stopped = true;
      unsubscribe();
    };
    unsubscribe =
      onTokensChanged(() => {
        if (stopped) return;
        try {
          current();
        } catch (err) {
          watch.error = err;
          watch.stop();
          controller.abort();
        }
      }) || (() => {});
    return watch;
  }

  async function confirm({ sender, windowId: inWindow, kind, index, payload, feeChecked, current = null }, onApproved = () => ({})) {
    const promptKind = PROMPT_KINDS[kind];
    if (!promptKind) throw new Error(`wallet-approvals: not a wallet kind: ${kind}`);
    let windowId = Number.isInteger(inWindow) ? inWindow : null;
    if (windowId === null) {
      try {
        windowId = chromeWindowOf(sender);
      } catch {
        windowId = null;
      }
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    let verdict = feeChecked ? await verdictFor(payload) : null;
    let askAgain = false;
    const replaced = kind === 'intent-resend' ? replacedSince(payload) : null;
    for (;;) {
      const view = await viewOf(kind, index, payload, { verdict, askAgain, replaced });
      if (!view) return NO_ACCOUNT;
      // The amount's token, still the wallet's after the view's reads, or
      // nothing is shown; and watched while the prompt is up.
      if (current) current();
      const tokensWatch = current ? watchTokens(current) : null;
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const decision = await walletPrompt(windowId, {
          kind: promptKind,
          view,
          choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
          released,
          // The chrome's request, kept here while the prompt waits: charged
          // to the prompt budget with its view.
          holds: payload,
          ...(tokensWatch ? { signal: tokensWatch.signal } : {}),
        });
        tokensWatch?.stop();
        // Closed because its token changed: that refusal, nothing minted.
        if (tokensWatch?.error) throw tokensWatch.error;
        if (decision?.error) return LIMITED;
        if (decision?.approve !== true) return REJECTED;
        if (feeChecked) {
          // The fee at the press (design 0005, A): above the threshold and
          // not yet confirmed again, the prompt is shown again, asking.
          const atPress = await checkAtApproval(payload, { acknowledged: askAgain });
          if (atPress?.askAgain) {
            verdict = { ...atPress };
            delete verdict.askAgain;
            askAgain = true;
            continue;
          }
        }
        // The account the token signs as, asked of the core again right
        // before it is minted: one that stopped being an account the core
        // signs as while the prompt was up mints nothing (Codex's eighth
        // look at #1566).
        if (DIRECT_SIGNING.has(kind)) await signerStillSigns(kind, index, payload, view.account);
        // The amount's token checked last, after every await above and
        // right before the mint (`onApproved`, no await before the core's
        // `approval.issue`): a change while the fee or the account was read
        // again mints nothing.
        if (current) current();
        let minted;
        try {
          // The core runs its own fee check as it mints (design 0012): a fee
          // it finds above the threshold, not yet confirmed again, is asked
          // again here, as main's own check asks.
          minted = await onApproved({ feeAcknowledged: askAgain });
        } catch (err) {
          if (feeChecked && err?.code === FEE_CHECK_ASK_AGAIN && err.feeCheck && !askAgain) {
            verdict = { ...err.feeCheck };
            askAgain = true;
            continue;
          }
          throw err;
        }
        if (kind === 'intent-resend') rememberResend(payload);
        // The account the user saw, for the flow that uses the token to
        // check right before it signs (wallet/approved-accounts.js). Main's,
        // never the chrome's.
        return Object.defineProperty({ ...minted, approved: true }, 'account', {
          value: DIRECT_SIGNING.has(kind) && view.account ? { index: view.account.index, address: view.account.address, type: view.account.type } : null,
          enumerable: false,
        });
      } finally {
        tokensWatch?.stop();
        release();
      }
    }
  }

  /**
   * A Safe execution's executor fee the core's own check stopped
   * (freedom-core design 0016, SAFE-3; the SAFE-3 plan's point 8):
   * `safe.execute`'s `{ fee_check }`, asked as `wallet.executor_send` in
   * window `windowId`'s panel, the board's. The core
   * keeps the offer and mints its token itself on `fee_ack`, so nothing is
   * minted here and main runs no fee check of its own: the panel shows the
   * core's verdict (`verdict`), the Safe (`safe`, the multi-owner account
   * the execution is for) and the account that pays (`index`, the core's
   * executor), and a fee above the threshold is confirmed by a second
   * press, as `confirm` asks. `onApproved` (the core's `fee_ack`) runs on
   * the approval, before the prompt is released, told whether the user
   * confirmed a fee above the threshold again; what it returns joins the
   * answer. Refused, with nothing asked, as `confirm` refuses.
   *
   * @param {object} request `{ windowId, index, safe, chainId, verdict }`
   * @param {(fee: {feeAcknowledged: boolean}) => object} [onApproved]
   */
  async function confirmCoreFee({ windowId, index, safe, chainId, verdict: given, onShown }, onApproved = () => ({})) {
    if (given === null || typeof given !== 'object' || Array.isArray(given)) {
      throw new Error('wallet-approvals: the core gave no fee verdict');
    }
    if (typeof safe !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(safe)) {
      throw new Error('wallet-approvals: no Safe address for its executor fee');
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    const account = Number.isSafeInteger(index) ? await accountOf({ index }) : null;
    if (!account) return NO_ACCOUNT;
    // The verdict's own fields, as the template reads them.
    const verdict = Object.fromEntries(
      VERDICT_FIELDS.filter((name) => Object.hasOwn(given, name)).map((name) => [name, given[name]])
    );
    let askAgain = false;
    for (;;) {
      // The template's `tx.to` is the multi-owner account the fee is paid
      // for; the core's transaction is its own, and its fee the verdict's.
      const view = {
        account,
        chain: chainOf(chainId),
        tx: { to: safe, value: '0', data: '0x' },
        fee: null,
        feeCheck: verdict,
        feeAskAgain: askAgain,
      };
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const decision = await walletPrompt(windowId, {
          kind: CORE_FEE_PROMPT_KIND,
          view,
          choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
          released,
          holds: { safe, chainId, verdict },
          onShown,
        });
        if (decision?.error) return LIMITED;
        if (decision?.approve !== true) return REJECTED;
        // Above the threshold and not yet confirmed again: shown again, asking.
        if (verdict.above === true && !askAgain) {
          askAgain = true;
          continue;
        }
        const answered = await onApproved({ feeAcknowledged: askAgain });
        return { ...answered, approved: true };
      } finally {
        release();
      }
    }
  }

  /**
   * A Safe's activation, or its speed-up (`speedUp`), asked in the panel of
   * the asking chrome's window (`sender`) as `wallet.safe_activate`, every
   * time (freedom-core design 0016, SAFE-3): the Safe (`safe`), the account
   * that pays (`index`, the core's executor) and the fee, the core's verdict
   * on a fee its check stopped (`verdict`, confirmed by a second press above
   * the threshold) or, when its check passed the fee on its own, its
   * transaction's fee fields (`fee`). `onApproved` (the core's `fee_ack`,
   * or nothing) runs on the approval, before the prompt is released; what
   * it returns joins the answer. Refused, with nothing asked, as `confirm`
   * refuses.
   *
   * @param {object} request `{ sender | windowId, index, safe, chainId, verdict, fee, speedUp }`
   * @param {() => object} [onApproved]
   */
  async function confirmActivation(
    { sender, windowId: inWindow, index, safe, chainId, verdict: given = null, fee = null, speedUp = false },
    onApproved = () => ({})
  ) {
    const hasVerdict = given !== null && typeof given === 'object' && !Array.isArray(given);
    const fields = hasVerdict ? null : feeOf(fee);
    if (!hasVerdict && fields === null) throw new Error('wallet-approvals: an activation with no fee to show');
    if (typeof safe !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(safe)) {
      throw new Error('wallet-approvals: no Safe address for its activation');
    }
    let windowId = Number.isInteger(inWindow) ? inWindow : null;
    if (windowId === null) {
      try {
        windowId = chromeWindowOf(sender);
      } catch {
        windowId = null;
      }
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    const account = Number.isSafeInteger(index) ? await accountOf({ index }) : null;
    if (!account) return NO_ACCOUNT;
    const verdict = hasVerdict
      ? Object.fromEntries(VERDICT_FIELDS.filter((name) => Object.hasOwn(given, name)).map((name) => [name, given[name]]))
      : null;
    let askAgain = false;
    for (;;) {
      const view = {
        account,
        chain: chainOf(chainId),
        safe,
        fee: fields,
        feeCheck: verdict,
        feeAskAgain: askAgain,
        speedUp: speedUp === true,
      };
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const decision = await walletPrompt(windowId, {
          kind: ACTIVATE_PROMPT_KIND,
          view,
          choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
          released,
          holds: { safe, chainId, verdict, fee: fields },
        });
        if (decision?.error) return LIMITED;
        if (decision?.approve !== true) return REJECTED;
        if (verdict?.above === true && !askAgain) {
          askAgain = true;
          continue;
        }
        const answered = await onApproved();
        return { ...answered, approved: true };
      } finally {
        release();
      }
    }
  }

  /**
   * An account's removal, asked in the panel of the asking chrome's window
   * (`sender`) as `wallet.account_remove`, from main's own record of it
   * (identity-manager.js): the account, what adds it back (`recovery`: the
   * recovery phrase, at its own derivation path, the Ledger, the phone; a
   * Safe's setup only from an exported account list, with its owners, chain
   * and threshold), and what the intent journal still holds of it (`held`:
   * payments it signed, a Safe's activation and executions), which the
   * removal leaves in Held payments. Resolves `{ approved: true }`, or
   * `confirm`'s refusals.
   *
   * @param {object} request `{ sender | windowId, index, account: { type, address, path },
   *   chainId?, safe?: { address, owners, threshold }, held: { payments, activation, executions } }`
   */
  async function confirmAccountRemoval({ sender, windowId: inWindow, index, account: record, chainId = null, safe = null, held = {} }) {
    const isSafe = record?.type === 'safe';
    if (isSafe && (typeof safe?.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(safe.address))) {
      throw new Error('wallet-approvals: no Safe address for its removal');
    }
    let windowId = Number.isInteger(inWindow) ? inWindow : null;
    if (windowId === null) {
      try {
        windowId = chromeWindowOf(sender);
      } catch {
        windowId = null;
      }
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    const account = Number.isSafeInteger(index) ? await accountOf({ index }) : null;
    const address = isSafe ? safe.address : record?.address;
    // The account the core answers at the index is still the one the
    // removal was decided for: a Safe by its own address, any other by the
    // address that signs as it, the one shown here and whose waiting
    // payments were counted (Codex's eighth look at #1566).
    const shown = isSafe ? account?.recorded : account?.address;
    if (!account || (typeof address === 'string' && String(shown ?? '').toLowerCase() !== address.toLowerCase())) return NO_ACCOUNT;
    const recovery = isSafe
      ? 'safe'
      : record?.type === 'ledger'
        ? 'ledger'
        : record?.type === 'remote'
          ? 'phone'
          : typeof record?.path === 'string' && record.path
            ? 'path'
            : 'phrase';
    let setup = null;
    if (isSafe) {
      const owners = [];
      for (const owner of Array.isArray(safe.owners) ? safe.owners : []) {
        const known = Number.isSafeInteger(owner) ? await accountOf({ index: owner }) : null;
        // Each owner by the address its record holds, the one the Safe knows
        // it by, never a key the vault derives there now (Codex's ninth look
        // at #1566).
        owners.push(known ? { index: known.index, name: known.name, address: known.recorded, type: known.type } : { index: null, name: '', address: null, type: 'unknown' });
      }
      setup = {
        chain: chainOf(chainId),
        owners,
        threshold: Number.isSafeInteger(safe.threshold) && safe.threshold > 0 ? safe.threshold : 1,
      };
    }
    const count = (value) => (Number.isSafeInteger(value) && value > 0 ? Math.min(value, 1000) : 0);
    const view = {
      account,
      recovery,
      path: recovery === 'path' ? String(record.path).slice(0, 64) : null,
      safe: setup,
      // A count main can't know (a locked vault's account: whose payments
      // they are can't be told) stays null, and the panel says so; a known
      // one is bounded (Codex's review of #1566 after the 0.48.0 merge).
      held: {
        payments: held?.payments === null ? null : count(held?.payments),
        activation: held?.activation === true,
        executions: count(held?.executions),
      },
    };
    let release;
    const released = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const decision = await walletPrompt(windowId, {
        kind: REMOVE_PROMPT_KIND,
        view,
        choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
        released,
        holds: { index, address: address ?? null },
      });
      if (decision?.error) return LIMITED;
      if (decision?.approve !== true) return REJECTED;
      return { approved: true };
    } finally {
      release();
    }
  }

  /**
   * A Swarm storage purchase the node's wallet pays for, asked in the panel
   * of the window that chose it (`sender`, or `windowId`) as
   * `wallet.swarm_storage` (publish-setup-service.js). Everything shown is
   * main's: the action (`buy`, `extend` or `deposit`), the node wallet that
   * pays (`wallet`), the chain, the most xDAI it may swap for xBZZ (`cost`,
   * wei), what it sets aside for network fees (`reserve`, wei), whether it
   * is asked once funds the wallet waited for arrived (`fundsReceived`; it
   * is only ever asked on a funded price, #1571), and what it buys: the storage's price in xBZZ
   * (`price`, PLUR), a size in bytes (`size`), days (`days`), whether the
   * batch is immutable (`immutable`), the batch extended (`batch`), and the
   * xBZZ deposited in the chequebook (`deposit`, PLUR). `signal`
   * withdraws the prompt. Resolves `{ approved: true }` only on the
   * approval; a rejection, a withdrawn prompt and a window that closed are
   * all `REJECTED`.
   *
   * @param {object} request
   */
  // Open payments of the node's wallet (#1571), as the panel lists them, or
  // null for none; undefined if malformed.
  function openOf(open) {
    if (open === null || open === undefined) return null;
    if (!Array.isArray(open) || open.length > 1024) return undefined;
    const list = [];
    for (const payment of open) {
      if (!payment || typeof payment !== 'object' || !['deposit', 'swap'].includes(payment.kind)) return undefined;
      const amount = payment.amount === null || payment.amount === undefined ? null : decimal(payment.amount);
      if (payment.amount != null && amount === null) return undefined;
      if (!Number.isSafeInteger(payment.at) || payment.at < 0) return undefined;
      const hash = payment.hash === null || payment.hash === undefined ? null : payment.hash;
      if (hash !== null && (typeof hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(hash))) return undefined;
      if (payment.sent !== undefined && typeof payment.sent !== 'boolean') return undefined;
      // The bridge's word that it was sent, through to the card.
      list.push({ kind: payment.kind, amount, at: payment.at, hash, sent: payment.sent === true });
    }
    return list.length ? list : null;
  }

  async function confirmStorage({
    sender,
    windowId: inWindow,
    signal,
    action,
    wallet,
    chainId,
    cost,
    reserve,
    fundsReceived = false,
    price = null,
    size = null,
    days = null,
    immutable = null,
    batch = null,
    deposit = null,
    // Open payments of the node's wallet it goes ahead beside (the user said
    // they checked): `[{ kind, amount, at, hash }]`.
    open = null,
    // A buy of a wallet whose earlier buy may have paid while Freedom can't
    // confirm it produced a batch (Codex round 30): said on the card.
    unresolved = false,
    // Storage that adds room while no batch the node lists has room: a
    // site's storage can still appear (Codex round 31), said on the card.
    noRoomListed = false,
    // No read established whether a batch has room (Codex round 32): the
    // caveat said conditionally.
    roomUnconfirmed = false,
    // When the list behind either was read (Codex round 35): the card says
    // what that read found, dated, never what is true now.
    roomAt = null,
    // Top-ups of the node's chequebook still open beside a buy that adds to
    // the deposit (Codex round 32), as `open`.
    besideOpen = null,
  }) {
    if (!STORAGE_ACTIONS.has(action)) throw new Error(`wallet-approvals: not a storage action: ${action}`);
    if (typeof wallet !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
      throw new Error('wallet-approvals: no node wallet for a storage purchase');
    }
    if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('wallet-approvals: no chain for a storage purchase');
    const costWei = decimal(cost);
    if (costWei === null) throw new Error('wallet-approvals: no cost for a storage purchase');
    const reserveWei = decimal(reserve);
    if (reserveWei === null) throw new Error('wallet-approvals: no gas reserve for a storage purchase');
    const optional = (value, ok) => (value === null || value === undefined ? null : ok(value) ? value : undefined);
    const fields = {
      fundsReceived: typeof fundsReceived === 'boolean' ? fundsReceived : undefined,
      price: price === null || price === undefined ? null : decimal(price) ?? undefined,
      size: optional(size, (v) => Number.isSafeInteger(v) && v > 0),
      days: optional(days, (v) => Number.isSafeInteger(v) && v > 0),
      immutable: optional(immutable, (v) => typeof v === 'boolean'),
      batch: optional(batch, (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)),
      deposit: deposit === null || deposit === undefined ? null : decimal(deposit) ?? undefined,
      open: openOf(open),
      unresolved: typeof unresolved === 'boolean' ? (action === 'buy' && unresolved) : undefined,
      noRoomListed: typeof noRoomListed === 'boolean' ? (action !== 'deposit' && noRoomListed) : undefined,
      roomUnconfirmed: typeof roomUnconfirmed === 'boolean' ? (action !== 'deposit' && roomUnconfirmed) : undefined,
      roomAt: action === 'deposit' ? null : optional(roomAt, (v) => Number.isSafeInteger(v) && v > 0),
      besideOpen: action === 'buy' ? openOf(besideOpen) : null,
    };
    const bad = Object.keys(fields).find((name) => fields[name] === undefined);
    if (bad) throw new Error(`wallet-approvals: a storage purchase's ${bad} is malformed`);
    let windowId = Number.isInteger(inWindow) ? inWindow : null;
    if (windowId === null) {
      try {
        windowId = chromeWindowOf(sender);
      } catch {
        windowId = null;
      }
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    const view = {
      action,
      wallet,
      chain: chainOf(chainId),
      cost: costWei,
      reserve: reserveWei,
      ...fields,
    };
    const decision = await walletPrompt(windowId, {
      kind: STORAGE_PROMPT_KIND,
      view,
      choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
      signal,
    });
    if (decision?.error) return LIMITED;
    if (decision?.approve !== true) return REJECTED;
    return { approved: true };
  }

  /**
   * A standing permission for the Swarm node's chequebook, asked in the
   * panel of the asking chrome's window as `wallet.swarm_credit`: a cap on
   * Ant's own refills of its chequebook (`refill-cap`, `capPlur` PLUR per
   * `windowSeconds`, swarm/refill-cap.js), or paying peers from it again
   * (`pay-peers`, browsing-credit-service.js). `wallet` is the node wallet,
   * or null when main doesn't know it yet. `signal` withdraws the prompt,
   * which then answers `REJECTED`.
   */
  async function confirmCredit({ sender, windowId: inWindow, signal = null, action, capPlur = null, windowSeconds = null, wallet = null, open = null, openOmitted = 0 }) {
    if (action !== 'refill-cap' && action !== 'pay-peers') throw new Error(`wallet-approvals: not a credit action: ${action}`);
    const cap = action === 'refill-cap' ? decimal(capPlur) : null;
    if (action === 'refill-cap' && (cap === null || cap === '0' || !Number.isSafeInteger(windowSeconds) || windowSeconds <= 0)) {
      throw new Error('wallet-approvals: a refill cap needs an amount and a window');
    }
    if (wallet !== null && (typeof wallet !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(wallet))) {
      throw new Error('wallet-approvals: not a node wallet');
    }
    // The node's payments that may still land, listed beside it (#1571).
    const openList = openOf(open);
    if (openList === undefined) throw new Error('wallet-approvals: open payments are malformed');
    // Older open payments past what the card lists: it says how many.
    if (!Number.isSafeInteger(openOmitted) || openOmitted < 0) throw new Error('wallet-approvals: open payments are malformed');
    let windowId = Number.isInteger(inWindow) ? inWindow : null;
    if (windowId === null) {
      try {
        windowId = chromeWindowOf(sender);
      } catch {
        windowId = null;
      }
    }
    if (!Number.isInteger(windowId)) return NO_WINDOW;
    const decision = await walletPrompt(windowId, {
      kind: CREDIT_PROMPT_KIND,
      view: { action, capPlur: cap, windowSeconds: action === 'refill-cap' ? windowSeconds : null, wallet, open: openList, ...(openOmitted > 0 ? { openOmitted } : {}) },
      choices: (raw) => (Object.keys(raw).length === 0 ? {} : null),
      // Withdraws the prompt: the node it asks for no longer runs.
      ...(signal ? { signal } : {}),
    });
    if (decision?.error) return LIMITED;
    if (decision?.approve !== true) return REJECTED;
    return { approved: true };
  }

  /**
   * What a wallet send pays, in words, from main's own record of the
   * transaction (`tx`: to, value, data, chainId): "Send 0.01 xDAI", a
   * token transfer by its symbol from main's token list, or null when main
   * can't name it. For the line with the send's Cancel while its Ledger
   * signs (wallet-ipc.js `ledgerTurn`).
   */
  function sendSummary(tx) {
    const chainId = Number(tx?.chainId);
    if (!Number.isSafeInteger(chainId)) return null;
    const { formatUnits } = require('ethers');
    const whole = (amount, decimals) => {
      const text = formatUnits(BigInt(amount), decimals);
      return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
    };
    try {
      const plain = txOf(tx);
      const transfer = transferOf(plain);
      if (transfer) {
        const token = tokenView(chainId, transfer.token);
        return token ? `Send ${whole(transfer.amount, token.decimals)} ${token.symbol}` : null;
      }
      return `Send ${whole(plain.value, 18)} ${chainOf(chainId).symbol}`;
    } catch {
      return null;
    }
  }

  return { confirm, confirmCoreFee, confirmActivation, confirmAccountRemoval, confirmStorage, confirmCredit, viewOf, sendSummary };
}

let shared = null;

/** The app's one instance. */
function getWalletApprovals() {
  if (!shared) {
    const registry = () => require('../networks/network-registry').getAllNetworks() || {};
    const fees = require('../wallet/fee-check');
    shared = createWalletApprovals({
      walletPrompt: (windowId, spec) => require('../page/page-requests').getPageRequests().walletPrompt(windowId, spec),
      chromeWindowOf: (contents) => {
        const { BrowserWindow } = require('electron');
        const win = BrowserWindow.fromWebContents(contents);
        if (!win || win.isDestroyed() || win.webContents !== contents) return null;
        return win.id;
      },
      chainName: (chainId) => registry()?.[chainId]?.name ?? null,
      nativeSymbol: (chainId) => {
        const symbol = registry()?.[chainId]?.nativeSymbol;
        return typeof symbol === 'string' ? symbol : null;
      },
      nativeDecimals: (chainId) => require('../token-registry').nativeDecimals(chainId),
      onTokensChanged: (listener) => require('../token-registry').onTokensChanged(listener),
      checkFees: (tx) => fees.checkFees(tx),
      checkAtApproval: (tx, options) => fees.checkAtApproval(tx, options),
      tokenOf: (chainId, asset) => {
        const { getToken, getTokenKey } = require('../token-registry');
        return getToken(getTokenKey(chainId, asset)) ?? null;
      },
      x402Tuple: (accept) => require('../x402/payment-utils').tupleFromAccept(accept),
      x402Origin: (url) => require('../x402/intercept').originKeyForUrl(url),
    });
  }
  return shared;
}

module.exports = { PROMPT_KINDS, REJECTED, LIMITED, NO_ACCOUNT, createWalletApprovals, getWalletApprovals, readHeldIntent, transferOf };

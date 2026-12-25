/**
 * Chequebook Deposit Module
 *
 * Sidebar sub-screen for the node's chequebook deposit: the xBZZ its
 * chequebook holds to pay other nodes for bandwidth, uploads and (on nodes
 * that pay for them, #488) faster downloads. The node keeps it at its target
 * by itself after each storage purchase; when it runs dry, the top-up is paid
 * in xDAI through the publish setup's pay step. That is also the deposit-only
 * path the Nodes tab's Browsing Credit "Top Up Credit" opens: no storage is
 * bought.
 *
 * On an Ant with freedom-hq/ant#126 (the browsing credit service reports
 * `depositAmount`), the user picks how much to add — a preset or their own
 * amount — rather than only refilling to the node's 0.001 xBZZ target. The
 * same xDAI pay step and its guards run either way.
 */

import { walletState, registerScreenHider, takeSidebar, currentSidebarTurn } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { openPublishSetup } from './publish-setup.js';
import { openPayments, paymentNotes, landedUnread, settledPayments, describeOpenPayments, describePaymentNotes, describeSettledPayments, dismissibleNotes } from './swap-check.js';
import { managedOutside, MANAGED_OUTSIDE_DEPOSIT } from './managed-node.js';
import {
  DEPOSIT_PRESETS,
  DEFAULT_DEPOSIT_XBZZ,
  parseXbzzAmount,
  formatXbzz,
} from './browsing-credit.js';

let depositScreen;
let depositBackBtn;
let currentBzzEl;
let targetBzzEl;
let targetRow;
let walletRow;
let walletXdaiEl;
let amountSpend;
let depositText;
let depositBtn;
let amountSection;
let amountPresets;
let amountInput;
let amountError;
let notesText;
let accountText;
let settledText;
let dismissNotesBtn;
let presetButtons = [];
// The button's words beside open payments: the user's acknowledgement.
const ACKNOWLEDGE_LABEL = 'I checked, top up anyway';
// The open payments the button acknowledges (their ids, as drawn: the user
// checked those, and main lets exactly those by), or null; and the notes shown.
let acknowledging = null;
let shownNotes = [];

let isOpen = false;
let setupState = null;
// Whether the node takes a deposit amount (browsingCredit.getState()).
let amountSupported = false;
// This opening's credit lookup has answered: until then no top-up is offered,
// since the last opening's answer may not hold for this node.
let amountKnown = true;
let selectedPreset = DEFAULT_DEPOSIT_XBZZ;

export function initChequebookDeposit() {
  depositScreen = document.getElementById('sidebar-chequebook-deposit');
  depositBackBtn = document.getElementById('chequebook-deposit-back');
  currentBzzEl = document.getElementById('chequebook-current-bzz');
  targetBzzEl = document.getElementById('chequebook-target-bzz');
  targetRow = document.getElementById('chequebook-target-row');
  walletRow = document.getElementById('chequebook-wallet-row');
  walletXdaiEl = document.getElementById('chequebook-wallet-xdai');
  amountSpend = document.getElementById('chequebook-amount-spend');
  depositText = document.getElementById('chequebook-deposit-text');
  depositBtn = document.getElementById('chequebook-deposit-btn');
  amountSection = document.getElementById('chequebook-amount');
  amountPresets = document.getElementById('chequebook-amount-presets');
  amountInput = document.getElementById('chequebook-amount-input');
  amountError = document.getElementById('chequebook-amount-error');
  notesText = document.getElementById('chequebook-payment-notes');
  accountText = document.getElementById('chequebook-account');
  settledText = document.getElementById('chequebook-payment-settled');
  dismissNotesBtn = document.getElementById('chequebook-dismiss-notes');

  presetButtons = DEPOSIT_PRESETS.map((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'safe-preset';
    btn.dataset.xbzz = preset.xbzz;
    const title = document.createElement('span');
    title.className = 'safe-preset-title';
    title.textContent = `${preset.xbzz} xBZZ`;
    const detail = document.createElement('span');
    detail.className = 'safe-preset-detail';
    detail.textContent = preset.detail;
    btn.append(title, detail);
    btn.addEventListener('click', () => {
      selectedPreset = preset.xbzz;
      if (amountInput) amountInput.value = '';
      render();
    });
    amountPresets?.appendChild(btn);
    return btn;
  });
  amountInput?.addEventListener('input', () => render());

  registerScreenHider(() => closeChequebookDeposit());

  depositBackBtn?.addEventListener('click', () => closeChequebookDeposit());
  depositBtn?.addEventListener('click', () => handleTopUp());
  // The notes shown, dismissed: they hold nothing back already.
  dismissNotesBtn?.addEventListener('click', () => {
    for (const note of dismissibleNotes(shownNotes)) void window.publishSetup?.dismissPaymentNote?.(note.id);
  });

  window.publishSetup?.onState((state) => {
    setupState = state;
    // A good read since the screen opened ends a failed fresh read.
    if (
      readFailed &&
      state?.accountError === false &&
      state.account?.stale === false &&
      state.account.readAt >= openedAt
    ) {
      readFailed = false;
    }
    if (isOpen) render();
  });
}

export async function openChequebookDeposit() {
  if (refuseSubscreenWhileInFlight('Chequebook deposit screen')) return;

  if (!takeSidebar()) return;
  depositScreen?.classList.remove('hidden');
  isOpen = true;

  // Nothing old is shown as current: the balance waits for the node to be
  // read again (a fresh watch answers after that read).
  const visit = ++openVisit;
  amountKnown = false;
  freshRead = false;
  readFailed = false;
  openedAt = Date.now();
  render();
  const credit = Promise.resolve(window.browsingCredit?.getState()).then(
    (value) => value?.depositAmount === true,
    () => false
  );
  let setup;
  try {
    setup = (await window.publishSetup?.watch('chequebook-deposit', true, { fresh: true })) ?? null;
  } catch {
    setup = null;
  }
  // A later opening, or a close, owns the screen now.
  if (visit !== openVisit || !isOpen) return;
  // Applied as it arrives, so a push after it (newer) isn't overwritten.
  if (setup) setupState = setup;
  freshRead = true;
  // No fresh answer: what the push subscription holds is last known.
  readFailed = !setup;
  render();
  const supported = await credit;
  if (visit !== openVisit || !isOpen) return;
  amountSupported = supported;
  amountKnown = true;
  render();
}

/** The amount picked: the typed one when there is one, else the preset. */
function chosenAmount() {
  const typed = amountInput?.value.trim();
  return parseXbzzAmount(typed || selectedPreset);
}

export function closeChequebookDeposit() {
  if (isOpen) void window.publishSetup?.watch('chequebook-deposit', false);
  openVisit += 1;
  isOpen = false;
  depositScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
}

// The screen's own fresh read has answered (openChequebookDeposit), and
// whether it failed.
let freshRead = true;
let readFailed = false;
let openedAt = 0;
// Each opening's number: an answer for an earlier one is dropped.
let openVisit = 0;

/** "HH:MM" of a read time in ms, or ''. */
function readTime(at) {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * The account Check Deposit's lists are filtered by: the one read now, or,
 * after a read that failed (`lastKnown`), the last one read, said so
 * (Codex round 30): main keeps the previous account after a timeout or 5xx.
 */
export function describeAccountRead(state, { lastKnown = false } = {}) {
  const account = state?.account;
  const wallet = typeof account?.walletAddress === 'string' ? account.walletAddress : null;
  const book = account?.chequebook?.address ?? null;
  const short = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
  if (!wallet) return 'The account these payments are listed for is unknown just now.';
  const chequebook = book ? `chequebook ${short(book)}` : account.chequebookState === 'absent' ? 'no chequebook' : 'a chequebook Freedom couldn\'t read';
  if (lastKnown) return `Listed for the last known account: wallet ${short(wallet)}, ${chequebook}. Freedom couldn't read it again just now.`;
  return `Listed for the account read now: wallet ${short(wallet)}, ${chequebook}.`;
}

function render() {
  const account = freshRead ? setupState?.account : null;
  const chequebook = account?.chequebook;
  // The last read failed: what is shown is last known, not current.
  const failedNow = freshRead && (readFailed || setupState?.accountError === true);
  const stale = Boolean(account) && (failedNow || account.stale === true);
  // Payments that may still land (#1571): while one is open the balance
  // can't tell whether it went through, so nothing says "used up" and no
  // plain top-up is offered: they are listed, and a top-up goes only once
  // the user says they checked. Likewise right after a landing, until a
  // balance read since its receipt is shown.
  const open = freshRead ? openPayments(setupState) : [];
  const landed = freshRead ? landedUnread(setupState) : null;
  const notes = freshRead ? paymentNotes(setupState) : [];
  const checkFirst = open.length > 0 || Boolean(landed);
  shownNotes = notes;

  if (currentBzzEl) {
    currentBzzEl.textContent = chequebook?.deposit ? `${chequebook.deposit} xBZZ` : '--';
  }
  if (targetBzzEl) {
    targetBzzEl.textContent = chequebook?.target ? `${chequebook.target} xBZZ` : '--';
  }
  // The account these lists are of, so a result's own account can be matched
  // with it, or said unknown (Codex round 29).
  // After a read that failed, the account shown is the last known one. A
  // balance that only predates a confirmed top-up is of the account read
  // now (Codex round 31): its balance is said as old, not the account.
  const accountUnread = Boolean(account) && (failedNow || setupState?.accountError === true);
  if (accountText) accountText.textContent = describeAccountRead(freshRead ? setupState : null, { lastKnown: accountUnread });
  if (notesText) notesText.textContent = describePaymentNotes(notes);
  notesText?.classList.toggle('hidden', notes.length === 0);
  // What the chain settled, each payment once with whether it landed: the
  // one place a purchase's "may have gone out" points to (#1571).
  const settled = freshRead ? settledPayments(setupState) : [];
  if (settledText) settledText.textContent = describeSettledPayments(settled);
  settledText?.classList.toggle('hidden', settled.length === 0);
  // Offered only for notes it can clear: one a shown result keeps says so
  // on its line instead (Codex round 27).
  dismissNotesBtn?.classList.toggle('hidden', dismissibleNotes(notes).length === 0);
  // No top-up on a balance that can't be read now: it says nothing current.
  if (stale || (!account && failedNow)) {
    if (depositText) depositText.textContent = holdBackText({ account, open, landed, failed: failedNow || setupState?.accountError === true });
    amountSection?.classList.add('hidden');
    targetRow?.classList.remove('hidden');
    walletRow?.classList.add('hidden');
    depositBtn?.classList.add('hidden');
    return;
  }

  const amountMode =
    amountKnown &&
    amountSupported &&
    Boolean(chequebook) &&
    chequebook.managed !== false &&
    Boolean(setupState?.canBuy);

  // Freedom's payments that may still land, listed whatever the account
  // says, a node with no chequebook yet included: a swap of a first purchase
  // goes out before there is one (#1571).
  const known = [landed ? landedText(landed) : '', describeOpenPayments(open)].filter(Boolean).join(' ');
  let text;
  if (!account) {
    text = ['Checking the deposit…', known].filter(Boolean).join(' ');
  } else if (!chequebook) {
    // No chequebook only on the node's word ('absent'); anything else is one
    // Freedom couldn't read (main's chequebookState, Codex round 27). A
    // purchase sets one up only where Freedom can buy.
    const absent = account.chequebookState === 'absent';
    text = [
      absent
        ? `Your node reports no chequebook yet.${setupState?.canBuy && !managedOutside(setupState) ? ' Buying storage normally sets one up.' : ''}`
        : "Freedom couldn't read your node's chequebook just now.",
      known,
    ].filter(Boolean).join(' ');
  } else if (chequebook.managed === false) {
    // Its own configuration tops it up; what of Freedom's may still land is
    // said all the same (#1571).
    text = ['This node manages its chequebook deposit through its own configuration.', landed ? landedText(landed) : '', describeOpenPayments(open)].filter(Boolean).join(' ');
  } else if (managedOutside(setupState)) {
    // Freedom tops up only the node it runs: the figures, where to do it,
    // and what of Freedom's own may still land (or landed past this read),
    // so the user can tell before paying there.
    text = [MANAGED_OUTSIDE_DEPOSIT, landed ? landedText(landed) : '', describeOpenPayments(open)].filter(Boolean).join(' ');
  } else if (checkFirst) {
    // What is known, never "used up".
    text = [landed ? landedText(landed) : '', describeOpenPayments(open)].filter(Boolean).join(' ');
  } else if (chequebook.needsTopUp === true) {
    // The node's own figures, agreeing (main's depositNeed).
    // What happens next is the next check, never a prediction of how it is
    // paid (Codex round 27).
    text = 'Your node reports the deposit below its target. Freedom reads the price of a top-up before it asks you to approve one.';
  } else if (amountMode) {
    text = 'Add xBZZ to the deposit your node pays peers from. Freedom reads the price of the amount before it asks you to approve it.';
  } else if (chequebook.needsTopUp === false) {
    text = 'Your node reports the deposit at its target.';
  } else {
    // An absent flag, or figures that contradict each other, say nothing,
    // and a top-up to the target, priced only on figures that agree, isn't
    // offered on them.
    text = "Your node's figures don't say whether the deposit needs a top-up, so no top-up to its target is offered now.";
  }
  if (depositText) depositText.textContent = text;
  acknowledging = checkFirst ? open.map((payment) => payment.id) : null;

  amountSection?.classList.toggle('hidden', !amountMode);
  // The node's target caps only a target top-up; an amount can go past it, so
  // the row would read like a limit. The node wallet's xDAI shows instead:
  // an amount deposit is paid from it first.
  targetRow?.classList.toggle('hidden', amountMode);
  walletRow?.classList.toggle('hidden', !amountMode);
  if (walletXdaiEl) walletXdaiEl.textContent = account?.xdai ? `${account.xdai} xDAI` : '--';
  const walletHolds = amountMode && walletXdaiWei(account) > 0n;
  if (amountSpend) {
    amountSpend.textContent = walletHolds
      ? `The price Freedom reads for this counts the ${account.xdai} xDAI and any xBZZ in your node's wallet; you're asked for xDAI only for what is missing.`
      : '';
    amountSpend.classList.toggle('hidden', !walletHolds);
  }
  if (amountMode) {
    const typed = Boolean(amountInput?.value.trim());
    for (const btn of presetButtons) {
      const selected = !typed && btn.dataset.xbzz === selectedPreset;
      btn.classList.toggle('selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    }
    const amount = chosenAmount();
    const error = typed ? amount.error || '' : '';
    if (amountError) {
      amountError.textContent = error;
      amountError.classList.toggle('hidden', !error);
    }
    amountInput?.classList.toggle('error', Boolean(error));
    if (depositBtn) {
      depositBtn.textContent = checkFirst ? ACKNOWLEDGE_LABEL : amount.plur ? `Top Up ${formatXbzz(amount.plur)} xBZZ` : 'Top Up';
      depositBtn.disabled = !amount.plur;
      depositBtn.classList.remove('hidden');
    }
    return;
  }

  // A top-up to the target: offered when the deposit needs one, or beside
  // open payments once the user says they checked.
  const canTopUp =
    amountKnown &&
    Boolean(chequebook) &&
    (chequebook.needsTopUp === true || checkFirst) &&
    chequebook.managed !== false &&
    setupState?.canBuy;
  if (depositBtn) {
    depositBtn.textContent = checkFirst ? ACKNOWLEDGE_LABEL : 'Top Up Deposit';
    depositBtn.disabled = false;
  }
  depositBtn?.classList.toggle('hidden', !canTopUp);
}

/**
 * Why the screen offers no top-up now: the balance can't be read, or the one
 * shown was read before a top-up landed (main marks it stale).
 */
function holdBackText({ account, open, landed, failed }) {
  const at = account ? readTime(account.readAt) : '';
  const known = [landed ? landedText(landed) : '', describeOpenPayments(open)].filter(Boolean).join(' ');
  const unread = failed || !landed ? "Freedom couldn't read the deposit just now." : '';
  const when = !account
    ? 'This screen updates when the node answers again.'
    : `The balance shown${at ? ` is from ${at} and` : ''} may be out of date. This screen updates when the node answers again.`;
  return [unread, known, when].filter(Boolean).join(' ');
}

/** A landing no balance read since shows. */
function landedText(landed) {
  const amount = landed.amountPlur ? ` of ${formatXbzz(landed.amountPlur)} xBZZ` : '';
  // The time is when Freedom verified its receipt, not when it landed.
  const at = readTime(landed.at);
  return `Freedom verified a top-up${amount}${at ? ` at ${at}` : ''}. It is reading the balance again; the one shown was read before that.`;
}

/** The node wallet's xDAI in wei, 0n when unknown. */
function walletXdaiWei(account) {
  try {
    return typeof account?.xdaiWei === 'string' ? BigInt(account.xdaiWei) : 0n;
  } catch {
    return 0n;
  }
}

async function handleTopUp() {
  let request = { kind: 'deposit' };
  if (amountSection && !amountSection.classList.contains('hidden')) {
    const amount = chosenAmount();
    if (!amount.plur) return;
    // Main prices it for this amount and the approvals panel asks with the
    // most the node may swap (publish-setup-service.js).
    request = { kind: 'deposit', amountPlur: amount.plur };
  }
  // Beside open payments, the button is the user's word that they checked:
  // main lets it go ahead and its approval names them.
  if (acknowledging) request.acknowledged = acknowledging;
  if (depositBtn) depositBtn.disabled = true;
  const visit = openVisit;
  const turn = currentSidebarTurn();
  let error = null;
  let open = null;
  let about = null;
  try {
    const result = await window.publishSetup?.arm(request);
    // Refused on open payments: their ids, which Setup lists live.
    if (result && !result.ok && result.blocked === true && Array.isArray(result.open)) open = result.open.map((payment) => payment.id);
    else if (result && !result.ok) {
      error = result.error || 'Could not start the top-up.';
      about = result.operation ?? null;
    }
  } catch (err) {
    error = err?.message || 'Could not start the top-up.';
  } finally {
    // The shared button is this visit's to free: a newer visit set its own.
    if (depositBtn && visit === openVisit) depositBtn.disabled = false;
  }
  // Only while this visit still has the sidebar: a screen that took it
  // meanwhile (a Send) keeps it, and Setup shows the top-up when it is
  // opened next (#1599).
  if (visit !== openVisit || turn !== currentSidebarTurn()) return;
  closeChequebookDeposit();
  openPublishSetup({ error, open, about });
}

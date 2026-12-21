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

import { walletState, registerScreenHider } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';
import { openPublishSetup } from './publish-setup.js';
import { swapHeld, topUpHeld, nextHoldEnd } from './swap-check.js';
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
let presetButtons = [];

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

  walletState.identityView?.classList.add('hidden');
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

function render() {
  const account = freshRead ? setupState?.account : null;
  const chequebook = account?.chequebook;
  // The last read failed: what is shown is last known, not current.
  const failedNow = freshRead && (readFailed || setupState?.accountError === true);
  const stale = Boolean(account) && (failedNow || account.stale === true);
  // A top-up whose transfer may still land: the balance may not show it yet.
  // Past main's cutoff it holds nothing back, but stays as a caution.
  const pendingDeposit = freshRead ? setupState?.pendingDeposit : null;
  const pending = topUpHeld(pendingDeposit) ? pendingDeposit : null;
  // A top-up Freedom confirmed landed that no balance read since shows: the
  // record that speaks, or one main publishes beside a newer caution.
  const confirmation = pendingDeposit?.landed ? pendingDeposit : confirmationOf(pendingDeposit);
  // Past every hold, beside such a confirmation (the balance still doesn't
  // show it, or can't be read): a deliberate new top-up may go (after a
  // price read and the approval), with what is known said beside it, never
  // "used up".
  const landedLate = Boolean(confirmation) && !pending;
  // A swap for the last purchase or top-up may still land (its warning not
  // dismissed): unchanged balances prove nothing yet.
  const swapPending = freshRead && swapHeld(setupState);
  scheduleHoldEnd(freshRead ? setupState : null);

  if (currentBzzEl) {
    currentBzzEl.textContent = chequebook?.deposit ? `${chequebook.deposit} xBZZ` : '--';
  }
  if (targetBzzEl) {
    targetBzzEl.textContent = chequebook?.target ? `${chequebook.target} xBZZ` : '--';
  }
  // Neither offers a top-up: one could add a second deposit on top of one
  // that landed, or is landing, meanwhile.
  if (pending || swapPending || (stale && !landedLate) || (!account && failedNow && !landedLate)) {
    if (depositText) depositText.textContent = holdBackText({ account, stale, failedNow, pending, swapPending });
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

  let text;
  if (!account) {
    text = 'Checking the deposit…';
  } else if (!chequebook) {
    text =
      'Your node does not have a chequebook yet. Your first storage purchase creates it and funds the deposit.';
  } else if (chequebook.managed === false) {
    text = 'This node manages its chequebook deposit through its own configuration.';
  } else if (chequebook.needsTopUp) {
    text =
      'The deposit is used up, so uploads will stall and downloads use the free tier. Top it up to keep publishing and browsing at full speed; you pay in xDAI, like for storage.';
  } else if (amountMode) {
    text =
      'Add xBZZ to pay peers for faster downloads and for uploads. You pay in xDAI; your node swaps it for xBZZ.';
  } else {
    text = 'The deposit is funded. Your node tops it up by itself when you buy storage.';
  }
  // Beside a confirmation the balance conflicts with, no "used up" or "top it
  // up": only what is known (both facts, beside a newer caution).
  if (landedLate) text = pendingDeposit.landed ? lateTopUpText(pendingDeposit, account) : bothText(confirmation, pendingDeposit, account);
  else if (pendingDeposit && !pending && chequebook) text = `${lateTopUpText(pendingDeposit, account)} ${text}`;
  if (depositText) depositText.textContent = text;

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
      ? `Your node pays for this from the ${account.xdai} xDAI in its wallet first, and asks you for xDAI only if that is not enough.`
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
      depositBtn.textContent = amount.plur ? `Top Up ${formatXbzz(amount.plur)} xBZZ` : 'Top Up';
      depositBtn.disabled = !amount.plur;
      depositBtn.classList.remove('hidden');
    }
    return;
  }

  const canTopUp =
    amountKnown &&
    Boolean(chequebook?.needsTopUp) &&
    chequebook.managed !== false &&
    setupState?.canBuy;
  if (depositBtn) {
    depositBtn.textContent = 'Top Up Deposit';
    depositBtn.disabled = false;
  }
  depositBtn?.classList.toggle('hidden', !canTopUp);
}

// An open screen on a quiet node: no new state arrives when a hold ends, so
// it looks again itself then.
let holdTimer = null;
function scheduleHoldEnd(state) {
  clearTimeout(holdTimer);
  holdTimer = null;
  const end = isOpen ? nextHoldEnd(state) : null;
  if (end !== null) holdTimer = setTimeout(() => isOpen && render(), end - Date.now() + 50);
}

/** Why the screen offers no top-up now, with the time of the balance shown. */
function holdBackText({ account, stale, failedNow, pending, swapPending }) {
  const at = account ? readTime(account.readAt) : '';
  const unread = stale || failedNow ? "Freedom couldn't read the deposit just now. " : '';
  if (swapPending && !pending) {
    return `${unread}A swap of xDAI for xBZZ your node started may still be on its way, and unchanged balances can still mean it is pending. Check the node wallet's balances on the Nodes card before you top up again.`;
  }
  if (pending?.landed) {
    const amount = pending.amountPlur ? ` of ${formatXbzz(pending.amountPlur)} xBZZ` : '';
    // Within its hour; the last read failed: say so, and when Top Up returns.
    if (failedNow) {
      const confirmed = readTime(pending.confirmedAt);
      const until = readTime(pending.until);
      return `Your top-up${amount} landed${confirmed ? ` at ${confirmed}` : ''}. Freedom can't read the balance right now; Top Up comes back once a balance read shows it${until ? `, or at ${until}` : ''}.`;
    }
    return `Your top-up${amount} landed. Freedom is reading the balance again before it offers another.`;
  }
  if (pending) {
    const amount = pending.amountPlur ? ` of ${formatXbzz(pending.amountPlur)} xBZZ` : '';
    const shown = account ? `, so the balance shown${at ? ` (read at ${at})` : ''} may not include it yet` : '';
    // An earlier top-up confirmed and not yet shown holds longer: said, with
    // when the last hold ends.
    const confirmation = confirmationOf(pending);
    const lastHold = Number.isFinite(pending.holdUntil) && pending.holdUntil > pending.until ? readTime(pending.holdUntil) : '';
    if (confirmation || lastHold) {
      const landed = confirmation ? `${landedFact(confirmation, account)} ` : '';
      return `${unread}${landed}Your last top-up${amount} may still be on its way${shown}. Top Up comes back once the balance shows ${confirmation ? 'both' : 'it'}${lastHold ? `, or at ${lastHold}` : ''}.`;
    }
    return `${unread}Your last top-up${amount} may still be on its way${shown}. Top Up comes back once Freedom confirms it, or after 15 minutes if it never arrives.`;
  }
  if (!account) return `${unread}This screen updates when the node answers again.`;
  return `${unread}The balance shown${at ? ` is from ${at} and` : ''} may be out of date. This screen updates when the node answers again.`;
}

/**
 * A pending top-up past the cutoff: Freedom couldn't confirm it, which is not
 * the same as it never arriving (no balance can confirm some outcomes).
 */
function lateTopUpText(pendingDeposit, account) {
  const amount = pendingDeposit.amountPlur ? ` of ${formatXbzz(pendingDeposit.amountPlur)} xBZZ` : '';
  if (pendingDeposit.landed) return `${landedFact(pendingDeposit, account)} A new top-up adds to it.`;
  const since = readTime(pendingDeposit.since);
  const readAt = readTime(account?.readAt);
  return `Freedom couldn't confirm whether your top-up${amount}${since ? ` from ${since}` : ''} arrived. Check the balance${readAt ? ` (read at ${readAt})` : ''} before you top up again: if it still lands, a new top-up adds to it.`;
}

/** A confirmation main publishes beside a newer caution, read like one that speaks. */
function confirmationOf(pendingDeposit) {
  const confirmed = pendingDeposit?.confirmed;
  return confirmed ? { ...confirmed, landed: true, readAt: pendingDeposit.readAt } : null;
}

/** What is known of a confirmed top-up the balance doesn't show yet. */
function landedFact(confirmation, account) {
  const amount = confirmation.amountPlur ? ` of ${formatXbzz(confirmation.amountPlur)} xBZZ` : '';
  const at = readTime(confirmation.confirmedAt);
  // Confirmed, and no balance read since has answered (failing, or out).
  if (confirmation.awaitingRead) {
    return `Your top-up${amount} landed${at ? ` at ${at}` : ''}. Freedom can't read the balance since then, so the one shown is older.`;
  }
  // Confirmed, and a balance read since still doesn't show it (and maybe
  // the read after that failed): when that balance was read.
  const readAt = readTime(confirmation.readAt);
  const unread = account?.stale === true;
  return `Your top-up${amount} landed${at ? ` at ${at}` : ''}, but the balance${readAt ? ` read at ${readAt}` : ''} doesn't show it yet${unread ? ", and Freedom can't read it again right now" : ''}.`;
}

/** A confirmed top-up the balance doesn't show, beside a newer one Freedom couldn't confirm. */
function bothText(confirmation, caution, account) {
  const amount = caution.amountPlur ? ` of ${formatXbzz(caution.amountPlur)} xBZZ` : '';
  const since = readTime(caution.since);
  return `${landedFact(confirmation, account)} Freedom also couldn't confirm whether your other top-up${amount}${since ? ` from ${since}` : ''} arrived. A new top-up adds to both.`;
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
  if (depositBtn) depositBtn.disabled = true;
  let error = null;
  try {
    const result = await window.publishSetup?.arm(request);
    if (result && !result.ok) error = result.error || 'Could not start the top-up.';
  } catch (err) {
    error = err?.message || 'Could not start the top-up.';
  } finally {
    if (depositBtn) depositBtn.disabled = false;
  }
  closeChequebookDeposit();
  openPublishSetup({ error });
}

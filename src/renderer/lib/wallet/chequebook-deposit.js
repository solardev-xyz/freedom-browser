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
    if (readFailed && state?.account?.stale === false && state.account.readAt >= openedAt) {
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
  freshRead = false;
  readFailed = false;
  openedAt = Date.now();
  render();
  const [setup, credit] = await Promise.allSettled([
    window.publishSetup?.watch('chequebook-deposit', true, { fresh: true }),
    window.browsingCredit?.getState(),
  ]);
  if (setup.status === 'fulfilled' && setup.value) setupState = setup.value;
  freshRead = true;
  // No fresh answer: what the push subscription holds is last known.
  readFailed = !(setup.status === 'fulfilled' && setup.value);
  amountSupported = credit.status === 'fulfilled' && credit.value?.depositAmount === true;
  if (isOpen) render();
}

/** The amount picked: the typed one when there is one, else the preset. */
function chosenAmount() {
  const typed = amountInput?.value.trim();
  return parseXbzzAmount(typed || selectedPreset);
}

export function closeChequebookDeposit() {
  if (isOpen) void window.publishSetup?.watch('chequebook-deposit', false);
  isOpen = false;
  depositScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
}

// The screen's own fresh read has answered (openChequebookDeposit), and
// whether it failed.
let freshRead = true;
let readFailed = false;
let openedAt = 0;

/** "HH:MM" of a read time in ms, or ''. */
function readTime(at) {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function render() {
  const account = freshRead ? setupState?.account : null;
  const chequebook = account?.chequebook;
  // A read that failed after this snapshot: last known, not current. It
  // offers no top-up, which could add a second deposit on top of one that
  // landed meanwhile.
  const stale = Boolean(account) && (readFailed || account.stale === true);

  if (currentBzzEl) {
    currentBzzEl.textContent = chequebook?.deposit ? `${chequebook.deposit} xBZZ` : '--';
  }
  if (stale) {
    if (depositText) {
      const at = readTime(account.readAt);
      depositText.textContent = `Freedom couldn't read the deposit just now, so the balance shown${at ? ` is from ${at} and` : ''} may be out of date. This screen updates when the node answers again.`;
    }
    amountSection?.classList.add('hidden');
    depositBtn?.classList.add('hidden');
    return;
  }
  if (targetBzzEl) {
    targetBzzEl.textContent = chequebook?.target ? `${chequebook.target} xBZZ` : '--';
  }

  const amountMode =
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
    Boolean(chequebook?.needsTopUp) && chequebook.managed !== false && setupState?.canBuy;
  if (depositBtn) {
    depositBtn.textContent = 'Top Up Deposit';
    depositBtn.disabled = false;
  }
  depositBtn?.classList.toggle('hidden', !canTopUp);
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

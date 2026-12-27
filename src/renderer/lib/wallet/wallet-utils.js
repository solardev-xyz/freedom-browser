/**
 * Shared utility functions for wallet UI modules.
 */

import { walletState } from './wallet-state.js';

/** v1 Safes (and the funding flows) live on Gnosis. */
export const GNOSIS_CHAIN_ID = 100;

export function truncateAddress(address, startChars = 6, endChars = 4) {
  if (!address || address.length <= startChars + endChars + 3) {
    return address;
  }
  return `${address.slice(0, startChars)}…${address.slice(-endChars)}`;
}

/** The wallet record for an index (defaults to the active account). */
export function walletRecord(walletIndex = walletState.activeWalletIndex) {
  return walletState.derivedWallets?.find((wallet) => wallet.index === walletIndex);
}

/** Account type ('mnemonic' | 'ledger' | 'remote' | 'safe') for a wallet index. */
export function accountType(walletIndex) {
  return walletRecord(walletIndex)?.type;
}

export function isLedgerAccount(walletIndex) {
  return accountType(walletIndex) === 'ledger';
}

/**
 * Safe (multi-owner) accounts have no signer of their own — they
 * transact and sign (EIP-1271) through the Safe flows instead.
 */
export function isSafeAccount(walletIndex) {
  return accountType(walletIndex) === 'safe';
}

/**
 * Whether a Safe record's contract exists on Gnosis (v1's only chain).
 * Undeployed safes are receive-only: no sends, no EIP-1271.
 */
export function isSafeDeployed(wallet) {
  return Boolean(wallet?.deployed?.[GNOSIS_CHAIN_ID]);
}

// The core's word (freedom-core design 0016, SAFE-3): why a
// deployed Safe's last status check didn't find its setup unchanged, by
// wallet index. The core won't sign for it meanwhile, so Send is blocked
// as for a Safe not yet activated (send.js), until a check finds it
// unchanged again (safe-status.js).
const unsettledSafes = new Map();

/** Record (`reason`) or clear (null) a Safe's unsettled setup. */
export function setSafeSetupUnsettled(walletIndex, reason) {
  if (reason) unsettledSafes.set(walletIndex, reason);
  else unsettledSafes.delete(walletIndex);
}

/** Why a Safe's setup is unsettled (setSafeSetupUnsettled), or null. */
export function safeSetupUnsettled(wallet) {
  return unsettledSafes.get(wallet?.index) ?? null;
}

/**
 * Whether a wallet index belongs to a device account (Ledger hardware,
 * remote phone). Device accounts sign on the device: no vault unlock,
 * and approval UIs show a "confirm on your device" state instead of
 * instant signing.
 *
 * @param {number} walletIndex
 * @returns {boolean}
 */
export function isDeviceAccount(walletIndex) {
  const type = accountType(walletIndex);
  return type === 'ledger' || type === 'remote';
}

/**
 * Where a device account confirms ('your Ledger' / 'your phone'), or
 * null for vault accounts — the one type→noun mapping the approval UIs
 * build their copy from.
 */
export function deviceLabel(walletIndex) {
  return { ledger: 'your Ledger', remote: 'your phone' }[accountType(walletIndex)] || null;
}

// The executor CHOICE is static per safe record (first mnemonic owner),
// so one getSafeStatus round trip per safe is enough; the display name
// stays a live walletRecord lookup (renames should show).
const safeExecutorIndexCache = new Map();

/**
 * Display name of the owner account that pays a Safe's gas — from
 * main's getSafeStatus (the one home of executor policy), not a local
 * re-derivation. Cheap for deployed safes (record short-circuit).
 */
export async function safeExecutorName(safeIndex, isCurrent = () => true) {
  if (!safeExecutorIndexCache.has(safeIndex)) {
    try {
      const result = await window.wallet.getSafeStatus(safeIndex);
      // Only a lookup still wanted fills the cache: a stale answer would
      // stand in for a newer one, and every later line would show it.
      if (isCurrent() && result?.success && result.status?.executorIndex != null) {
        safeExecutorIndexCache.set(safeIndex, result.status.executorIndex);
      }
    } catch {
      // fall through to the generic label
    }
  }
  const executorIndex = safeExecutorIndexCache.get(safeIndex);
  if (executorIndex == null) return 'an owner account';
  return walletRecord(executorIndex)?.name || 'an owner account';
}

/**
 * The "Paid by <executor>" fee line for Safe review screens: placeholder
 * first, resolved name when it arrives.
 */
export function renderSafeFeePayer(el, safeIndex, isCurrent = () => true) {
  if (!el) return;
  el.textContent = 'Paid by an owner account';
  safeExecutorName(safeIndex, isCurrent).then((name) => {
    // A review since (another Send, another screen) has its own fee line.
    if (isCurrent()) el.textContent = `Paid by ${name}`;
  });
}

/** Pending label for approve buttons while a signature is in flight. */
export function signingButtonLabel(walletIndex) {
  if (isSafeAccount(walletIndex)) return 'Collecting signatures…';
  const label = deviceLabel(walletIndex);
  return label ? `Confirm on ${label}…` : 'Signing…';
}

/** QR options for phone-scanned codes: fixed black-on-white regardless of theme. */
export function generateScannableQr(text) {
  return window.wallet.generateQR(text, {
    width: 200,
    margin: 2,
    dark: '#000000',
    light: '#ffffff',
    errorCorrectionLevel: 'M',
  });
}

/**
 * Device accounts sign on the device — no vault key, no unlock gate.
 * Hides the unlock section and enables the confirm button; returns true
 * when the gate was bypassed so callers can skip the vault-status flow.
 *
 * @param {number} walletIndex
 * @param {HTMLElement|null} unlockEl - the unlock section to hide
 * @param {HTMLButtonElement|null} confirmBtn - the approve/confirm button
 * @returns {boolean}
 */
export function bypassUnlockGateForDevice(walletIndex, unlockEl, confirmBtn) {
  if (!isDeviceAccount(walletIndex)) return false;
  unlockEl?.classList.add('hidden');
  if (confirmBtn) confirmBtn.disabled = false;
  return true;
}

/**
 * Safe accounts have no unlock gate of their own: the signing board
 * walks through vault unlock exactly when an owner signature needs it.
 * Same contract as bypassUnlockGateForDevice.
 */
export function bypassUnlockGateForSafe(walletIndex, unlockEl, confirmBtn) {
  if (!isSafeAccount(walletIndex)) return false;
  unlockEl?.classList.add('hidden');
  if (confirmBtn) confirmBtn.disabled = false;
  return true;
}

export function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

/** Show a message in an inline error box (the `.hidden`-toggled pattern). */
export function showInlineError(el, message) {
  if (el) {
    el.textContent = message;
    el.classList.remove('hidden');
  }
}

export function hideInlineError(el) {
  if (el) {
    el.classList.add('hidden');
    el.textContent = '';
  }
}

export function timeAgo(date) {
  const seconds = Math.floor((new Date() - date) / 1000);

  const intervals = [
    { label: 'year', seconds: 31536000 },
    { label: 'month', seconds: 2592000 },
    { label: 'week', seconds: 604800 },
    { label: 'day', seconds: 86400 },
    { label: 'hour', seconds: 3600 },
    { label: 'minute', seconds: 60 },
  ];

  for (const interval of intervals) {
    const count = Math.floor(seconds / interval.seconds);
    if (count >= 1) {
      return `${count} ${interval.label}${count > 1 ? 's' : ''} ago`;
    }
  }

  return 'Just now';
}

export function formatBalance(formatted, maxDecimals = 4) {
  const num = parseFloat(formatted);
  if (isNaN(num)) return '0';
  if (num === 0) return '0';
  if (num < 0.0001) return '<0.0001';

  return num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  });
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Window options for the x402 cap-resets-every selector. Used by the
// grant editor on the approval card (dapp-x402.js) and the
// permission-manage subscreen (permission-manage.js) — single source
// of truth so a new entry / label change can't drift between surfaces.
export const X402_WINDOW_OPTIONS = [
  { label: '1 day',    seconds: 24 * 60 * 60 },
  { label: '7 days',   seconds: 7 * 24 * 60 * 60 },
  { label: '30 days',  seconds: 30 * 24 * 60 * 60 },
  { label: '90 days',  seconds: 90 * 24 * 60 * 60 },
  { label: '1 year',   seconds: 365 * 24 * 60 * 60 },
];

export function isChequebookDeployed(address) {
  return typeof address === 'string' && address !== ZERO_ADDRESS && address.length > 2;
}

export function formatRawTokenBalance(rawValue, decimals = 18) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return '--';
  }

  try {
    const value = BigInt(rawValue);
    const divisor = 10n ** BigInt(decimals);
    const integerPart = value / divisor;
    const fractionalPart = value % divisor;
    const fractional = fractionalPart.toString().padStart(decimals, '0').replace(/0+$/, '');
    const formatted = fractional ? `${integerPart}.${fractional}` : integerPart.toString();
    return formatBalance(formatted);
  } catch {
    return '--';
  }
}

// Exact parse of a typed token amount into atomic units: digits, optionally a
// point and at most `decimals` fraction digits ("0.02" + 6 → "20000"). No sign,
// exponent, separators or rounding, so the atomic value is always exactly what
// the field shows. Returns null for anything else.
export function parseTokenAmount(text, decimals) {
  if (typeof text !== 'string' || !Number.isInteger(decimals) || decimals < 0) return null;
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!match) return null;
  const [, whole, fraction = ''] = match;
  if (!whole && !fraction) return null;
  if (fraction.length > decimals) return null;
  return (BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, '0') || '0')).toString();
}

// Exact inverse of parseTokenAmount ("20000" + 6 → "0.02"): no rounding and no
// thousands separators, unlike formatRawTokenBalance, so it can prefill an
// input that is parsed back.
export function formatTokenAmountExact(atomic, decimals) {
  const value = BigInt(atomic);
  const divisor = 10n ** BigInt(decimals);
  const fraction = (value % divisor).toString().padStart(decimals, '0').replace(/0+$/, '');
  return fraction ? `${value / divisor}.${fraction}` : (value / divisor).toString();
}

// Validate an x402 spend-cap field. `minAtomic` (optional) is the charge the
// cap has to cover. Returns `{ capAmount }` in atomic units, or `{ error }`
// with the message to show next to the field.
export function validateSpendCap(text, decimals, { minAtomic = null, symbol = '' } = {}) {
  const value = String(text ?? '').trim();
  if (!value) return { error: 'Enter a spend cap.' };
  const capAmount = parseTokenAmount(value, decimals);
  if (capAmount === null) {
    return {
      error: decimals > 0
        ? `Enter an amount like 0.5, with at most ${decimals} decimals.`
        : 'Enter a whole number.',
    };
  }
  if (BigInt(capAmount) === 0n) return { error: 'The spend cap must be more than 0.' };
  if (minAtomic != null && BigInt(capAmount) < BigInt(minAtomic)) {
    const min = `${formatTokenAmountExact(minAtomic, decimals)}${symbol ? ` ${symbol}` : ''}`;
    return { error: `The spend cap must cover this payment (${min}).` };
  }
  return { capAmount };
}

export function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

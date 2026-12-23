/**
 * Receive Module
 *
 * QR code display, copy address.
 */

import { walletState, registerScreenHider, takeSidebar, onAccountChange } from './wallet-state.js';
import { refuseSubscreenWhileInFlight } from './signature-flight.js';

// DOM references
let receiveScreen;
let receiveBackBtn;
let receiveQrImage;
let receiveAddress;
let receiveCopyBtn;

// Which visit of the screen this is: a QR still being drawn for an earlier
// one (another account's address, say) is not put on this one.
let receiveVisit = 0;
// The address this visit shows: the QR, its description and Copy are all
// this one. A change of account closes the screen (initReceive).
let shownAddress = '';
// The latest Copy press and its pending label reset: an earlier press's
// answer or timer never confirms, or clears, a later one.
let copyAttempt = 0;
let copyReset = null;

export function initReceive() {
  receiveScreen = document.getElementById('sidebar-receive');
  receiveBackBtn = document.getElementById('receive-back');
  receiveQrImage = document.getElementById('receive-qr-image');
  receiveAddress = document.getElementById('receive-address');
  receiveCopyBtn = document.getElementById('receive-copy-btn');

  // Register screen hider
  registerScreenHider(() => {
    receiveVisit += 1;
    receiveScreen?.classList.add('hidden');
    resetCopyButton();
    clearShown();
  });
  // Another account active: this screen's address is the one before's, so
  // it closes rather than offer it (#1599).
  onAccountChange(() => {
    if (receiveScreen && !receiveScreen.classList.contains('hidden')) closeReceive();
  });
  // The account shown removed (a deletion main answered): its address and
  // QR go at once, whether or not main's account can be read back (#1599).
  window.addEventListener?.('wallet:active-record-removed', () => {
    if (receiveScreen && !receiveScreen.classList.contains('hidden')) closeReceive();
  });

  setupReceiveScreen();
}

function setupReceiveScreen() {
  if (receiveBackBtn) {
    receiveBackBtn.addEventListener('click', closeReceive);
  }

  if (receiveCopyBtn) {
    receiveCopyBtn.addEventListener('click', handleReceiveCopyAddress);
  }

  const receiveBtn = document.getElementById('wallet-receive-btn');
  if (receiveBtn) {
    receiveBtn.addEventListener('click', openReceive);
  }
}

const REMOVED_TEXT =
  'This account was removed. Freedom is reading the active account again: open Receive once it shows.';

export async function openReceive() {
  if (refuseSubscreenWhileInFlight('Receive screen')) return;

  const address = walletState.fullAddresses.wallet;
  if (!address) {
    console.error('[WalletUI] No wallet address available');
    return;
  }

  // The account shown was removed (a deletion main answered) and main's
  // account isn't read back yet: no address or QR of it is offered. The
  // list and main's account are read again (#1599).
  const listed = walletState.derivedWallets;
  const removed = Array.isArray(listed) && listed.length > 0 && !listed.some((w) => w.index === walletState.activeWalletIndex);

  // Receive takes the sidebar: a Send still opening or preparing ends.
  if (!takeSidebar()) return;
  receiveScreen?.classList.remove('hidden');
  const visit = ++receiveVisit;
  if (removed) {
    shownAddress = null;
    resetCopyButton();
    if (receiveAddress) receiveAddress.textContent = REMOVED_TEXT;
    if (receiveQrImage) {
      receiveQrImage.removeAttribute('src');
      receiveQrImage.alt = '';
    }
    window.dispatchEvent?.(new CustomEvent('wallet:records-changed'));
    return;
  }
  shownAddress = address;
  resetCopyButton();

  if (receiveAddress) {
    receiveAddress.textContent = address;
  }
  // No earlier visit's code stays up while this one's is drawn.
  if (receiveQrImage) {
    receiveQrImage.removeAttribute('src');
    receiveQrImage.alt = '';
  }

  const dataUrl = await generateThemedQr(address);
  // Only on this visit, and only while this is still the account's address.
  if (visit !== receiveVisit || address.toLowerCase() !== String(walletState.fullAddresses.wallet || '').toLowerCase()) return;
  if (dataUrl && receiveQrImage) {
    receiveQrImage.src = dataUrl;
    receiveQrImage.alt = `QR Code for ${address}`;
  }
}

/**
 * A QR code for `text` in the sidebar's colours: dark modules on white in the
 * light theme, light modules on the toolbar grey in the dark one. Resolves the
 * image's data URL, or null when generation fails.
 */
export async function generateThemedQr(text) {
  const isLightMode = document.documentElement.getAttribute('data-theme') === 'light';

  const toolbarColor = getComputedStyle(document.documentElement)
    .getPropertyValue('--toolbar').trim() || '#3c3c3c';

  const qrColors = isLightMode
    ? { dark: '#000000', light: '#ffffff' }
    : { dark: '#ffffff', light: toolbarColor };

  try {
    const result = await window.wallet.generateQR(text, {
      width: 200,
      margin: 2,
      dark: qrColors.dark,
      light: qrColors.light,
      errorCorrectionLevel: 'M',
    });

    if (result.success) return result.dataUrl;
    console.error('[WalletUI] Failed to generate QR code:', result.error);
  } catch (err) {
    console.error('[WalletUI] QR generation error:', err);
  }
  return null;
}

export function closeReceive() {
  receiveVisit += 1;
  receiveScreen?.classList.add('hidden');
  walletState.identityView?.classList.remove('hidden');
  resetCopyButton();
  clearShown();
}

// No code or address left behind on the hidden screen (#1599).
function clearShown() {
  shownAddress = null;
  if (receiveAddress) receiveAddress.textContent = '';
  if (receiveQrImage) {
    receiveQrImage.removeAttribute('src');
    receiveQrImage.alt = '';
  }
}

/** Copy Address as at rest, any press before forgotten. */
function resetCopyButton() {
  copyAttempt += 1;
  clearTimeout(copyReset);
  copyReset = null;
  if (receiveCopyBtn) {
    receiveCopyBtn.classList.remove('copied');
    const span = receiveCopyBtn.querySelector('span');
    if (span) span.textContent = 'Copy Address';
  }
}

async function handleReceiveCopyAddress() {
  // The address on screen, as its QR shows it.
  if (!shownAddress) return;
  // A new press: an earlier "Copied!" goes now, so a failure of this one
  // never leaves it standing (#1599).
  resetCopyButton();
  const attempt = ++copyAttempt;
  const visit = receiveVisit;

  try {
    const result = await window.electronAPI.copyText(shownAddress);
    // Main's own failure answer copied nothing.
    if (result?.success === false) throw new Error(result.error || 'Copy failed');
    // Confirmed only on the visit, and for the press, it belongs to.
    if (attempt !== copyAttempt || visit !== receiveVisit) return;

    if (receiveCopyBtn) {
      receiveCopyBtn.classList.add('copied');
      const span = receiveCopyBtn.querySelector('span');
      if (span) span.textContent = 'Copied!';

      clearTimeout(copyReset);
      copyReset = setTimeout(() => {
        if (attempt !== copyAttempt) return;
        copyReset = null;
        receiveCopyBtn.classList.remove('copied');
        if (span) span.textContent = 'Copy Address';
      }, 2000);
    }
  } catch (err) {
    console.error('[WalletUI] Copy address failed:', err);
  }
}

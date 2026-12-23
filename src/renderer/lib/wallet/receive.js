/**
 * Receive Module
 *
 * QR code display, copy address.
 */

import { walletState, registerScreenHider, takeSidebar } from './wallet-state.js';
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
// this one, whatever the active account becomes meanwhile.
let shownAddress = '';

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

export async function openReceive() {
  if (refuseSubscreenWhileInFlight('Receive screen')) return;

  const address = walletState.fullAddresses.wallet;
  if (!address) {
    console.error('[WalletUI] No wallet address available');
    return;
  }

  // Receive takes the sidebar: a Send still opening or preparing ends.
  takeSidebar();
  receiveScreen?.classList.remove('hidden');
  const visit = ++receiveVisit;
  shownAddress = address;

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
  if (visit !== receiveVisit || address !== walletState.fullAddresses.wallet) return;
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

  if (receiveCopyBtn) {
    receiveCopyBtn.classList.remove('copied');
    const span = receiveCopyBtn.querySelector('span');
    if (span) span.textContent = 'Copy Address';
  }
}

async function handleReceiveCopyAddress() {
  // The address on screen, as its QR shows it.
  if (!shownAddress) return;

  try {
    await window.electronAPI.copyText(shownAddress);

    if (receiveCopyBtn) {
      receiveCopyBtn.classList.add('copied');
      const span = receiveCopyBtn.querySelector('span');
      if (span) span.textContent = 'Copied!';

      setTimeout(() => {
        receiveCopyBtn.classList.remove('copied');
        if (span) span.textContent = 'Copy Address';
      }, 2000);
    }
  } catch (err) {
    console.error('[WalletUI] Copy address failed:', err);
  }
}

/**
 * The phone panel's view (freedom-core design 0012, "The phone panel
 * (PHN-3)").
 *
 * Shows the one job main says the panel shows (`phone:show`; main orders the
 * jobs in its tiers, first in, first out): a fixed label for what the job is
 * for, the QR main drew from the job's session URI (`phone:qr`), a status
 * line, "Generate a new code", and Cancel, or "Stop waiting" once a
 * payment's request is on the phone. It renders no request data: the
 * approvals panel showed it. Every text goes in as text; the document's
 * Trusted Types policy makes the markup sinks throw.
 *
 * Once a payment's request is on the phone, the fresh-QR retry goes: a
 * new code would ask the phone to pay a second time. Cancel becomes "Stop
 * waiting", since the browser can't recall what the phone holds.
 */

import { PHASE_STATUS_TEXT, PAYMENT_METHOD } from './phone-session.js';

const REQUEST_LABELS = {
  personal_sign: 'A site asks you to sign a message.',
  eth_signTypedData_v4: 'A site asks you to sign structured data.',
  'safe:eth_signTypedData_v4': 'Sign on your phone to approve your multi-owner transaction.',
  'safe-message:eth_signTypedData_v4':
    'Sign on your phone to approve this request with your multi-owner account.',
  eth_sendTransaction: 'Approve and send the transaction from your phone.',
  // Main's check that the phone holds the account (#1078).
  'account-check:personal_sign':
    'Sign on your phone to show this account is yours. Nothing is sent and it costs nothing.',
  // The chrome's connect call: the phone's accounts.
  'connect:eth_requestAccounts':
    "Scan this code with your phone's camera or wallet app to connect it. The connection is peer-to-peer and end-to-end encrypted.",
};

const CLOSING_PHASES = new Set(['done', 'cancelled', 'aborted', 'error']);

// The code's size: its full 200 px where there is room, smaller in a short
// panel so the whole code fits under the Ledger line at once, never below
// what a phone still scans. The white frame around it adds 16 px, and a
// few px of air keep it off the edges.
const CODE_MAX_PX = 200;
const CODE_MIN_PX = 120;
const CODE_FRAME_PX = 16;
const CODE_AIR_PX = 8;

/** The code's side for a viewport `height` with `covered` px kept at its top. */
export function codeSize(height, covered = 0) {
  const room = Math.floor(height - covered - CODE_FRAME_PX - CODE_AIR_PX * 2);
  return Math.max(CODE_MIN_PX, Math.min(CODE_MAX_PX, room));
}

const CANCEL_LABEL = 'Cancel';
// A payment on the phone can't be cancelled from here, only no longer waited for.
const STOP_WAITING_LABEL = 'Stop waiting';

/** The label for a job, from its context and method. */
export function labelFor(context, method) {
  return REQUEST_LABELS[`${context}:${method}`] || REQUEST_LABELS[method] || 'Signature request';
}

/**
 * @param {Object} deps
 * @param {Object} deps.broker - the session broker (phone-session.js)
 * @param {typeof window.phonePanel} deps.host - the panel's preload bridge to main
 * @param {Document} [deps.doc]
 * @param {(theme: string) => void} [deps.applyTheme]
 */
export function initPhoneView({ broker, host, doc = document, applyTheme = () => {} }) {
  const panel = doc.getElementById('phone-panel');
  const requestLabel = doc.getElementById('phone-request-label');
  const qrImage = doc.getElementById('phone-qr-image');
  const statusText = doc.getElementById('phone-status-text');
  const newCodeBtn = doc.getElementById('phone-new-code');
  const cancelBtn = doc.getElementById('phone-cancel');
  const ledgerLine = doc.getElementById('phone-ledger-send');
  const ledgerText = doc.getElementById('phone-ledger-send-text');
  const ledgerCancelBtn = doc.getElementById('phone-ledger-send-cancel');

  // The code fits the height the Ledger line leaves (`codeSize`).
  const view = doc.defaultView;
  function fitCode() {
    if (!qrImage || !view || typeof view.innerHeight !== 'number') return;
    const covered = ledgerLine && !ledgerLine.hidden ? ledgerLine.getBoundingClientRect?.().height || 0 : 0;
    const side = `${codeSize(view.innerHeight, covered)}px`;
    if (qrImage.style) {
      qrImage.style.width = side;
      qrImage.style.height = side;
    }
  }
  view?.addEventListener?.('resize', fitCode);

  /** jobId → { context, method, status, dataUrl, bridgeUrl, attempt, paymentOnPhone } */
  const states = new Map();
  let shownJobId = null;

  function render() {
    const state = shownJobId ? states.get(shownJobId) : null;
    if (!state) {
      if (panel) {
        panel.hidden = true;
        delete panel.dataset.bridgeUrl;
      }
      if (qrImage) qrImage.src = '';
      return;
    }
    if (requestLabel) requestLabel.textContent = labelFor(state.context, state.method);
    if (qrImage) qrImage.src = state.dataUrl || '';
    if (statusText) statusText.textContent = state.status;
    newCodeBtn?.classList.toggle('hidden', state.paymentOnPhone);
    if (cancelBtn) cancelBtn.textContent = state.paymentOnPhone ? STOP_WAITING_LABEL : CANCEL_LABEL;
    if (panel) {
      // Machine-readable copy of what the QR encodes (E2E tests scan this
      // instead of the pixels). The chrome can't read this document.
      if (state.bridgeUrl) panel.dataset.bridgeUrl = state.bridgeUrl;
      else delete panel.dataset.bridgeUrl;
      panel.hidden = false;
    }
    fitCode();
  }

  /** Main draws the session's code; only the latest attempt's may show. */
  async function drawQr(jobId, uri, attempt) {
    let drawn;
    try {
      drawn = await host.qr(jobId, uri);
    } catch {
      drawn = null;
    }
    const state = states.get(jobId);
    if (!state || state.attempt !== attempt) return;
    if (drawn?.dataUrl && drawn?.bridgeUrl) {
      state.dataUrl = drawn.dataUrl;
      state.bridgeUrl = drawn.bridgeUrl;
      state.status = PHASE_STATUS_TEXT.ready;
    } else {
      state.status = 'The code could not be drawn. Generate a new code.';
    }
    if (jobId === shownJobId) render();
  }

  function handleJobEvent(event) {
    const { jobId, phase } = event;
    if (phase === 'job') {
      states.set(jobId, {
        context: event.context,
        method: event.method,
        status: 'Preparing a code…',
        dataUrl: null,
        bridgeUrl: null,
        attempt: 0,
        paymentOnPhone: false,
      });
      if (jobId === shownJobId) render();
      return;
    }
    const state = states.get(jobId);
    if (!state) return;
    if (CLOSING_PHASES.has(phase)) {
      states.delete(jobId);
      if (jobId === shownJobId) render();
      return;
    }
    if (phase === 'qr') {
      state.attempt = event.attempt;
      state.dataUrl = null;
      state.bridgeUrl = null;
      state.status = 'Preparing a code…';
      drawQr(jobId, event.uri, event.attempt);
    } else if (phase === 'awaiting-approval' && event.method === PAYMENT_METHOD) {
      state.paymentOnPhone = true;
    }
    if (PHASE_STATUS_TEXT[phase]) state.status = PHASE_STATUS_TEXT[phase];
    if (jobId === shownJobId) render();
  }

  cancelBtn?.addEventListener('click', () => {
    if (shownJobId) broker.cancelJob(shownJobId);
  });
  newCodeBtn?.addEventListener('click', () => {
    if (!shownJobId) return;
    // Refused for a payment already on the phone.
    if (!broker.retryJob(shownJobId)) return;
    const state = states.get(shownJobId);
    if (state) {
      state.dataUrl = null;
      state.bridgeUrl = null;
      state.status = 'Preparing a new code…';
    }
    render();
  });

  // A wallet send's Ledger signing in this window, which this code covers:
  // its line, with a Cancel of its own, which main takes as the send
  // screen's (`phone:ledger-cancel`). Main's summary, as text.
  function showLedgerSend(summary) {
    if (!ledgerLine) return;
    if (typeof summary !== 'string') {
      ledgerLine.hidden = true;
      if (ledgerText) ledgerText.textContent = '';
      fitCode();
      return;
    }
    if (ledgerText) ledgerText.textContent = `Your Ledger is waiting for: ${summary || 'a payment'}`;
    if (ledgerCancelBtn) {
      ledgerCancelBtn.disabled = false;
      ledgerCancelBtn.textContent = CANCEL_LABEL;
    }
    ledgerLine.hidden = false;
    fitCode();
  }
  host.onLedgerSend?.((message) => showLedgerSend(message?.summary ?? null));
  ledgerCancelBtn?.addEventListener('click', async () => {
    if (ledgerCancelBtn.disabled || typeof host.ledgerCancel !== 'function') return;
    ledgerCancelBtn.disabled = true;
    ledgerCancelBtn.textContent = 'Cancelling…';
    let result;
    try {
      result = await host.ledgerCancel();
    } catch {
      result = null;
    }
    if (!result?.ok) {
      ledgerCancelBtn.disabled = false;
      ledgerCancelBtn.textContent = CANCEL_LABEL;
    }
  });

  broker.onJobEvent(handleJobEvent);
  host.onShow((message) => {
    shownJobId = typeof message?.jobId === 'string' ? message.jobId : null;
    applyTheme(message?.theme);
    render();
  });
  render();

  return {
    /** For tests: the job the view shows, and its state. */
    shown: () => (shownJobId ? { jobId: shownJobId, ...states.get(shownJobId) } : null),
  };
}

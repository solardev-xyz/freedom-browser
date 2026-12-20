// The phone panel's preload (freedom-core design 0012, "The phone panel
// (PHN-3)"). Sandboxed and isolated: the document gets these few calls and
// nothing else. Main accepts them only from the window's own panel, its main
// frame, on the packaged file (phone-panel.js `senderOf`), and a job's only
// from the panel it went to (bridge.js `jobOf`).
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (callback) => {
  if (typeof callback !== 'function') return;
  ipcRenderer.on(channel, (_event, message) => callback(message));
};

contextBridge.exposeInMainWorld(
  'phonePanel',
  Object.freeze({
    // Main's jobs: `{ jobId, kind, method, params, chain?, purpose?, relays }`.
    onJob: listen('phone:job'),
    // Main ended a job: close its session.
    onAbort: listen('phone:abort'),
    // The job the panel shows (`{ jobId, theme }`), main's choice.
    onShow: listen('phone:show'),
    ready: () => ipcRenderer.send('phone:ready'),
    // Ask main before the request goes to the phone: resolves `{ allowed }`.
    requestSent: (jobId) => ipcRenderer.invoke('phone:request-sent', { jobId }),
    // A job's outcome: `{ jobId, attempt, result }` or `{ jobId, attempt, error }`.
    respond: (payload) => ipcRenderer.send('phone:response', payload),
    // The session's URI drawn by main: `{ dataUrl, bridgeUrl }` or `{ error }`.
    qr: (jobId, uri) => ipcRenderer.invoke('phone:qr', { jobId, uri }),
    // A wallet send's Ledger signing in this window (`{ summary }`, or
    // `{ summary: null }` once over), and the Cancel for it, through main.
    onLedgerSend: listen('phone:ledger-send'),
    ledgerCancel: () => ipcRenderer.invoke('phone:ledger-cancel'),
  })
);

// Test only (phone-panel.spec.js): stands in for a compromised chrome
// renderer (freedom-core design 0012, "The phone panel (PHN-3)"). Registered
// on the chrome's session and run in its top frame, it holds a raw
// ipcRenderer, as a renderer exploit would: it listens on every channel a
// phone job ever used, and tries to answer a job, mark it sent and have its
// code drawn, through the panel's channels and the chrome's old ones. It
// reports what it saw and what came back on `window.__forgedChrome`.
const { contextBridge, ipcRenderer } = require('electron');

if (globalThis.top === globalThis && String(globalThis.location?.href || '').endsWith('/renderer/index.html')) {
  const heard = [];
  for (const channel of ['phone:job', 'phone:abort', 'phone:show', 'remote-signer:request', 'remote-signer:abort']) {
    ipcRenderer.on(channel, (_event, payload) => heard.push({ channel, payload }));
  }
  const settle = (promise) =>
    promise.then(
      (answer) => ({ answer }),
      (err) => ({ refused: String(err && err.message) })
    );
  contextBridge.exposeInMainWorld('__forgedChrome', {
    heard: () => JSON.parse(JSON.stringify(heard)),
    // Every way the chrome once had, or could try, to answer job `jobId`.
    async forge(jobId, result) {
      ipcRenderer.send('phone:response', { jobId, attempt: 1, result });
      ipcRenderer.send('remote-signer:response', { jobId, attempt: 1, result });
      return {
        requestSent: await settle(ipcRenderer.invoke('phone:request-sent', { jobId })),
        oldRequestSent: await settle(ipcRenderer.invoke('remote-signer:request-sent', { jobId })),
        qr: await settle(ipcRenderer.invoke('phone:qr', { jobId, uri: 'openlv://forged@1' })),
        ready: (ipcRenderer.send('phone:ready'), 'sent'),
      };
    },
  });
}

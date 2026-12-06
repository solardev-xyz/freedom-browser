/**
 * The chrome's IPCs that take a webContents id can't reach the phone panel
 * (freedom-core design 0012, "The phone panel (PHN-3)", the sender checks):
 * none may navigate it, read it, script it or send it anything. Each one that
 * acts on a tab requires a guest of the sender's window
 * (`hostWebContents === event.sender`), and the panel is a view main owns,
 * the guest of no window. Called here with the panel's id, from the chrome
 * of the window the panel is in:
 *
 * - `x402:cancel`, `x402:resume-unlock` and the approval paths' guard
 *   (agent-tab-custody.js `guestHostedBy`);
 * - `x402:refresh-balances` and every x402 event (intercept.js `sendToHost`,
 *   which sends to a tab's host, never to the id named);
 * - `dweb:get-content-trust` (content-trust.js);
 * - `onchain-app:get-provenance` (onchain-app-protocol.js).
 *
 * The page channels (`page:*`) and the approvals document's take no
 * webContents id from the chrome at all (page-requests.js attests its
 * sender), and the panel's own channels refuse the chrome
 * (ipc-sender-policy.test.js).
 */

const PANEL = 801;
const CHROME = 70;

// The panel: a WebContentsView's webContents, which has no host.
const mockPanel = { id: PANEL, isDestroyed: () => false, send: jest.fn(), loadURL: jest.fn(), goBack: jest.fn() };
const mockIpc = {};

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel, fn) => {
      mockIpc[channel] = fn;
    },
    on: (channel, fn) => {
      mockIpc[channel] = fn;
    },
  },
  webContents: { fromId: (id) => (id === PANEL ? mockPanel : null), getAllWebContents: () => [mockPanel] },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  session: { defaultSession: {} },
  app: { getPath: () => require('os').tmpdir(), isPackaged: false },
}));
jest.mock('../../logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const chrome = { sender: { id: CHROME } };

describe("the chrome's IPCs that take a webContents id never reach the panel", () => {
  test('guestHostedBy: the panel is no guest of the chrome (x402:cancel, x402:resume-unlock, x402:approve)', () => {
    const { guestHostedBy } = require('../agent-tab-custody');
    expect(guestHostedBy(chrome.sender, PANEL)).toBe(false);
    // Even were the panel's own id the sender's.
    expect(guestHostedBy({ id: PANEL }, PANEL)).toBe(false);
  });

  test('sendToHost: an x402 event for the panel goes nowhere, and never to the panel', () => {
    const { sendToHost } = require('../../x402/intercept');
    sendToHost(PANEL, 'x402:balances-updated', { webContentsId: PANEL });
    expect(mockPanel.send).not.toHaveBeenCalled();
  });

  test('dweb:get-content-trust and onchain-app:get-provenance answer nothing for the panel', async () => {
    const IPC = require('../../../shared/ipc-channels');
    require('../../dweb/content-trust').registerContentTrustIpc();
    require('../../onchain/onchain-app-protocol').registerOnchainProvenanceIpc();
    expect(await mockIpc[IPC.DWEB_GET_CONTENT_TRUST](chrome, { webContentsId: PANEL, url: 'file:///x' })).toBeNull();
    expect(await mockIpc[IPC.ONCHAIN_APP_GET_PROVENANCE](chrome, { webContentsId: PANEL, url: 'file:///x' })).toBeNull();
    expect(mockPanel.send).not.toHaveBeenCalled();
    expect(mockPanel.loadURL).not.toHaveBeenCalled();
  });
});

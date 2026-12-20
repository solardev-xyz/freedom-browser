// The phone panel's layout in a short panel with a wallet send's Ledger line
// up (freedom-core design 0012, PHN-3): the line stays at the top, and the
// whole code still fits under it at one scroll position, at a size a phone
// scans. The real document's markup, styles and view module (phone.html,
// phone.css, phone-view.js) run in a window of the panel's size, with the
// view's session broker and main faked: a job, its code, and the line.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect, repoRoot } = require('./approvals-fixtures');

const PHONE_DIR = path.join(repoRoot, 'src', 'renderer', 'phone');
const url = (file) => pathToFileURL(file).href;
const QRCode = require('qrcode');

/** phone.html as served, its scripts swapped for the view module and fakes; `code` main's drawing. */
function layoutPage(code) {
  const html = fs
    .readFileSync(path.join(PHONE_DIR, 'phone.html'), 'utf8')
    .replace('href="../styles/variables.css"', `href="${url(path.join(repoRoot, 'src', 'renderer', 'styles', 'variables.css'))}"`)
    .replace('href="./phone.css"', `href="${url(path.join(PHONE_DIR, 'phone.css'))}"`)
    .replace(
      '<script type="module" src="./phone.js"></script>',
      `<script type="module">
        import { initPhoneView } from '${url(path.join(PHONE_DIR, 'phone-view.js'))}';
        let emit = () => {};
        let show = () => {};
        let line = () => {};
        const broker = { onJobEvent: (fn) => (emit = fn), retryJob: () => true, cancelJob: () => {} };
        const host = {
          onShow: (fn) => (show = fn),
          onLedgerSend: (fn) => (line = fn),
          ledgerCancel: async () => ({ ok: true }),
          qr: async () => ({ dataUrl: '${code}', bridgeUrl: 'https://bridge.example/#x' }),
        };
        initPhoneView({ broker, host });
        window.__phone = {
          job: () => {
            emit({ jobId: 'job-a', kind: 'signing', phase: 'job', method: 'eth_sendTransaction', context: 'dapp' });
            emit({ jobId: 'job-a', kind: 'signing', phase: 'qr', method: 'eth_sendTransaction', uri: 'openlv://job-a', attempt: 1 });
            show({ jobId: 'job-a', theme: 'dark' });
          },
          line: (summary) => line({ summary }),
        };
        window.__ready = true;
      </script>`
    );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-layout-'));
  const file = path.join(dir, 'phone-layout.html');
  fs.writeFileSync(file, html);
  return file;
}

test('a short panel with the Ledger line: the whole code fits under it at one scroll position', async ({ electronApp }) => {
  // A real code, as main draws one (bridge.js `drawQr` uses the same library).
  const file = layoutPage(await QRCode.toDataURL('openlv://job-a?relay=wss%3A%2F%2Frelay.example%2Fmqtt&key=' + 'ab'.repeat(32)));
  const opened = electronApp.waitForEvent('window', (page) => page.url().endsWith('/phone-layout.html'));
  await electronApp.evaluate(({ BrowserWindow }, target) => {
    const win = new BrowserWindow({ width: 320, height: 275, useContentSize: true, show: true, webPreferences: { sandbox: true, contextIsolation: true } });
    globalThis.__phoneLayoutWindow = win;
    win.loadFile(target);
  }, file);
  const page = await opened;
  try {
    await page.waitForFunction(() => window.__ready === true);
    expect(await page.evaluate(() => window.innerHeight)).toBe(275);
    await page.evaluate(() => window.__phone.job());
    await expect(page.locator('#phone-panel')).toBeVisible();
    await page.evaluate(() => window.__phone.line('Send 123456789.123456789 xDAI to a recipient whose summary wraps'));
    await expect(page.locator('#phone-ledger-send')).toBeVisible();
    // The code drawn and decoded, so it's measured as it shows.
    await expect.poll(() => page.evaluate(() => document.getElementById('phone-qr-image').src.startsWith('data:image/png'))).toBe(true);
    await page.evaluate(() => document.getElementById('phone-qr-image').decode());
    expect(await page.evaluate(() => document.getElementById('phone-qr-image').naturalWidth)).toBeGreaterThan(0);
    // Scroll the code into view as a user would, then read where things are.
    const layout = await page.evaluate(() => {
      const code = document.querySelector('.qr');
      code.scrollIntoView({ block: 'end' });
      const line = document.getElementById('phone-ledger-send').getBoundingClientRect();
      const box = code.getBoundingClientRect();
      const image = document.getElementById('phone-qr-image').getBoundingClientRect();
      return { lineBottom: line.bottom, top: box.top, bottom: box.bottom, height: window.innerHeight, side: image.width };
    });
    // Whole, under the line, inside the scroller; at least a scannable size.
    expect(layout.top).toBeGreaterThanOrEqual(layout.lineBottom - 0.5);
    expect(layout.bottom).toBeLessThanOrEqual(layout.height + 0.5);
    expect(layout.side).toBeGreaterThanOrEqual(120);
    // The line's Cancel stays in view at that position too.
    expect(
      await page.evaluate(() => {
        const box = document.getElementById('phone-ledger-send-cancel').getBoundingClientRect();
        return box.top >= 0 && box.bottom <= window.innerHeight;
      })
    ).toBe(true);
    await page.screenshot({ path: test.info().outputPath('phone-layout-line.png') });
  } finally {
    await electronApp.evaluate(() => globalThis.__phoneLayoutWindow?.destroy());
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

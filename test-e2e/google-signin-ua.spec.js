// #1326: accounts.google.com sees Electron's default User-Agent, every other
// site plain Chrome (#471). `webContents.setUserAgent()` changes
// `navigator.userAgent` of every document live in the tab, so the page a tab
// is leaving must never be handed Electron's UA: it could read it and call
// `window.stop()` to stay put (R1-F1 on PR #1526). Unit tests drive fake
// events; only a real Electron tab shows what the departing document reads.

const { test, expect } = require('./fixtures');

const SIGN_IN = 'https://accounts.google.com/v3/signin/identifier';
const LEAVER = 'https://ua-probe.example/';
const AFTER = 'https://ua-after.example/';

// Records navigator.userAgent into window.__seen; `go()` starts a navigation
// to the sign-in host and polls while it is pending.
const recorder = (extra = '') => `<!doctype html><title>ua probe</title><script>
  window.__seen = [];
  const rec = (at) => window.__seen.push(at + ' ' + navigator.userAgent);
  rec('load');
  addEventListener('pagehide', () => rec('pagehide'));
  window.go = () => new Promise((done) => {
    location = ${JSON.stringify(SIGN_IN)};
    let n = 0;
    const iv = setInterval(() => {
      rec('pending');
      if (++n < 25) return;
      clearInterval(iv);
      window.stop();
      setTimeout(() => { rec('stopped'); done(window.__seen); }, 300);
    }, 20);
  });
  ${extra}
</script>`;

async function open(window, url) {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(url);
  await input.press('Enter');
}

// Run `code` in the tab whose committed URL starts with `prefix`.
function inTab(electronApp, prefix, code) {
  return electronApp.evaluate(
    async ({ webContents }, { prefix, code }) => {
      const wc = webContents
        .getAllWebContents()
        .find((c) => c.getType() === 'webview' && c.getURL().startsWith(prefix));
      return wc ? wc.executeJavaScript(code) : null;
    },
    { prefix, code }
  );
}

test('a page navigating to Google sign-in never reads the Electron UA', async ({
  window,
  electronApp,
  harness,
}) => {
  await harness.setContentFixture(LEAVER, { body: recorder() });
  // The sign-in request hangs, so the leaving page stays live and can stop it.
  await harness.setContentFixture(SIGN_IN, { body: 'never sent', delayMs: 30_000 });
  await open(window, LEAVER);
  await expect
    .poll(() => inTab(electronApp, LEAVER, 'Array.isArray(window.__seen)'), { timeout: 15_000 })
    .toBe(true);

  const seen = await inTab(electronApp, LEAVER, 'window.go()');
  expect(seen.some((s) => s.startsWith('pending'))).toBe(true);
  expect(seen.some((s) => s.startsWith('stopped'))).toBe(true);
  for (const entry of seen) expect(entry).not.toMatch(/Electron\//);
});

test('the sign-in page gets the Electron UA once loaded; the next site plain Chrome', async ({
  window,
  electronApp,
  harness,
}) => {
  await harness.setContentFixture(SIGN_IN, {
    body: '<!doctype html><title>Sign in</title><p>sign in</p>',
  });
  await harness.setContentFixture(AFTER, { body: recorder() });
  await open(window, SIGN_IN);
  await expect
    .poll(() => inTab(electronApp, SIGN_IN, 'navigator.userAgent'), { timeout: 15_000 })
    .toMatch(/Electron\//);

  await open(window, AFTER);
  await expect
    .poll(() => inTab(electronApp, AFTER, 'Array.isArray(window.__seen)'), { timeout: 15_000 })
    .toBe(true);
  const seen = await inTab(electronApp, AFTER, 'window.__seen');
  expect(seen[0]).toMatch(/^load /);
  for (const entry of seen) expect(entry).not.toMatch(/Electron\//);
});

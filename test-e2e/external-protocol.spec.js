// External protocol links (#406): a magnet:/mailto: link on a page raises the
// site-permission prompt, Allow hands the URL to the OS handler, Block does
// nothing, a remembered decision is honoured, a page cannot launch anything
// without a user gesture, and a URL typed into the address bar reaches its
// handler instead of the search provider.
//
// Launches are recorded by the test harness instead of reaching the OS
// (src/main/test-harness.js, `__FREEDOM_TEST_EXTERNAL_PROTOCOL__`); everything
// between the click and that call is the real path: Chromium's `openExternal`
// permission request, the session handler in permissions-manager.js and the
// renderer's anchored prompt.

const { test, expect, SAMPLE_BZZ_HASH } = require('./fixtures');
const { evalInWebview, answerPrompt } = require('./permission-fixtures');

const FIXTURE_URL = `bzz://${SAMPLE_BZZ_HASH}`;
const MAGNET = 'magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&dn=freedom';
const MAILTO = 'mailto:someone@example.com?subject=hello';

const FIXTURE_BODY = [
  '<!doctype html><title>external protocol fixture</title>',
  '<style>a { display: block; font-size: 24px; margin: 16px; }</style>',
  `<a id="magnet" href="${MAGNET}">magnet link</a>`,
  `<a id="mailto" href="${MAILTO}">mailto link</a>`,
  `<a id="blank" target="_blank" rel="noopener noreferrer" href="${MAILTO}">mailto in a new tab</a>`,
  '<a id="msdt" href="ms-msdt:/id PCWDiagnostic">ms-msdt link</a>',
  '<div id="out">ready</div>',
].join('\n');

const opens = (electronApp) =>
  electronApp.evaluate(() => globalThis.__FREEDOM_TEST_HARNESS__.externalOpens());

async function gotoFixture(window, electronApp) {
  await electronApp.evaluate(
    (_e, { url, body }) => globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(url, { body }),
    { url: `${FIXTURE_URL}/`, body: FIXTURE_BODY }
  );
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(FIXTURE_URL);
  await input.press('Enter');
  await expect
    .poll(() => evalInWebview(window, "document.getElementById('out')?.textContent || null"), {
      message: 'Waiting for the external-protocol fixture to load',
      timeout: 10_000,
    })
    .toBe('ready');
}

// A real click on a link inside the guest: mouse events sent to the guest's
// own webContents, so Chromium sees user activation and the guest emits the
// `input-event`s the gesture check reads — a scripted `.click()` would not.
async function clickLink(window, electronApp, id) {
  const box = await evalInWebview(
    window,
    `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
      return { x: Math.round(r.left + 10), y: Math.round(r.top + r.height / 2) }; })()`
  );
  expect(box).not.toBeNull();
  await electronApp.evaluate(
    ({ webContents }, { x, y, prefix }) => {
      const guest = webContents
        .getAllWebContents()
        .find((wc) => wc.getType() === 'webview' && wc.getURL().startsWith(prefix));
      if (!guest) throw new Error('fixture guest not found');
      guest.sendInputEvent({ type: 'mouseMove', x, y });
      guest.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
      guest.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
    },
    { ...box, prefix: FIXTURE_URL }
  );
}

test('magnet: link → prompt → Allow opens it; a remembered allow opens without asking', async ({
  window,
  electronApp,
}) => {
  await gotoFixture(window, electronApp);
  const prompt = window.locator('[data-test="permission-prompt"]');

  await clickLink(window, electronApp, 'magnet');
  await expect(prompt).toBeVisible();
  await expect(window.locator('[data-test="permission-prompt-origin"]')).toHaveText(FIXTURE_URL);
  await expect(window.locator('#permission-prompt-action')).toHaveText(
    ' wants to open magnet: links in another app'
  );
  await window.screenshot({ path: '/tmp/ext-406-magnet-prompt.png' });
  expect(await opens(electronApp)).toEqual([]);

  await answerPrompt(window, 'allow');
  await expect(prompt).toBeHidden();
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAGNET]);

  // The page never navigated away.
  expect(await evalInWebview(window, "document.getElementById('out').textContent")).toBe('ready');

  // Remembered (the checkbox defaults on): the next click opens silently.
  await clickLink(window, electronApp, 'magnet');
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAGNET, MAGNET]);
  await expect(prompt).toBeHidden();

  // …and an allow for magnet: is not an allow for mailto:.
  await clickLink(window, electronApp, 'mailto');
  await expect(prompt).toBeVisible();
  await expect(window.locator('#permission-prompt-action')).toHaveText(
    ' wants to open mailto: links in another app'
  );
});

test('mailto: link → Block opens nothing, and the remembered block stays silent', async ({
  window,
  electronApp,
}) => {
  await gotoFixture(window, electronApp);
  const prompt = window.locator('[data-test="permission-prompt"]');

  await clickLink(window, electronApp, 'mailto');
  await expect(prompt).toBeVisible();
  await answerPrompt(window, 'block');
  await expect(prompt).toBeHidden();

  await clickLink(window, electronApp, 'mailto');
  // Give a wrongly-raised prompt time to appear before asserting it did not.
  await window.waitForTimeout(750);
  await expect(prompt).toBeHidden();
  expect(await opens(electronApp)).toEqual([]);
});

test('target="_blank" mailto: goes through the same prompt, not a new tab', async ({
  window,
  electronApp,
}) => {
  await gotoFixture(window, electronApp);
  const tabsBefore = await window.locator('webview').count();
  const prompt = window.locator('[data-test="permission-prompt"]');

  await clickLink(window, electronApp, 'blank');
  await expect(prompt).toBeVisible();
  await answerPrompt(window, 'allow');
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAILTO]);
  expect(await window.locator('webview').count()).toBe(tabsBefore);
});

test('no prompt and no launch without a user gesture, or for a blocked scheme', async ({
  window,
  electronApp,
}) => {
  await gotoFixture(window, electronApp);
  const prompt = window.locator('[data-test="permission-prompt"]');

  // Scripted: what a page does on load.
  await evalInWebview(window, "location.href = 'mailto:auto@example.com'; true");
  await evalInWebview(window, "document.getElementById('magnet').click(); true");
  // Blocked scheme, clicked for real.
  await clickLink(window, electronApp, 'msdt');

  await window.waitForTimeout(750);
  await expect(prompt).toBeHidden();
  expect(await opens(electronApp)).toEqual([]);
});

test('a magnet: URL typed into the address bar opens in its handler instead of searching', async ({
  window,
  electronApp,
}) => {
  await gotoFixture(window, electronApp);
  await electronApp.evaluate(() =>
    globalThis.__FREEDOM_TEST_HARNESS__.setExternalHandler('magnet', 'Transmission')
  );

  const input = window.locator('[data-test="address-input"]');
  // No handler registered for mailto: here — main declines and nothing opens.
  await input.click();
  await input.fill(MAILTO);
  await input.press('Enter');
  await window.waitForTimeout(500);
  expect(await opens(electronApp)).toEqual([]);

  await input.click();
  await input.fill(MAGNET);
  await input.press('Enter');

  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAGNET]);
  // No prompt (the user typed it), the page stays, and the bar reverts to it.
  await expect(window.locator('[data-test="permission-prompt"]')).toBeHidden();
  expect(await evalInWebview(window, "document.getElementById('out').textContent")).toBe('ready');
  await expect(input).toHaveValue(new RegExp(`^${FIXTURE_URL}/?$`));

  // A page link to the same scheme still asks, and names the handler.
  await clickLink(window, electronApp, 'magnet');
  await expect(window.locator('#permission-prompt-action')).toHaveText(
    ' wants to open magnet: links in Transmission'
  );
  await window.screenshot({ path: '/tmp/ext-406-magnet-prompt-app.png' });
});

// #1582: `localhost:8000` typed without http:// used to be taken for an app
// link with the scheme `localhost:` and refused, so Enter did nothing. A
// typed host:port opens the server, while a `scheme:digits` app link with a
// handler still opens in its app.
test('a typed host:port (localhost, IPv4, IPv6, single-label, dotted) opens the server', async ({
  window,
  electronApp,
}) => {
  // The harness answers http:// itself (no network); a fixture per URL
  // stands in for the local server.
  const pages = {
    'http://localhost:8000/path?q=1': 'served localhost',
    'http://127.0.0.1:8000/ip': 'served 127.0.0.1',
    'http://[::1]:8000/v6': 'served ::1',
    'http://myhost:3000/single': 'served myhost',
    'http://example.com:8080/x': 'served example.com',
  };
  for (const [url, text] of Object.entries(pages)) {
    await electronApp.evaluate(
      (_e, { url, body }) => globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(url, { body }),
      { url, body: `<!doctype html><title>local</title><div id="out">${text}</div>` }
    );
  }
  await electronApp.evaluate(() =>
    globalThis.__FREEDOM_TEST_HARNESS__.setExternalHandler('tel', 'Phone')
  );
  const input = window.locator('[data-test="address-input"]');
  const served = () => evalInWebview(window, "document.getElementById('out')?.textContent || null");

  await input.click();
  await input.fill('localhost:8000/path?q=1');
  await input.press('Enter');
  await expect.poll(served, { timeout: 10_000 }).toBe('served localhost');
  await expect(input).toHaveValue('http://localhost:8000/path?q=1');
  await window.screenshot({ path: test.info().outputPath('localhost-port.png') });

  await input.click();
  await input.fill('127.0.0.1:8000/ip');
  await input.press('Enter');
  await expect.poll(served, { timeout: 10_000 }).toBe('served 127.0.0.1');

  await input.click();
  await input.fill('[::1]:8000/v6');
  await input.press('Enter');
  await expect.poll(served, { timeout: 10_000 }).toBe('served ::1');

  // Single-label and dotted names: main is asked first, finds no app for
  // `myhost:` / `example.com:`, and the bar opens them as hosts.
  await input.click();
  await input.fill('myhost:3000/single');
  await input.press('Enter');
  await expect.poll(served, { timeout: 10_000 }).toBe('served myhost');

  await input.click();
  await input.fill('example.com:8080/x');
  await input.press('Enter');
  await expect.poll(served, { timeout: 10_000 }).toBe('served example.com');
  expect(await opens(electronApp)).toEqual([]);

  // An app link of the same shape still goes to its app, and the page stays.
  await input.click();
  await input.fill('tel:12345');
  await input.press('Enter');
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual(['tel:12345']);
  expect(await served()).toBe('served example.com');
});

// R1-M2: a cross-origin iframe (an ad) that the user clicks can set
// `top.location = 'magnet:…'` — framebusting is allowed after activation — and
// the resulting request is a navigation of the *main* frame. If Electron
// reported it as the top document's request, the iframe would ride the top
// site's remembered allow. Probed in this harness (Electron 44): the
// `openExternal` details for that navigation are
//   { externalURL, isMainFrame: false, requestingUrl: <the iframe's URL> },
// and `will-navigate`/`will-frame-navigate` carry the iframe as `initiator`:
// Chromium attributes the request to the initiating frame, as Chrome's own
// dialog does. So the cross-origin-subframe refusal already covers it. This
// pins that: with a remembered allow for the top site, the cross-origin
// iframe's framebust opens nothing, while the same framebust from a
// same-origin iframe (the positive control, proving the probe can see a
// launch) opens silently under that allow.
const CROSS_ORIGIN_FRAME = `bzz://${'b'.repeat(64)}/frame.html`;
const SAME_ORIGIN_FRAME = `${FIXTURE_URL}/same.html`;
const FRAMEBUST = (url) =>
  `<!doctype html><style>body{margin:0}</style>` +
  `<button id="bust" onclick="top.location = ${JSON.stringify(url).replace(/"/g, "'")}">go</button>`;

test("a cross-origin iframe's top.location = magnet: is refused even with the top site's allow", async ({
  window,
  electronApp,
}) => {
  const crossUrl = `${MAGNET}&dn=cross-origin`;
  const sameUrl = `${MAGNET}&dn=same-origin`;
  await electronApp.evaluate(
    (_e, { fixtures }) => {
      for (const [url, body] of fixtures) {
        globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(url, { body });
      }
    },
    {
      fixtures: [
        [
          `${FIXTURE_URL}/frames.html`,
          FIXTURE_BODY +
            `<iframe id="cross" src="${CROSS_ORIGIN_FRAME}"></iframe>` +
            `<iframe id="same" src="${SAME_ORIGIN_FRAME}"></iframe>`,
        ],
        [CROSS_ORIGIN_FRAME, FRAMEBUST(crossUrl)],
        [SAME_ORIGIN_FRAME, FRAMEBUST(sameUrl)],
      ],
    }
  );
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(`${FIXTURE_URL}/frames.html`);
  await input.press('Enter');
  await expect
    .poll(() => evalInWebview(window, "document.getElementById('out')?.textContent || null"), {
      timeout: 10_000,
    })
    .toBe('ready');

  // The top site gets a remembered allow for magnet:.
  const prompt = window.locator('[data-test="permission-prompt"]');
  await clickLink(window, electronApp, 'magnet');
  await expect(prompt).toBeVisible();
  await answerPrompt(window, 'allow');
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAGNET]);

  // A click inside the iframe: real input on the guest (the gesture the
  // manager reads) plus the button's click run in that frame with user
  // activation (Chromium's framebusting rule). `sendInputEvent` on the guest
  // does not reach an out-of-process iframe here, hence the explicit frame.
  const bustFrom = (frameUrl) =>
    electronApp.evaluate(
      async ({ webContents }, { prefix, frameUrl }) => {
        const guest = webContents
          .getAllWebContents()
          .find((wc) => wc.getType() === 'webview' && wc.getURL().startsWith(prefix));
        if (!guest) throw new Error('fixture guest not found');
        const frame = guest.mainFrame.frames.find((f) => f.url === frameUrl);
        if (!frame) throw new Error(`frame ${frameUrl} not found`);
        guest.sendInputEvent({ type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 });
        guest.sendInputEvent({ type: 'mouseUp', x: 5, y: 5, button: 'left', clickCount: 1 });
        await frame.executeJavaScript("document.getElementById('bust').click()", true);
      },
      { prefix: FIXTURE_URL, frameUrl }
    );

  await bustFrom(CROSS_ORIGIN_FRAME);
  await window.waitForTimeout(750);
  await expect(prompt).toBeHidden();
  expect(await opens(electronApp)).toEqual([MAGNET]);
  // The page was not navigated away either.
  expect(await evalInWebview(window, "document.getElementById('out').textContent")).toBe('ready');

  await bustFrom(SAME_ORIGIN_FRAME);
  await expect.poll(() => opens(electronApp), { timeout: 5_000 }).toEqual([MAGNET, sameUrl]);
});

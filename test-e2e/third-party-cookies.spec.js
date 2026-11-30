// Third-party cookies (#474): blocked by default through Chromium's
// `--test-third-party-cookie-phaseout` switch (src/main/third-party-cookies.js).
//
// What this pins is the effect, not the switch: a tracker sets a cookie as a
// first party, is then embedded on another site, and must not see that cookie
// or set a new one there. A later Electron that drops the switch would turn the
// blocking off without a word, and this is where it would show. The second
// describe launches with blocking turned off and sees the cookie, so the
// first can't pass on a fixture that never had a cookie to see.
//
// The harness serves these https:// pages from fixtures, without the network.
// `document.cookie` still goes through Chromium's cookie store under the page's
// real URL, and that is where third-party blocking applies.
//
// A fixture request never reaches the network stack, so it carries no Cookie
// header at all, blocked or not. The request path (a pixel, an iframe's own
// document load, a Set-Cookie on a third-party response) is checked against a
// real loopback HTTP server instead: `localhost` and `127.0.0.1` are different
// sites, and Chromium treats both as secure, so a `SameSite=None; Secure`
// cookie works over plain http there.

const http = require('http');
const { test, expect } = require('./fixtures');

const FIRST = 'https://tracker.test/first';
const EMBED = 'https://site.test/embed';
const FRAME = 'https://tracker.test/frame';

const page = (body) => ({ body: `<!doctype html><meta charset="utf-8">${body}` });

// The tracker as a first party sets `fp`. Embedded, it reports what it can see
// at load, then tries a cookie of its own and a partitioned one (CHIPS), which
// it may keep because it is kept per top-level site.
const FIXTURES = {
  [FIRST]: page(
    `<script>
      document.cookie = 'fp=1; SameSite=None; Secure; Path=/; Max-Age=3600';
      window.__cookies = { firstParty: document.cookie };
    </script>`
  ),
  [FRAME]: page(
    `<script>
      const atLoad = document.cookie;
      document.cookie = 'js3p=1; SameSite=None; Secure; Path=/; Max-Age=3600';
      document.cookie = 'chips=1; SameSite=None; Secure; Path=/; Max-Age=3600; Partitioned';
      window.__cookies = { atLoad, afterSetting: document.cookie };
    </script>`
  ),
};
const embedFixtures = (suffix) => ({
  [`${EMBED}${suffix}`]: page(`<iframe src="${FRAME}${suffix}"></iframe>`),
  [`${FRAME}${suffix}`]: FIXTURES[FRAME],
});

async function setFixtures(electronApp, fixtures) {
  for (const [url, fixture] of Object.entries(fixtures)) {
    await electronApp.evaluate(
      (_electron, [u, f]) => globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture(u, f),
      [url, fixture]
    );
  }
}

async function navigateTo(window, url) {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(url);
  await input.press('Enter');
}

// What the page script at `url` recorded, read from whichever guest frame
// loaded it: the embedded one is a subframe, which a webview's own
// executeJavaScript can't reach.
async function cookiesSeenAt(electronApp, url) {
  let seen;
  await expect
    .poll(
      async () => {
        seen = await electronApp.evaluate(async ({ webContents }, frameUrl) => {
          for (const wc of webContents.getAllWebContents()) {
            const frame = wc.mainFrame?.framesInSubtree.find((f) => f.url === frameUrl);
            if (!frame) continue;
            try {
              return (await frame.executeJavaScript('window.__cookies')) ?? null;
            } catch {
              return null;
            }
          }
          return null;
        }, url);
        return seen !== null;
      },
      { timeout: 15_000 }
    )
    .toBe(true);
  return seen;
}

async function setCookieAsFirstParty(window, electronApp) {
  await navigateTo(window, FIRST);
  expect((await cookiesSeenAt(electronApp, FIRST)).firstParty).toContain('fp=1');
}

// A tracker on `localhost` and a site on `127.0.0.1`, both on one loopback
// server that records the Cookie header of every request. The tracker sets
// `fp` as a first party; embedded on the site, its frame loads a pixel whose
// response tries to set `hdr3p`. Returns the Cookie header each tracker
// request carried, plus what a later first-party visit to the tracker sends.
async function trackerRequestsOverHttp(window, electronApp) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({
      host: req.headers.host.split(':')[0],
      path: req.url,
      cookie: req.headers.cookie ?? '',
    });
    const port = server.address().port;
    const headers = { 'Content-Type': 'text/html; charset=utf-8' };
    let body = '';
    if (req.url === '/first') {
      headers['Set-Cookie'] = 'fp=1; SameSite=None; Secure; Path=/; Max-Age=3600';
    } else if (req.url === '/embed') {
      body = `<iframe src="http://localhost:${port}/frame"></iframe>`;
    } else if (req.url === '/frame') {
      body = `<img src="http://localhost:${port}/pixel">`;
    } else if (req.url === '/pixel') {
      headers['Set-Cookie'] = 'hdr3p=1; SameSite=None; Secure; Path=/; Max-Age=3600';
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const seen = (host, path) => requests.find((r) => r.host === host && r.path === path);
  try {
    // The harness owns http: to keep specs off the network; hand it back to
    // Chromium for this test so these requests go through the real network
    // stack, where the Cookie header is attached.
    await electronApp.evaluate(({ session }) => session.defaultSession.protocol.unhandle('http'));

    await navigateTo(window, `http://localhost:${port}/first`);
    await expect.poll(() => Boolean(seen('localhost', '/first'))).toBe(true);
    await navigateTo(window, `http://127.0.0.1:${port}/embed`);
    await expect.poll(() => Boolean(seen('localhost', '/pixel')), { timeout: 15_000 }).toBe(true);
    await navigateTo(window, `http://localhost:${port}/again`);
    await expect.poll(() => Boolean(seen('localhost', '/again'))).toBe(true);
    return {
      frame: seen('localhost', '/frame').cookie,
      pixel: seen('localhost', '/pixel').cookie,
      firstPartyAfter: seen('localhost', '/again').cookie,
    };
  } finally {
    server.close();
  }
}

test.describe('third-party cookies, blocked (the default)', () => {
  test('an embedded tracker neither sees nor sets cookies, also after a network service restart', async ({
    window,
    electronApp,
  }) => {
    await setFixtures(electronApp, {
      [FIRST]: FIXTURES[FIRST],
      ...embedFixtures(''),
      ...embedFixtures('?again'),
    });
    await setCookieAsFirstParty(window, electronApp);

    const expectBlocked = (seen) => {
      expect(seen.atLoad).not.toContain('fp=1');
      expect(seen.afterSetting).not.toContain('js3p=1');
      // Partitioned cookies keep working, and show the frame's own script ran.
      expect(seen.afterSetting).toContain('chips=1');
    };

    await navigateTo(window, EMBED);
    expectBlocked(await cookiesSeenAt(electronApp, FRAME));

    // The cookie store lives in the network service. One that dies is started
    // again, and has to block the same way.
    await electronApp.evaluate(({ app }) => {
      const service = app
        .getAppMetrics()
        .find((m) => m.type === 'Utility' && m.serviceName === 'network.mojom.NetworkService');
      process.kill(service.pid, 'SIGKILL');
    });
    await expect
      .poll(() =>
        electronApp.evaluate(
          ({ app }) =>
            app
              .getAppMetrics()
              .filter(
                (m) => m.type === 'Utility' && m.serviceName === 'network.mojom.NetworkService'
              ).length
        )
      )
      .toBe(1);
    await navigateTo(window, `${EMBED}?again`);
    expectBlocked(await cookiesSeenAt(electronApp, `${FRAME}?again`));
  });

  test('Settings shows it on, and offers a restart only while the choice differs from this launch', async ({
    window,
    electronApp,
  }) => {
    await navigateTo(window, 'freedom://settings/privacy/cookies');
    let settingsPage;
    await expect
      .poll(() => {
        settingsPage = electronApp.windows().find((p) => p.url().includes('/pages/settings.html'));
        return Boolean(settingsPage);
      })
      .toBe(true);
    const toggle = settingsPage.locator('#block-third-party-cookies');
    const restart = settingsPage.locator('#third-party-cookies-restart');
    await expect(toggle).toBeChecked();
    await expect(restart).toBeHidden();

    const stored = () =>
      settingsPage.evaluate(
        async () => (await window.freedomAPI.getSettings()).blockThirdPartyCookies
      );

    await toggle.evaluate((el) => el.click());
    await expect.poll(stored).toBe(false);
    await expect(toggle).not.toBeChecked();
    await expect(restart).toBeVisible();

    await toggle.evaluate((el) => el.click());
    await expect.poll(stored).toBe(true);
    await expect(restart).toBeHidden();
  });

  test("an embedded tracker's requests carry no cookie, and its responses set none", async ({
    window,
    electronApp,
  }) => {
    const seen = await trackerRequestsOverHttp(window, electronApp);
    // The cookie was set: the tracker gets it back as a first party.
    expect(seen.firstPartyAfter).toContain('fp=1');
    expect(seen.frame).toBe('');
    expect(seen.pixel).toBe('');
    expect(seen.firstPartyAfter).not.toContain('hdr3p=1');
  });
});

test.describe('third-party cookies, allowed', () => {
  test.use({ seedSettings: { blockThirdPartyCookies: false } });

  test('the same embedded tracker sees and sets its cookies', async ({ window, electronApp }) => {
    await setFixtures(electronApp, { [FIRST]: FIXTURES[FIRST], ...embedFixtures('') });
    await setCookieAsFirstParty(window, electronApp);

    await navigateTo(window, EMBED);
    const seen = await cookiesSeenAt(electronApp, FRAME);
    expect(seen.atLoad).toContain('fp=1');
    expect(seen.afterSetting).toContain('js3p=1');
  });

  test('the same embedded tracker gets its cookie on requests and sets one from a response', async ({
    window,
    electronApp,
  }) => {
    const seen = await trackerRequestsOverHttp(window, electronApp);
    expect(seen.frame).toContain('fp=1');
    expect(seen.pixel).toContain('fp=1');
    expect(seen.firstPartyAfter).toContain('hdr3p=1');
  });
});

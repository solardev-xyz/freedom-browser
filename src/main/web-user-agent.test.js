const {
  applyWebUserAgent,
  chromeUserAgent,
  isGoogleSignInUrl,
  userAgentForUrl,
  signInUserAgentHeaders,
  trackSignInUserAgent,
  installGoogleSignInUserAgent,
  _resetWebUserAgent,
} = require('./web-user-agent');
const EventEmitter = require('events');

afterEach(() => _resetWebUserAgent());

// Electron 44's defaults, as `app.userAgentFallback` reports them.
const ELECTRON_UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Freedom/0.8.6 Chrome/152.0.7977.130 Electron/44.4.5 Safari/537.36',
  linux:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) FreedomDev/0.8.6 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) freedom/0.8.6 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36',
};

// Stock Chrome 152's (reduced) UA on the same platforms.
const CHROME_UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
  linux:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
};

describe('chromeUserAgent', () => {
  test.each(Object.keys(ELECTRON_UA))('%s: identical to stock Chrome', (platform) => {
    const ua = chromeUserAgent(ELECTRON_UA[platform], '152.0.7977.130');
    expect(ua).toBe(CHROME_UA[platform]);
    expect(ua).not.toMatch(/Freedom|Electron\//i);
  });

  test.each([
    ['X11; Linux aarch64', 'X11; Linux x86_64'],
    ['X11; Linux i686', 'X11; Linux x86_64'],
    ['X11; Linux armv7l', 'X11; Linux x86_64'],
    ['Windows NT 10.0; ARM64', 'Windows NT 10.0; Win64; x64'],
    ['Windows NT 6.1; WOW64', 'Windows NT 10.0; Win64; x64'],
    ['Macintosh; Intel Mac OS X 14_5', 'Macintosh; Intel Mac OS X 10_15_7'],
  ])("platform %s is frozen to Chrome's unified %s", (electron, chrome) => {
    const ua = chromeUserAgent(
      ELECTRON_UA.linux.replace('X11; Linux x86_64', electron),
      '152.0.7977.130'
    );
    expect(ua).toBe(
      `Mozilla/5.0 (${chrome}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36`
    );
  });

  test('the Chrome major comes from the running Chromium, not the old string', () => {
    expect(chromeUserAgent(ELECTRON_UA.linux, '153.0.1.2')).toContain(' Chrome/153.0.0.0 ');
  });

  test('is idempotent', () => {
    expect(chromeUserAgent(CHROME_UA.mac, '152.0.7977.130')).toBe(CHROME_UA.mac);
  });

  test('an unrecognised shape still loses every non-Chrome product token', () => {
    const odd =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.130 Freedom/0.8.6 Electron/44.7.0 Safari/537.36 Extra/1';
    const ua = chromeUserAgent(odd.replace('(KHTML, like Gecko)', '(KHTML)'), '152.0.7977.130');
    expect(ua).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML) Chrome/152.0.7977.130 Safari/537.36'
    );
    expect(chromeUserAgent(odd, 'not-a-version')).not.toMatch(/Freedom|Electron|Extra/);
  });
});

describe('applyWebUserAgent', () => {
  test('replaces app.userAgentFallback, which every session inherits', () => {
    const app = { userAgentFallback: ELECTRON_UA.mac };
    expect(applyWebUserAgent(app, '152.0.7977.130')).toBe(CHROME_UA.mac);
    expect(app.userAgentFallback).toBe(CHROME_UA.mac);
  });

  test('index.js applies it before any window can exist', () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('./index.js'), 'utf8');
    const applied = src.indexOf("require('./web-user-agent').applyWebUserAgent(app)");
    expect(applied).toBeGreaterThan(-1);
    for (const marker of ['new BrowserWindow', 'createMainWindow(', 'app.whenReady()']) {
      const at = src.indexOf(marker);
      if (at !== -1) expect(applied).toBeLessThan(at);
    }
  });
});

describe('Google sign-in exception (#1326)', () => {
  const setup = () => {
    const app = { userAgentFallback: ELECTRON_UA.mac };
    applyWebUserAgent(app, '152.0.7977.130');
    return app;
  };

  describe('isGoogleSignInUrl', () => {
    test.each([
      'https://accounts.google.com/',
      'https://accounts.google.com/v3/signin/identifier?continue=x',
      'https://ACCOUNTS.Google.COM/ServiceLogin',
      'https://accounts.google.com./',
      'https://accounts.google.com:443/o/oauth2/v2/auth',
      'http://accounts.google.com/',
    ])('%s is the sign-in host', (url) => {
      expect(isGoogleSignInUrl(url)).toBe(true);
    });

    test.each([
      'https://google.com/',
      'https://mail.google.com/',
      'https://myaccount.google.com/',
      'https://x.accounts.google.com/',
      'https://accounts.google.com.evil.test/',
      'https://evil.test/accounts.google.com',
      'https://accounts.google.co/',
      'https://evil.test/?u=https://accounts.google.com/',
      'https://accounts.google.com@evil.test/',
      'ftp://accounts.google.com/',
      'not a url',
      '',
      undefined,
    ])('%s is not', (url) => {
      expect(isGoogleSignInUrl(url)).toBe(false);
    });
  });

  describe('userAgentForUrl', () => {
    test('null before applyWebUserAgent ran', () => {
      expect(userAgentForUrl('https://accounts.google.com/')).toBeNull();
    });

    test("Electron's original default on the sign-in host, plain Chrome elsewhere", () => {
      setup();
      expect(userAgentForUrl('https://accounts.google.com/')).toBe(ELECTRON_UA.mac);
      expect(userAgentForUrl('https://example.com/')).toBe(CHROME_UA.mac);
      expect(userAgentForUrl('https://mail.google.com/')).toBe(CHROME_UA.mac);
    });

    test('a second applyWebUserAgent keeps the first original, not the Chrome UA', () => {
      const app = setup();
      applyWebUserAgent(app, '152.0.7977.130');
      expect(userAgentForUrl('https://accounts.google.com/')).toBe(ELECTRON_UA.mac);
    });
  });

  describe('signInUserAgentHeaders', () => {
    // A request as the dispatcher sees it: a main-frame navigation, or a
    // request from a frame whose top-level document is at `top`.
    const req = (url, ua, { top = url, resourceType = 'mainFrame', key = 'User-Agent' } = {}) => ({
      url,
      resourceType,
      frame: resourceType === 'mainFrame' ? null : { top: { url: top } },
      requestHeaders: { [key]: ua },
    });

    test('no-op before applyWebUserAgent ran', () => {
      expect(signInUserAgentHeaders(req('https://accounts.google.com/', CHROME_UA.mac))).toBeNull();
    });

    test("sign-in navigation: the Chrome UA becomes Electron's default, other headers kept", () => {
      setup();
      const requestHeaders = { 'User-Agent': CHROME_UA.mac, Accept: 'text/html' };
      const out = signInUserAgentHeaders({
        url: 'https://accounts.google.com/x',
        resourceType: 'mainFrame',
        requestHeaders,
      });
      expect(out).toEqual({
        requestHeaders: { 'User-Agent': ELECTRON_UA.mac, Accept: 'text/html' },
      });
      expect(requestHeaders['User-Agent']).toBe(CHROME_UA.mac); // a copy, not mutated
    });

    test('header name is matched case-insensitively and not duplicated', () => {
      setup();
      const out = signInUserAgentHeaders(
        req('https://accounts.google.com/', CHROME_UA.mac, { key: 'user-agent' })
      );
      expect(out.requestHeaders).toEqual({ 'User-Agent': ELECTRON_UA.mac });
    });

    test("the sign-in page's own requests to the host carry Electron's UA", () => {
      setup();
      for (const resourceType of ['xhr', 'script', 'image', 'subFrame']) {
        const out = signInUserAgentHeaders(
          req('https://accounts.google.com/_/lookup', CHROME_UA.mac, {
            top: 'https://accounts.google.com/v3/signin/identifier',
            resourceType,
          })
        );
        expect(out.requestHeaders['User-Agent']).toBe(ELECTRON_UA.mac);
      }
    });

    test('a sign-in host script, iframe or fetch embedded by another site gets plain Chrome', () => {
      setup();
      for (const resourceType of ['script', 'subFrame', 'xhr']) {
        for (const ua of [CHROME_UA.mac, ELECTRON_UA.mac]) {
          const out = signInUserAgentHeaders(
            req('https://accounts.google.com/gsi/client', ua, {
              top: 'https://news.example/',
              resourceType,
            })
          );
          if (ua === CHROME_UA.mac) expect(out).toBeNull();
          else expect(out.requestHeaders['User-Agent']).toBe(CHROME_UA.mac);
        }
      }
    });

    test('a request no frame can be named for (service worker, gone frame) gets plain Chrome', () => {
      setup();
      const sw = { ...req('https://accounts.google.com/x', CHROME_UA.mac), resourceType: 'xhr' };
      expect(signInUserAgentHeaders(sw)).toBeNull();
      const gone = {
        url: 'https://accounts.google.com/x',
        resourceType: 'xhr',
        get frame() {
          throw new Error('Render frame was disposed');
        },
        requestHeaders: { 'User-Agent': ELECTRON_UA.mac },
      };
      expect(signInUserAgentHeaders(gone).requestHeaders['User-Agent']).toBe(CHROME_UA.mac);
    });

    test("elsewhere, Electron's default (the tab's UA on the host) goes back to Chrome", () => {
      setup();
      const out = signInUserAgentHeaders(req('https://example.com/', ELECTRON_UA.mac));
      expect(out.requestHeaders['User-Agent']).toBe(CHROME_UA.mac);
      const sub = signInUserAgentHeaders(
        req('https://fonts.gstatic.com/x', ELECTRON_UA.mac, {
          top: 'https://accounts.google.com/',
          resourceType: 'stylesheet',
        })
      );
      expect(sub.requestHeaders['User-Agent']).toBe(CHROME_UA.mac);
    });

    test('elsewhere, the Chrome UA and deliberate UAs are left alone', () => {
      setup();
      for (const ua of [CHROME_UA.mac, 'Freedom-Browser']) {
        expect(signInUserAgentHeaders(req('https://example.com/', ua))).toBeNull();
      }
    });

    test('sign-in host already on the Electron UA: nothing to change', () => {
      setup();
      expect(
        signInUserAgentHeaders(req('https://accounts.google.com/', ELECTRON_UA.mac))
      ).toBeNull();
    });
  });

  describe('trackSignInUserAgent (navigator.userAgent per tab)', () => {
    const fakeContents = (url = 'https://example.com/') => {
      const c = new EventEmitter();
      c.ua = CHROME_UA.mac;
      c.url = url;
      c.getUserAgent = () => c.ua;
      c.setUserAgent = jest.fn((ua) => {
        c.ua = ua;
      });
      c.getURL = () => c.url;
      c.isDestroyed = () => false;
      return c;
    };
    const start = (c, url, extra = {}) =>
      c.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false, ...extra });
    const stop = (c, url) => {
      c.url = url;
      c.emit('did-stop-loading');
    };

    test('a navigation to the host never hands Electron to the page being left', () => {
      setup();
      const c = fakeContents('https://evil.example/');
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/');
      expect(c.ua).toBe(CHROME_UA.mac);
      // window.stop() / a 204: the page stays, still on Chrome.
      stop(c, 'https://evil.example/');
      expect(c.ua).toBe(CHROME_UA.mac);
      expect(c.setUserAgent).not.toHaveBeenCalled();
    });

    test('the tab gets Electron once a sign-in page has loaded, Chrome again on leaving', () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/signin');
      stop(c, 'https://accounts.google.com/signin');
      expect(c.ua).toBe(ELECTRON_UA.mac);
      start(c, 'https://example.com/'); // Google's page is the one being left
      expect(c.ua).toBe(CHROME_UA.mac);
      stop(c, 'https://example.com/');
      expect(c.ua).toBe(CHROME_UA.mac);
      expect(c.setUserAgent).toHaveBeenCalledTimes(2);
    });

    test('a redirect out of the host lands on Chrome: the start already switched', () => {
      setup();
      const c = fakeContents('https://accounts.google.com/x');
      trackSignInUserAgent(c);
      stop(c, 'https://accounts.google.com/x');
      start(c, 'https://accounts.google.com/o/oauth2/approve'); // 302s to app.example
      expect(c.ua).toBe(CHROME_UA.mac);
      stop(c, 'https://app.example/cb?code=1');
      expect(c.ua).toBe(CHROME_UA.mac);
    });

    test('subframe and same-document navigations do not switch', () => {
      setup();
      const c = fakeContents('https://accounts.google.com/');
      trackSignInUserAgent(c);
      stop(c, 'https://accounts.google.com/');
      c.setUserAgent.mockClear();
      start(c, 'https://example.com/frame', { isMainFrame: false });
      start(c, 'https://accounts.google.com/#x', { isSameDocument: true });
      expect(c.setUserAgent).not.toHaveBeenCalled();
      expect(c.ua).toBe(ELECTRON_UA.mac);
    });

    test('a navigation that never commits away from the host: did-stop-loading restores', () => {
      setup();
      const c = fakeContents('https://accounts.google.com/');
      trackSignInUserAgent(c);
      stop(c, 'https://accounts.google.com/');
      start(c, 'https://example.com/file.zip'); // a download: the page stays
      expect(c.ua).toBe(CHROME_UA.mac);
      stop(c, 'https://accounts.google.com/');
      expect(c.ua).toBe(ELECTRON_UA.mac);
    });

    test('Electron 45 positional arguments are understood too', () => {
      setup();
      const c = fakeContents();
      c.ua = ELECTRON_UA.mac;
      trackSignInUserAgent(c);
      c.emit('did-start-navigation', {}, 'https://example.com/', false, false);
      expect(c.ua).toBe(ELECTRON_UA.mac); // a subframe: left alone
      c.emit('did-start-navigation', {}, 'https://example.com/', false, true);
      expect(c.ua).toBe(CHROME_UA.mac);
    });

    test('a destroyed webContents is left alone', () => {
      setup();
      const c = fakeContents('https://accounts.google.com/');
      c.isDestroyed = () => true;
      trackSignInUserAgent(c);
      c.emit('did-stop-loading');
      expect(c.setUserAgent).not.toHaveBeenCalled();
    });
  });

  describe('installGoogleSignInUserAgent', () => {
    test('registers the header handler and hooks every new webContents', () => {
      setup();
      const app = new EventEmitter();
      const registerWebRequestHandler = jest.fn();
      installGoogleSignInUserAgent({ app, registerWebRequestHandler });
      expect(registerWebRequestHandler).toHaveBeenCalledWith(
        'onBeforeSendHeaders',
        'google-signin-ua',
        signInUserAgentHeaders
      );
      const c = new EventEmitter();
      app.emit('web-contents-created', {}, c);
      expect(c.listenerCount('did-start-navigation')).toBe(1);
      expect(c.listenerCount('will-redirect')).toBe(0);
      expect(c.listenerCount('did-stop-loading')).toBe(1);
    });

    test("its handler name survives the private/Tor sessions' dispatcher exclude", () => {
      const fs = require('fs');
      const src = fs.readFileSync(require.resolve('./index.js'), 'utf8');
      expect(src).toContain("name.startsWith('x402-') || name.startsWith('siwe-')");
      expect('google-signin-ua'.startsWith('x402-') || 'google-signin-ua'.startsWith('siwe-')).toBe(
        false
      );
      const installed = src.indexOf('installGoogleSignInUserAgent(');
      expect(installed).toBeGreaterThan(-1);
      expect(installed).toBeLessThan(src.indexOf('attachWebRequestDispatcher(defaultSession)'));
    });
  });
});

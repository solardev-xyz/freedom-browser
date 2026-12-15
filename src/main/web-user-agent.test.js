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
    test('no-op before applyWebUserAgent ran', () => {
      expect(
        signInUserAgentHeaders({
          url: 'https://accounts.google.com/',
          requestHeaders: { 'User-Agent': CHROME_UA.mac },
        })
      ).toBeNull();
    });

    test("sign-in host: the Chrome UA becomes Electron's default, other headers kept", () => {
      setup();
      const requestHeaders = { 'User-Agent': CHROME_UA.mac, Accept: 'text/html' };
      const out = signInUserAgentHeaders({ url: 'https://accounts.google.com/x', requestHeaders });
      expect(out).toEqual({
        requestHeaders: { 'User-Agent': ELECTRON_UA.mac, Accept: 'text/html' },
      });
      expect(requestHeaders['User-Agent']).toBe(CHROME_UA.mac); // a copy, not mutated
    });

    test('header name is matched case-insensitively and not duplicated', () => {
      setup();
      const out = signInUserAgentHeaders({
        url: 'https://accounts.google.com/',
        requestHeaders: { 'user-agent': CHROME_UA.mac },
      });
      expect(out.requestHeaders).toEqual({ 'User-Agent': ELECTRON_UA.mac });
    });

    test("elsewhere, Electron's default (a tab leaving the host) goes back to Chrome", () => {
      setup();
      const out = signInUserAgentHeaders({
        url: 'https://example.com/',
        requestHeaders: { 'User-Agent': ELECTRON_UA.mac },
      });
      expect(out.requestHeaders['User-Agent']).toBe(CHROME_UA.mac);
    });

    test('elsewhere, the Chrome UA and deliberate UAs are left alone', () => {
      setup();
      for (const ua of [CHROME_UA.mac, 'Freedom-Browser']) {
        expect(
          signInUserAgentHeaders({
            url: 'https://example.com/',
            requestHeaders: { 'User-Agent': ua },
          })
        ).toBeNull();
      }
    });

    test('sign-in host already on the Electron UA: nothing to change', () => {
      setup();
      expect(
        signInUserAgentHeaders({
          url: 'https://accounts.google.com/',
          requestHeaders: { 'User-Agent': ELECTRON_UA.mac },
        })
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
      c.loadURL = jest.fn(() => Promise.resolve());
      c.getType = () => 'webview';
      return c;
    };
    const start = (c, url, extra = {}) =>
      c.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false, ...extra });
    const flush = (ms = 5) => new Promise((r) => setTimeout(r, ms));
    const redirect = (c, url, isMainFrame = true) => {
      const details = { url, isMainFrame, preventDefault: jest.fn() };
      c.emit('will-redirect', details);
      return details;
    };

    test('main-frame navigation into and out of the host switches the UA', () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/signin');
      expect(c.ua).toBe(ELECTRON_UA.mac);
      start(c, 'https://example.com/');
      expect(c.ua).toBe(CHROME_UA.mac);
      expect(c.setUserAgent).toHaveBeenCalledTimes(2);
    });

    test('subframe and same-document navigations do not', () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/gsi/button', { isMainFrame: false });
      start(c, 'https://accounts.google.com/#x', { isSameDocument: true });
      expect(c.setUserAgent).not.toHaveBeenCalled();
    });

    test('a redirect into the host is cancelled and loaded afresh, UA untouched there', async () => {
      setup();
      const c = fakeContents('https://example.com/page');
      trackSignInUserAgent(c);
      const details = redirect(c, 'https://accounts.google.com/ServiceLogin');
      expect(details.preventDefault).toHaveBeenCalled();
      expect(c.setUserAgent).not.toHaveBeenCalled();
      expect(c.loadURL).not.toHaveBeenCalled(); // not in the same turn as the cancel
      await flush();
      // No invented referrer: the page the tab was on is not sent to Google.
      expect(c.loadURL).toHaveBeenCalledWith('https://accounts.google.com/ServiceLogin');
    });

    test('a redirect out of the host (OAuth callback) is reloaded too', async () => {
      setup();
      const c = fakeContents('https://accounts.google.com/x');
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/o/oauth2/approve');
      const details = redirect(c, 'https://app.example/cb?code=1');
      expect(details.preventDefault).toHaveBeenCalled();
      await flush();
      expect(c.loadURL).toHaveBeenCalledWith('https://app.example/cb?code=1');
    });

    test('a redirect that keeps the UA, or in a subframe, is left alone', () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      expect(redirect(c, 'https://example.org/').preventDefault).not.toHaveBeenCalled();
      expect(
        redirect(c, 'https://accounts.google.com/', false).preventDefault
      ).not.toHaveBeenCalled();
      start(c, 'https://accounts.google.com/');
      expect(redirect(c, 'https://accounts.google.com/v3/').preventDefault).not.toHaveBeenCalled();
      expect(c.loadURL).not.toHaveBeenCalled();
    });

    test('a non-guest webContents (chrome or page window) is never reloaded', async () => {
      setup();
      const c = fakeContents();
      c.getType = () => 'window';
      trackSignInUserAgent(c);
      expect(redirect(c, 'https://accounts.google.com/').preventDefault).not.toHaveBeenCalled();
      await flush();
      expect(c.loadURL).not.toHaveBeenCalled();
      start(c, 'https://accounts.google.com/');
      expect(c.ua).toBe(ELECTRON_UA.mac);
    });

    test('a reload that fails before starting is retried once, then logged', async () => {
      setup();
      const c = fakeContents();
      c.loadURL = jest.fn(() => Promise.reject(new Error('ERR_FAILED (-2)')));
      const log = { warn: jest.fn() };
      trackSignInUserAgent(c, log);
      redirect(c, 'https://accounts.google.com/');
      await flush(200);
      expect(c.loadURL).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('ERR_FAILED'));
    });

    test('a retry that succeeds logs nothing', async () => {
      setup();
      const c = fakeContents();
      c.loadURL = jest
        .fn()
        .mockImplementationOnce(() => Promise.reject(new Error('ERR_FAILED (-2)')))
        .mockImplementation(() => Promise.resolve());
      const log = { warn: jest.fn() };
      trackSignInUserAgent(c, log);
      redirect(c, 'https://accounts.google.com/');
      await flush(200);
      expect(c.loadURL).toHaveBeenCalledTimes(2);
      expect(log.warn).not.toHaveBeenCalled();
    });

    test('no reload once something else has started navigating the tab', async () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      redirect(c, 'https://accounts.google.com/');
      start(c, 'https://example.org/'); // the user typed an address meanwhile
      await flush();
      expect(c.loadURL).not.toHaveBeenCalled();
    });

    test('no retry once something else has started navigating the tab', async () => {
      setup();
      const c = fakeContents();
      c.loadURL = jest.fn(() => {
        start(c, 'https://example.org/');
        return Promise.reject(new Error('ERR_ABORTED (-3)'));
      });
      trackSignInUserAgent(c, { warn: jest.fn() });
      redirect(c, 'https://accounts.google.com/');
      await flush(200);
      expect(c.loadURL).toHaveBeenCalledTimes(1);
    });

    test('a navigation that never commits: did-stop-loading restores the page UA', () => {
      setup();
      const c = fakeContents('https://accounts.google.com/');
      trackSignInUserAgent(c);
      start(c, 'https://accounts.google.com/');
      start(c, 'https://example.com/file.zip'); // a download: the page stays
      expect(c.ua).toBe(CHROME_UA.mac);
      c.emit('did-stop-loading');
      expect(c.ua).toBe(ELECTRON_UA.mac);
    });

    test('Electron 45 positional arguments are understood too', () => {
      setup();
      const c = fakeContents();
      trackSignInUserAgent(c);
      c.emit('did-start-navigation', {}, 'https://accounts.google.com/', false, true);
      expect(c.ua).toBe(ELECTRON_UA.mac);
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
      expect(c.listenerCount('will-redirect')).toBe(1);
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

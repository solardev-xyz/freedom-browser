// `loadWebviewUrl` (#1499): swallows only Electron's load-failure rejections of
// `<webview>.loadURL()`, logs anything else, and leaves the call itself as it
// was. The messages below are the real ones the chrome window received in the
// running app (test mode, Electron 44).
import fs from 'fs';
import path from 'path';
import { loadWebviewUrl, isWebviewLoadFailure } from './webview-load.js';

const ABORTED =
  "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_ABORTED (-3) loading " +
  "'file:///app/src/renderer/pages/error.html?error=tor_missing&url=http%3A%2F%2Fx.onion%2F'";
const FAILED =
  "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_FAILED (-2) loading " +
  "'https://example.com/'";
const INVALID_URL =
  "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_INVALID_URL (-300) loading ''";

// Let the helper's rejection handler (and Node's unhandled-rejection check) run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const rejectingWebview = (err) => ({ loadURL: jest.fn(() => Promise.reject(err)) });

describe('isWebviewLoadFailure', () => {
  test.each([ABORTED, FAILED, INVALID_URL])('recognises %s', (message) => {
    expect(isWebviewLoadFailure(new Error(message))).toBe(true);
  });

  test.each([
    'boom',
    'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
    "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: guest not found",
    'ERR_ABORTED', // the name alone, without the net error number and "loading"
  ])('does not recognise %s', (message) => {
    expect(isWebviewLoadFailure(new Error(message))).toBe(false);
  });

  test('does not recognise non-errors', () => {
    expect(isWebviewLoadFailure(undefined)).toBe(false);
    expect(isWebviewLoadFailure(null)).toBe(false);
    expect(isWebviewLoadFailure(ABORTED)).toBe(false);
    expect(isWebviewLoadFailure({ message: 42 })).toBe(false);
  });
});

describe('loadWebviewUrl', () => {
  let errorSpy;
  let unhandled;
  const onUnhandled = (reason) => unhandled.push(reason);

  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    errorSpy.mockRestore();
  });

  test.each([ABORTED, FAILED, INVALID_URL])(
    'swallows a load-failure rejection without logging: %s',
    async (message) => {
      const webview = rejectingWebview(new Error(message));
      loadWebviewUrl(webview, 'https://example.com/');
      await settle();
      await settle();
      expect(webview.loadURL).toHaveBeenCalledWith('https://example.com/');
      expect(errorSpy).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    }
  );

  test('logs any other rejection instead of hiding it', async () => {
    const err = new TypeError('something else went wrong');
    loadWebviewUrl(rejectingWebview(err), 'https://example.com/');
    await settle();
    await settle();
    expect(errorSpy).toHaveBeenCalledWith('[navigation] webview.loadURL failed:', err);
    expect(unhandled).toEqual([]);
  });

  test('logs a rejection that is not an Error', async () => {
    loadWebviewUrl(rejectingWebview('nope'), 'https://example.com/');
    await settle();
    expect(errorSpy).toHaveBeenCalledWith('[navigation] webview.loadURL failed:', 'nope');
  });

  test('passes the options through only when given', () => {
    const webview = { loadURL: jest.fn() };
    loadWebviewUrl(webview, 'https://a.example/');
    const options = { extraHeaders: 'X-Test: 1' };
    loadWebviewUrl(webview, 'https://b.example/', options);
    expect(webview.loadURL.mock.calls).toEqual([
      ['https://a.example/'],
      ['https://b.example/', options],
    ]);
  });

  test('returns what loadURL returned, including a non-promise from a fake', async () => {
    expect(loadWebviewUrl({ loadURL: () => undefined }, 'https://a.example/')).toBeUndefined();
    const loaded = Promise.resolve();
    expect(loadWebviewUrl({ loadURL: () => loaded }, 'https://a.example/')).toBe(loaded);
    await settle();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('lets a synchronous throw reach the caller', () => {
    const webview = {
      loadURL: () => {
        throw new Error('The WebView must be attached to the DOM');
      },
    };
    expect(() => loadWebviewUrl(webview, 'https://a.example/')).toThrow(
      'The WebView must be attached to the DOM'
    );
  });
});

// Every renderer call to `<webview>.loadURL()` goes through the helper, so a
// new call site can't bring the unhandled rejections back.
describe('renderer loadURL call sites', () => {
  const rendererDir = path.resolve(__dirname, '..');
  const helper = path.join(__dirname, 'webview-load.js');

  const sourceFiles = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(full);
      return /\.js$/.test(entry.name) && !/\.(test|spec)\.js$/.test(entry.name) ? [full] : [];
    });

  // Drop comments so prose about `loadURL` doesn't count; keep the code.
  const stripComments = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

  test('only webview-load.js calls loadURL', () => {
    const offenders = sourceFiles(rendererDir)
      .filter((file) => file !== helper)
      .filter((file) => /\bloadURL\b/.test(stripComments(fs.readFileSync(file, 'utf8'))))
      .map((file) => path.relative(rendererDir, file));
    expect(offenders).toEqual([]);
  });

  test('the check sees a call site', () => {
    expect(/\bloadURL\b/.test(stripComments('  getTab()?.webview?.loadURL(url); // go'))).toBe(
      true
    );
    expect(/\bloadURL\b/.test(stripComments('  // webview.loadURL(url)\n  /* loadURL */'))).toBe(
      false
    );
  });
});

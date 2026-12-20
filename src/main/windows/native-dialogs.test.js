/**
 * Every native dialog Freedom opens, and the windows it covers
 * (native-dialogs.js): a dialog with a parent covers that window until it
 * settles, one with none covers every window, and the last one over a
 * window closing is heard. No other module takes `dialog` from Electron.
 */

const mockDialog = {};
jest.mock('electron', () => ({ dialog: mockDialog }), { virtual: true });

const fs = require('fs');
const path = require('path');
const nativeDialogs = require('./native-dialogs');

const parent = (id) => ({ id, isDestroyed: () => false });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  nativeDialogs.resetForTests();
  for (const key of Object.keys(mockDialog)) delete mockDialog[key];
});

describe('the windows a dialog covers', () => {
  test("a dialog with a parent covers that window, with Electron's own arguments, until it settles", async () => {
    const picker = deferred();
    mockDialog.showSaveDialog = jest.fn(() => picker.promise);
    const heard = [];
    nativeDialogs.onUncovered((windowId) => heard.push(windowId));
    const win = parent(3);
    const pending = nativeDialogs.showSaveDialog(win, { title: 'Save Image' });
    expect(mockDialog.showSaveDialog).toHaveBeenCalledWith(win, { title: 'Save Image' });
    expect(nativeDialogs.covered(3)).toBe(true);
    expect(nativeDialogs.covered(4)).toBe(false);
    picker.resolve({ canceled: true });
    await expect(pending).resolves.toEqual({ canceled: true });
    expect(nativeDialogs.covered(3)).toBe(false);
    expect(heard).toEqual([3]);
  });

  test('one that fails still stops covering', async () => {
    mockDialog.showOpenDialog = jest.fn(() => Promise.reject(new Error('no')));
    await expect(nativeDialogs.showOpenDialog(parent(3), {})).rejects.toThrow('no');
    expect(nativeDialogs.covered(3)).toBe(false);
  });

  test('a dialog with no parent stands free of every window, so it covers them all', async () => {
    const box = deferred();
    mockDialog.showMessageBox = jest.fn(() => box.promise);
    const heard = [];
    nativeDialogs.onUncovered((windowId) => heard.push(windowId));
    const pending = nativeDialogs.showMessageBox({ message: 'Hi' });
    expect(mockDialog.showMessageBox).toHaveBeenCalledWith({ message: 'Hi' });
    expect([nativeDialogs.covered(3), nativeDialogs.covered(4)]).toEqual([true, true]);
    box.resolve({ response: 0 });
    await pending;
    expect(nativeDialogs.covered(3)).toBe(false);
    expect(heard).toEqual([null]);
  });

  test('the error box, synchronous, covers every window while it is up', () => {
    let during = null;
    mockDialog.showErrorBox = jest.fn(() => {
      during = nativeDialogs.covered(9);
    });
    nativeDialogs.showErrorBox('Title', 'Body');
    expect(mockDialog.showErrorBox).toHaveBeenCalledWith('Title', 'Body');
    expect(during).toBe(true);
    expect(nativeDialogs.covered(9)).toBe(false);
  });

  test('two over one window: covered till the last closes, heard once; a release counts once', () => {
    const heard = [];
    nativeDialogs.onUncovered((windowId) => heard.push(windowId));
    const first = nativeDialogs.cover(5);
    const second = nativeDialogs.cover(5);
    first();
    first();
    expect(nativeDialogs.covered(5)).toBe(true);
    expect(heard).toEqual([]);
    second();
    expect(nativeDialogs.covered(5)).toBe(false);
    expect(heard).toEqual([5]);
  });

  test('whenUncovered: at once when clear, once the last closes, false when its signal aborts first', async () => {
    await expect(nativeDialogs.whenUncovered(5)).resolves.toBe(true);
    const release = nativeDialogs.cover(5);
    const waiting = nativeDialogs.whenUncovered(5);
    const life = new AbortController();
    const abandoned = nativeDialogs.whenUncovered(5, life.signal);
    life.abort();
    await expect(abandoned).resolves.toBe(false);
    release();
    await expect(waiting).resolves.toBe(true);
  });

  test("Electron's dialog is read when one opens, so a test's replacement is the one used", async () => {
    mockDialog.showOpenDialog = jest.fn(async () => ({ canceled: true, filePaths: [] }));
    await nativeDialogs.showOpenDialog(parent(1), {});
    const replaced = jest.fn(async () => ({ canceled: false, filePaths: ['/x'] }));
    mockDialog.showOpenDialog = replaced;
    await expect(nativeDialogs.showOpenDialog(parent(1), {})).resolves.toEqual({ canceled: false, filePaths: ['/x'] });
    expect(replaced).toHaveBeenCalledTimes(1);
  });
});

describe('no module but this one takes dialog from Electron', () => {
  const MAIN = path.join(__dirname, '..');
  function sources(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...sources(full));
      else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) out.push(full);
    }
    return out;
  }
  // `{ …, dialog, … } = require('electron')`, or from any name the module
  // gives Electron (`const e = require('electron')`: `= e`, `e.dialog`),
  // and `require('electron').dialog`.
  const takesDialog = (source) => {
    const aliases = new Set(['electron']);
    for (const [, name] of source.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]electron['"]\s*\)\s*[;,\n]/g)) {
      aliases.add(name);
    }
    const from = ['require\\(\\s*[\'"]electron[\'"]\\s*\\)', ...[...aliases].map((name) => name.replace(/\$/g, '\\$'))].join('|');
    const destructured = new RegExp(`\\{([^{}]*)\\}\\s*=\\s*(?:${from})\\s*[;,\\n]`, 'g');
    const member = new RegExp(`(?:${from.split('|').map((one) => (one.startsWith('require') ? one : `\\b${one}`)).join('|')})\\s*\\.\\s*dialog\\b`);
    return (
      [...source.matchAll(destructured)].some(([, names]) => /(^|[\s,])dialog\s*(?:[,:}]|$)/m.test(names)) ||
      member.test(source)
    );
  };

  test('the rule itself: each way of taking it is caught', () => {
    for (const source of [
      "const { app, dialog } = require('electron');",
      "const {\n  app,\n  dialog,\n  shell,\n} = require('electron');",
      'const { BrowserWindow, dialog } = electron;\n',
      "await require('electron').dialog.showMessageBox(win, {});",
      'electron.dialog.showErrorBox(a, b);',
      "const e = require('electron');\nawait e.dialog.showOpenDialog(win, {});",
      "const shell = require('electron');\nconst { dialog: d } = shell;\n",
    ]) {
      expect([source, takesDialog(source)]).toEqual([source, true]);
    }
    expect(takesDialog("const { app, dialogs } = require('electron');")).toBe(false);
    expect(takesDialog("const { dialog } = require('./windows/native-dialogs');")).toBe(false);
  });

  test('every main module opens its dialogs through native-dialogs.js', () => {
    const offenders = sources(MAIN)
      .filter((file) => path.resolve(file) !== path.resolve(__dirname, 'native-dialogs.js'))
      .filter((file) => takesDialog(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(MAIN, file));
    expect(offenders).toEqual([]);
  });
});

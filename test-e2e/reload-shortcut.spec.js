// F5 reloads the page on Windows and Linux, as Ctrl+R does (#1585). macOS
// keeps Cmd+R alone, as Chrome and Safari do there.
//
// Two assertions, for the same reason as close-tab-shortcut.spec.js:
//
//   1. Ownership, read off the real application menu: F5 belongs to a hidden
//      Reload row on Windows and Linux, and to nothing on macOS.
//
//   2. A real X11 F5 keypress on Linux, via xdotool, with the page holding
//      the keyboard. Playwright's `keyboard.press()` goes through CDP into the
//      chrome renderer, whose keydown fallback would answer it there; only a
//      real key event takes the path a user's press does, back from the guest
//      to the menu accelerator.

const { execFileSync } = require('child_process');
const { test, expect, SAMPLE_BZZ_HASH } = require('./fixtures');

const PAGE = `bzz://${SAMPLE_BZZ_HASH}/`;

const hasXdotool = (() => {
  try {
    execFileSync('xdotool', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const xdotool = (args) => execFileSync('xdotool', args, { encoding: 'utf-8' }).trim();

// The enabled items of the live application menu that carry `accelerator`.
async function menuOwners(electronApp, accelerator) {
  let owners = null;
  await expect
    .poll(
      async () => {
        owners = await electronApp.evaluate(({ Menu }, acc) => {
          const menu = Menu.getApplicationMenu();
          if (!menu || !menu.getMenuItemById('reload')) return null;
          const out = [];
          const walk = (items) => {
            for (const item of items) {
              if (item.accelerator === acc) {
                out.push({ label: item.label, visible: item.visible !== false });
              }
              if (item.submenu?.items) walk(item.submenu.items);
            }
          };
          walk(menu.items);
          return out;
        }, accelerator);
        return Array.isArray(owners);
      },
      { message: "Waiting for the app's own application menu", timeout: 30_000 }
    )
    .toBe(true);
  return owners;
}

test('F5 is owned by a hidden Reload row on Windows and Linux, and by nothing on macOS', async ({
  electronApp,
}) => {
  const owners = await menuOwners(electronApp, 'F5');
  if (process.platform === 'darwin') {
    expect(owners).toEqual([]);
  } else {
    expect(owners).toEqual([{ label: 'Reload This Page', visible: false }]);
  }
});

// The X window the app's main process owns, as close-tab-shortcut.spec.js
// finds it, so another app on the same display is never keyed.
function findAppWindowId(pid) {
  let candidates;
  try {
    candidates = xdotool(['search', '--onlyvisible', '--pid', String(pid)])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
  for (const id of candidates) {
    try {
      if (xdotool(['getwindowname', id])) return id;
    } catch {
      // a helper window that went away
    }
  }
  return null;
}

// Run `source` in the active tab's page; 'unavailable' while it is between
// documents.
const guestEval = (window, source) =>
  window.evaluate(async (code) => {
    const webview = document.querySelector('webview:not(.hidden)');
    try {
      return await webview.executeJavaScript(code);
    } catch {
      return 'unavailable';
    }
  }, source);

test('a real F5 keypress reloads the page while the page has the keyboard', async ({
  window,
  electronApp,
  harness,
}) => {
  test.skip(process.platform !== 'linux', 'X11 key injection is Linux-only');
  test.skip(!process.env.DISPLAY, 'needs an X display — run under xvfb-run');
  test.skip(!hasXdotool, 'xdotool is not installed (CI installs it for this spec)');

  await harness.setContentFixture(PAGE, {
    body: '<!doctype html><title>Reload me</title><p>page</p>',
  });
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(PAGE);
  await input.press('Enter');
  await expect.poll(() => guestEval(window, 'document.title')).toBe('Reload me');

  // A mark that only this document carries: a reload replaces the document,
  // so the mark is gone afterwards.
  await expect.poll(() => guestEval(window, 'window.__reloadMarker = "before"')).toBe('before');

  await window.evaluate(() => document.querySelector('webview:not(.hidden)')?.focus());
  await expect
    .poll(() => window.evaluate(() => document.activeElement?.tagName), {
      message: 'Waiting for the guest page to take keyboard focus',
    })
    .toBe('WEBVIEW');

  const pid = electronApp.process().pid;
  let target = null;
  await expect
    .poll(
      () => {
        target = findAppWindowId(pid);
        return Boolean(target);
      },
      { message: `Waiting for an X window owned by the app (pid ${pid})`, timeout: 15_000 }
    )
    .toBe(true);
  // xvfb has no window manager, so set the input focus directly.
  xdotool(['windowfocus', '--sync', target]);
  await expect
    .poll(() =>
      electronApp.evaluate(({ BrowserWindow }) => Boolean(BrowserWindow.getFocusedWindow()))
    )
    .toBe(true);

  // By keycode: 71 is F5 under the evdev rules xvfb uses. Asked for by
  // keysym (`xdotool key F5`), the press arrived in the page as Alt+F5 on
  // this xvfb, which is not Reload; by keycode it arrives as F5 alone.
  xdotool(['key', '71']);

  await expect
    .poll(() => guestEval(window, 'window.__reloadMarker ?? null'), {
      message: 'Waiting for F5 to reload the page',
    })
    .toBe(null);
  await expect.poll(() => guestEval(window, 'document.title')).toBe('Reload me');
});

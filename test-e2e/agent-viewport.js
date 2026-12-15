const { expect } = require('./fixtures');

// The wide, three-column Agent-first layout only exists above the 1100px
// compact breakpoint; below it full view hides the sessions and preview
// columns. CI's macOS desktop is 1024px wide and macOS will not size a window
// past its screen, so the default 1200px window lands at 1024px and full view
// opens compact. Zoom the chrome out instead until its CSS viewport is wide:
// layout and every geometry assertion stay in CSS pixels, and the result is
// the same on every host.
const WIDE_AGENT_VIEWPORT = 1280;

async function useWideAgentViewport(app, page) {
  await app.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
    win.webContents.setZoomFactor(Math.min(1, win.getContentBounds().width / width));
  }, WIDE_AGENT_VIEWPORT);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThan(1100);
}

// The same zoom-out for a test whose geometry needs a window at least this
// tall too: CI's macOS screen also caps the default 800px-tall window at
// about 700px, which moves everything placed relative to the window's middle.
async function useAgentViewportOfAtLeast(app, page, width, height) {
  await app.evaluate(
    ({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
      const bounds = win.getContentBounds();
      win.webContents.setZoomFactor(
        Math.min(1, bounds.width / size.width, bounds.height / size.height)
      );
    },
    { width, height }
  );
  // The zoom factor rounds a CSS pixel either way.
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeGreaterThanOrEqual(width - 1);
  await expect
    .poll(() => page.evaluate(() => window.innerHeight))
    .toBeGreaterThanOrEqual(height - 1);
}

module.exports = { WIDE_AGENT_VIEWPORT, useWideAgentViewport, useAgentViewportOfAtLeast };

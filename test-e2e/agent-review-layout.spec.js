const { test, expect } = require('./fixtures');
const { chromeWindow } = require('./chrome-window');
const { _electron: electron } = require('@playwright/test');
const { closeApp } = require('./close-app');
const path = require('path');
const fs = require('fs');
const root = path.resolve(__dirname, '..');

async function openConversation(electronApp, window) {
  await electronApp.evaluate((_electron, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    AgentProviderResolver.prototype.getStatus = () => ({ configured: true, providerId: 'openai', modelId: 'fixture',
      connections: [{ kind: 'hosted', providerId: 'openai', modelId: 'fixture', favoriteModelIds: ['fixture'] }] });
    AgentProviderResolver.prototype.getCatalog = async () => [{ providerId: 'openai', name: 'OpenAI', models: [{ id: 'fixture', name: 'A long fixture model name' }] }];
  }, root);
  await window.reload();
  await window.locator('#agent-toggle-btn').click();
  await expect(window.locator('#agent-workspace-view')).toBeVisible();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const emit = event => win.webContents.send('agent:event', { runId: 'layout-fixture', ...event });
    emit({ type: 'run_started', userText: 'Review this page' });
    emit({ type: 'assistant_text_delta', text: 'A short answer.' });
    emit({ type: 'run_finished', status: 'completed', durationMs: 1000, actionCount: 0 });
  });
  await expect(window.locator('#agent-sidebar')).toHaveAttribute('data-presentation', 'column');
}

async function resize(electronApp, width, height = 800) {
  await electronApp.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    win.setMinimumSize(320, 300);
    win.setContentSize(size.width, size.height);
  }, { width, height });
  // setContentSize returns before the renderer lays out the new size, and the
  // compact Agent layout reacts to the resize event. Wait until the page sees
  // the window's actual width (macOS may clamp it to the screen) and a frame
  // has passed, so pane state read next reflects the new layout.
  await expect.poll(() => electronApp.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const seen = await win.webContents.executeJavaScript(
      'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(innerWidth))))'
    );
    return seen === win.getContentBounds().width;
  })).toBe(true);
}

// Read compared pixels from one compositor frame. A reference captured before
// a theme/overlay repaint must not be compared with a later frame indefinitely.
async function paintedRow(electronApp, points) {
  return electronApp.evaluate(async ({ BrowserWindow }, points) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const image = await win.webContents.capturePage();
    const { width } = image.getSize();
    const scale = width / win.getContentSize()[0];
    const bitmap = image.toBitmap();
    return points.map(point => {
      const at = (Math.round(point.y * scale) * width + Math.round(point.x * scale)) * 4;
      const [b, g, r] = bitmap.subarray(at, at + 3);
      return [r, g, b];
    });
  }, points);
}

// Gradient stops rasterise a unit or two off a flat fill of the same colour.
const samePaint = (a, b) => a.every((channel, i) => Math.abs(channel - b[i]) <= 2);

async function expectOverlayPaint(electronApp, points, differentOutside) {
  // Include actual colours in a failure, rather than a bare false result.
  await expect(async () => {
    const [slot, inside, outside] = await paintedRow(electronApp, points);
    expect({ slot, inside, matches: samePaint(slot, inside) }).toMatchObject({ matches: true });
    if (differentOutside) expect({ slot, outside, matches: samePaint(slot, outside) }).toMatchObject({ matches: false });
  }).toPass({ timeout: 7500 });
}

// Only the sampled surfaces and their pseudo-elements matter. A bare
// getAnimations() omits ::before/::after animations (their CSSAnimation/
// CSSTransition is only returned with {subtree:true}), so ask for the
// subtree and keep effects targeting the surface itself: a pseudo-element's
// effect has the surface as target plus effect.pseudoElement. Descendants
// include perpetual tab-loading spinners unrelated to their paint/geometry.
async function waitForPaintAnimations(window, selectors) {
  await expect.poll(() => window.evaluate(selectors => selectors.flatMap(selector => {
    const element = document.querySelector(selector);
    return element?.getAnimations({ subtree: true }).filter(animation => animation.effect?.target === element) || [];
  }).filter(animation => animation.playState === 'running' || animation.pending)
    .map(animation => `${animation.constructor.name}:${animation.effect?.target?.className}${animation.effect?.pseudoElement || ''}`), selectors)).toEqual([]);
}

async function hit(window, selector) {
  return window.locator(selector).evaluate(element => {
    const r = element.getBoundingClientRect();
    const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth &&
      r.top >= 0 && r.bottom <= innerHeight && (target === element || element.contains(target));
  });
}

test('floating conversation leaves the page interactive and shares narrow corners with Find/downloads', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await resize(electronApp, 1000);
    await expect.poll(() => window.evaluate(() => {
      const body = document.querySelector('.agent-workspace-body').getBoundingClientRect();
      const composer = document.querySelector('.agent-composer-wrap').getBoundingClientRect();
      const target = document.elementFromPoint(composer.x + 30, (body.bottom + composer.top) / 2);
      return body.bottom < composer.top - 20 && !target?.closest('#agent-sidebar');
    })).toBe(true);
    await window.locator('#agent-prompt').focus();
    await expect(window.locator('.agent-composer')).toHaveCSS('outline-style', 'solid');
    await resize(electronApp, 500);
    await window.evaluate(async theme => {
      const { handleDownloadUpdate } = await import('./lib/downloads-ui.js');
      handleDownloadUpdate({ id: theme === 'dark' ? 8001 : 8002, state: 'progressing', filename: 'A long downloaded document.pdf', received_bytes: 50, total_bytes: 100 });
      document.getElementById('find-bar').hidden = false;
    }, theme);
    await expect.poll(() => hit(window, '#agent-run')).toBe(true);
    await expect.poll(() => hit(window, '#find-bar-input')).toBe(true);
    await expect.poll(() => hit(window, '[data-test="download-cancel"]')).toBe(true);
    await expect(window.locator('.agent-floating-ghost')).toHaveCount(0);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`floating-${theme}.png`) });
    await window.evaluate(() => { document.getElementById('find-bar').hidden = true; });
    await window.locator('[data-test="download-close"]').click();
  }
});

test('a short narrow window keeps the bottom sheet inside the page area, below Find and above downloads (#874)', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  const geometry = () => window.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    return { body: rect('.app-body'), panel: rect('#agent-sidebar .agent-sidebar-inner'), find: rect('#find-bar'), status: rect('#link-status') };
  });
  // The link-status pill shares the page hints' offset above the sheet.
  await window.evaluate(() => {
    const status = document.getElementById('link-status');
    document.getElementById('link-status-url').textContent = 'https://example.com/a-hovered-link';
    status.hidden = false;
    status.classList.add('visible', 'link-status--right');
  });
  let id = 8100;
  for (const [width, height] of [[600, 500], [600, 450], [400, 450], [360, 450]]) {
    await resize(electronApp, width, height);
    for (const download of [false, true]) {
      await window.evaluate(async ({ download, id }) => {
        const { handleDownloadUpdate } = await import('./lib/downloads-ui.js');
        if (download) handleDownloadUpdate({ id, state: 'progressing', filename: 'A long downloaded document.pdf', received_bytes: 50, total_bytes: 100 });
        document.getElementById('find-bar').hidden = false;
      }, { download, id: id++ });
      if (download) await expect.poll(() => hit(window, '[data-test="download-cancel"]')).toBe(true);
      await expect.poll(() => hit(window, '#find-bar-input')).toBe(true);
      await expect.poll(() => hit(window, '#address-input')).toBe(true);
      // Too short for header and composer: the composer scrolls in the sheet.
      await window.locator('#agent-run').scrollIntoViewIfNeeded();
      await expect.poll(() => hit(window, '#agent-run')).toBe(true);
      await expect.poll(() => hit(window, '#agent-sidebar-close')).toBe(true);
      // The sheet settles after the resize and the shelf, whose heights reach
      // it through ResizeObservers: measure once two reads two frames apart
      // agree, not at the first read that happens to pass (a single read
      // right after could catch it mid-move, ~11.5px on CI).
      const settled = async () => {
        const before = await geometry();
        await window.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const after = await geometry();
        return JSON.stringify(before) === JSON.stringify(after) ? after : null;
      };
      let steady = null;
      await expect.poll(async () => (steady = await settled()) !== null).toBe(true);
      const { body, panel, find, status } = steady;
      expect(panel.top).toBeGreaterThanOrEqual(body.top);
      expect(panel.top).toBeGreaterThanOrEqual(find.bottom);
      // Same 14px gap above the sheet with or without the download shelf.
      expect(panel.top - status.bottom).toBeGreaterThanOrEqual(12);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`short-${width}x${height}${download ? '-download' : ''}.png`) });
      // Without Find the sheet may grow back towards the top, never past it.
      await window.evaluate(() => { document.getElementById('find-bar').hidden = true; });
      await expect.poll(async () => (await geometry()).panel.top).toBeGreaterThanOrEqual(body.top);
      if (download) await window.locator('[data-test="download-close"]').click();
    }
  }
});

test('page hints keep their 14px above a sheet that resized while it was transformed (#874)', async ({ electronApp, window }) => {
  await openConversation(electronApp, window);
  await window.evaluate(() => {
    const status = document.getElementById('link-status');
    document.getElementById('link-status-url').textContent = 'https://example.com/a-hovered-link';
    status.hidden = false;
    status.classList.add('visible', 'link-status--right');
  });
  const panel = window.locator('#agent-sidebar .agent-sidebar-inner');
  // Short enough that the sheet's height follows the window's.
  await resize(electronApp, 600, 450);
  // The sheet opens from the launcher's scale(0.985): a resize during that
  // transition is measured while the sheet is scaled, and nothing measures
  // it again when the transition ends. Hold a scale, without transition, for
  // the resize, then let it go.
  await panel.evaluate(el => { el.style.transition = 'none'; el.style.transform = 'scale(0.9)'; });
  const before = await panel.evaluate(el => el.offsetHeight);
  await resize(electronApp, 600, 430);
  await expect.poll(() => panel.evaluate(el => el.offsetHeight)).toBeLessThan(before);
  await window.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await panel.evaluate(el => { el.style.transform = ''; });
  const gap = () => window.evaluate(() => {
    const panel = document.querySelector('#agent-sidebar .agent-sidebar-inner').getBoundingClientRect();
    return panel.top - document.getElementById('link-status').getBoundingClientRect().bottom;
  });
  await window.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(Math.abs(await gap() - 14)).toBeLessThan(1);
});

test('Agent-first compact overlays, address menus and fullscreen restore work in both themes', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  await resize(electronApp, 600);
  await window.locator('#agent-first-toggle').click();
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await expect.poll(() => hit(window, '#agent-session-sidebar-toggle')).toBe(true);
    await expect.poll(() => hit(window, '#agent-workspace-sidebar-toggle')).toBe(true);
    await window.locator('#agent-session-sidebar-toggle').click();
    await expect(window.locator('body')).not.toHaveClass(/agent-session-sidebar-closed/);
    // The title bar above an open overlay takes the overlay's colour across
    // its whole width, not just the toggle's slot, then the conversation's
    // past its edge (#879). Sample a row near the bar's top edge, above the
    // chat title: on macOS the traffic-light slot pushes the title right
    // across the overlay's edge, so mid-height would read glyphs, not paint.
    const bar = await window.locator('#agent-first-titlebar').evaluate(el => {
      const r = el.getBoundingClientRect();
      return { y: r.top + 3, right: r.right };
    });
    const sessions = window.locator('[data-test="agent-session-sidebar"]');
    await expect(sessions).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)');
    await expect(sessions).toHaveCSS('opacity', '1');
    const sessionsEdge = await sessions.evaluate(el => el.getBoundingClientRect().right);
    await expectOverlayPaint(electronApp, [
      { x: 4, y: bar.y }, { x: sessionsEdge - 20, y: bar.y }, { x: sessionsEdge + 20, y: bar.y },
    ], true);
    await window.locator('#agent-workspace-sidebar-toggle').click();
    await expect(window.locator('body')).toHaveClass(/agent-session-sidebar-closed/);
    await expect(window.locator('body')).not.toHaveClass(/agent-workspace-sidebar-closed/);
    // The overlay opens with margin/opacity, not a transform. Measure its
    // edge only after that actual transition has finished.
    await waitForPaintAnimations(window, ['#agent-page-surface', '#agent-first-titlebar',
      '.agent-first-titlebar-left']);
    const workspaceEdge = await window.locator('#agent-page-surface').evaluate(el => el.getBoundingClientRect().left);
    // Dark paints the conversation and the Workspace with the same --bg.
    await expectOverlayPaint(electronApp, [
      { x: bar.right - 2, y: bar.y }, { x: workspaceEdge + 20, y: bar.y }, { x: workspaceEdge - 20, y: bar.y },
    ], theme === 'light');
    await expect(window.locator('#agent-task-pages')).toBeVisible();
    await expect.poll(() => hit(window, '#address-input')).toBe(true);
    await expect.poll(() => window.evaluate(() => {
      const r = document.querySelector('#agent-page-surface').getBoundingClientRect();
      return !!document.elementFromPoint(r.right - 30, r.bottom - 30)?.closest('#agent-page-surface');
    })).toBe(true);
    await window.locator('#address-input').fill('swarm');
    // Autocomplete suggestions live above their own menu backdrop.
    await expect(window.locator('#autocomplete-dropdown')).toBeVisible();
    await expect.poll(() => hit(window, '#autocomplete-dropdown')).toBe(true);
    await window.keyboard.press('Escape');
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`agent-first-${theme}.png`) });
    await window.evaluate(() => document.body.classList.add('browser-fullscreen'));
    await expect(window.locator('#agent-sidebar')).toBeHidden();
    const pageWidth = await window.locator('#agent-page-surface').evaluate(el => el.getBoundingClientRect().width);
    expect(pageWidth).toBe(await window.evaluate(() => innerWidth));
    await window.evaluate(() => document.body.classList.remove('browser-fullscreen'));
    await expect(window.locator('#agent-sidebar')).toBeVisible();
    await window.locator('#agent-workspace-sidebar-toggle').click();
  }
  await window.locator('#agent-session-sidebar-toggle').click();
  await window.locator('#agent-mode-toggle').click();
  await window.locator('#agent-mode-browser').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
});

test('Agent-first columns paint like Settings: page background, sidebar tint, accent selection (#879)', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  await resize(electronApp, 1280);
  await window.locator('#agent-first-toggle').click();
  await expect(window.locator('[data-test="agent-session-sidebar"]')).toBeVisible();
  // The fixture run is never saved, so give the list a selected row and a
  // neighbour the way renderSessionSidebar() builds them.
  await window.evaluate(() => {
    const list = document.querySelector('.agent-session-list');
    for (const active of [true, false]) {
      const row = document.createElement('div');
      row.className = active ? 'agent-session-row active' : 'agent-session-row';
      row.dataset.test = active ? 'fixture-active-session' : 'fixture-session';
      const select = document.createElement('button');
      select.className = 'agent-session-select';
      select.append(Object.assign(document.createElement('span'), { textContent: 'Fixture session' }));
      row.append(select);
      list.append(row);
    }
  });
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    // First-send materialisation can still be fading the composer when the
    // user switches to Agent-first. Assert settled paint, not that transient alpha.
    await waitForPaintAnimations(window, ['#agent-sidebar', '.agent-workspace-scroll',
      '.agent-composer-wrap', '.agent-first-titlebar-center',
      '[data-test="agent-session-sidebar"]', '.agent-first-titlebar-left']);
    const paint = await window.evaluate(() => {
      const bg = selector => getComputedStyle(document.querySelector(selector)).backgroundColor;
      const probe = document.createElement('div');
      document.body.append(probe);
      const resolve = value => { probe.style.color = value; return getComputedStyle(probe).color; };
      const tokens = {
        bg: resolve('var(--bg)'),
        toolbar: resolve('var(--toolbar)'),
        accent: resolve('var(--accent)'),
      };
      probe.remove();
      return {
        ...tokens,
        conversation: bg('#agent-sidebar'),
        scroll: bg('.agent-workspace-scroll'),
        composer: bg('.agent-composer-wrap'),
        title: bg('.agent-first-titlebar-center'),
        sessions: bg('[data-test="agent-session-sidebar"]'),
        sessionsTitle: getComputedStyle(document.querySelector('.agent-first-titlebar-left'), '::before').backgroundColor,
        active: bg('[data-test="fixture-active-session"]'),
        idle: bg('[data-test="fixture-session"]'),
        activeText: getComputedStyle(document.querySelector('[data-test="fixture-active-session"] .agent-session-select')).color,
        idleText: getComputedStyle(document.querySelector('[data-test="fixture-session"] .agent-session-select')).color,
      };
    });
    // Light: the conversation is the page's white, not the chrome's grey.
    expect(paint.conversation).toBe(theme === 'light' ? paint.toolbar : paint.bg);
    if (theme === 'light') expect(paint.conversation).toBe('rgb(255, 255, 255)');
    for (const part of [paint.scroll, paint.composer, paint.title]) expect(part).toBe(paint.conversation);
    // The sessions column is its own tint, and runs up into the title bar.
    expect(paint.sessions).not.toBe(paint.conversation);
    expect(paint.sessionsTitle).toBe(paint.sessions);
    // The selected session carries an accent tint and accent-coloured title.
    expect(paint.idle).toBe('rgba(0, 0, 0, 0)');
    expect(paint.active).toMatch(/^color\(srgb|^rgba\(/);
    expect(paint.active).not.toBe(paint.idle);
    expect(paint.activeText).not.toBe(paint.idleText);
    if (theme === 'dark') expect(paint.activeText).toBe(paint.accent);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`agent-first-columns-${theme}.png`) });
  }
});

test('narrow chrome keeps the address field and native controls within the window', async ({ electronApp, window }) => {
  for (const width of [380, 500]) {
    await resize(electronApp, width);
    const bounds = await window.evaluate(() => {
      const r = id => document.getElementById(id).getBoundingClientRect().toJSON();
      return { input: r('address-input'), nodes: r('bee-menu-button'), star: r('add-bookmark-btn') };
    });
    expect(bounds.input.width).toBeGreaterThanOrEqual(90);
    expect(bounds.star.right).toBeLessThanOrEqual(bounds.nodes.left);
  }
});

test('re-hosted page permission controls remain reachable at narrow widths', async ({ electronApp, window, harness }, testInfo) => {
  const page = 'bzz://' + 'd'.repeat(64) + '/';
  await harness.setContentFixture(page, { body: '<!doctype html><title>Permission fixture</title><button id="ask" onclick="Notification.requestPermission()">Ask</button>' });
  await openConversation(electronApp, window);
  await window.locator('#agent-first-toggle').click();
  const workspaceToggle = window.locator('#agent-workspace-sidebar-toggle');
  if (await workspaceToggle.getAttribute('aria-expanded') === 'false') await workspaceToggle.click();
  const input = window.locator('#address-input');
  await input.fill(page);
  await input.press('Enter');
  await expect.poll(() => window.evaluate(async () => {
    try { return await document.querySelector('webview:not(.hidden)').executeJavaScript('document.title'); }
    catch { return ''; }
  })).toBe('Permission fixture');
  await expect.poll(() => window.evaluate(() => document.querySelector('webview:not(.hidden)').isLoading())).toBe(false);
  await resize(electronApp, 600, 600);
  if (await workspaceToggle.getAttribute('aria-expanded') === 'false') await workspaceToggle.click();
  await window.evaluate(async () => {
    await document.querySelector('webview:not(.hidden)').executeJavaScript('document.getElementById("ask").click(); true');
  });
  await expect(window.locator('#permission-prompt')).toBeVisible();
  for (const width of [600, 380]) {
    await resize(electronApp, width, 600);
    await expect.poll(() => hit(window, '#permission-prompt-allow')).toBe(true);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`permission-${width}.png`) });
  }
  await window.locator('#permission-prompt-block').click();
  await expect(window.locator('#permission-prompt')).toBeHidden();
});

test('downloads remain usable with the wallet open and an empty Agent-first page pane', async ({ electronApp, window }) => {
  await resize(electronApp, 500);
  await window.locator('#wallet-toggle-btn').click();
  await window.evaluate(async () => {
    const { handleDownloadUpdate } = await import('./lib/downloads-ui.js');
    handleDownloadUpdate({ id: 9001, state: 'progressing', filename: 'Download.txt', received_bytes: 50, total_bytes: 100 });
  });
  await expect.poll(() => hit(window, '[data-test="download-cancel"]')).toBe(true);
  await expect(window.locator('.download-card')).toHaveCSS('width', '320px');
  await openConversation(electronApp, window);
  await window.locator('#agent-first-toggle').click();
  await window.evaluate(async () => {
    const { handleDownloadUpdate } = await import('./lib/downloads-ui.js');
    handleDownloadUpdate({ id: 9002, state: 'progressing', filename: 'Download.txt', received_bytes: 50, total_bytes: 100 });
    document.body.classList.add('agent-workspace-page-empty');
  });
  await expect.poll(() => hit(window, '[data-test="download-cancel"]')).toBe(true);
  await window.locator('[data-test="download-close"]').click();
});

test('fullscreen conceals and restores Agent without stopping its run', async ({ electronApp, window }) => {
  await openConversation(electronApp, window);
  const fullscreen = enabled => electronApp.evaluate(({ Menu, BrowserWindow }, enabled) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    if (win.isFullScreen() !== enabled) Menu.getApplicationMenu().getMenuItemById('fullscreen').click();
  }, enabled);
  for (const agentFirst of [false, true]) {
    if (agentFirst) {
      await resize(electronApp, 600);
      await window.locator('#agent-first-toggle').click();
      await window.locator('#agent-workspace-sidebar-toggle').click();
    }
    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(win => !win.isDestroyed()).webContents.send('agent:event', {
        runId: 'active-layout-fixture', type: 'run_started', userText: 'Keep working',
      });
    });
    await expect(window.locator('#agent-run-status')).toContainText('Running');
    await fullscreen(true);
    await expect(window.locator('body')).toHaveClass(/browser-fullscreen/);
    await expect(window.locator('#agent-sidebar')).toBeHidden();
    await expect.poll(() => window.locator('#agent-page-surface').evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.width === innerWidth && r.height === innerHeight;
    })).toBe(true);
    await fullscreen(false);
    await expect(window.locator('body')).not.toHaveClass(/browser-fullscreen/);
    await expect(window.locator('#agent-run-status')).toContainText('Running');
    if (agentFirst) await expect(window.locator('body')).not.toHaveClass(/agent-workspace-sidebar-closed/);
  }
});

test('ordinary tab menus exclude Claim and long Agent-first content scrolls within its column', async ({ electronApp, window }, testInfo) => {
  await window.locator('.tab').first().click({ button: 'right' });
  await expect(window.locator('#tab-context-menu')).toBeVisible();
  await expect(window.locator('#tab-context-menu [data-action="claim-agent-tab"]')).toBeHidden();
  await expect(window.locator('#tab-context-menu [data-action="mute"]')).toBeVisible();
  await window.keyboard.press('Escape');
  await openConversation(electronApp, window);
  await window.locator('#agent-first-toggle').click();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const emit = event => win.webContents.send('agent:event', { runId: 'long-layout-fixture', ...event });
    emit({ type: 'run_started', userText: 'Explain this long table' });
    emit({ type: 'assistant_text_delta', text: Array(70).fill('A readable paragraph that grows with the conversation.').join('\n\n') + '\n\n| Unbroken header | Another header |\n| --- | --- |\n| Example | More text |\n\n```js\n' + 'x'.repeat(1000) + '\n```' });
    emit({ type: 'run_finished', status: 'completed', durationMs: 1000, actionCount: 0 });
  });
  await expect(window.locator('.agent-output th').first()).toHaveCSS('white-space', 'nowrap');
  const geometry = await window.evaluate(() => {
    const scroller = document.querySelector('.agent-workspace-scroll');
    const bubble = document.querySelector('.agent-output:last-child');
    const code = document.querySelector('.agent-output pre');
    return { viewport: scroller.clientWidth, content: scroller.scrollWidth,
      bubbleHeight: bubble.clientHeight, bubbleContent: bubble.scrollHeight,
      codeWidth: code.clientWidth, codeContent: code.scrollWidth };
  });
  expect(geometry.content).toBe(geometry.viewport);
  expect(geometry.bubbleContent).toBe(geometry.bubbleHeight);
  expect(geometry.codeContent).toBeGreaterThan(geometry.codeWidth);
  await window.locator('.agent-workspace-scroll').hover();
  await window.mouse.wheel(0, -20000);
  await expect.poll(() => window.locator('.agent-workspace-scroll').evaluate(el => el.scrollTop)).toBe(0);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`long-content-${theme}.png`) });
  }
});

test('the full view title bar has a reduce button back to the panel on the same chat (#921)', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  const reduce = window.locator('#agent-first-reduce');
  const workspaceToggle = window.locator('#agent-workspace-sidebar-toggle');
  await expect(reduce).toHaveAttribute('aria-label', 'Return to browser view');
  await expect(reduce).toHaveAttribute('title', 'Return to browser view');
  // Wide and compact layouts, with the Workspace open and closed: the button
  // sits right of the workspace toggle, both reachable, in both themes.
  for (const width of [1440, 900]) {
    await resize(electronApp, width);
    for (const theme of ['dark', 'light']) {
      await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      await window.locator('#agent-first-toggle').click();
      await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
      await expect(window.locator('.agent-sidebar-header')).toBeHidden();
      for (const closed of [false, true]) {
        if (closed !== await window.locator('body').evaluate(b => b.classList.contains('agent-workspace-sidebar-closed'))) {
          await workspaceToggle.click();
        }
        await expect.poll(() => hit(window, '#agent-first-reduce')).toBe(true);
        await expect.poll(() => hit(window, '#agent-workspace-sidebar-toggle')).toBe(true);
        const layout = await window.evaluate(() => {
          const rect = selector => document.querySelector(selector).getBoundingClientRect();
          const reduce = rect('#agent-first-reduce');
          const toggle = rect('#agent-workspace-sidebar-toggle');
          const slot = rect('.agent-first-titlebar-right');
          return { reduceLeft: reduce.left, reduceRight: reduce.right, toggleRight: toggle.right, slotRight: slot.right, reduceTop: reduce.top, toggleTop: toggle.top };
        });
        expect(layout.reduceLeft).toBeGreaterThanOrEqual(layout.toggleRight - 0.5);
        expect(layout.reduceRight).toBeLessThanOrEqual(layout.slotRight + 0.5);
        expect(Math.abs(layout.reduceTop - layout.toggleTop)).toBeLessThan(1);
        await reduce.hover();
        await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`reduce-${width}-${theme}-${closed ? 'workspace-closed' : 'workspace-open'}.png`) });
      }
      await reduce.click();
      await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
      await expect(window.locator('#agent-first-titlebar')).toBeHidden();
      // Back in the panel it came from, on the same chat, with the expand
      // button (the way back into full view) focused.
      await expect(window.locator('#agent-sidebar')).toBeVisible();
      await expect(window.locator('#agent-sidebar')).not.toHaveClass(/collapsed/);
      await expect(window.locator('#agent-transcript')).toContainText('A short answer.');
      await expect(window.locator('#agent-first-toggle')).toBeFocused();
      await expect(window.locator('#agent-first-toggle')).toHaveAttribute('aria-pressed', 'false');
    }
  }
});

test('before-paint platform styling leaves Linux window controls and Agent pane toggles reachable', async ({ electronApp, window }) => {
  await openConversation(electronApp, window);
  await window.locator('#agent-first-toggle').click();
  await window.evaluate(() => {
    document.documentElement.dataset.platform = 'linux';
    document.getElementById('window-controls').classList.add('visible');
  });
  for (const width of [600, 1100, 1440]) {
    await resize(electronApp, width);
    await expect.poll(() => hit(window, '#close-btn')).toBe(true);
    await expect.poll(() => hit(window, '#agent-session-sidebar-toggle')).toBe(true);
    await expect.poll(() => hit(window, '#agent-workspace-sidebar-toggle')).toBe(true);
    await expect.poll(() => hit(window, '#agent-first-reduce')).toBe(true);
    await expect(window.locator('.agent-first-titlebar-left')).toHaveCSS('padding-left', '12px');
  }
  await window.locator('#agent-workspace-sidebar-toggle').click();
  await expect(window.locator('#agent-task-pages')).toBeHidden();
});


test('software rendering profiles long-chat scrolling over a playing video', async ({ userDataDir }, testInfo) => {
  test.setTimeout(45000);
  const app = await electron.launch({ args: ['.', '--disable-gpu'], cwd: root,
    env: { ...process.env, FREEDOM_TEST_MODE: '1', FREEDOM_TEST_USER_DATA: userDataDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true', LANG: 'en_US.UTF-8' } });
  try {
    const win = await chromeWindow(app);
    await win.waitForSelector('#agent-toggle-btn');
    await openConversation(app, win);
    await app.evaluate(() => globalThis.__FREEDOM_TEST_HARNESS__.setContentFixture('https://motion.test/', {
      body: `<!doctype html><title>Moving video</title><canvas hidden width="640" height="480"></canvas>
        <video autoplay muted playsinline style="width:100vw;height:100vh;object-fit:cover"></video>
        <script>
          const canvas = document.querySelector('canvas'), context = canvas.getContext('2d');
          const video = document.querySelector('video');
          video.srcObject = canvas.captureStream(30); video.play();
          let frame = 0;
          function draw() {
            context.fillStyle = frame++ % 2 ? '#164e63' : '#9a3412'; context.fillRect(0,0,640,480);
            context.fillStyle = '#fef3c7'; context.fillRect((frame * 5) % 640,0,160,480);
            requestAnimationFrame(draw);
          }
          draw();
        </script>`,
    }));
    await win.locator('#address-input').fill('https://motion.test/');
    await win.locator('#address-input').press('Enter');
    await expect.poll(() => win.evaluate(async () => {
      try { return await document.querySelector('webview:not(.hidden)').executeJavaScript('document.querySelector("video")?.readyState'); }
      catch { return null; }
    })).toBeGreaterThanOrEqual(2);
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
      const emit = event => win.webContents.send('agent:event', { runId: 'software-scroll', ...event });
      emit({ type: 'run_started', userText: 'Explain the video' });
      emit({ type: 'assistant_text_delta', text: Array(320).fill('Readable conversation content above a continuously playing video.').join('\n\n') });
      emit({ type: 'run_finished', status: 'completed', durationMs: 1000, actionCount: 0 });
    });
    await expect.poll(() => win.locator('.agent-workspace-scroll').evaluate(el => el.scrollHeight)).toBeGreaterThan(10000);
    const features = await app.evaluate(({ app }) => ({ platform: process.platform,
      electron: process.versions.electron, gpu: app.getGPUFeatureStatus() }));
    const collect = win.evaluate(async () => {
      const gaps = [], longTasks = [];
      let previous = performance.now(), running = true;
      const observe = new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration)));
      observe.observe({ type: 'longtask' });
      const frame = time => { gaps.push(time - previous); previous = time; if (running) requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
      await new Promise(resolve => setTimeout(resolve, 2000));
      running = false; observe.disconnect(); gaps.sort((a,b) => a-b);
      return { frames: gaps.length, p95Ms: gaps[Math.floor(gaps.length * 0.95)], maxMs: gaps.at(-1), longTasksMs: longTasks,
        scrollTop: document.querySelector('.agent-workspace-scroll').scrollTop,
        movingBubbleBlur: getComputedStyle(document.querySelector('.agent-output')).backdropFilter,
        composerBlur: getComputedStyle(document.querySelector('.agent-composer-wrap')).backdropFilter };
    });
    await win.locator('.agent-workspace-scroll').hover();
    await win.mouse.wheel(0, -100000);
    const metrics = await collect;
    const profile = testInfo.outputPath('software-video-scroll-profile.json');
    fs.writeFileSync(profile, JSON.stringify({ ...features, ...metrics }, null, 2));
    await testInfo.attach('software-video-scroll-profile', { path: profile, contentType: 'application/json' });
    // Timing is evidence, not a hardware-independent pass threshold.
    expect(metrics.frames).toBeGreaterThan(0);
    expect(metrics.movingBubbleBlur).toBe('none');
    // The floating cards are opaque, with no backdrop blur (#865).
    expect(metrics.composerBlur).toBe('none');
    expect(metrics.scrollTop).toBe(0);
  } finally { await closeApp(app); }
});

test('the model thinking is a closed disclosure above its answer and opens on click', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  await resize(electronApp, 1000);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const emit = event => win.webContents.send('agent:event', { runId: 'thinking-fixture', ...event });
    emit({ type: 'run_started', userText: 'Explain Swarm postage stamps' });
    emit({ type: 'assistant_thinking_start' });
    emit({ type: 'assistant_thinking_delta', text: '**Recalling how batches work**\n\nA batch is bought with BZZ; ' });
    emit({ type: 'assistant_thinking_delta', text: 'each upload is stamped against it, and it expires when its balance runs out.' });
    emit({ type: 'assistant_thinking_end', durationMs: 2_000 });
    emit({ type: 'assistant_text_delta', text: 'Here is a summary of **Swarm postage stamps**.\n\n' + Array(6).fill('You buy a batch with BZZ, and every upload is stamped against it.').join('\n\n') });
    emit({ type: 'run_finished', status: 'completed', durationMs: 3_000, actionCount: 0 });
  });
  const turn = window.locator('.agent-turn[data-run-id="thinking-fixture"]');
  const thinking = turn.locator('.agent-thinking');
  await expect(thinking).toHaveCount(1);
  await expect(thinking).not.toHaveAttribute('open', '');
  await expect(thinking.locator('summary')).toHaveText('Thinking · 2s');
  await expect(thinking.locator('.agent-thinking-text')).toBeHidden();
  // Above the answer, below the question.
  expect(await turn.evaluate(section => {
    const order = [...section.children];
    return order.indexOf(section.querySelector('.agent-thinking')) < order.indexOf(section.querySelector('.agent-message-row.assistant')) &&
      order.indexOf(section.querySelector('.agent-message-row.user')) < order.indexOf(section.querySelector('.agent-thinking'));
  })).toBe(true);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await thinking.evaluate(el => { el.open = false; el.scrollIntoView({ block: 'start' }); });
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`thinking-closed-${theme}.png`) });
    await thinking.locator('summary').click();
    await expect(thinking).toHaveAttribute('open', '');
    await expect(thinking.locator('.agent-thinking-text')).toBeVisible();
    await expect(thinking.locator('.agent-thinking-text strong')).toHaveText('Recalling how batches work');
    await expect(thinking.locator('.agent-thinking-text')).toContainText('expires when its balance runs out.');
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`thinking-open-${theme}.png`) });
  }
  // Agent-first mode shows the same disclosure in its full-width transcript.
  await window.locator('#agent-first-toggle').click();
  await expect(thinking.locator('summary')).toBeVisible();
  await expect(thinking.locator('.agent-thinking-text')).toBeVisible();
  await thinking.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('thinking-agent-first-light.png') });
});

test('the docked transcript scrolls below the header, never beneath it (#866)', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  await resize(electronApp, 1000);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    const emit = event => win.webContents.send('agent:event', { runId: 'header-fixture', ...event });
    emit({ type: 'run_started', userText: 'Explain Swarm postage stamps' });
    emit({ type: 'assistant_text_delta', text: Array(30).fill('You buy a batch with BZZ, and every upload is stamped against it.').join('\n\n') });
    emit({ type: 'run_finished', status: 'completed', durationMs: 1000, actionCount: 0 });
  });
  const scroller = window.locator('.agent-workspace-scroll');
  await expect.poll(() => scroller.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await scroller.evaluate(el => { el.scrollTop = 300; });
    // The scroll viewport, and so every bubble and its scrollbar, starts
    // exactly at the header's lower edge: not running up beneath its glass
    // (negative) and not leaving a gap the page shows through (positive).
    await expect.poll(() => window.evaluate(() => {
      const header = document.querySelector('#agent-sidebar .agent-sidebar-header').getBoundingClientRect();
      const viewport = document.querySelector('.agent-workspace-scroll').getBoundingClientRect();
      return Math.round(viewport.top - header.bottom);
    })).toBe(0);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`docked-header-${theme}.png`) });
  }
});

test('Workspace stays attached above the composer in short and scrolling conversations', async ({ electronApp, window }, testInfo) => {
  await openConversation(electronApp, window);
  await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
    // Project projection through the real renderer refresh path, without an
    // inference request, project grant or writing to the user's filesystem.
    ipcMain.removeHandler('agent:get-state');
    ipcMain.handle('agent:get-state', () => ({ ok: true, state: {
      status: 'idle', conversationId: 'workspace-layout',
      workspace: { enabled: true, processes: [], servers: [] },
    } }));
    const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed());
    win.webContents.send('agent:event', { type: 'run_started', runId: 'workspace-layout', conversationId: 'workspace-layout', userText: 'Build a small page' });
    win.webContents.send('agent:event', { type: 'run_finished', runId: 'workspace-layout', status: 'completed', durationMs: 1000, actionCount: 0 });
  });
  const strip = window.locator('#agent-process-compact');
  const scroller = window.locator('.agent-workspace-scroll');
  await expect(strip).toBeVisible();
  const gap = () => window.evaluate(() => {
    const strip = document.getElementById('agent-process-compact').getBoundingClientRect();
    const composer = document.getElementById('agent-composer-wrap').getBoundingClientRect();
    return composer.top - strip.bottom;
  });
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    for (const width of [1000, 760, 600]) {
      await resize(electronApp, width);
      await expect(scroller).toBeVisible();
      if (width >= 720) expect(await scroller.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`workspace-short-${theme}-${width}.png`) });
      // The wide glass slip overlaps the composer by 16px; the narrow sheet
      // joins them edge-to-edge. Neither layout may leave a blank gap.
      expect.soft(await gap()).toBeLessThanOrEqual(1);
      expect.soft(await gap()).toBeGreaterThanOrEqual(-17);
      if (width >= 720) {
        expect(await window.evaluate(() => {
          const body = document.querySelector('.agent-workspace-body').getBoundingClientRect();
          const strip = document.getElementById('agent-process-compact').getBoundingClientRect();
          const target = document.elementFromPoint(strip.left + 30, (body.bottom + strip.top) / 2);
          return strip.top > body.bottom + 20 && !target?.closest('#agent-sidebar');
        })).toBe(true);
      }
      await strip.locator('#agent-process-compact-toggle').click();
      await expect(window.locator('#agent-process-compact-popover')).toBeVisible();
      expect.soft(await gap()).toBeLessThanOrEqual(1);
      if (width === 600) {
        await resize(electronApp, 600, 400);
        const sizes = await window.evaluate(() => {
          const header = document.querySelector('#agent-sidebar .agent-sidebar-header');
          const composer = document.getElementById('agent-composer-wrap');
          const strip = document.getElementById('agent-process-compact');
          const panel = document.querySelector('#agent-sidebar .agent-sidebar-inner');
          return { withoutStrip: header.offsetHeight + composer.scrollHeight,
            withStrip: header.offsetHeight + composer.scrollHeight + strip.scrollHeight + strip.offsetHeight - strip.clientHeight,
            room: panel.clientHeight };
        });
        expect(sizes.withoutStrip).toBeLessThanOrEqual(sizes.room);
        expect(sizes.withStrip).toBeGreaterThan(sizes.room + 1);
        await expect(window.locator('body')).toHaveClass(/agent-floating-sheet-cramped/);
        const states = await window.evaluate(() => new Promise(resolve => {
          const states = [];
          const sample = () => {
            states.push(document.body.classList.contains('agent-floating-sheet-cramped'));
            if (states.length === 10) resolve(states); else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        }));
        expect([...new Set(states)]).toEqual([true]);
        await window.locator('#agent-run').scrollIntoViewIfNeeded();
        await expect.poll(() => hit(window, '#agent-run')).toBe(true);
        await strip.locator('#agent-process-compact-toggle').focus();
        await window.keyboard.press('Tab');
        await window.keyboard.press('Shift+Tab');
        await expect(strip.locator('#agent-process-compact-toggle')).toBeFocused();
        await expect(strip.locator('#agent-process-compact-toggle')).toHaveCSS('outline-offset', '-3px');
        await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`workspace-cramped-focus-${theme}.png`) });
        await resize(electronApp, 600);
      }
      await strip.locator('#agent-process-compact-toggle').click();
    }
  }
  await window.evaluate(() => {
    const transcript = document.getElementById('agent-transcript');
    for (let i = 0; i < 100; i += 1) {
      const paragraph = document.createElement('p');
      paragraph.textContent = `Project detail ${i}: a longer conversation still leaves Workspace attached to the composer.`;
      transcript.appendChild(paragraph);
    }
  });
  for (const width of [1000, 600]) {
    await resize(electronApp, width);
    expect(await scroller.evaluate(el => el.scrollHeight > el.clientHeight + 100)).toBe(true);
    expect.soft(await gap()).toBeLessThanOrEqual(1);
    expect.soft(await gap()).toBeGreaterThanOrEqual(-17);
  }
  await window.locator('#agent-first-toggle').click();
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
  expect(await strip.evaluate(el => el.parentElement.id)).toBe('agent-composer-wrap');
  await window.locator('#agent-first-reduce').click();
  await expect(strip).toBeVisible();
  expect(await strip.evaluate(el => el.parentElement.id)).toBe('agent-workspace-view');
  expect.soft(await gap()).toBeLessThanOrEqual(1);
});

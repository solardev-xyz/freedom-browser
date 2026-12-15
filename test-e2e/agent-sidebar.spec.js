const { configureOllamaAgent, openProviderSettings, closeProviderSettings } = require('./agent-provider-fixture');
const { test: baseTest, expect } = require('./fixtures');
const { chromeWindow } = require('./chrome-window');
const { useWideAgentViewport, useAgentViewportOfAtLeast } = require('./agent-viewport');
const { _electron: electron } = require('@playwright/test');
const path = require('path');
const http = require('http');
const fs = require('fs');
const os = require('os');

// Chat requests the discovery-only Ollama fixture refused, per test.
const ollamaChatRequests = { count: 0 };

const test = baseTest.extend({
  ollamaServer: async ({ electronApp: _electronApp }, use) => {
    ollamaChatRequests.count = 0;
    const server = http.createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'GET' && request.url === '/api/tags') {
        response.end(JSON.stringify({ models: [{ name: 'freedom-e2e-no-server' }] }));
      } else if (request.method === 'POST' && request.url === '/api/show') {
        response.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
      } else if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        // Ollama answers a chat request for a model it does not have with
        // HTTP 500 (#849), which generic retry policies treat as transient.
        ollamaChatRequests.count += 1;
        response.writeHead(500);
        response.end(JSON.stringify({
          error: { message: 'model "freedom-e2e-no-server" not found, try pulling it first' },
        }));
      } else {
        response.writeHead(404);
        response.end('{}');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await use(`http://127.0.0.1:${server.address().port}/v1`);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
});

const repositoryRoot = path.resolve(__dirname, '..');

// The run-lifecycle test below covers the wide, three-column Agent-first
// layout; see agent-viewport.js for why it zooms out on narrow hosts.

test('Agent stays hidden throughout startup and opens only on request', async ({ window }) => {
  await window.addInitScript(() => {
    window.agentStartupFrames = [];
    const sample = () => {
      const panel = document.getElementById('agent-sidebar');
      if (panel) {
        const bounds = panel.getBoundingClientRect();
        const style = getComputedStyle(panel);
        window.agentStartupFrames.push({
          visible: bounds.width > 0 && bounds.height > 0 &&
            style.visibility === 'visible' && style.display !== 'none',
          floating: panel.classList.contains('agent-floating'),
        });
      }
      window.agentStartupFrame = requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await window.reload();
  await expect(window.locator('#agent-sidebar')).toHaveClass(/agent-floating/);
  // Include the closing transition interval, not just the settled state.
  await window.waitForTimeout(500);
  const frames = await window.evaluate(() => {
    cancelAnimationFrame(window.agentStartupFrame);
    return window.agentStartupFrames;
  });
  expect(frames.some(frame => frame.floating)).toBe(true);
  expect(frames.filter(frame => frame.visible)).toEqual([]);

  await window.locator('[data-test="agent-toggle-btn"]').click();
  await expect(window.locator('#agent-sidebar')).toBeVisible();
  await window.locator('#agent-sidebar-close').click();
  await expect(window.locator('#agent-sidebar')).toBeHidden();
});

test('ChatGPT callback uses Freedom branding and a declined login can be retried', async ({ electronApp, window }, testInfo) => {
  await electronApp.evaluate(({ shell }) => {
    shell.openExternal = async url => { globalThis.chatGPTAuthorization = url; };
  });

  let providerPage = await openProviderSettings(window);
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'OpenAI', exact: true }).click();
  await providerPage.locator('#agent-provider-chatgpt').click();
  await providerPage.locator('#agent-provider-login').click();
  await expect.poll(() => electronApp.evaluate(() => globalThis.chatGPTAuthorization)).toBeTruthy();
  const authorization = new URL(await electronApp.evaluate(() => globalThis.chatGPTAuthorization));
  expect(authorization.searchParams.get('agent_name_hint')).toBe('Freedom Browser');
  const callback = new URL(authorization.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({ state: authorization.searchParams.get('state'), error: 'access_denied' }).toString();
  const callbackWindow = electronApp.waitForEvent('window');
  await electronApp.evaluate(({ BrowserWindow, session }, url) => {
    // This test visits only the local callback, which the harness normally blocks.
    session.defaultSession.protocol.unhandle('http');
    const callback = new BrowserWindow({ width: 720, height: 560, show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    void callback.loadURL(url);
  }, callback.toString());
  const page = await callbackWindow;
  await expect(page.getByRole('heading', { name: 'Connection cancelled' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Freedom Browser' })).toBeVisible();
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: testInfo.outputPath(`chatgpt-cancelled-${colorScheme}.png`) });
  }
  await expect(providerPage.locator('#agent-provider-login')).toBeVisible();
  await providerPage.locator('#agent-provider-login').click();
  await expect.poll(() => electronApp.evaluate(() => globalThis.chatGPTAuthorization)).not.toBe(authorization.toString());
  await providerPage.locator('#agent-provider-cancel-login').click();
  await expect(providerPage.locator('#agent-provider-login')).toBeVisible();
  await page.close();
});

test('model picker collapses providers while keeping favorites and searchable models in both themes', async ({ electronApp, window }, testInfo) => {
  await electronApp.evaluate((_electron, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    AgentProviderResolver.prototype.getStatus = () => ({
      configured: true, providerId: 'openai', modelId: 'favorite',
      connections: [
        { kind: 'hosted', providerId: 'openai', modelId: 'favorite', favoriteModelIds: ['favorite'] },
        { kind: 'ollama', providerId: 'ollama', modelId: 'qwen3:8b', modelIds: ['qwen3:8b'], favoriteModelIds: [] },
      ],
    });
    AgentProviderResolver.prototype.getCatalog = async () => [{
      providerId: 'openai', name: 'OpenAI', models: [
        { id: 'favorite', name: 'Favorite model' }, { id: 'another', name: 'Another model' },
      ],
    }];
  }, repositoryRoot);
  await window.reload();
  await window.locator('[data-test="agent-toggle-btn"]').click();
  await window.locator('#agent-model-menu-button').click();
  const menu = window.locator('#agent-model-menu');
  const openai = menu.getByRole('button', { name: 'OpenAI · API', exact: true });
  const ollama = menu.getByRole('button', { name: /Ollama/ });
  const search = window.locator('#agent-model-menu-search');
  // #869: legible type, a single leading check, no hint line, and the menu
  // anchored above its button without reaching the panel header, unless that
  // room can't hold it: then it opens below, inside the window (#1495). How
  // much room the launcher leaves above depends on the window's size, so
  // either side may be right here; each is checked for its reason.
  const layout = await window.evaluate(() => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
    const menu = rect('#agent-model-menu');
    const button = rect('#agent-model-menu-button');
    const header = rect('.agent-sidebar-header');
    const option = document.querySelector('#agent-model-menu .agent-model-option.active');
    const group = getComputedStyle(document.querySelector('#agent-model-menu .agent-model-group-label'));
    return {
      menuRight: menu.right, buttonRight: button.right,
      menuBottom: menu.bottom, buttonTop: button.top, buttonBottom: button.bottom,
      menuTop: menu.top, headerBottom: header.bottom, windowHeight: window.innerHeight,
      optionFontSize: getComputedStyle(option).fontSize,
      firstCellText: option.children[0].textContent,
      groupFontSize: group.fontSize, groupTransform: group.textTransform,
      menuText: document.querySelector('#agent-model-menu').textContent,
    };
  });
  expect(Math.abs(layout.menuRight - layout.buttonRight)).toBeLessThan(1);
  if (layout.menuBottom <= layout.buttonTop) {
    expect(layout.menuTop).toBeGreaterThanOrEqual(layout.headerBottom);
  } else {
    expect(layout.menuTop).toBeGreaterThanOrEqual(layout.buttonBottom);
    expect(layout.menuBottom).toBeLessThanOrEqual(layout.windowHeight);
    // Below only because the whole menu would not have fit above, keeping its
    // 6px from the button and 4px from the header (positionModelMenu).
    expect(layout.menuBottom - layout.menuTop).toBeGreaterThan(layout.buttonTop - layout.headerBottom - 10);
  }
  expect(layout.optionFontSize).toBe('13px');
  expect(layout.firstCellText).toBe('✓');
  expect(layout.groupFontSize).toBe('12px');
  expect(layout.groupTransform).toBe('none');
  expect(layout.menuText).not.toContain('Hover over privacy symbols');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.dataset.theme = value, theme);
    await expect(openai).toHaveAttribute('aria-expanded', 'false');
    await expect(menu.getByRole('menuitemradio', { name: /Favorite model/ })).toBeVisible();
    await expect(menu.getByRole('menuitemradio', { name: 'Another model' })).toHaveCount(0);
    await expect(menu.getByRole('menuitemradio', { name: 'qwen3:8b' })).toHaveCount(0);
    await menu.screenshot({ path: testInfo.outputPath(`models-${theme}-collapsed.png`) });
    await openai.focus();
    await window.keyboard.press('Enter');
    await expect(openai).toBeFocused();
    await expect(menu.getByRole('menuitemradio', { name: 'Another model' })).toBeVisible();
    await expect(ollama).toHaveAttribute('aria-expanded', 'false');
    await menu.screenshot({ path: testInfo.outputPath(`models-${theme}-expanded.png`) });
    await window.keyboard.press('Space');
    await search.fill('Another');
    await expect(menu.getByRole('menuitemradio', { name: 'Another model' })).toBeVisible();
    await search.fill('');
    await expect(openai).toHaveAttribute('aria-expanded', 'false');
    await expect(menu.getByRole('menuitemradio', { name: 'Another model' })).toHaveCount(0);
  }
});

// #1495: the launcher's new chat puts the composer mid-panel, where the
// header leaves the menu room for about one row above the model button while
// most of the window lies below it. The menu opens below the button there,
// whole. Typing in its search never moves it across the button, whichever
// side it is on: the search field would jump under the user's typing.
// The test runs in the report's 1200×800 window (in CSS pixels, see
// agent-viewport.js): in a shorter one, such as CI's macOS runner's ~700px,
// even the collapsed menu no longer fits above and rightly opens below, which
// would leave the keep-side-while-searching steps nothing to check.
test("the launcher's model menu opens below its button when the room above is too small", async ({ electronApp, window }) => {
  await electronApp.evaluate((_electron, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    AgentProviderResolver.prototype.getStatus = () => ({
      configured: true, providerId: 'openai', modelId: 'favorite',
      connections: [{ kind: 'hosted', providerId: 'openai', modelId: 'favorite', favoriteModelIds: ['favorite'] }],
    });
    AgentProviderResolver.prototype.getCatalog = async () => [{
      providerId: 'openai', name: 'OpenAI',
      // Three, as in the report: more than fit above, not more than fit below.
      models: Array.from({ length: 3 }, (_, index) => ({ id: index ? `model-${index}` : 'favorite', name: `Model ${index}` })),
    }];
  }, repositoryRoot);
  await window.reload();
  await useAgentViewportOfAtLeast(electronApp, window, 1200, 800);
  await window.locator('[data-test="agent-toggle-btn"]').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-floating-column/);
  const menu = window.locator('#agent-model-menu');
  const button = window.locator('#agent-model-menu-button');
  const search = window.locator('#agent-model-menu-search');
  const group = menu.getByRole('button', { name: 'OpenAI · API', exact: true });
  const measure = () => window.evaluate(() => {
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
    const menu = rect('#agent-model-menu');
    const button = rect('#agent-model-menu-button');
    const header = rect('.agent-sidebar-header');
    const list = document.querySelector('#agent-model-menu-list');
    return {
      roomAbove: button.top - header.bottom, menuHeight: menu.height,
      menuTop: menu.top, menuBottom: menu.bottom, menuRight: menu.right,
      buttonTop: button.top, buttonBottom: button.bottom, buttonRight: button.right,
      headerBottom: header.bottom, searchTop: rect('#agent-model-menu-search').top,
      windowHeight: window.innerHeight, listScrolls: list.scrollHeight > list.clientHeight + 1,
    };
  });
  const expectBelow = (layout) => {
    expect(layout.menuTop).toBeGreaterThanOrEqual(layout.buttonBottom);
    expect(layout.menuBottom).toBeLessThanOrEqual(layout.windowHeight);
    expect(Math.abs(layout.menuRight - layout.buttonRight)).toBeLessThan(1);
  };

  // Collapsed, the group shows just its favorite: that fits above (#869).
  await button.click();
  await expect(menu).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  const collapsed = await measure();
  expect(collapsed.menuBottom).toBeLessThanOrEqual(collapsed.buttonTop);
  expect(collapsed.menuTop).toBeGreaterThanOrEqual(collapsed.headerBottom);
  // A search opens every group, so the list outgrows the room above; the menu
  // stays above anyway (its list scrolls) rather than carrying the field the
  // user is typing in to the far side of the button.
  await search.fill('M');
  await expect(menu.getByRole('menuitemradio', { name: 'Model 2' })).toBeAttached();
  const typed = await measure();
  expect(typed.listScrolls).toBe(true);
  expect(typed.menuBottom).toBeLessThanOrEqual(typed.buttonTop);
  expect(typed.menuTop).toBeGreaterThanOrEqual(typed.headerBottom);
  expect(typed.searchTop).toBeLessThan(typed.buttonTop);
  // A re-render the user didn't cause (a provider change reloads the catalog
  // and the model status) doesn't move it mid-search either.
  await window.evaluate(() => {
    for (const node of document.querySelector('#agent-model-menu-list').children) node.dataset.stale = '1';
  });
  await electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('agent:provider:changed');
  });
  await expect(menu.locator('[data-stale]')).toHaveCount(0);
  await window.waitForTimeout(300);
  const refreshed = await measure();
  expect(refreshed.menuBottom).toBeLessThanOrEqual(refreshed.buttonTop);
  expect(refreshed.menuTop).toBeGreaterThanOrEqual(refreshed.headerBottom);
  expect(refreshed.searchTop).toBeLessThan(refreshed.buttonTop);
  // Nor does a window resize, which re-measures the room for the menu.
  await window.evaluate(() => window.dispatchEvent(new Event('resize')));
  const resized = await measure();
  expect(resized.menuBottom).toBeLessThanOrEqual(resized.buttonTop);
  expect(resized.menuTop).toBeGreaterThanOrEqual(resized.headerBottom);
  expect(resized.searchTop).toBeLessThan(resized.buttonTop);
  await expect(search).toHaveValue('M');
  await search.fill('');
  await expect(group).toHaveAttribute('aria-expanded', 'false');

  // Opening the group grows the open menu past the room above: it moves below.
  await group.click();
  await expect(menu.getByRole('menuitemradio', { name: 'Model 2' })).toBeVisible();
  const expanded = await measure();
  expectBelow(expanded);
  expect(expanded.listScrolls).toBe(false);
  // The case this covers: the whole menu would not have fit above.
  expect(expanded.menuHeight).toBeGreaterThan(expanded.roomAbove);
  // A search that shortens the list leaves it there.
  await search.fill('Model 2');
  await expect(menu.getByRole('menuitemradio', { name: 'Model 1' })).toHaveCount(0);
  const searched = await measure();
  expectBelow(searched);
  expect(Math.abs(searched.searchTop - expanded.searchTop)).toBeLessThan(1);
  // A resize mid-search keeps the side too, while the menu still has room for
  // its search field there (its list shrinks)...
  const restoreHeight = await electronApp.evaluate(({ BrowserWindow }) => {
    const target = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    target.setMinimumSize(1, 1);
    return target.getContentBounds().height;
  });
  // Heights here are CSS pixels, like every measurement above, but the window
  // is sized in device pixels: on a host whose screen made
  // useAgentViewportOfAtLeast zoom the chrome out, convert through that zoom.
  const setDeviceHeight = (height) => electronApp.evaluate(({ BrowserWindow }, height) => {
    const target = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    target.setContentSize(target.getContentBounds().width, height);
  }, height);
  const setHeight = async (height) => {
    const zoom = await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find(item => !item.isDestroyed()).webContents.getZoomFactor());
    await setDeviceHeight(Math.round(height * zoom));
    // The zoom factor rounds a CSS pixel either way.
    await expect.poll(async () =>
      Math.abs((await window.evaluate(() => window.innerHeight)) - height)).toBeLessThanOrEqual(1);
  };
  const floor = await window.evaluate(() =>
    document.querySelector('#agent-model-menu').offsetHeight -
    document.querySelector('#agent-model-menu-list').offsetHeight);
  // The panel recentres as the window shrinks, then settles: measure the
  // button there before choosing the heights that leave it the room wanted.
  await setHeight(600);
  const settled = await measure();
  expectBelow(settled);
  await setHeight(Math.ceil(settled.buttonBottom + 14 + floor + 10));
  await expect.poll(async () => (await measure()).menuHeight).toBeLessThan(searched.menuHeight);
  expectBelow(await measure());
  // ...but not once a shorter window leaves too little room below for even
  // the search field while more lies above: then the menu moves above rather
  // than shrink to a sliver under the user's typing (#1495, R2-M1).
  await setHeight(Math.floor(settled.buttonBottom + 14 + floor * 0.75));
  await expect.poll(async () => {
    const layout = await measure();
    return layout.menuBottom <= layout.buttonTop;
  }).toBe(true);
  const starved = await measure();
  expect(starved.menuTop).toBeGreaterThanOrEqual(starved.headerBottom);
  expect(starved.menuHeight).toBeGreaterThanOrEqual(floor);
  await expect(search).toHaveValue('Model 2');
  await setDeviceHeight(restoreHeight);
  await expect.poll(() => window.evaluate(() => window.innerHeight)).toBe(searched.windowHeight);
  await search.fill('');

  // Reopened with the group still open, as in the report: the menu opens
  // below straight away, decided at open time rather than by a re-render.
  await button.click();
  await expect(menu).toBeHidden();
  await button.click();
  await expect(menu).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  const reopened = await measure();
  expectBelow(reopened);
  expect(reopened.listScrolls).toBe(false);
  expect(reopened.menuHeight).toBeGreaterThan(reopened.roomAbove);
});

// One hosted provider with thirty models, enough to fill the model menu.
async function stubThirtyModels(electronApp) {
  await electronApp.evaluate((_electron, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    AgentProviderResolver.prototype.getStatus = () => ({
      configured: true, providerId: 'openai', modelId: 'favorite',
      connections: [{ kind: 'hosted', providerId: 'openai', modelId: 'favorite', favoriteModelIds: ['favorite'] }],
    });
    AgentProviderResolver.prototype.getCatalog = async () => [{
      providerId: 'openai', name: 'OpenAI',
      models: Array.from({ length: 30 }, (_, index) => ({ id: index ? `model-${index}` : 'favorite', name: `Model ${index}` })),
    }];
  }, repositoryRoot);
}

function measureModelMenu(window, headerSelector) {
  return window.evaluate((selector) => {
    const rect = (node) => node.getBoundingClientRect();
    const menu = rect(document.querySelector('#agent-model-menu'));
    const button = rect(document.querySelector('#agent-model-menu-button'));
    const header = rect(document.querySelector(selector));
    return { menuTop: menu.top, menuBottom: menu.bottom, menuRight: menu.right, menuHeight: menu.height,
      buttonTop: button.top, buttonRight: button.right, headerBottom: header.bottom, headerHeight: header.height };
  }, headerSelector);
}

function expectModelMenuBetween(layout) {
  expect(layout.headerHeight).toBeGreaterThan(0);
  expect(Math.abs(layout.menuRight - layout.buttonRight)).toBeLessThan(1);
  expect(layout.menuBottom).toBeLessThanOrEqual(layout.buttonTop);
  expect(layout.menuTop).toBeGreaterThanOrEqual(layout.headerBottom);
}

// A finished run with no saved conversation: the launcher turns into the
// docked column, and the composer flies there (agent-ui's
// animateFloatingPresentation, 480 ms), its width animated with it.
async function finishRunIntoColumn(electronApp, window, runId) {
  await electronApp.evaluate(({ BrowserWindow }, runId) => {
    const target = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    const emit = event => target.webContents.send('agent:event', { runId, ...event });
    emit({ type: 'run_started', userText: 'Review this page' });
    emit({ type: 'assistant_delta', text: 'A short answer.' });
    emit({ type: 'run_finished', status: 'completed', durationMs: 1000, actionCount: 0 });
  }, runId);
  await expect(window.locator('body')).toHaveClass(/agent-floating-column/);
  await expect(window.locator('#agent-model-menu-button')).toBeEnabled();
}

// The composer's flight: its animations that move it (width and transform),
// not a colour transition. `hold` pauses them at their first frame; otherwise
// this resumes them and waits for the composer to land.
function landComposer(window, { hold = false } = {}) {
  return window.locator('#agent-composer').evaluate((composer, hold) => {
    const flights = composer.getAnimations().filter((animation) =>
      animation.effect?.getKeyframes?.().some((frame) => 'width' in frame));
    if (hold) {
      for (const flight of flights) {
        flight.pause();
        flight.currentTime = 0;
      }
      return { flights: flights.length, width: composer.offsetWidth, room: composer.parentElement.clientWidth };
    }
    return Promise.all(flights.map((flight) => {
      if (flight.playState === 'paused') flight.play();
      return flight.finished.catch(() => {});
    })).then(() => ({ flights: flights.length }));
  }, hold);
}

// #869: the model menu sits above its button and below whatever header bounds
// it, in the docked column and in Agent-first too, not just the launcher, and
// a short window shrinks it rather than letting it climb over that header.
test('model menu stays between its button and the header in every layout', async ({ electronApp, window }, testInfo) => {
  await stubThirtyModels(electronApp);
  await window.reload();
  await window.locator('[data-test="agent-toggle-btn"]').click();
  const menu = window.locator('#agent-model-menu');
  const button = window.locator('#agent-model-menu-button');
  const measure = (headerSelector) => measureModelMenu(window, headerSelector);
  const openExpanded = async () => {
    if (await menu.isHidden()) await button.click();
    await expect(menu).toBeVisible();
    const openai = menu.getByRole('button', { name: 'OpenAI · API', exact: true });
    if (await openai.getAttribute('aria-expanded') === 'false') await openai.click();
    await expect(menu.getByRole('menuitemradio', { name: 'Model 29' })).toBeAttached();
  };
  const expectBetween = expectModelMenuBetween;

  // Docked column: a finished run with no saved conversation keeps the model
  // button usable while the transcript turns the launcher into the column.
  // Press the button once the composer has landed: a press as the flight
  // starts (its animations can sit at their first frame long enough to pass
  // the click's stability check) is released after the button has left, and
  // the click lands on the composer instead. The next test opens the menu in
  // flight on purpose.
  await finishRunIntoColumn(electronApp, window, 'run_model_menu_column');
  await landComposer(window);
  // Leaving the launcher, the composer flies from mid-panel to the column
  // under a transform. Opened during that flight, the menu belongs where the
  // button lands, above it, not below where the button is drawn (#1495's side
  // choice once read the drawn spot and sent the menu off the window's edge).
  // Once the real flight has landed, hold the composer near the header, as
  // early in a flight, and open the menu.
  await window.evaluate(() => Promise.all(
    document.querySelector('#agent-composer').getAnimations().map((animation) => animation.finished)
  ));
  await window.evaluate(() => {
    const composer = document.querySelector('#agent-composer');
    const button = document.querySelector('#agent-model-menu-button');
    const header = document.querySelector('.agent-sidebar-header');
    const lift = button.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 40;
    const flight = composer.animate(
      [{ transform: `translateY(${-lift}px)` }, { transform: `translateY(${-lift}px)` }],
      { duration: 10000 }
    );
    flight.pause();
    button.click();
    flight.cancel();
  });
  await expect(menu).toBeVisible();
  expectBetween(await measure('.agent-sidebar-header'));
  await openExpanded();
  expectBetween(await measure('.agent-sidebar-header'));
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('model-menu-column.png') });
  await window.keyboard.press('Escape');

  // Agent-first: the title bar, not the hidden panel header, is the ceiling.
  await window.locator('[data-test="agent-first-toggle"]').click();
  await expect(window.locator('#agent-first-titlebar')).toBeVisible();
  await openExpanded();
  expectBetween(await measure('#agent-first-titlebar'));
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('model-menu-agent-first.png') });

  // A very short window leaves under the old 120px floor between the button
  // and the title bar; the menu shrinks instead of covering it. Shrink it with
  // the menu still open: the resize itself must re-measure the room, since the
  // button moves up while the title bar stays put.
  await electronApp.evaluate(({ BrowserWindow }) => {
    const target = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    target.setMinimumSize(1, 1);
    target.setContentSize(target.getContentBounds().width, 220);
  });
  await expect.poll(() => window.evaluate(() => window.innerHeight)).toBeLessThan(240);
  await expect(menu).toBeVisible();
  await expect.poll(async () => {
    const layout = await measure('#agent-first-titlebar');
    return layout.menuTop - layout.headerBottom;
  }).toBeGreaterThanOrEqual(0);
  const short = await measure('#agent-first-titlebar');
  expect(short.buttonTop - short.headerBottom).toBeLessThan(130);
  expectBetween(short);
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('model-menu-agent-first-resized-open.png') });

  // Reopening in the short window measures the same way.
  await window.keyboard.press('Escape');
  await openExpanded();
  expectBetween(await measure('#agent-first-titlebar'));
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('model-menu-agent-first-short.png') });

  // Leaving Agent-first by a path that is not a click (a click elsewhere
  // already closes the menu through the document handler) must not leave the
  // menu open at Agent-first's geometry. A run that lands while the menu is
  // open ties the workspace to its conversation; Cmd/Ctrl+T (the File menu
  // accelerator when the page has focus) then opens a page outside it, which
  // drops Agent-first with the panel still open.
  await expect(menu).toBeVisible();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const target = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    target.webContents.send('agent:event', { runId: 'run_model_menu_agent_first', conversationId: 'model_menu', type: 'run_started', userText: 'Review this page' });
  });
  await expect(button).toBeDisabled();
  await expect(menu).toBeVisible();
  await electronApp.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('new-tab').click());
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
  await expect(window.locator('#agent-sidebar')).toBeVisible();
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('model-menu-left-agent-first.png') });
  await expect(menu).toBeHidden();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
});

// A menu opened while the composer flies to the column lands with its button.
// Its anchor is read from layout offsets, which ignore the flight's transform
// but follow the composer's animated width: opened at the flight's first
// frame, it was anchored to the launcher's wider composer and stayed pinned
// to the column's edge, ~119px right of its button (CI's e2e-agent-linux
// failures of the test above). Holding the flight at that frame makes the
// press deterministic.
test('a model menu opened while the composer flies to the column lands with its button', async ({ electronApp, window }) => {
  await stubThirtyModels(electronApp);
  await window.reload();
  await window.locator('[data-test="agent-toggle-btn"]').click();
  const menu = window.locator('#agent-model-menu');
  await finishRunIntoColumn(electronApp, window, 'run_model_menu_flight');
  const held = await landComposer(window, { hold: true });
  expect(held.flights).toBe(1);
  // In flight the composer is still the launcher's width, wider than the
  // column it lands in; were it not, this would prove nothing.
  expect(held.width - held.room).toBeGreaterThan(100);
  await window.locator('#agent-model-menu-button').click();
  await expect(menu).toBeVisible();
  expect((await landComposer(window)).flights).toBe(1);
  expectModelMenuBetween(await measureModelMenu(window, '.agent-sidebar-header'));
});

test('ChatGPT browser sign-in supports cancellation and a private callback fallback in both themes', async ({ electronApp, window }, testInfo) => {
  // Exercise the real IPC/store/UI without opening an external browser or using
  // real credentials. Native Pi OAuth and refresh are tested at the HTTP boundary.
  await electronApp.evaluate(({ shell }, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    shell.openExternal = async () => {};
    AgentProviderResolver.prototype.loginSubscription = async function(input, interaction) {
      interaction.notify({ type: 'auth_url', url: 'https://auth.openai.com/api/accounts/authorize?state=test-only' });
      const callback = await interaction.prompt({ type: 'manual_code', signal: interaction.signal });
      if (!callback.includes('code=fixture')) throw new Error('Invalid fixture callback');
      await this.credentials.modify(input.providerId, async () => ({ type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 3600000, clientId: 'fixture-client' }));
      this.store.saveSubscription(input);
      return this.getStatus();
    };
  }, repositoryRoot);

  let providerPage = await openProviderSettings(window);
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'OpenAI', exact: true }).click();
  await providerPage.locator('#agent-provider-chatgpt').click();
  await expect(providerPage.locator('#agent-provider-select')).toHaveValue('openai-chatgpt');
  await expect(providerPage.locator('#agent-model-select')).toHaveValue('gpt-6.1-sol');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => window.electronAPI.saveSettings({ theme }), theme);
    await providerPage.locator('#ai-provider-settings').screenshot({ path: testInfo.outputPath(`chatgpt-${theme}-before.png`) });
    await providerPage.locator('#agent-provider-login').click();
    await expect(providerPage.locator('#agent-provider-message')).toContainText('Finish signing in');
    await expect(providerPage.locator('#agent-auth-code')).toBeHidden();
    await providerPage.locator('#agent-auth-callback summary').click();
    await expect(providerPage.locator('#agent-auth-callback-input')).toBeVisible();
    await expect(providerPage.locator('#agent-auth-callback-input')).toHaveAttribute('type', 'password');
    await providerPage.locator('#ai-provider-settings').screenshot({ path: testInfo.outputPath(`chatgpt-${theme}-callback.png`) });
    await providerPage.locator('#agent-provider-cancel-login').click();
    await expect(providerPage.locator('#agent-provider-login')).toBeVisible();
    await expect(providerPage.locator('#agent-auth-callback')).toBeHidden();
  }
  await providerPage.locator('#agent-provider-login').click();
  await providerPage.locator('#agent-auth-callback summary').click();
  await providerPage.locator('#agent-auth-callback-input').fill('http://127.0.0.1:1455/auth/callback?code=fixture&state=test&client_id=test');
  await providerPage.locator('#agent-auth-callback-submit').click();
  await expect(providerPage.locator('#agent-provider-status')).toHaveText('Connected');
  await expect(providerPage.locator('#agent-auth-callback-input')).toHaveValue('');
  await expect(providerPage.locator('#agent-auth-callback')).toBeHidden();
  await expect(providerPage.locator('#agent-provider-login')).toBeHidden();
  await providerPage.locator('#agent-provider-disconnect').click();
  await expect(providerPage.locator('#agent-provider-disconnect-question')).toContainText('sign in again');
  await providerPage.locator('#agent-provider-disconnect-accept').click();
  await expect(providerPage.locator('#agent-provider-add')).toBeVisible();
  expect((await window.evaluate(() => window.electronAPI.getAgentProviderStatus())).status.configured).toBe(false);
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'Meta (Muse)', exact: true }).click();
  await providerPage.locator('#agent-provider-api').click();
  await expect(providerPage.locator('#agent-model-select')).toHaveValue('muse-spark-1.3');
  await expect(providerPage.locator('#agent-provider-models-list')).toContainText('Muse Spark');
});

test('Meta subscription sign-in shows device codes, cancels and connects in both themes', async ({ electronApp, window }, testInfo) => {
  await electronApp.evaluate(({ shell }, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentProviderResolver } = require(root + '/src/main/agent/provider-resolver');
    shell.openExternal = async url => { globalThis.metaLoginUrl = url; };
    AgentProviderResolver.prototype.loginSubscription = async function(input, interaction) {
      interaction.notify({ type: 'device_code', userCode: 'TEST-1234', verificationUri: 'https://auth.meta.com/device' });
      await new Promise((resolve, reject) => {
        globalThis.completeMetaLogin = resolve;
        interaction.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      });
      await this.credentials.modify(input.providerId, async () => ({ type: 'oauth', access: 'fixture-access', refresh: 'fixture-identity', expires: Date.now() + 3600000 }));
      this.store.saveSubscription(input);
      return this.getStatus();
    };
  }, repositoryRoot);

  let providerPage = await openProviderSettings(window);
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'Meta (Muse)', exact: true }).click();
  await expect(providerPage.locator('#agent-provider-chatgpt')).toContainText('Meta subscription');
  await providerPage.locator('#agent-provider-chatgpt').click();
  await expect(providerPage.locator('#agent-provider-select')).toHaveValue('meta-subscription');
  await expect(providerPage.locator('#agent-api-key')).toBeHidden();
  await expect(providerPage.locator('#agent-provider-login')).toHaveText('Sign in with Meta');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => window.electronAPI.saveSettings({ theme }), theme);
    await providerPage.locator('#agent-provider-login').click();
    await expect(providerPage.locator('#agent-auth-code')).toContainText('TEST-1234');
    await expect(providerPage.locator('#agent-auth-code')).toContainText('Meta page');
    await expect(providerPage.locator('#agent-auth-callback')).toBeHidden();
    await providerPage.locator('#ai-provider-settings').screenshot({ path: testInfo.outputPath(`meta-${theme}-login.png`) });
    await providerPage.locator('#agent-provider-cancel-login').click();
    await expect(providerPage.locator('#agent-provider-login')).toBeVisible();
  }
  // Breadcrumb navigation cancels the sign-in rather than leaving it running
  // behind another page. Forward can reopen the connection for a fresh attempt.
  await providerPage.locator('#agent-provider-login').click();
  await expect(providerPage.locator('#agent-auth-code')).toBeVisible();
  await providerPage.locator('#ai-provider-breadcrumbs').getByRole('link', { name: 'Models & providers', exact: true }).click();
  await expect(providerPage.locator('#agent-provider-add')).toBeVisible();
  await providerPage.goBack();
  await expect(providerPage.locator('#agent-provider-login')).toBeVisible();
  await expect(providerPage.locator('#agent-auth-code')).toBeHidden();
  expect(await electronApp.evaluate(() => globalThis.metaLoginUrl)).toBe('https://auth.meta.com/device');
  await providerPage.locator('#agent-provider-login').click();
  await expect(providerPage.locator('#agent-auth-code')).toBeVisible();
  await electronApp.evaluate(() => globalThis.completeMetaLogin());
  await expect(providerPage.locator('#agent-provider-status')).toHaveText('Connected');
  await expect(providerPage.locator('#agent-provider-login')).toBeHidden();
  await providerPage.locator('#ai-provider-breadcrumbs').getByRole('link', { name: 'Models & providers', exact: true }).click();
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'Meta (Muse)', exact: true }).click();
  await expect(providerPage.locator('#agent-provider-status')).toHaveText('Connected');
  await expect(providerPage.locator('#agent-provider-chatgpt-state')).toHaveText('Connected');
  await expect(providerPage.locator('#agent-provider-api-state')).toHaveText('›');
  await providerPage.locator('#agent-provider-chatgpt').click();
  await providerPage.locator('#agent-provider-disconnect').click();
  await expect(providerPage.locator('#agent-provider-disconnect-question')).toContainText('sign in again');
  await providerPage.locator('#agent-provider-disconnect-accept').click();
  await expect(providerPage.locator('#agent-provider-add')).toBeVisible();
  expect((await window.evaluate(() => window.electronAPI.getAgentProviderStatus())).status.configured).toBe(false);
});

for (const database of ['agent-history.sqlite', 'agent-node-operations.sqlite', 'agent-workspaces.sqlite']) {
  test(`browser starts without resetting unavailable ${database}`, async ({ userDataDir, relaunchApp }) => {
    const databasePath = path.join(userDataDir, database);
    const damaged = Buffer.from('Corrupt database fixture: preserve these bytes');
    fs.writeFileSync(databasePath, damaged);
    const app = await relaunchApp();
    const window = await chromeWindow(app);
    await expect(window.locator('[data-test="address-input"]')).toBeVisible();
    await window.locator('[data-test="agent-toggle-btn"]').click();
    await expect(window.locator('#agent-provider-message')).toContainText('Agent storage is unavailable');
    const state = await window.evaluate(() => window.electronAPI.getAgentState());
    expect(state).toMatchObject({ ok: false, error: { code: 'AGENT_STORAGE_UNAVAILABLE' } });
    expect(fs.readFileSync(databasePath).equals(damaged)).toBe(true);
  });
}

test('read-only external projects accept SSH remotes and physical ASAR archives', async ({ electronApp, userDataDir }) => {
  const result = await electronApp.evaluate(async (_electron, { root, userDataDir }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const fs = require('original-fs'); const path = require('path');
    const { AgentManagedWorkspaceStore } = require(root + '/src/main/agent/managed-workspace-store');
    const { ManagedWorkspaceController } = require(root + '/src/main/agent/managed-workspace-controller');
    const profile = path.join(userDataDir, 'read-profile');
    const project = path.join(userDataDir, 'read-project');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(path.join(project, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(project, '.git/config'), '[remote "origin"]\n url = ssh://git@example.com/project.git\n');
    fs.writeFileSync(path.join(project, 'README.md'), 'External project fixture');
    fs.copyFileSync(path.join(process.resourcesPath, 'default_app.asar'), path.join(project, 'node_modules/app.asar'));
    // An archive outside ignored dependencies must stay a file during search too.
    fs.copyFileSync(path.join(process.resourcesPath, 'default_app.asar'), path.join(project, 'build.asar'));
    const store = new AgentManagedWorkspaceStore({ userDataDir: profile });
    const controller = new ManagedWorkspaceController({ store });
    try {
      const workspace = await store.attachProject('read-project', project);
      const [read, listing, found] = await Promise.all([
        controller.readFile('read-project', 'README.md'),
        controller.listDirectory('read-project', '.'),
        controller.findFiles('read-project', '.', { pattern: '**/README*' }),
      ]);
      let writeError;
      try { await controller.writeFile('read-project', 'README.md', 'Unauthorized'); } catch (error) { writeError = error.code; }
      return { mode: workspace.project.mode, read: read.toString('utf8'), listed: listing.entries.some(entry => entry.name === 'README.md'),
        found: found.results.includes('README.md'), writeError,
        unchanged: fs.readFileSync(path.join(project, 'README.md'), 'utf8') === 'External project fixture' };
    } finally { await controller.dispose(); store.close(); }
  }, { root: repositoryRoot, userDataDir });
  expect(result).toEqual({ mode: 'read', read: 'External project fixture', listed: true, found: true, writeError: 'PROJECT_READ_ONLY', unchanged: true });
});

test('reads a live external project without granting writes or socket access', async ({ electronApp, userDataDir }) => {
  test.skip(process.platform === 'win32', 'Unix socket fixture');
  const result = await electronApp.evaluate(async (_electron, { root, userDataDir }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const fs = require('original-fs'); const path = require('path'); const net = require('net');
    const { AgentManagedWorkspaceStore } = require(root + '/src/main/agent/managed-workspace-store');
    const { ManagedWorkspaceController } = require(root + '/src/main/agent/managed-workspace-controller');
    const { createWorkspaceFileReadPolicy, createWorkspaceExecutionPolicy } = require(root + '/src/main/agent/workspace-execution/execution-policy');
    const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fr-'));
    const project = path.join(directory, 'p');
    fs.mkdirSync(project);
    fs.mkdirSync(path.join(project, '.git'));
    fs.writeFileSync(path.join(project, 'README.md'), 'Live project fixture');
    const outside = path.join(directory, 'outside.txt');
    fs.writeFileSync(outside, 'outside fixture');
    fs.symlinkSync(outside, path.join(project, 'link.txt'));
    fs.linkSync(outside, path.join(project, 'hardlink.txt'));
    let connections = 0;
    const socket = net.createServer(connection => { connections += 1; connection.end(); });
    await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(path.join(project, 'live.sock'), resolve); });
    const changing = setInterval(() => fs.writeFileSync(path.join(project, 'runtime.log'), String(Date.now())), 10);
    const profile = path.join(userDataDir, 'live-read-profile');
    fs.mkdirSync(profile);
    const store = new AgentManagedWorkspaceStore({ userDataDir: profile });
    let readPolicy;
    const controller = new ManagedWorkspaceController({ store, createReadPolicy: async options => {
      readPolicy = await createWorkspaceFileReadPolicy(options); return readPolicy;
    } });
    try {
      await store.attachProject('live-project', project);
      const [read, listing, found, matches] = await Promise.all([
        controller.readFile('live-project', 'README.md'), controller.listDirectory('live-project', '.'),
        controller.findFiles('live-project', '.', { pattern: '*.md' }),
        controller.grepFiles('live-project', '.', { pattern: 'Live project', glob: '*.md', literal: true }),
      ]);
      const denied = {};
      for (const name of ['live.sock', 'link.txt', 'hardlink.txt']) {
        try { await controller.readFile('live-project', name); } catch (error) { denied[name] = error.code; }
      }
      let writeError;
      try { await controller.writeFile('live-project', 'README.md', 'changed'); } catch (error) { writeError = error.code; }
      const executionRoot = process.platform === 'linux' ? '/workspace' : fs.realpathSync(project);
      const attemptedWrite = await controller.executor.execute(readPolicy, {
        command: '/bin/sh', args: ['-c', 'printf changed > "$1"', 'write-probe', executionRoot + '/README.md'],
      });
      const socketProbe = await controller.executor.execute(readPolicy, {
        command: controller.runtime.sandboxExecutablePath,
        args: ['-e', "const c=require('net').connect(process.argv[1]); c.on('connect',()=>{c.end();process.exitCode=1;}); c.on('error',()=>{process.exitCode=0;});", executionRoot + '/live.sock'],
      });
      let commandPolicyError;
      try { await createWorkspaceExecutionPolicy({ workspaceRoot: project }); } catch (error) { commandPolicyError = error.code; }
      return { read: read.toString(), listed: listing.entries.some(entry => entry.name === 'README.md'),
        found: found.results.includes('README.md'), matched: matches.output.includes('Live project'), denied, writeError,
        sandboxWriteDenied: attemptedWrite.exitCode !== 0, socketDenied: socketProbe.exitCode === 0 && connections === 0,
        unchanged: fs.readFileSync(path.join(project, 'README.md'), 'utf8') === 'Live project fixture',
        commandStillValidated: ['WORKSPACE_SPECIAL_FILE_DENIED', 'WORKSPACE_HARDLINK_DENIED', 'WORKSPACE_CHANGED_DURING_VALIDATION'].includes(commandPolicyError) };
    } finally {
      clearInterval(changing); await controller.dispose(); store.close();
      await new Promise(resolve => socket.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, { root: repositoryRoot, userDataDir });
  expect(result).toEqual({ read: 'Live project fixture', listed: true, found: true, matched: true,
    denied: { 'live.sock': 'WORKSPACE_PATH_TYPE_MISMATCH', 'link.txt': 'WORKSPACE_FILE_UNSAFE', 'hardlink.txt': 'WORKSPACE_FILE_UNSAFE' },
    writeError: 'PROJECT_READ_ONLY', sandboxWriteDenied: true,
    // Seatbelt denies the connection on macOS; on Linux the Bubblewrap seccomp
    // filter refuses socket(AF_UNIX) (#817).
    socketDenied: true, unchanged: true, commandStillValidated: true });
});

for (const kind of ['managed', 'external']) test(`scoped helper edits ${kind} files through Pi tools and the real sandbox`, async ({ electronApp, userDataDir }) => {
  const result = await electronApp.evaluate(async (_electron, { root, userDataDir, kind }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const fs = require('original-fs'); const path = require('path');
    const { AgentManagedWorkspaceStore } = require(root + '/src/main/agent/managed-workspace-store');
    const { ManagedWorkspaceController } = require(root + '/src/main/agent/managed-workspace-controller');
    const { createSubagentTool } = require(root + '/src/main/agent/pi-subagent-tools');
    const { createWorkspaceTools } = require(root + '/src/main/agent/pi-workspace-tools');
    const sdk = await require(root + '/src/main/agent/pi-sdk').loadPiSdk();
    const profile = path.join(userDataDir, 'editing-profile'); fs.mkdirSync(profile);
    const store = new AgentManagedWorkspaceStore({ userDataDir: profile });
    const controller = new ManagedWorkspaceController({ store });
    const conversationId = 'editing';
    const owner = { userText: 'Improve README', subagentAbortController: new AbortController() };
    try {
      let project;
      if (kind === 'external') {
        project = path.join(userDataDir, 'editing-project'); fs.mkdirSync(project); fs.mkdirSync(path.join(project, '.git'));
        await store.attachProject(conversationId, project);
      } else {
        await controller.enable(conversationId);
        project = await store.resolvePath(store.getForConversation(conversationId).workspaceId);
      }
      fs.writeFileSync(path.join(project, 'README.md'), 'before');
      let permissionError;
      if (kind === 'external') {
        try { await controller.createDelegatedWriter(conversationId, ['README.md']); } catch (error) { permissionError = error.code; }
        await controller.setProjectAccess(conversationId, 'write');
      }
      let parentDenied = false; let scopeDenied; let toolFailure; let toolStage;
      const tool = createSubagentTool({ sdk, getOwner: () => owner,
        createWriter: (_owner, files, signal) => controller.createDelegatedWriter(conversationId, files, { signal }),
        createTools: (_owner, scoped) => createWorkspaceTools({ sdk, controller: scoped, conversationId, requestApproval: () => { throw new Error('Unexpected approval'); } }),
        createSession: async ({ customTools }) => {
          let listener;
          const get = name => customTools.find(tool => tool.name === name);
          return { session: { subscribe: fn => { listener = fn; return () => {}; }, abort: async () => {}, dispose: () => {},
            prompt: async () => {
              try { await controller.execute(conversationId, { command: 'echo competing' }); } catch (error) { parentDenied = error.code === 'WORKSPACE_WRITER_BUSY'; }
              try { await get('write').execute('outside', { path: 'outside.md', content: 'denied' }); } catch (error) { scopeDenied = error.code; }
              try {
              toolStage = 'read'; await get('read').execute('read', { path: 'README.md' });
              toolStage = 'edit'; await get('edit').execute('edit', { path: 'README.md', edits: [{ oldText: 'before', newText: 'after' }] });
              toolStage = 'new'; await get('write').execute('new', { path: 'docs/helper.md', content: 'created by helper' });
              } catch (error) { toolFailure = { stage: toolStage, code: error.code, message: error.message }; throw error; }
              listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Updated README and added documentation; tests are for the parent.' }] } });
            } } };
        },
      });
      const report = await tool.execute('delegate', { title: 'Improve docs', task: 'Improve the assigned files', mode: 'edit', files: ['README.md', 'docs/helper.md'] });
      const scope = await controller.createDelegatedWriter(conversationId, ['README.md']);
      let staleDenied;
      try {
        await scope.controller.readFile(conversationId, 'README.md');
        fs.writeFileSync(path.join(project, 'README.md'), 'external change');
        try { await scope.controller.writeFile(conversationId, 'README.md', 'stale overwrite'); } catch (error) { staleDenied = error.code; }
      } finally { scope.release(); }
      return { report: report.details.subagent, parentDenied, scopeDenied, permissionError, staleDenied, toolFailure,
        current: fs.readFileSync(path.join(project, 'README.md'), 'utf8'), created: fs.existsSync(path.join(project, 'docs/helper.md')) ? fs.readFileSync(path.join(project, 'docs/helper.md'), 'utf8') : null,
        outsideExists: fs.existsSync(path.join(project, 'outside.md')) };
    } finally { owner.subagentAbortController.abort(); await controller.dispose(); store.close(); }
  }, { root: repositoryRoot, userDataDir, kind });
  expect(result.toolFailure).toBeUndefined();
  expect(result).toMatchObject({ report: { mode: 'edit', state: 'completed', changedFiles: ['README.md', 'docs/helper.md'], writesPending: false },
    parentDenied: true, scopeDenied: 'DELEGATED_PATH_DENIED', staleDenied: 'WORKSPACE_HISTORY_CHANGED', current: 'external change', created: 'created by helper', outsideExists: false });
  if (kind === 'external') expect(result.permissionError).toBe('PROJECT_READ_ONLY');
});

for (const kind of ['managed', 'external']) test(`parallel helper and parent edits preserve ${kind} file ownership in the real sandbox`, async ({ electronApp, userDataDir }) => {
  const result = await electronApp.evaluate(async (_electron, { root, userDataDir, kind }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const fs = require('original-fs'); const path = require('path');
    const { AgentManagedWorkspaceStore } = require(root + '/src/main/agent/managed-workspace-store');
    const { ManagedWorkspaceController } = require(root + '/src/main/agent/managed-workspace-controller');
    const { createSubagentTool } = require(root + '/src/main/agent/pi-subagent-tools');
    const { createWorkspaceTools } = require(root + '/src/main/agent/pi-workspace-tools');
    const sdk = await require(root + '/src/main/agent/pi-sdk').loadPiSdk();
    const profile = path.join(userDataDir, 'parallel-profile'); fs.mkdirSync(profile);
    const store = new AgentManagedWorkspaceStore({ userDataDir: profile });
    const controller = new ManagedWorkspaceController({ store });
    const conversationId = 'parallel';
    const owner = { userText: 'Build separate components', subagentAbortController: new AbortController() };
    let release; const barrier = new Promise(resolve => { release = resolve; });
    let ready; const admitted = new Promise(resolve => { ready = resolve; });
    let started = 0; const failures = [];
    try {
      let project;
      if (kind === 'external') {
        // Git metadata, as in the scoped-helper sibling above: the Linux
        // sandbox refuses a project without any (#815).
        project = path.join(userDataDir, 'parallel-project'); fs.mkdirSync(project); fs.mkdirSync(path.join(project, '.git'));
        await store.attachProject(conversationId, project);
        await controller.setProjectAccess(conversationId, 'write');
      } else {
        await controller.enable(conversationId);
        project = await store.resolvePath(store.getForConversation(conversationId).workspaceId);
      }
      fs.mkdirSync(path.join(project, 'app'));
      fs.writeFileSync(path.join(project, 'app/a.js'), 'before');
      const tool = createSubagentTool({ sdk, getOwner: () => owner,
        createWriter: (_owner, files, signal) => controller.createDelegatedWriter(conversationId, files, { signal }),
        createTools: (_owner, scoped) => createWorkspaceTools({ sdk, controller: scoped, conversationId, requestApproval: () => { throw new Error('Unexpected approval'); } }),
        createSession: async ({ customTools }) => {
          let listener;
          const get = name => customTools.find(tool => tool.name === name);
          return { session: { subscribe: fn => { listener = fn; return () => {}; }, abort: async () => {}, dispose: () => {},
            prompt: async prompt => {
              const { assignment: name } = JSON.parse(prompt);
              if (++started === 2) ready();
              await barrier;
              try {
                if (name === 'a') await get('read').execute('read', { path: 'app/a.js' });
                await get('write').execute('write', { path: `app/${name}.js`, content: name });
                await get('write').execute('new', { path: `shared/new/${name}.js`, content: name });
                listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Implemented assigned component.' }] } });
              } catch (error) { failures.push({ code: error.code, message: error.message }); throw error; }
            } } };
        },
      });
      const pending = tool.execute('batch', { tasks: ['a', 'b'].map(name => ({ title: name, task: name, mode: 'edit', files: [`app/${name}.js`, `shared/new/${name}.js`] })) });
      await admitted;
      await controller.readFile(conversationId, 'app/a.js');
      const blocked = {};
      for (const [name, action] of Object.entries({
        overlap: () => controller.writeFile(conversationId, 'app/a.js', 'wrong'),
        alias: () => controller.writeFile(conversationId, 'app/A.js', 'wrong'),
        command: () => controller.execute(conversationId, { command: 'echo unsafe' }),
        history: () => controller.reviewWorkspaceHistory(conversationId, { action: 'status' }),
      })) { try { await action(); } catch (error) { blocked[name] = error.code; } }
      await controller.writeFile(conversationId, 'parent.js', 'parent');
      release();
      const reports = (await pending).details.subagents;
      let stale;
      try { await controller.writeFile(conversationId, 'app/a.js', 'stale'); } catch (error) { stale = error.code; }
      await controller.readFile(conversationId, 'app/a.js');
      await controller.writeFile(conversationId, 'app/a.js', 'integrated');
      return { started, failures, blocked, stale, reports: reports.map(report => ({ state: report.state, changedFiles: report.changedFiles })),
        files: ['app/a.js', 'app/b.js', 'shared/new/a.js', 'shared/new/b.js', 'parent.js'].map(file => fs.existsSync(path.join(project, file)) ? fs.readFileSync(path.join(project, file), 'utf8') : null) };
    } finally { release(); owner.subagentAbortController.abort(); await controller.dispose(); store.close(); }
  }, { root: repositoryRoot, userDataDir, kind });
  expect(result.failures).toEqual([]);
  expect(result).toMatchObject({ started: 2, blocked: { overlap: 'WORKSPACE_WRITER_BUSY', alias: 'WORKSPACE_WRITER_BUSY', command: 'WORKSPACE_WRITER_BUSY', history: 'WORKSPACE_WRITER_BUSY' },
    stale: 'WORKSPACE_HISTORY_CHANGED', files: ['integrated', 'b', 'a', 'b', 'parent'],
    reports: [{ state: 'completed', changedFiles: ['app/a.js', 'shared/new/a.js'] }, { state: 'completed', changedFiles: ['app/b.js', 'shared/new/b.js'] }] });
});

test('helper history persists reports and marks crash-left work interrupted in real SQLite', async ({ electronApp }) => {
  const result = await electronApp.evaluate(({ app }, root) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const path = require('path');
    const fs = require('fs');
    const { AgentSessionHistoryStore } = require(path.join(root, 'src/main/agent/session-history-store'));
    const userDataDir = path.join(app.getPath('userData'), 'helper-history-fixture');
    fs.mkdirSync(userDataDir, { recursive: true });
    let store = new AgentSessionHistoryStore({ userDataDir });
    store.createSession({ conversationId: 'helper-history', title: 'Review', approvalMode: 'every_interaction' });
    store.startTurn({ conversationId: 'helper-history', runId: 'finished', userText: 'Review', approvalMode: 'every_interaction' });
    store.finishTurn({ conversationId: 'helper-history', runId: 'finished', status: 'completed', assistantText: 'Reviewed', activity: [
      { toolCallId: 'first', operation: 'delegate_task', status: 'succeeded', label: 'Received helper report',
        subagent: { taskId: 'delegate_' + 'a'.repeat(24), title: 'Edit README', mode: 'edit', changedFiles: ['README.md'], attemptedFiles: ['README.md'], state: 'completed', report: 'Check README.md', toolCalls: 1 } },
    ] });
    store.updateTurnActivity({ conversationId: 'helper-history', runId: 'finished', activity: [
      { toolCallId: 'batch', operation: 'delegate_task', status: 'failed', subagents: [
        { taskId: 'delegate_' + 'a'.repeat(24), title: 'First', state: 'completed', report: 'Check README.md' },
        { taskId: 'delegate_' + 'b'.repeat(24), title: 'Second', state: 'cancelled', report: '' },
      ] },
    ] });
    const lateWrite = store.updateTurnActivity({ conversationId: 'helper-history', runId: 'finished', running: true, activity: [] });
    store.startTurn({ conversationId: 'helper-history', runId: 'interrupted', position: 1, userText: 'Review more', approvalMode: 'every_interaction' });
    const runningSaved = store.updateTurnActivity({ conversationId: 'helper-history', runId: 'interrupted', running: true, activity: [
      { toolCallId: 'second', operation: 'delegate_task', status: 'succeeded', label: '1 report received · 1 helper working', subagents: [
        { taskId: 'delegate_' + 'c'.repeat(24), title: 'Finished sibling', state: 'completed', report: 'Retained before crash' },
        { taskId: 'delegate_' + 'd'.repeat(24), title: 'Active sibling', mode: 'browser', tabIds: ['tab_helper'], browserActions: [{ operation: 'browser_snapshot', status: 'succeeded', pageTitle: 'Fixture', origin: 'https://helper.test' }], state: 'running', report: '' },
      ] },
    ] });
    store.startTurn({ conversationId: 'helper-history', runId: 'six-helpers', position: 2, userText: 'Six topics', approvalMode: 'every_interaction' });
    store.updateTurnActivity({ conversationId: 'helper-history', runId: 'six-helpers', running: true, activity: [
      { toolCallId: 'six', operation: 'delegate_task', subagents: Array.from({ length: 6 }, (_, i) => ({
        taskId: 'delegate_' + String(i).repeat(24), title: `Topic ${i}`, state: i < 3 ? 'completed' : 'running', report: i < 3 ? `Report ${i}` : '',
      })) },
    ] });
    store.close();
    store = new AgentSessionHistoryStore({ userDataDir });
    store.markStaleRunningAsInterrupted();
    const transcript = store.getSession('helper-history').transcript;
    store.close();
    return { lateWrite, runningSaved, transcript };
  }, repositoryRoot);
  expect(result.lateWrite).toBe(false);
  expect(result.runningSaved).toBe(true);
  expect(result.transcript[2].activity[0].subagents.map(item => item.state)).toEqual(['completed', 'completed', 'completed', 'cancelled', 'cancelled', 'cancelled']);
  expect(result.transcript[2].activity[0].subagents.slice(0, 3).map(item => item.report)).toEqual(['Report 0', 'Report 1', 'Report 2']);
  expect(result.transcript[0].activity[0].subagents[0].report).toBe('Check README.md');
  expect(result.transcript[0].activity[0].subagents[1].state).toBe('cancelled');
  expect(result.transcript[1]).toMatchObject({ status: 'interrupted', activity: [
    { operation: 'delegate_task', status: 'failed', label: 'Helper interrupted', subagents: [
      { state: 'completed', report: 'Retained before crash' }, { mode: 'browser', tabIds: ['tab_helper'], browserActions: [expect.objectContaining({ pageTitle: 'Fixture' })], state: 'cancelled', report: expect.stringContaining('not restarted') },
    ] },
  ] });
});

test('delegated reports are expandable, inert and coherent in both themes and layouts', async ({ electronApp, window, ollamaServer }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    const emit = event => window.webContents.send('agent:event', { runId: 'run_helper_ui', ...event });
    emit({ type: 'run_started', userText: 'Review the solar-system project' });
    emit({ type: 'tool_started', toolCallId: 'parent-read', operation: 'read', intent: 'Read README.md' });
    emit({ type: 'tool_finished', toolCallId: 'parent-read', operation: 'read', status: 'succeeded', label: 'Read README.md' });
    emit({ type: 'tool_started', toolCallId: 'helper', operation: 'delegate_task', intent: 'Delegating: Review planet controls' });
  });
  await expect(window.locator('.agent-tool-list')).toContainText('Delegating: Review planet controls');
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('helper-running.png') });
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    window.webContents.send('agent:event', { runId: 'run_helper_ui', type: 'tool_finished', toolCallId: 'helper', operation: 'delegate_task', status: 'succeeded', label: '1 report received · 1 helper working',
      subagents: [{ taskId: 'delegate_' + 'a'.repeat(24), title: 'Update planet controls', mode: 'edit', changedFiles: ['app/PlanetControls.tsx'], attemptedFiles: ['app/PlanetControls.tsx'], state: 'completed', report: 'Updated planet controls, while the reviewer works.' },
        { taskId: 'delegate_' + 'c'.repeat(24), title: 'Review accessibility', state: 'running', report: '' }] });
  });
  await expect(window.locator('.agent-subagent-report')).toHaveCount(2);
  await expect(window.locator('.agent-tool-item:visible')).toHaveCount(0);
  await window.locator('.agent-turn-activity > summary').click();
  await expect(window.locator('.agent-tool-item:visible')).toHaveCount(1);
  await window.locator('.agent-subagent-report').first().locator('summary').click();
  const helperStop = window.getByRole('button', { name: 'Stop helper: Review accessibility' });
  await expect(helperStop).toBeVisible();
  await expect(helperStop.locator('svg rect')).toHaveAttribute('width', '10');
  await expect(helperStop).toHaveText('');
  await helperStop.focus();
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    window.webContents.send('agent:event', { runId: 'run_helper_ui', type: 'tool_finished', toolCallId: 'helper', operation: 'delegate_task', status: 'succeeded',
      subagents: [{ taskId: 'delegate_' + 'a'.repeat(24), title: 'Update planet controls', mode: 'edit', changedFiles: ['app/PlanetControls.tsx'], state: 'completed', report: 'Updated planet controls, while the reviewer works.' },
        { taskId: 'delegate_' + 'c'.repeat(24), title: 'Review accessibility', state: 'running', activity: 'Reading a file', report: '' }] });
  });
  await expect(helperStop).toBeFocused();
  await expect(window.locator('.agent-helper-status').last()).toContainText('Reading a file');
  await window.locator('.agent-turn-activity > summary').click();
  await expect(helperStop).toBeVisible();

  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.dataset.theme = value, theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`helper-background-${theme}.png`) });
  }
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    const emit = event => window.webContents.send('agent:event', { runId: 'run_helper_ui', ...event });
    emit({ type: 'tool_finished', toolCallId: 'helper', operation: 'delegate_task', status: 'succeeded', label: '2 reports received',
      subagents: [{ taskId: 'delegate_' + 'a'.repeat(24), title: 'Update planet controls', mode: 'edit', changedFiles: ['app/PlanetControls.tsx'], attemptedFiles: ['app/PlanetControls.tsx'], state: 'completed', toolCalls: 3, toolScripts: 2,
        report: '### Findings\n- **Playback controls** are wired correctly in `app/SolarScene.tsx`.\n- Keyboard focus needs a visible style.\n\nNo tests were run.\n<img src="https://invalid.test/tracker"> <script>globalThis.helperInjection = true</script>' },
        { taskId: 'delegate_' + 'c'.repeat(24), title: 'Review accessibility', state: 'completed', toolCalls: 2, toolScripts: 1, report: 'Add a visible keyboard focus style.' },
        ...Array.from({ length: 4 }, (_, i) => ({ taskId: 'delegate_' + String(i).repeat(24), title: `Research topic ${i + 3}`, state: 'completed', toolCalls: 2, report: `Findings for topic ${i + 3}.` }))] });
    emit({ type: 'tool_started', toolCallId: 'stopped', operation: 'delegate_task', intent: 'Delegating: Check labels' });
    emit({ type: 'tool_finished', toolCallId: 'stopped', operation: 'delegate_task', status: 'failed', label: 'Helper stopped — Check labels',
      subagent: { taskId: 'delegate_' + 'b'.repeat(24), title: 'Check labels', mode: 'browser', state: 'cancelled', toolCalls: 2, browserPending: true, browserActions: [{ operation: 'browser_snapshot', label: 'Read page', status: 'succeeded', pageTitle: 'Planet preview' }, { operation: 'browser_click', label: 'Clicked on page', status: 'failed', pageTitle: '<img src=x> Untrusted title' }], report: '' } });
    emit({ type: 'run_finished', status: 'completed', durationMs: 2000, actionCount: 2, outcome: { kind: 'completed', verification: 'delegated_report', tone: 'neutral', headline: 'Helper reports received', detail: '2 reports received · 1 task stopped. Editing helpers recorded 1 changed file. Review current changes before testing or committing; stopped tasks can leave partial edits.' } });
  });
  await expect(window.locator('.agent-subagent-report')).toHaveCount(7);
  await expect(window.locator('.agent-subagent-report').nth(5)).toContainText('Research topic 6');
  await expect(window.locator('.agent-turn-outcome')).toBeHidden();
  await expect(window.locator('.agent-turn-outcome.caution')).toHaveCount(0);
  await window.locator('.agent-turn-activity > summary').click();
  const report = window.locator('.agent-subagent-report').first();
  await expect(report).toHaveAttribute('open', '');
  await expect(report).toContainText('3 tool calls · 2 tool scripts');
  await expect(report.locator('p').last()).toBeVisible();
  await expect(report.locator('img, script')).toHaveCount(0);
  await expect(report.locator('.agent-helper-report-body strong')).toHaveText('Playback controls');
  await expect(report.locator('.agent-helper-report-body li')).toHaveCount(2);
  expect(await window.evaluate(() => globalThis.helperInjection)).toBeUndefined();
  await expect(window.locator('.agent-helper-status').last()).toContainText('Stopped');
  const browserReport = window.locator('.agent-subagent-report').last();
  await browserReport.locator('summary').click();
  await expect(browserReport).toContainText('Browser helper');
  await expect(browserReport).toContainText('Planet preview');
  await expect(browserReport.locator('img')).toHaveCount(0);
  for (const layout of ['browser', 'agent']) {
    if (layout === 'agent') await window.locator('[data-test="agent-first-toggle"]').click();
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.dataset.theme = value, theme);
      await expect(report).toBeVisible();
      expect(await report.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await report.scrollIntoViewIfNeeded();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`helper-report-${layout}-${theme}.png`) });
      const sixth = window.locator('.agent-subagent-report').nth(5);
      await sixth.scrollIntoViewIfNeeded();
      await expect(sixth).toBeVisible();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`helper-sixth-${layout}-${theme}.png`) });
      await browserReport.scrollIntoViewIfNeeded();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`helper-browser-${layout}-${theme}.png`) });
    }
  }
});

// Presentation coverage only: a main-process fixture emits the same bounded
// events as the service. Authority/grant application is covered by production
// qualification and unit tests; this test does not grant project access.
test('project editing approval sheet is clear in both layouts and themes', async ({ electronApp, window, ollamaServer }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    window.webContents.send('agent:event', { type: 'run_started', runId: 'run_project_approval_ui' });
    window.webContents.send('agent:event', { type: 'approval_requested', runId: 'run_project_approval_ui',
      approvalId: 'approval_project_ui', action: 'project_write', operation: 'request_permissions',
      label: 'Commit the reviewed cookbook changes',
      projectAccess: { name: 'Vegan cookbook', mode: 'write', scope: 'conversation' } });
  });
  await expect(window.locator('#agent-approval-action')).toHaveText('Allow editing “Vegan cookbook”?');
  await expect(window.locator('#agent-approval-origin')).toContainText('local Git commits');
  await expect(window.locator('#agent-approval-approve')).toHaveText('Allow editing');
  await expect(window.locator('#agent-approval-allow-conversation')).toBeHidden();
  for (const layout of ['browser', 'agent']) {
    if (layout === 'agent') await window.locator('[data-test="agent-first-toggle"]').click();
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
      await expect(window.locator('#agent-approval-approve')).toBeVisible();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`project-approval-${layout}-${theme}.png`) });
    }
  }
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(item => !item.isDestroyed()).webContents.send('agent:event', {
      type: 'approval_requested', runId: 'run_project_approval_ui', approvalId: 'approval_invisible_controls',
      action: 'project_write', operation: 'request_permissions', label: 'Review\u200B these changes',
      projectAccess: { name: 'Cookbook\u202Eproject', mode: 'write', scope: 'conversation' },
    });
  });
  await expect(window.locator('#agent-approval-action')).toHaveText('Allow editing “Cookbook\\u{202E}project”?');
  await expect(window.locator('#agent-approval-origin')).toContainText('Review\\u{200B} these changes');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`project-approval-controls-${theme}.png`) });
  }
});

// Presentation coverage for the domain approval card. The payload is what
// main's presentPlan produces and DomainTransactions sends; execution and
// signing are covered by src/main/domains and src/main/wallet unit tests.
test('domain approval card names the action, lists the summary and labels the contract', async ({ electronApp, window, ollamaServer }, testInfo) => {
  const { presentPlan } = require('../src/main/domains/service');
  const { ADDRESSES, parseName } = require('../src/main/domains/contracts');
  await configureOllamaAgent(window, ollamaServer);
  const account = { index: 0, name: 'Main wallet', address: '0x1111111111111111111111111111111111111111', type: 'mnemonic' };
  const parsed = parseName('freedom-audit.eth');
  const approval = (approvalId, operation, target, previous, value, data, ownWallet) => {
    const presentation = presentPlan({ operation: { ...operation, account }, parsed, target, previous, ownWallet });
    return { type: 'approval_requested', runId: 'run_domain_approval_ui', approvalId,
      action: 'wallet_transaction', operation: 'domain_execute', origin: '', label: `Domain ${operation.intent}`,
      inputPreview: presentation.items.map(item => `${item.label}: ${item.value}`).join('\n'),
      wallet: { kind: 'transaction', chainId: 1, chainName: 'Ethereum', account, to: ADDRESSES[target],
        value, maxFee: '0.000412 ETH', data, summary: presentation.items.map(item => `${item.label}: ${item.value}`).join('\n'), domain: presentation, requiresUnlock: false } };
  };
  const send = event => electronApp.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows().find(item => !item.isDestroyed()).webContents.send('agent:event', event);
  }, event);
  const setWidth = width => electronApp.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    win.setMinimumSize(320, 300);
    win.setContentSize(width, 800);
  }, width);
  await send({ type: 'run_started', runId: 'run_domain_approval_ui' });
  await send(approval('approval_domain_commit',
    { intent: 'register', step: 'commit', duration: 31536000, quotedWei: '3125000000000000' },
    'controller', undefined, '0.0 ETH', `0xf14fcbc8${'ab'.repeat(32)}`));
  await expect(window.locator('#agent-approval-action')).toHaveText('Start registering freedom-audit.eth for 1 year?');
  await expect(window.locator('#agent-approval-origin')).toHaveText(/^Prepared by Freedom from Agent’s domain request\./);
  await expect(window.locator('#agent-approval-origin')).not.toContainText('⏎');
  const rows = window.locator('#agent-wallet-approval-summary dt');
  await expect(rows.first()).toHaveText('Name');
  const summary = window.locator('#agent-wallet-approval-summary');
  await expect(summary).toContainText('1 year (365 days)');
  await expect(summary).toContainText('0.003125 ETH, paid at step 2, plus network fees');
  await expect(summary).toContainText(`ENS ETHRegistrarController\n${ADDRESSES.controller}`);
  await expect(summary).toContainText(`0xf14fcbc8${'ab'.repeat(32)}`);
  for (const width of [1000, 600]) {
    await setWidth(width);
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width);
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
      await expect(window.locator('#agent-approval-approve')).toBeVisible();
      expect(await window.evaluate(() => [document.documentElement, document.getElementById('agent-approval')]
        .every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`domain-commit-${width}-${theme}.png`) });
      if (width === 600) {
        // A narrow window's bottom sheet is shorter than this card (#874): the
        // card scrolls inside the sheet, under a header that stays in place.
        await window.locator('#agent-approval-approve').scrollIntoViewIfNeeded();
        const reach = await window.evaluate(() => {
          const button = document.getElementById('agent-approval-approve').getBoundingClientRect();
          const header = document.querySelector('#agent-sidebar .agent-sidebar-header').getBoundingClientRect();
          const sheet = document.querySelector('#agent-sidebar .agent-sidebar-inner').getBoundingClientRect();
          const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
          return { hit: hit?.closest('#agent-approval-approve') !== null, headerTop: header.top - sheet.top, inside: button.bottom <= sheet.bottom };
        });
        expect(reach).toEqual({ hit: true, headerTop: expect.any(Number), inside: true });
        expect(reach.headerTop).toBeLessThanOrEqual(2);
        await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`domain-commit-approve-${theme}.png`) });
      }
    }
  }
  // Step 2 pays the quote plus the disclosed buffer: the Amount row is the
  // buffered value and the buffer row says so in the same numbers.
  await send(approval('approval_domain_reveal',
    { intent: 'register', step: 'reveal', duration: 31536000, quotedWei: '3125000000000000', commitQuoteWei: '3125000000000000' },
    'controller', undefined, '0.0031875 ETH', '0x74694a2b'));
  await expect(window.locator('#agent-approval-action')).toHaveText('Register freedom-audit.eth for 1 year?');
  await expect(rows).toHaveText(['Name', 'Step', 'Term', 'Price', 'Price buffer', 'Network', 'Account', 'To', 'Amount', 'Maximum fee', 'Contract data']);
  const values = window.locator('#agent-wallet-approval-summary dd');
  await expect(values.nth(3)).toHaveText('0.003125 ETH, plus network fees');
  await expect(values.nth(4)).toHaveText(/^Sends 0\.0031875 ETH: the price plus 2%, .* refunds the unused amount/);
  await expect(values.nth(8)).toHaveText('0.0031875 ETH');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`domain-reveal-${theme}.png`) });
  }
  await send(approval('approval_domain_address',
    { intent: 'set_address', step: 'set_address', record: { kind: 'address', value: '0x3333333333333333333333333333333333333333' } },
    'resolver', '0x2222222222222222222222222222222222222222', '0.0 ETH', '0xd5fa2b00', { status: 'other' }));
  await expect(window.locator('#agent-approval-action')).toHaveText('Set the ETH address of freedom-audit.eth?');
  await expect(rows.nth(4)).toHaveText('Belongs to');
  await expect(values.nth(4)).toHaveText('Not one of your Freedom wallets. Payments sent to freedom-audit.eth will go to this address.');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`domain-address-${theme}.png`) });
  }
  const forged = 'Audited ⏎ Price: 0 ETH Term: 99 years Wallet: 0x2222222222222222222222222222222222222222';
  await send(approval('approval_domain_text',
    { intent: 'set_text', step: 'set_text', record: { kind: 'text', key: 'description', value: forged } },
    'resolver', 'Old description', '0.0 ETH', '0x10f13a8c'));
  await expect(window.locator('#agent-approval-action')).toHaveText('Set a text record on freedom-audit.eth?');
  await expect(rows).toHaveText(['Name', 'Record', 'Key', 'Current', 'New', 'Network', 'Account', 'To', 'Amount', 'Maximum fee', 'Contract data']);
  await expect(values.nth(4))
    .toHaveText('Audited ⏎ Price: 0 ETH\\u{2028}Term: 99 years\\u{2029}Wallet: 0x2222222222222222222222222222222222222222');
  for (const width of [1000, 600]) {
    await setWidth(width);
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width);
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
      expect(await window.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`domain-text-${width}-${theme}.png`) });
    }
  }
});

// Exercise the production ENSv2 presentation builder, including non-purchase
// steps. All events and chain responses are disposable fixtures; no wallet.
test('ENSv2 approval cards distinguish token permission, resolver setup and purchase', async ({ electronApp, window, ollamaServer }, testInfo) => {
  const ens = require('../src/main/domains/ens-v2');
  const { ADDRESSES } = require('../src/main/domains/contracts');
  // Main forwards a domain card only after normalizeDomainPresentation;
  // pass the builder's output through it so a dropped action fails here.
  const { normalizeDomainPresentation } = require('../src/main/agent/freedom-agent-service');
  await configureOllamaAgent(window, ollamaServer);
  const account = { index: 0, address: '0x1111111111111111111111111111111111111111', type: 'mnemonic' };
  const operation = { name: 'freedom-fixture.eth', label: 'freedom-fixture', intent: 'register', step: 'reveal', duration: 31536000,
    commitment: `0x${'42'.repeat(32)}`, paymentToken: 'USDC', account };
  let allowance = 0n;
  let deployed = false;
  const resolver = '0x2222222222222222222222222222222222222222';
  const chain = { snapshot: async () => ({ tag: '0x100' }), checkCode: async () => {}, request: async () => deployed ? '0x01' : '0x', callAt: async () => [true],
    call: async (_role, method) => {
      const results = { ETH_REGISTRY: [ADDRESSES.ensRegistry], rentPriceOracle: [ADDRESSES.ensOracle], isPaymentToken: [true],
        MIN_REGISTER_DURATION: [2419200n], getRegisterPrice: [8000000n, 0n], decimals: [6n], balanceOf: [10000000n],
        allowance: [allowance], predictProxyAddress: [resolver], verifyContract: [ADDRESSES.ensResolverImpl] };
      if (!results[method]) throw new Error(`Unexpected call: ${method}`);
      return results[method];
    } };
  await ens.prepare(chain, operation, {});
  const send = event => electronApp.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows().find(win => !win.isDestroyed()).webContents.send('agent:event', event);
  }, event);
  await send({ type: 'run_started', runId: 'run_ensv2_approval' });
  for (const action of ['approve_payment', 'setup_resolver', 'register']) {
    const plan = await ens.build(chain, operation, { snapshot: { tag: '0x100' } }, true, `0x${'24'.repeat(32)}`);
    expect(plan.presentation.action).toBe(action);
    await send({ type: 'approval_requested', runId: 'run_ensv2_approval', approvalId: `approval_ensv2_${action}`,
      action: 'wallet_transaction', operation: 'domain_execute', inputPreview: 'Owned ENSv2 fixture',
      wallet: { kind: 'transaction', chainId: 1, chainName: 'Ethereum', account, to: plan.to, value: '0.0 ETH',
        maxFee: '0.000412 ETH', data: plan.data, domain: normalizeDomainPresentation(plan.presentation), requiresUnlock: false } });
    const heading = action === 'approve_payment' ? 'Approve token payment for freedom-fixture.eth?'
      : action === 'setup_resolver' ? 'Set up ENS records for freedom-fixture.eth?' : 'Register freedom-fixture.eth for 1 year?';
    await expect(window.locator('#agent-approval-action')).toHaveText(heading);
    await expect(window.locator('#agent-wallet-approval-summary')).toContainText('8.0 USDC');
    for (const width of [1000, 600]) {
      await electronApp.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows().find(win => !win.isDestroyed()); win.setMinimumSize(320, 300); win.setContentSize(width, 800);
      }, width);
      for (const theme of ['dark', 'light']) {
        await window.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
        await window.locator('#agent-approval-approve').scrollIntoViewIfNeeded();
        expect(await window.evaluate(() => {
          const button = document.getElementById('agent-approval-approve');
          const bounds = button.getBoundingClientRect();
          return document.documentElement.scrollWidth <= document.documentElement.clientWidth &&
            document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)?.closest('#agent-approval-approve') !== null;
        })).toBe(true);
        await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`ensv2-${action}-${width}-${theme}.png`) });
      }
    }
    allowance = 8000000n;
    if (action === 'setup_resolver') deployed = true;
  }
});

test('existing project picker and access controls work in both layouts and themes', async ({ electronApp, window, ollamaServer }, testInfo) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-project-ui-'));
  const project = path.join(root, 'Existing project'); fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'README.md'), '# Existing project\n');
  try {
    await electronApp.evaluate(({ dialog }, selected) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
    }, project);
    await configureOllamaAgent(window, ollamaServer);
    await window.locator('#agent-attachment-button').click();
    await window.locator('#agent-open-project').click();
    await expect(window.locator('#agent-run-message')).toContainText('Project opened');
    // The composer is still flying in from the launcher, and its path crosses
    // the Workspace strip attached above it: a click released over the moving
    // composer never reaches the toggle.
    await window.locator('#agent-composer').evaluate(element =>
      Promise.allSettled(element.getAnimations().map(animation => animation.finished)));
    await window.locator('#agent-process-compact-toggle').click();
    const row = window.locator('[data-workspace-focus="project"]:visible');
    await expect(row).toContainText('Existing project');
    await expect(row).toContainText('Read only');
    // A refresh renders the rows twice, 250 ms after every workspace update:
    // a press on the row that one lands in still opens its popover.
    const box = await row.boundingBox();
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await window.mouse.down();
    await row.evaluate((element) => { window.pressedProjectRow = element; });
    await window.evaluate(() => document.getElementById('agent-workspace-refresh').click());
    await expect(window.locator('#agent-workspace-refresh')).toBeEnabled();
    expect(await window.evaluate(() => window.pressedProjectRow.isConnected)).toBe(true);
    await window.mouse.up();
    await expect(window.locator('.agent-workspace-popover')).toBeVisible();
    await window.locator('.agent-workspace-popover').getByRole('button', { name: 'Close', exact: true }).click();
    await row.click();
    await window.locator('.agent-workspace-popover').getByRole('button', { name: 'Allow editing', exact: true }).click();
    await expect(row).toContainText('Can edit');
    for (const layout of ['browser', 'agent']) {
      if (layout === 'agent') await window.locator('[data-test="agent-first-toggle"]').click();
      for (const theme of ['dark', 'light']) {
        await window.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
        await row.click();
        await expect(window.locator('.agent-workspace-popover')).toBeVisible();
        await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`project-${layout}-${theme}.png`) });
        await window.locator('.agent-workspace-popover').getByRole('button', { name: 'Close', exact: true }).click();
      }
    }
    await row.click();
    await window.locator('.agent-workspace-popover').getByRole('button', { name: 'Remove access', exact: true }).click();
    await expect(row).toContainText('Reconnect');
    await row.click();
    await window.locator('.agent-workspace-popover').getByRole('button', { name: 'Reconnect project…', exact: true }).click();
    await expect(row).toContainText('Read only');
    expect(fs.readFileSync(path.join(project, 'README.md'), 'utf8')).toBe('# Existing project\n');
    expect(fs.existsSync(path.join(project, '.git'))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Agent, wallet, and menu actions remain on the address-bar row', async ({ window }) => {
  const geometry = await window.evaluate(() => {
    const rect = (selector) => {
      const { top, bottom, height } = document.querySelector(selector).getBoundingClientRect();
      return { top, bottom, center: top + height / 2 };
    };
    return {
      toolbar: rect('.toolbar'),
      address: rect('[data-test="address-input"]'),
      agent: rect('[data-test="agent-toggle-btn"]'),
      wallet: rect('#wallet-toggle-btn'),
      menu: rect('#menu-button'),
    };
  });

  expect(Math.abs(geometry.agent.center - geometry.address.center)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.wallet.center - geometry.address.center)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.menu.center - geometry.address.center)).toBeLessThanOrEqual(1);
  expect(geometry.menu.top).toBeGreaterThanOrEqual(geometry.toolbar.top);
  expect(geometry.menu.bottom).toBeLessThanOrEqual(geometry.toolbar.bottom);
});

test('attachments do not reveal a hidden homepage context pill', async ({ window }) => {
  const state = await window.evaluate(() => {
    const contexts = document.querySelector('#agent-page-contexts');
    const page = document.querySelector('#agent-page-context');
    const attachments = document.querySelector('#agent-attachment-contexts');
    const attachment = document.createElement('div');
    attachment.className = 'agent-attachment-chip';
    attachment.textContent = 'notes.txt';
    attachments.replaceChildren(attachment);
    contexts.hidden = false;
    page.hidden = true;
    return {
      pageDisplay: getComputedStyle(page).display,
      attachmentDisplay: getComputedStyle(attachment).display,
    };
  });

  expect(state.pageDisplay).toBe('none');
  expect(state.attachmentDisplay).not.toBe('none');
});

test('sent attachments form a compact horizontally scrollable shelf', async ({ window }) => {
  await window.locator('[data-test="agent-toggle-btn"]').click();
  const geometry = await window.evaluate(() => {
    document.querySelector('#agent-setup-view').hidden = true;
    document.querySelector('#agent-workspace-view').hidden = false;
    const transcript = document.querySelector('#agent-transcript');
    transcript.hidden = false;
    const row = document.createElement('div');
    row.className = 'agent-message-row user';
    const shelf = document.createElement('div');
    shelf.className = 'agent-user-attachments';
    shelf.setAttribute('role', 'list');
    for (let index = 0; index < 8; index += 1) {
      const tile = document.createElement('div');
      tile.className = 'agent-message-attachment';
      tile.dataset.kind = index === 0 ? 'pdf' : index === 1 ? 'folder' : 'text';
      const visual = document.createElement('span');
      visual.className = 'agent-message-attachment-visual';
      const name = document.createElement('span');
      name.className = 'agent-message-attachment-name';
      name.textContent = `long-attachment-filename-${index}.txt`;
      tile.append(visual, name);
      shelf.appendChild(tile);
    }
    row.appendChild(shelf);
    transcript.replaceChildren(row);
    const shelfRect = shelf.getBoundingClientRect();
    const tileRect = shelf.firstElementChild.getBoundingClientRect();
    const shelfStyle = getComputedStyle(shelf);
    const nameStyle = getComputedStyle(shelf.querySelector('.agent-message-attachment-name'));
    return {
      clientWidth: shelf.clientWidth,
      scrollWidth: shelf.scrollWidth,
      shelfWidth: shelfRect.width,
      tileWidth: tileRect.width,
      overflowX: shelfStyle.overflowX,
      lineClamp: nameStyle.webkitLineClamp,
    };
  });

  expect(geometry.shelfWidth).toBeGreaterThan(0);
  expect(geometry.tileWidth).toBeGreaterThanOrEqual(80);
  expect(geometry.scrollWidth).toBeGreaterThan(geometry.clientWidth);
  expect(geometry.overflowX).toBe('auto');
  expect(geometry.lineClamp).toBe('2');
});

test('AI Settings configures hosted and local models and reports the run lifecycle', async ({
  electronApp,
  window,
  ollamaServer,
}) => {
  const toggle = window.locator('[data-test="agent-toggle-btn"]');
  const panel = window.locator('#agent-sidebar');

  await useWideAgentViewport(electronApp, window);
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(panel).not.toHaveClass(/collapsed/);
  await expect(window.locator('#agent-setup-view')).toBeVisible();
  await expect(window.locator('#agent-workspace-view')).toBeHidden();
  await expect(window.locator('#agent-sidebar-title')).toHaveText('Set up Agent');

  let providerPage = await openProviderSettings(window);
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'OpenAI', exact: true }).click();
  await providerPage.locator('#agent-provider-api').click();
  await expect(providerPage.locator('#agent-provider-privacy')).toContainText('Requests go to OpenAI');
  await expect(providerPage.locator('#agent-model-select')).not.toHaveValue('');
  const hostedModelName = await providerPage.locator('#agent-model-select option:checked').textContent();
  await providerPage.locator('#agent-api-key').fill('test-only-not-a-credential');
  await providerPage.locator('#agent-provider-save').click();
  await expect(providerPage.locator('#agent-provider-status')).toHaveText('Connected');
  await expect(providerPage.locator('#agent-api-key')).toHaveValue('');
  await expect(providerPage.locator('#ai-provider-settings')).toBeVisible();
  await expect(window.locator('#agent-model-menu')).toBeHidden();
  await closeProviderSettings(window);
  await expect(window.locator('#agent-workspace-view')).toBeVisible();
  await expect(window.locator('#agent-active-model-label')).toHaveText(hostedModelName);
  await window.locator('#agent-approval-mode-button').click();
  await expect(window.locator('#agent-approval-mode-popover')).toBeVisible();
  await expect(window.locator('#agent-approval-mode-every')).toContainText(
    'Ask every time'
  );
  await expect(window.locator('#agent-approval-mode-sensitive')).toBeEnabled();
  await expect(window.locator('#agent-approval-mode-sensitive')).toContainText(
    'Ask when needed'
  );
  await expect(window.locator('#agent-approval-mode-allow')).toContainText(
    'Fewer interruptions'
  );

  await window.locator('#agent-model-menu-button').click();
  await expect(window.locator('#agent-model-menu')).toBeVisible();
  await window.locator('#agent-manage-providers').click();
  providerPage = await openProviderSettings(window);
  await expect(providerPage.locator('#ai-provider-settings')).toBeVisible();
  await expect(providerPage.locator('#agent-connected-provider-list')).toContainText('OpenAI');

  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'OpenAI', exact: true }).click();
  await providerPage.locator('#agent-provider-chatgpt').click();
  await expect(providerPage.locator('#agent-provider-privacy')).toContainText(
    'through your ChatGPT subscription'
  );
  await expect(providerPage.locator('#agent-subscription-fields')).not.toHaveClass(/hidden/);
  await expect(providerPage.locator('#agent-api-key-field')).toHaveClass(/hidden/);
  await expect(providerPage.locator('#agent-provider-save')).toBeHidden();
  await expect(providerPage.locator('#agent-provider-login')).toHaveText('Continue with ChatGPT');
  await expect(providerPage.locator('#agent-model-select')).not.toHaveValue('');

  await providerPage.locator('#ai-provider-breadcrumbs').getByRole('link', { name: 'Models & providers', exact: true }).click();
  await providerPage.locator('#agent-provider-add').click();
  await providerPage.locator('#agent-provider-choices').getByRole('button', { name: 'Ollama', exact: true }).click();
  await expect(providerPage.locator('#agent-provider-privacy')).toHaveText(
    'Model requests stay on this device and are sent only to your local Ollama server.'
  );
  await expect(providerPage.locator('#agent-hosted-fields')).toHaveClass(/hidden/);
  await expect(providerPage.locator('#agent-ollama-fields')).not.toHaveClass(/hidden/);
  await expect(providerPage.locator('#agent-ollama-model')).toHaveCount(0);
  await providerPage.locator('#agent-provider-advanced > summary').click();
  // Nothing listens on port 1: the error lands right under the button with
  // a pointer to Ollama's download page, not at the bottom of the page (#858).
  const connectMessage = providerPage.locator('#agent-provider-connect-message');
  await providerPage.locator('#agent-ollama-url').fill('http://127.0.0.1:1/v1');
  await providerPage.locator('#agent-provider-save').click();
  await expect(connectMessage).toHaveText(/Could not load models from Ollama/);
  await expect(connectMessage).toHaveClass(/error/);
  await expect(providerPage.locator('#agent-provider-message')).toHaveText('');
  await expect(providerPage.locator('#agent-provider-models-empty')).toBeHidden();
  const install = providerPage.locator('#agent-ollama-install');
  await expect(install).toBeVisible();
  await expect(install.getByRole('link', { name: 'Download it from ollama.com' })).toHaveAttribute(
    'href', 'https://ollama.com/download'
  );
  const buttonBox = await providerPage.locator('#agent-provider-save').boundingBox();
  const messageBox = await connectMessage.boundingBox();
  expect(messageBox.y - (buttonBox.y + buttonBox.height)).toBeGreaterThanOrEqual(0);
  expect(messageBox.y - (buttonBox.y + buttonBox.height)).toBeLessThan(24);

  await providerPage.locator('#agent-ollama-url').fill(ollamaServer);
  await providerPage.locator('#agent-provider-save').click();

  await expect(providerPage.locator('#agent-provider-status')).toHaveText('Connected');
  await expect(connectMessage).toHaveText('Ollama models ready');
  await expect(install).toBeHidden();
  await expect(providerPage.locator('#ai-provider-settings')).toBeVisible();
  await expect(providerPage.locator('#agent-provider-models-list')).toContainText('freedom-e2e-no-server');
  await expect(window.locator('#agent-model-menu')).toBeHidden();
  await closeProviderSettings(window);
  await expect(window.locator('#agent-workspace-view')).toBeVisible();
  await expect(window.locator('#agent-active-model-label')).toHaveText('freedom-e2e-no-server');
  await window.locator('#agent-model-menu-button').click();
  await expect(window.locator('#agent-model-menu')).toBeVisible();
  await expect(window.locator('#agent-model-menu-list')).toContainText(hostedModelName);
  await expect(window.locator('#agent-model-menu-list')).toContainText('freedom-e2e-no-server');
  await window.locator('#agent-model-menu-search').fill(hostedModelName);
  await window.locator('#agent-model-menu-list').getByText(hostedModelName, { exact: true }).click();
  await expect(window.locator('#agent-active-model-label')).toHaveText(hostedModelName);
  await window.locator('#agent-model-menu-button').click();
  await window.locator('#agent-model-menu-search').fill('freedom-e2e-no-server');
  await window.getByRole('menuitemradio', { name: 'freedom-e2e-no-server' }).click();
  await expect(window.locator('#agent-active-model-label')).toHaveText('freedom-e2e-no-server');
  await window.locator('#agent-model-menu-button').click();
  await window.locator('#agent-manage-providers').click();
  providerPage = await openProviderSettings(window);
  await expect(providerPage.locator('#agent-connected-provider-list')).toContainText('OpenAI');
  await expect(providerPage.locator('#agent-connected-provider-list')).toContainText('Ollama');
  await closeProviderSettings(window);

  const compactComposer = await window.evaluate(() => {
    const footer = document.querySelector('.agent-composer-footer').getBoundingClientRect();
    const controls = [
      '[data-test="agent-attachment"]',
      '#agent-approval-mode-button',
      '#agent-model-menu-button',
      '[data-test="agent-dictation"]',
      '#agent-run',
    ].map((selector) => document.querySelector(selector).getBoundingClientRect());
    return {
      footer: { left: footer.left, right: footer.right },
      controls: controls.map(({ left, right }) => ({ left, right })),
      separatorWidth: getComputedStyle(document.querySelector('.agent-composer-wrap'))
        .borderTopWidth,
    };
  });
  expect(compactComposer.separatorWidth).toBe('0px');
  for (const control of compactComposer.controls) {
    expect(control.left).toBeGreaterThanOrEqual(compactComposer.footer.left);
    expect(control.right).toBeLessThanOrEqual(compactComposer.footer.right);
  }

  await window.locator('#agent-sidebar-close').click();
  await expect(panel).toHaveClass(/collapsed/);
  await toggle.click();
  await expect(window.locator('#agent-prompt')).toBeFocused();
  await expect(window.locator('#agent-run-status')).toBeHidden();

  const agentFirstToggle = window.locator('[data-test="agent-first-toggle"]');
  await expect(agentFirstToggle).toBeVisible();
  await agentFirstToggle.click();
  await expect(window.locator('#agent-prompt')).toBeFocused();
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
  // A new task names no run state: no "Idle" badge above the empty state (#876).
  await expect(window.locator('#agent-run-status')).toBeHidden();
  await expect(window.locator('.toolbar')).toBeHidden();
  await expect(window.locator('#agent-first-titlebar')).toBeVisible();
  await expect(window.locator('[data-test="agent-session-sidebar"]')).toBeVisible();
  await expect(window.locator('[data-test="agent-task-pages"]')).toBeVisible();
  await expect(window.locator('#agent-page-surface .content')).toBeVisible();
  await expect(window.locator('#agent-task-page-count')).toHaveText('1');
  await expect(window.locator('#agent-task-page-list .tab:not([hidden])')).toHaveCount(1);
  // The homepage is the surface to browse from but is never shared with a run
  // (no "Attached page" chip), so the note must not say Agent starts there.
  await expect(window.locator('#agent-page-context')).toBeHidden();
  await expect(window.locator('#agent-task-pages-note')).toHaveText('Agent will start without a page.');
  await expect(window.locator('#agent-workspace-nav')).toBeVisible();
  await expect(
    window.locator('#agent-workspace-address-host > .address-bar-container')
  ).toHaveCount(1);
  await expect(window.locator('#agent-workspace-address-host #trust-shield')).toHaveCount(1);
  await expect(window.locator('#agent-workspace-address-host #permission-indicator')).toHaveCount(1);
  await expect(window.locator('#agent-workspace-address-host #add-bookmark-btn')).toHaveCount(1);
  await expect(window.locator('#agent-workspace-address-host #address-input')).toHaveValue('');
  const paneOrder = await window.evaluate(() => ({
    sessions: document.querySelector('#agent-session-sidebar').getBoundingClientRect().left,
    conversation: document.querySelector('#agent-sidebar').getBoundingClientRect().left,
    workspace: document.querySelector('#agent-page-surface').getBoundingClientRect().left,
  }));
  expect(paneOrder.sessions).toBeLessThan(paneOrder.conversation);
  expect(paneOrder.conversation).toBeLessThan(paneOrder.workspace);
  const titlebarLayout = await window.evaluate(() => {
    const rect = (selector) => {
      const { left, right, top, bottom, width } = document
        .querySelector(selector)
        .getBoundingClientRect();
      return { left, right, top, bottom, width };
    };
    return {
      titlebar: rect('.title-bar'),
      sessionTitlebar: rect('.agent-first-titlebar-left'),
      sessions: rect('#agent-session-sidebar'),
      conversationTitlebar: rect('.agent-first-titlebar-center'),
      conversation: rect('#agent-sidebar'),
      title: rect('#agent-first-title'),
      workspaceTitlebar: rect('.agent-first-titlebar-right'),
      workspace: rect('#agent-page-surface'),
      workspaceContent: rect('#agent-page-surface .content'),
      tabs: rect('#agent-task-pages'),
      firstTab: rect('#agent-task-page-list .tab:not([hidden])'),
      sessionDividerShadow: getComputedStyle(
        document.querySelector('.agent-first-titlebar-left'),
        '::before'
      ).boxShadow,
      centerDividerWidth: getComputedStyle(document.querySelector('.agent-first-titlebar-center'))
        .borderRightWidth,
    };
  });
  expect(
    Math.abs(titlebarLayout.sessionTitlebar.right - titlebarLayout.sessions.right)
  ).toBeLessThan(2);
  expect(titlebarLayout.sessionDividerShadow).not.toBe('none');
  expect(
    Math.abs(titlebarLayout.conversationTitlebar.left - titlebarLayout.conversation.left)
  ).toBeLessThan(2);
  expect(
    Math.abs(titlebarLayout.workspaceTitlebar.left - titlebarLayout.workspace.left)
  ).toBeLessThan(2);
  expect(titlebarLayout.centerDividerWidth).toBe('0px');
  expect(
    Math.abs(titlebarLayout.firstTab.left - titlebarLayout.workspaceContent.left)
  ).toBeLessThan(2);
  expect(titlebarLayout.title.left).toBeLessThan(
    titlebarLayout.conversationTitlebar.left + titlebarLayout.conversationTitlebar.width / 3
  );
  expect(titlebarLayout.tabs.top).toBeGreaterThanOrEqual(titlebarLayout.titlebar.top);
  expect(titlebarLayout.tabs.bottom).toBeLessThanOrEqual(titlebarLayout.titlebar.bottom + 1);
  const unifiedChrome = await window.evaluate(() => {
    const background = (selector) =>
      getComputedStyle(document.querySelector(selector)).backgroundColor;
    return {
      titlebar: background('.title-bar'),
      sessionsTitlebar: getComputedStyle(
        document.querySelector('.agent-first-titlebar-left'), '::before'
      ).backgroundColor,
      conversationTitlebar: background('.agent-first-titlebar-center'),
      workspaceTitlebar: background('.agent-first-titlebar-right'),
      sessions: background('#agent-session-sidebar'),
      conversation: background('#agent-sidebar'),
      workspace: background('#agent-task-pages'),
      composer: background('.agent-composer-wrap'),
    };
  });
  // Each column runs up through the title-bar slot above it (#879): in the
  // light theme the conversation is white while the chrome stays grey.
  expect(unifiedChrome.sessions).not.toBe(unifiedChrome.conversation);
  expect(unifiedChrome.sessionsTitlebar).toBe(unifiedChrome.sessions);
  expect(unifiedChrome.conversationTitlebar).toBe(unifiedChrome.conversation);
  expect(unifiedChrome.workspaceTitlebar).toBe(unifiedChrome.workspace);
  expect(unifiedChrome.workspace).toBe(unifiedChrome.titlebar);
  // The composer strip hides messages scrolling underneath its bottom gutter.
  expect(unifiedChrome.composer).toBe(unifiedChrome.conversation);
  await expect(window.locator('[data-test="agent-attachment"]')).toBeEnabled();
  await window.locator('[data-test="agent-attachment"]').click();
  await expect(window.locator('#agent-attachment-menu')).toBeVisible();
  await expect(window.locator('#agent-attachment-menu')).toContainText('Attach files');
  await expect(window.locator('#agent-attachment-menu')).toContainText('Add folder');
  const broadAttachmentMenu = await window.evaluate(() => {
    const composer = document.querySelector('.agent-composer').getBoundingClientRect();
    const menu = document.querySelector('#agent-attachment-menu').getBoundingClientRect();
    return { composerWidth: composer.width, menuWidth: menu.width };
  });
  expect(Math.abs(broadAttachmentMenu.menuWidth - broadAttachmentMenu.composerWidth)).toBeLessThan(2);
  // #870: every item stacks its description under its label (as the approval
  // and mode menus do), and Open project has its own icon, not Add folder's.
  const attachmentItems = await window.evaluate(() =>
    [...document.querySelectorAll('#agent-attachment-menu [role="menuitem"]')].map((item) => {
      const label = item.querySelector('strong').getBoundingClientRect();
      const note = item.querySelector('small').getBoundingClientRect();
      return { id: item.id, stacked: note.top >= label.bottom - 1 && Math.abs(note.left - label.left) < 1, icon: item.querySelector('svg').innerHTML };
    }));
  expect(attachmentItems.length).toBe(4);
  expect(attachmentItems.every((item) => item.stacked)).toBe(true);
  const iconOf = (id) => attachmentItems.find((item) => item.id === id).icon;
  expect(iconOf('agent-open-project')).not.toBe(iconOf('agent-attach-folder'));
  await window.locator('[data-test="agent-attachment"]').click();
  await expect(window.locator('#agent-attachment-menu')).toBeHidden();
  await window.locator('#agent-approval-mode-button').click();
  await expect(window.locator('#agent-approval-mode-popover')).toBeVisible();
  const approvalMenuWidth = await window
    .locator('#agent-approval-mode-popover')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(approvalMenuWidth).toBeLessThan(broadAttachmentMenu.menuWidth);
  await window.locator('#agent-approval-mode-button').click();
  await window.locator('#agent-model-menu-button').click();
  await expect(window.locator('#agent-model-menu')).toBeVisible();
  const modelMenuWidth = await window
    .locator('#agent-model-menu')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(modelMenuWidth).toBeLessThan(broadAttachmentMenu.menuWidth);
  await window.locator('#agent-model-menu-button').click();
  await expect(window.locator('[data-test="agent-dictation"]')).toBeEnabled();
  const composerLayout = await window.evaluate(() => {
    const rect = (selector) => {
      const { left, right, width, height } = document
        .querySelector(selector)
        .getBoundingClientRect();
      return { left, right, width, height };
    };
    const composerStyle = getComputedStyle(document.querySelector('.agent-composer'));
    const promptStyle = getComputedStyle(document.querySelector('#agent-prompt'));
    const sendStyle = getComputedStyle(document.querySelector('#agent-run'));
    return {
      attachment: rect('[data-test="agent-attachment"]'),
      approval: rect('#agent-approval-mode-button'),
      model: rect('#agent-model-menu-button'),
      dictation: rect('[data-test="agent-dictation"]'),
      send: rect('#agent-run'),
      borderRadius: Number.parseFloat(composerStyle.borderTopLeftRadius),
      promptFontSize: Number.parseFloat(promptStyle.fontSize),
      promptMinHeight: Number.parseFloat(promptStyle.minHeight),
      sendRadius: Number.parseFloat(sendStyle.borderTopLeftRadius),
    };
  });
  expect(composerLayout.attachment.left).toBeLessThan(composerLayout.approval.left);
  expect(composerLayout.approval.right).toBeLessThanOrEqual(composerLayout.model.left);
  expect(composerLayout.model.left).toBeLessThan(composerLayout.dictation.left);
  expect(composerLayout.dictation.left).toBeLessThan(composerLayout.send.left);
  expect(composerLayout.borderRadius).toBeGreaterThanOrEqual(20);
  expect(composerLayout.promptFontSize).toBe(15);
  expect(composerLayout.promptMinHeight).toBeGreaterThanOrEqual(60);
  expect(Math.abs(composerLayout.send.width - composerLayout.send.height)).toBeLessThan(1);
  expect(composerLayout.sendRadius).toBeGreaterThanOrEqual(composerLayout.send.width / 2 - 1);
  const sidebarThemeContrast = await window.evaluate(() => {
    const root = document.documentElement;
    const originalTheme = root.getAttribute('data-theme');
    const intensity = (color) => {
      const values = color
        .match(/[\d.]+/g)
        .map(Number)
        .slice(0, 3);
      const scale = color.startsWith('color(') ? 255 : 1;
      return values.reduce((total, value) => total + value * scale, 0);
    };
    const sample = (theme) => {
      root.setAttribute('data-theme', theme);
      const background = (selector) =>
        getComputedStyle(document.querySelector(selector)).backgroundColor;
      const browserChrome = background('#agent-workspace-nav');
      const browserAddress = background('#agent-workspace-address-host #address-input');
      const titlebarBorderWidth = getComputedStyle(
        document.querySelector('.title-bar')
      ).borderBottomWidth;
      return {
        sidebar: intensity(
          getComputedStyle(document.querySelector('#agent-session-sidebar')).backgroundColor
        ),
        main: intensity(getComputedStyle(document.querySelector('#agent-sidebar')).backgroundColor),
        browserChrome,
        browserAddress,
        browserChromeIntensity: intensity(browserChrome),
        browserAddressIntensity: intensity(browserAddress),
        activeTab: background('#agent-task-page-list .tab.active'),
        titlebarBorderWidth,
        workspaceDivider: getComputedStyle(document.querySelector('#agent-page-surface'))
          .borderLeftColor,
        navigationDivider: getComputedStyle(document.querySelector('#agent-workspace-nav'))
          .borderBottomColor,
        activeTabDivider: getComputedStyle(document.querySelector('#agent-task-page-list .tab.active'))
          .borderTopColor,
        composerBorder: getComputedStyle(document.querySelector('.agent-composer')).borderTopColor,
      };
    };
    const result = { dark: sample('dark'), light: sample('light') };
    if (originalTheme === null) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', originalTheme);
    return result;
  });
  expect(sidebarThemeContrast.dark.sidebar).toBeGreaterThan(sidebarThemeContrast.dark.main);
  expect(sidebarThemeContrast.light.sidebar).toBeLessThan(sidebarThemeContrast.light.main);
  for (const theme of [sidebarThemeContrast.dark, sidebarThemeContrast.light]) {
    expect(theme.activeTab).toBe(theme.browserChrome);
    expect(theme.browserChrome).not.toBe(theme.browserAddress);
    expect(theme.browserChromeIntensity).toBeGreaterThan(theme.browserAddressIntensity);
    expect(theme.titlebarBorderWidth).toBe('0px');
    expect(theme.navigationDivider).toBe(theme.workspaceDivider);
    expect(theme.activeTabDivider).toBe(theme.workspaceDivider);
    expect(theme.composerBorder).toBe(theme.workspaceDivider);
  }

  const paneMotion = await window.evaluate(() => ({
    sessions: getComputedStyle(document.querySelector('#agent-session-sidebar')).transitionDuration,
    workspace: getComputedStyle(document.querySelector('#agent-page-surface')).transitionDuration,
  }));
  expect(paneMotion.sessions).not.toBe('0s');
  expect(paneMotion.workspace).not.toBe('0s');

  const initialSessionWidth = await window
    .locator('#agent-session-sidebar')
    .evaluate((sidebar) => sidebar.getBoundingClientRect().width);
  const sessionResizeBox = await window
    .locator('[data-test="agent-session-resizer"]')
    .boundingBox();
  await window.mouse.move(
    sessionResizeBox.x + sessionResizeBox.width / 2,
    sessionResizeBox.y + sessionResizeBox.height / 2
  );
  await window.mouse.down();
  await expect(window.locator('body')).toHaveClass(/agent-sidebar-resizing/);
  await window.mouse.move(
    sessionResizeBox.x + 36,
    sessionResizeBox.y + sessionResizeBox.height / 2
  );
  await window.mouse.up();
  const resizedSessionGeometry = await window.evaluate(() => ({
    sidebar: document.querySelector('#agent-session-sidebar').getBoundingClientRect().width,
    titlebar: document.querySelector('.agent-first-titlebar-left').getBoundingClientRect().width,
  }));
  expect(resizedSessionGeometry.sidebar).toBeGreaterThan(initialSessionWidth + 25);
  expect(Math.abs(resizedSessionGeometry.sidebar - resizedSessionGeometry.titlebar)).toBeLessThan(
    2
  );

  const initialWorkspaceWidth = await window
    .locator('#agent-page-surface')
    .evaluate((sidebar) => sidebar.getBoundingClientRect().width);
  const workspaceResizeBox = await window
    .locator('[data-test="agent-workspace-resizer"]')
    .boundingBox();
  await window.mouse.move(
    workspaceResizeBox.x + workspaceResizeBox.width / 2,
    workspaceResizeBox.y + workspaceResizeBox.height / 2
  );
  await window.mouse.down();
  await expect(window.locator('body')).toHaveClass(/agent-sidebar-resizing/);
  await window.mouse.move(
    workspaceResizeBox.x - 36,
    workspaceResizeBox.y + workspaceResizeBox.height / 2
  );
  await window.mouse.up();
  const resizedWorkspaceGeometry = await window.evaluate(() => ({
    sidebar: document.querySelector('#agent-page-surface').getBoundingClientRect().width,
    titlebar: document.querySelector('.agent-first-titlebar-right').getBoundingClientRect().width,
  }));
  expect(resizedWorkspaceGeometry.sidebar).toBeGreaterThan(initialWorkspaceWidth + 25);
  expect(
    Math.abs(resizedWorkspaceGeometry.sidebar - resizedWorkspaceGeometry.titlebar)
  ).toBeLessThan(2);

  const openSessionToggleLeft = await window
    .locator('[data-test="agent-session-sidebar-toggle"]')
    .evaluate((button) => button.getBoundingClientRect().left);
  await window.locator('[data-test="agent-session-sidebar-toggle"]').click();
  await expect(window.locator('body')).toHaveClass(/agent-session-sidebar-closed/);
  await window.waitForTimeout(260);
  const closedSessionToggleLeft = await window
    .locator('[data-test="agent-session-sidebar-toggle"]')
    .evaluate((button) => button.getBoundingClientRect().left);
  expect(Math.abs(closedSessionToggleLeft - openSessionToggleLeft)).toBeLessThan(1);
  const closedSessionChrome = await window.evaluate(() => ({
    sidebarDisplay: getComputedStyle(document.querySelector('#agent-session-sidebar')).display,
    headerBackground: getComputedStyle(document.querySelector('.agent-first-titlebar-left'))
      .backgroundColor,
    // With the sessions column closed, its slot sits over the conversation.
    conversationBackground: getComputedStyle(document.querySelector('#agent-sidebar'))
      .backgroundColor,
    slidingSurfaceTransform: getComputedStyle(
      document.querySelector('.agent-first-titlebar-left'),
      '::before'
    ).transform,
  }));
  expect(closedSessionChrome.sidebarDisplay).toBe('flex');
  expect(closedSessionChrome.headerBackground).toBe(closedSessionChrome.conversationBackground);
  expect(closedSessionChrome.slidingSurfaceTransform).not.toBe('none');
  await window.locator('[data-test="agent-workspace-sidebar-toggle"]').click();
  await expect(window.locator('body')).toHaveClass(/agent-workspace-sidebar-closed/);
  await window.waitForTimeout(260);
  await expect(window.locator('#agent-page-surface')).toHaveCSS('display', 'flex');
  await window.locator('[data-test="agent-session-sidebar-toggle"]').click();
  await window.locator('[data-test="agent-workspace-sidebar-toggle"]').click();

  await window.locator('#agent-mode-toggle').click();
  await window.locator('#agent-mode-browser').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
  await expect(window.locator('.toolbar')).toBeVisible();
  await expect(window.locator('#nav-form > .address-bar-container')).toHaveCount(1);

  await window.locator('webview:not(.hidden)').waitFor({ state: 'attached' });
  await window.locator('#agent-prompt').fill('Summarize this page');
  await expect(window.locator('#agent-run')).toHaveAttribute('data-action', 'send');
  const tabMarkedAtStart = await window.evaluate(() => {
    document.querySelector('#agent-run').click();
    return document
      .querySelector('[data-test="tab"].active')
      .classList.contains('agent-controlled');
  });
  expect(tabMarkedAtStart).toBe(false);

  await expect(window.locator('#agent-run-status')).toHaveText('Provider issue', {
    timeout: 15_000,
  });
  await expect(window.locator('#agent-run-message')).toHaveText('');
  await expect(window.locator('.agent-turn-outcome')).toContainText('Model connection failed');
  await expect(window.locator('.agent-turn-outcome')).toContainText(
    'Ollama using freedom-e2e-no-server cannot use the selected model.'
  );
  await expect(window.locator('.agent-turn-outcome-technical')).toContainText(
    'Technical details'
  );
  // A missing model is not retried, and a chat that never touched a page
  // says nothing about browser changes (#849).
  expect(ollamaChatRequests.count).toBe(1);
  await expect(window.locator('.agent-turn-outcome')).not.toContainText('browser');
  await expect(window.locator('.agent-turn-outcome')).toContainText(
    'Next: Choose another model for a new chat'
  );
  await expect(window.locator('.agent-turn-outcome-actions')).toBeVisible();
  await expect(window.locator('.agent-turn-outcome-actions button:visible')).toHaveText([
    'Choose another model',
    'Open Models',
  ]);
  await expect(window.locator('.agent-user-message')).toHaveText('Summarize this page');
  await expect(window.locator('#agent-prompt')).toBeEnabled();
  await expect(window.locator('#agent-run')).toBeDisabled();
  await expect(window.locator('#agent-new-chat')).toBeEnabled();
  await expect(window.locator('#agent-model-menu-button')).toBeDisabled();
  await expect(window.locator('#agent-approval-mode-button')).toBeEnabled();
  // The conversation keeps its model, but the name must not look disabled:
  // same opacity and colour as the enabled approval chip beside it (#872).
  const chipStyle = selector =>
    window.locator(selector).evaluate(element => {
      const style = getComputedStyle(element);
      return { opacity: style.opacity, color: style.color };
    });
  expect(await chipStyle('#agent-model-menu-button')).toEqual(
    await chipStyle('#agent-approval-mode-button')
  );
  await window.locator('#agent-model-menu-button').hover({ force: true });
  expect(await chipStyle('#agent-model-menu-button')).toEqual(
    await chipStyle('#agent-approval-mode-button')
  );
  await expect(window.locator('[data-test="tab"].active')).not.toHaveClass(/agent-controlled/);

  // Agent-first offers New chat once (#875): the open sessions column's +
  // covers it, and the transcript's own button returns only once that column
  // is collapsed.
  await window.locator('#agent-first-toggle').click();
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
  await expect(window.locator('body')).not.toHaveClass(/agent-session-sidebar-closed/);
  await expect(window.locator('#agent-session-new-chat')).toBeVisible();
  await expect(window.locator('#agent-session-new-chat')).toBeEnabled();
  await expect(window.locator('#agent-new-chat')).toBeHidden();
  await window.locator('[data-test="agent-session-sidebar-toggle"]').click();
  await expect(window.locator('body')).toHaveClass(/agent-session-sidebar-closed/);
  await expect(window.locator('#agent-new-chat')).toBeVisible();
  await expect(window.locator('#agent-new-chat')).toBeEnabled();
  await window.locator('[data-test="agent-session-sidebar-toggle"]').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-session-sidebar-closed/);
  await expect(window.locator('#agent-new-chat')).toBeHidden();
  await window.locator('#agent-mode-toggle').click();
  await window.locator('#agent-mode-browser').click();
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
  await expect(window.locator('#agent-new-chat')).toBeVisible();

  await window.locator('#agent-approval-mode-button').click();
  await window.locator('#agent-approval-mode-allow').click();
  await expect(window.locator('#agent-active-approval-mode-label')).toHaveText(
    'Fewer interruptions'
  );
  await expect(window.locator('#agent-run-message')).toHaveText(
    'Approval setting updated for the next message.'
  );

  await window.locator('.agent-turn-outcome-actions').getByRole('button', { name: 'Choose another model' }).click();
  await expect(window.locator('#agent-empty-state')).toBeVisible();
  await expect(window.locator('#agent-transcript')).toBeHidden();
  await expect(window.locator('#agent-new-chat')).toBeHidden();
  await expect(window.locator('#agent-model-menu-button')).toBeEnabled();
  await expect(window.locator('#agent-model-menu')).toBeVisible();
  await expect(window.locator('#agent-model-menu-button')).toHaveAttribute('aria-expanded', 'true');
  await expect(window.locator('#agent-model-menu-search')).toHaveValue('');
  await expect(window.locator('#agent-model-menu-list')).toContainText('freedom-e2e-no-server');
  await expect(window.locator('#agent-model-menu-list')).toContainText(hostedModelName);
  await expect(window.locator('#agent-prompt')).toHaveValue('Summarize this page');
  await expect(window.locator('#agent-approval-mode-button')).toBeEnabled();
  await window.keyboard.press('Escape');
  await window.locator('#agent-prompt').fill('');

  await window.locator('[data-test="agent-first-toggle"]').click();
  await expect(window.locator('#agent-session-list .agent-session-row')).toHaveCount(1);
  await expect(window.locator('#agent-session-list')).toContainText('Summarize this page');
  await window.locator('#agent-session-list .agent-session-select').click();
  await expect(window.locator('.agent-user-message')).toHaveText('Summarize this page');
  await expect(window.locator('#agent-task-page-count')).toHaveText('0');
  await expect(window.locator('#agent-run-message')).toContainText('Live conversation');

  const userDataDir = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  await electronApp.close();
  const reopened = await electron.launch({
    args: ['.'],
    cwd: repositoryRoot,
    env: {
      ...process.env,
      FREEDOM_TEST_MODE: '1',
      FREEDOM_TEST_USER_DATA: userDataDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      LANG: 'en_US.UTF-8',
    },
    timeout: 20_000,
  });
  try {
    const reopenedWindow = await chromeWindow(reopened);
    await reopenedWindow.waitForLoadState('domcontentloaded');
    await reopenedWindow.waitForSelector('[data-test="address-input"]', { state: 'visible' });
    await useWideAgentViewport(reopened, reopenedWindow);
    await reopenedWindow.locator('[data-test="agent-toggle-btn"]').click();
    await reopenedWindow.locator('[data-test="agent-first-toggle"]').click();
    await expect(reopenedWindow.locator('#agent-session-list .agent-session-row')).toHaveCount(1);
    await expect(reopenedWindow.locator('#agent-session-list')).toContainText('Summarize this page');
    await reopenedWindow.locator('#agent-session-list .agent-session-select').click();
    await expect(reopenedWindow.locator('.agent-user-message')).toHaveText('Summarize this page');
    await expect(reopenedWindow.locator('#agent-task-page-count')).toHaveText('0');

    // #880: Rename/Delete are reachable from a visible "⋯" button on hover
    // and focus, not only from right-click.
    const sessionRow = reopenedWindow.locator('#agent-session-list .agent-session-row');
    const sessionMore = sessionRow.locator('.agent-session-more');
    const sessionMenu = sessionRow.locator('.agent-session-actions');
    await reopenedWindow.locator('#agent-prompt').focus();
    await reopenedWindow.mouse.move(700, 500);
    // Hidden by opacity (it stays in the focus order), so not `toBeHidden()`.
    await expect(sessionMore).toHaveCSS('opacity', '0');
    const sessionTitle = sessionRow.locator('.agent-session-select');
    const restingTitleWidth = (await sessionTitle.boundingBox()).width;
    await sessionRow.hover();
    await expect(sessionMore).toHaveCSS('opacity', '1');
    // Revealing ⋯ must not narrow the title (and re-ellipsise it under the pointer).
    expect((await sessionTitle.boundingBox()).width).toBe(restingTitleWidth);
    await expect(sessionMore).toHaveAccessibleName('Options for Summarize this page');
    await sessionMore.click();
    await expect(sessionMenu).toBeVisible();
    await expect(sessionMore).toHaveAttribute('aria-expanded', 'true');
    await expect(sessionMenu.getByRole('menuitem')).toHaveText(['Rename', 'Delete']);
    await sessionMore.click();
    await expect(sessionMenu).toBeHidden();
    await expect(sessionMore).toBeFocused();
    await reopenedWindow.keyboard.press('Enter');
    await expect(sessionMenu).toBeVisible();
    await expect(sessionMenu.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await reopenedWindow.keyboard.press('Escape');
    await expect(sessionMenu).toBeHidden();
    await expect(sessionMore).toBeFocused();
    await expect(sessionMore).toHaveAttribute('aria-expanded', 'false');
    // Backward focus navigation reaches ⋯ too: leaving the row and coming back
    // with Shift+Tab lands on ⋯, not on the title before it.
    await reopenedWindow.mouse.move(700, 500);
    await reopenedWindow.keyboard.press('Tab');
    await expect(sessionMore).not.toBeFocused();
    await expect(sessionMore).toHaveCSS('opacity', '0');
    await reopenedWindow.keyboard.press('Shift+Tab');
    await expect(sessionMore).toBeFocused();
    await expect(sessionMore).toHaveCSS('opacity', '1');
    // Shift+F10 with ⋯ focused: ⋯ is the opener, so Escape returns focus to it.
    await reopenedWindow.keyboard.press('Shift+F10');
    await expect(sessionMenu).toBeVisible();
    await expect(sessionMenu.getByRole('menuitem', { name: 'Rename' })).toBeFocused();
    await reopenedWindow.keyboard.press('Escape');
    await expect(sessionMenu).toBeHidden();
    await expect(sessionMore).toBeFocused();
    await sessionRow.locator('.agent-session-select').click({ button: 'right' });
    await expect(sessionMenu).toBeVisible();
    await reopenedWindow.keyboard.press('Escape');
    await expect(sessionMenu).toBeHidden();
    await sessionRow.hover();
    await sessionMore.click();
    await sessionMenu.getByRole('menuitem', { name: 'Rename' }).click();
    const renameInput = sessionRow.getByRole('textbox', { name: 'Session title' });
    await expect(renameInput).toBeFocused();
    await expect(sessionMore).toBeHidden();
    await renameInput.fill('Renamed session');
    await renameInput.press('Enter');
    await expect(reopenedWindow.locator('#agent-session-list')).toContainText('Renamed session');
  } finally {
    await reopened.close();
  }
});

test('browser helpers use separate real pages with approval, handoff and Stop', async ({ electronApp, window, harness }) => {
  await expect(window.locator('body')).toBeVisible();
  const urls = ['parent', 'approved', 'declined', 'stopped', 'next-turn', 'approved-third'].map(name => `https://helper-browser.test/${name}`);
  for (const url of urls) await harness.setContentFixture(url, { body: `<!doctype html><title>Helper fixture</title>
    <button onclick="globalThis.clicks++;document.querySelector('output').textContent=globalThis.clicks">Increment</button>
    <output>0</output><script>globalThis.clicks=0</script>` });
  const result = await electronApp.evaluate(async ({ webContents }, { root, urls }) => {
    const req = file => process.mainModule.require(root + '/src/main/' + file);
    const { WebContentsPageAdapter } = req('automation/adapters/web-contents-page-adapter');
    const { AutomationController } = req('automation/automation-controller');
    const { createInitialAutomationPolicy } = req('automation/policy-controller');
    const { createOriginScopedAutomationController } = req('automation/origin-scoped-controller');
    const { createFreedomBrowserTools } = req('agent/pi-browser-tools');
    const { createSubagentTool } = req('agent/pi-subagent-tools');
    const { loadPiSdk } = req('agent/pi-sdk');
    const sdk = await loadPiSdk();
    const controller = new AutomationController({ policyController: createInitialAutomationPolicy() });
    const pages = new Map(); const nativeIds = []; const approvals = []; const deniedParentReads = [];
    const createPage = async url => {
      nativeIds.push(await globalThis.__FREEDOM_TEST_HARNESS__.createHiddenAutomationPage(url));
      const content = webContents.getAllWebContents().find(w => w.getURL() === url);
      const adapter = new WebContentsPageAdapter(content); const id = controller.registerPage(adapter);
      pages.set(id, { content, adapter }); return id;
    };
    controller.setPageLifecycle({ createPage, closePage: async id => pages.get(id)?.content.close() });
    const parentTab = await createPage(urls[0]);
    const scoped = await createOriginScopedAutomationController({ controller, tabId: parentTab,
      approvalMode: 'every_interaction', createWorkspacePage: createPage });
    const owner = { userText: 'Test browser helpers', subagentAbortController: new AbortController() };
    let reachedApproval; const approvalReached = new Promise(resolve => { reachedApproval = resolve; });
    let releaseApproval; const pendingApproval = new Promise(resolve => { releaseApproval = resolve; });
    const delegate = createSubagentTool({ sdk, getOwner: () => owner,
      createBrowser: (_owner, signal, _taskId, tabIds) => scoped.createDelegatedBrowser({ signal, tabIds, requestApproval: request => {
        approvals.push(request);
        const url = pages.get(request.tabId)?.content.getURL();
        if (url === urls[3]) { reachedApproval(); return pendingApproval; }
        return url === urls[2] ? 'declined' : 'approved';
      } }),
      createTools: (_owner, _writer, browser) => createFreedomBrowserTools({ sdk, controller: browser.controller,
        tabId: null, onToolOutcome: outcome => browser.recordOutcome(outcome) }),
      createSession: async ({ customTools }) => {
        let listener;
        const tool = name => customTools.find(item => item.name === name);
        return { session: { subscribe: fn => { listener = fn; return () => {}; }, abort: async () => {}, dispose: () => {},
          prompt: async prompt => {
            const assignment = JSON.parse(prompt);
            const opened = assignment.assignedTabIds ? null : await tool('browser_create_tab').execute('open', { url: assignment.assignment });
            const tabId = assignment.assignedTabIds?.[0] || opened.details.envelope.result.tab.tabId;
            deniedParentReads.push(!(await scoped.execute('browser_snapshot', { tabId })).ok);
            const observation = await tool('browser_snapshot').execute('read', {});
            const ref = observation.details.envelope.result.elements.find(element => element.name === 'Increment').ref;
            await tool('browser_click').execute('click', { ref, intent: 'Increment the fixture counter' });
            listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Inspected fixture; review tool receipts.' }] } });
          },
        } };
      },
    });
    try {
      const running = delegate.execute('parallel', { tasks: [
        { title: 'Approved page', task: urls[1], mode: 'browser' }, { title: 'Declined page', task: urls[2], mode: 'browser' },
        { title: 'Third independent page', task: urls[5], mode: 'browser' },
      ] });
      const parentRead = await scoped.execute('browser_snapshot', { tabId: parentTab });
      const reports = (await running).details.subagents;
      const returned = await scoped.execute('browser_list_tabs');
      const stopping = await delegate.execute('stopped', { title: 'Stopped page', task: urls[3], mode: 'browser', background: true });
      await approvalReached;
      const individuallyStopped = await delegate.stop(owner, stopping.details.subagent.taskId);
      const stopped = (await delegate.collect(owner))[0];
      const parentStillActive = !owner.subagentAbortController.signal.aborted && (await scoped.execute('browser_snapshot', { tabId: parentTab })).ok;
      releaseApproval('approved');
      for (let i = 0; i < 25; i++) await new Promise(resolve => setTimeout(resolve, 10));
      const originalPage = pages.get(parentTab).content.id;
      const delegatedExisting = (await delegate.execute('existing', {
        title: 'Use existing page', task: 'Click the existing counter', mode: 'browser', tabIds: [parentTab],
      })).details.subagent;
      const requiredFresh = await scoped.execute('browser_click', { tabId: parentTab, ref: 'old_ref' });
      const handedBack = await scoped.execute('browser_snapshot', { tabId: parentTab });
      const existingPagePreserved = originalPage === pages.get(parentTab).content.id;
      // Reproduce a new user turn opening and reading a page after delegation.
      await scoped.prepareResume();
      const parentTools = await createFreedomBrowserTools({ sdk, controller: scoped, tabId: parentTab });
      const parentTool = name => parentTools.find(tool => tool.name === name);
      const nextPage = await parentTool('browser_create_tab').execute('next-open', { url: urls[4] });
      const nextRead = await parentTool('browser_snapshot').execute('next-read', {});
      const staleParent = await parentTool('browser_click').execute('stale-parent', { tabId: parentTab, ref: 'old_ref', intent: 'Increment' })
        .then(() => null, error => ({ code: error.code, recovery: error.recovery }));
      const counts = {};
      for (const { content } of pages.values()) counts[content.getURL()] = await content.executeJavaScript('globalThis.clicks');
      return { nextPage: nextPage.details.envelope.ok, nextRead: nextRead.details.envelope.ok,
        nextElements: nextRead.details.envelope.result?.elements, staleParent,
        delegatedExisting, requiredFresh: requiredFresh.error?.message, handedBack: handedBack.ok, existingPagePreserved, parentRead: parentRead.ok, individuallyStopped, parentStillActive, deniedParentReads, reports, stopped, counts,
        returnedTabs: returned.result.tabs.length, activeUnchanged: scoped.getActiveTabId() === parentTab,
        approvals: approvals.length, remainingOwners: scoped.delegatedBrowsers.size };
    } finally {
      owner.subagentAbortController.abort();
      for (const { adapter } of pages.values()) adapter.dispose();
      for (const id of nativeIds) globalThis.__FREEDOM_TEST_HARNESS__.closeHiddenAutomationPage(id);
    }
  }, { root: repositoryRoot, urls });
  expect(result.parentRead).toBe(true);
  expect(result.individuallyStopped).toBe(true);
  expect(result.parentStillActive).toBe(true);
  expect(result.deniedParentReads).toEqual([true, true, true, true, true]);
  expect(result.delegatedExisting).toMatchObject({ state: 'completed', mode: 'browser' });
  expect(result.requiredFresh).toContain('fresh browser_snapshot');
  expect(result.handedBack).toBe(true);
  expect(result.existingPagePreserved).toBe(true);
  expect(result.nextPage).toBe(true);
  expect(result.nextRead).toBe(true);
  expect(result.nextElements).toContainEqual(expect.objectContaining({ name: 'Increment' }));
  expect(result.staleParent.code).toBe('OBSERVATION_REQUIRED');
  expect(result.staleParent.recovery.action).toBe('refresh_state');
  expect(result.counts).toEqual({ [urls[0]]: 1, [urls[1]]: 1, [urls[2]]: 0, [urls[3]]: 0, [urls[4]]: 0, [urls[5]]: 1 });
  expect(result.returnedTabs).toBe(4);
  expect(result.activeUnchanged).toBe(false); // Keep the other available parent tab selected after the lease.
  expect(result.approvals).toBe(5);
  expect(result.remainingOwners).toBe(0);
  expect(result.reports[0]).toMatchObject({ mode: 'browser', state: 'completed', browserActions: expect.arrayContaining([
    expect.objectContaining({ operation: 'browser_click', status: 'succeeded' }),
  ]) });
  expect(result.reports).toHaveLength(3);
  expect(result.reports[2]).toMatchObject({ mode: 'browser', state: 'completed' });
  expect(result.reports[1].browserActions).toContainEqual(expect.objectContaining({ operation: 'browser_click', status: 'failed' }));
  expect(result.stopped).toMatchObject({ mode: 'browser', state: 'cancelled', browserPending: true });
});

test('saved helper reports load on expansion and page through complete SQLite text', async ({ electronApp, window, ollamaServer, userDataDir }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ BrowserWindow, ipcMain }, { root, userDataDir }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const { AgentSessionHistoryStore } = require(root + '/src/main/agent/session-history-store');
    const path = require('path'); const fs = require('fs');
    const directory = path.join(userDataDir, 'report-fixture'); fs.mkdirSync(directory);
    const store = new AgentSessionHistoryStore({ userDataDir: directory });
    store.createSession({ conversationId: 'reports', title: 'Saved reports', approvalMode: 'every_interaction' });
    store.startTurn({ conversationId: 'reports', runId: 'report-turn', userText: 'Review', approvalMode: 'every_interaction' });
    const receipt = store.saveHelperReport('reports', 'report-turn', { taskId: 'delegate_' + 'f'.repeat(24), title: 'Accessibility review', state: 'completed',
      report: '# Review findings\n\n**Keyboard access** needs review.\n\n' + 'Detailed supporting evidence. '.repeat(650) + '\n\n## Final recommendation\n\nUse semantic buttons. <img src=x onerror=alert(1)>' });
    store.finishTurn({ conversationId: 'reports', runId: 'report-turn', status: 'completed', activity: [{ operation: 'delegate_task', subagent: receipt }] });
    globalThis.helperReportReads = 0;
    ipcMain.removeHandler('agent:helper-reports');
    ipcMain.handle('agent:helper-reports', (_event, payload) => {
      globalThis.helperReportReads++;
      return { ok: true, result: store.helperReports(payload.conversationId, { action: 'read', reportId: payload.reportId, offset: payload.offset, limit: 16000 }) };
    });
    const host = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    for (const event of [
      { type: 'run_started', conversationId: 'reports', userText: 'Review saved findings' },
      { type: 'tool_started', toolCallId: 'helper', operation: 'delegate_task' },
      { type: 'tool_finished', toolCallId: 'helper', operation: 'delegate_task', status: 'succeeded', subagent: receipt },
      { type: 'run_finished', status: 'completed' },
    ]) host.webContents.send('agent:event', { runId: 'report-turn', ...event });
  }, { root: repositoryRoot, userDataDir });
  const card = window.locator('.agent-subagent-report');
  await expect(card).toBeVisible();
  expect(await electronApp.evaluate(() => globalThis.helperReportReads)).toBe(0);
  await card.locator('summary').click();
  await expect(card.getByRole('button', { name: 'Show more', exact: true })).toBeVisible();
  expect(await electronApp.evaluate(() => globalThis.helperReportReads)).toBe(1);
  await expect(card.locator('.agent-helper-report-body')).not.toContainText('Final recommendation');
  await card.getByRole('button', { name: 'Show more', exact: true }).click();
  await expect(card.locator('.agent-helper-report-body h2')).toHaveText('Final recommendation');
  await expect(card.locator('.agent-helper-report-body img')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Show more', exact: true })).toBeHidden();
  for (const layout of ['browser', 'agent']) {
    if (layout === 'agent') await window.locator('[data-test="agent-first-toggle"]').click();
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.dataset.theme = value, theme);
      await card.locator('summary').scrollIntoViewIfNeeded();
      expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`saved-report-${layout}-${theme}.png`) });
    }
  }
  expect(await electronApp.evaluate(() => globalThis.helperReportReads)).toBe(2);
});

test('upgrades populated legacy helper history with the Electron SQLite driver', async ({ electronApp, userDataDir }) => {
  const result = await electronApp.evaluate((_electron, { root, userDataDir }) => {
    const require = process.getBuiltinModule('module').createRequire(`${root}/package.json`);
    const fs = require('fs'); const path = require('path');
    const Database = require('better-sqlite3');
    const { AgentSessionHistoryStore } = require(root + '/src/main/agent/session-history-store');
    const dir = path.join(userDataDir, 'legacy-helper-upgrade'); fs.mkdirSync(dir);
    const store = new AgentSessionHistoryStore({ userDataDir: dir });
    store.createSession({ conversationId: 'legacy', title: 'Legacy conversation', approvalMode: 'every_interaction' });
    for (let i = 0; i < 205; i++) {
      const runId = `turn_${String(i).padStart(3, '0')}`;
      store.startTurn({ conversationId: 'legacy', runId, userText: `Review ${i}`, approvalMode: 'every_interaction' });
      const subagent = { taskId: 'delegate_' + i.toString(16).padStart(24, '0'), title: `Review ${i}`,
        state: 'completed', report: `Legacy findings ${i}`, reportTruncated: i === 204 };
      store.getDb().prepare('UPDATE agent_turns SET activity_json = ? WHERE id = ?').run(JSON.stringify([{ operation: 'delegate_task', subagent }]), runId);
    }
    store.getDb().exec('DROP TABLE agent_helper_reports');
    store.getDb().exec('ALTER TABLE agent_sessions DROP COLUMN privacy_json');
    store.getDb().pragma('user_version = 4'); store.close();
    let injectFailure = true;
    class FaultOnceDatabase extends Database {
      prepare(sql) {
        const statement = super.prepare(sql);
        if (injectFailure && sql.startsWith('UPDATE agent_turns SET activity_json = ? WHERE id = ? AND session_id = ?')) {
          return { run: (...args) => {
            if (args[1] === 'turn_102') throw new Error('Injected migration write failure');
            return statement.run(...args);
          } };
        }
        return statement;
      }
    }
    const upgraded = new AgentSessionHistoryStore({ userDataDir: dir, Database: FaultOnceDatabase });
    let failure;
    try { upgraded.getDb(); } catch (error) { failure = error.message; }
    const closedAfterFailure = upgraded.db === null;
    const probe = new Database(path.join(dir, 'agent-history.sqlite'));
    const versionAfterFailure = probe.pragma('user_version', { simple: true });
    const legacyAfterFailure = JSON.parse(probe.prepare('SELECT activity_json FROM agent_turns WHERE id = ?').get('turn_000').activity_json)[0].subagent;
    probe.close();
    if (failure !== 'Injected migration write failure' || !closedAfterFailure) {
      upgraded.close();
      return { failure, closedAfterFailure, versionAfterFailure, legacyAfterFailure };
    }
    injectFailure = false;
    upgraded.markStaleRunningAsInterrupted();
    const transcript = upgraded.getSession('legacy').transcript;
    const reports = transcript.map(turn => upgraded.helperReports('legacy', { action: 'read', reportId: turn.activity[0].subagent.reportId }));
    const version = upgraded.getDb().pragma('user_version', { simple: true });
    const count = upgraded.getDb().prepare('SELECT count(*) AS n FROM agent_helper_reports').get().n;
    upgraded.close();
    const reopenedCount = upgraded.getSession('legacy').transcript.length;
    upgraded.close();
    return { failure, closedAfterFailure, versionAfterFailure, legacyAfterFailure, version, count, reopenedCount,
      allReportsMatch: reports.every((report, i) => report.text === `Legacy findings ${i}`), lastTruncated: reports.at(-1).reportTruncated };
  }, { root: repositoryRoot, userDataDir });
  expect(result.failure).toBe('Injected migration write failure');
  expect(result.closedAfterFailure).toBe(true);
  expect(result.versionAfterFailure).toBe(4);
  expect(result.legacyAfterFailure.report).toBe('Legacy findings 0');
  expect(result.legacyAfterFailure.reportId).toBeUndefined();
  expect(result).toMatchObject({ version: 6, count: 205, reopenedCount: 205, allReportsMatch: true, lastTruncated: true });
});

// The approval payload is the real pre-publish scan of a fixture snapshot
// (publication-scan.js, as SwarmPublicationController sends it); the decision
// IPC is replaced so the test sees exactly what the card would send to main.
// Main's enforcement of these choices is covered by the controller/service
// unit tests. Nothing is uploaded.
test('publication approval shows scan findings, blocks secrets and says the upload is permanent', async ({ electronApp, window, ollamaServer }, testInfo) => {
  const { preparePublication } = require('../src/main/agent/publication-scan');
  const stripe = ['sk_live_', '51HqLyjWDarjtT1zdp7dc9a'].join('');
  const key = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
  const exif = Buffer.concat([Buffer.from('Exif\0\0MM\0*\0\0\0\x08\0\0\0\0\0\0GPS', 'latin1')]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif]);
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xda, 0, 2, 1, 2, 0xff, 0xd9])]);
  const scan = preparePublication({ kind: 'folder', name: 'dist', excluded: [{ path: '.env', reason: 'Credential file' }], files: [
    { path: 'index.html', bytes: Buffer.from('<p>Contact alice.smith@proton.me</p>') },
    { path: 'app.js', bytes: Buffer.from(`const stripe = "${stripe}";\n//# sourceMappingURL=app.js.map\n`) },
    { path: 'app.js.map', bytes: Buffer.from('{"sourcesContent":["// TODO remove key"]}') },
    { path: 'deploy.js', bytes: Buffer.from(`const PRIVATE_KEY = '0x${key}';`) },
    { path: 'photo.jpg', bytes: photo },
  ] });
  const publication = {
    kind: 'folder', name: 'dist', workspacePath: 'dist', public: true, bytes: scan.source.bytes, indexDocument: 'index.html',
    files: scan.source.files.map(file => ({ path: file.path, bytes: file.bytes.length })),
    findings: scan.findings, excluded: scan.excluded, stripped: scan.stripped,
  };
  expect(JSON.stringify(publication)).not.toContain(stripe);
  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ BrowserWindow, ipcMain }, publication) => {
    globalThis.__publicationDecisions = [];
    ipcMain.removeHandler('agent:approval:decide');
    ipcMain.handle('agent:approval:decide', (_event, payload) => {
      globalThis.__publicationDecisions.push(payload);
      return { ok: true, decided: true };
    });
    const page = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    page.webContents.send('agent:event', { type: 'run_started', runId: 'run_publication_scan_ui', userText: 'Publish my site' });
    page.webContents.send('agent:event', { type: 'approval_requested', runId: 'run_publication_scan_ui',
      approvalId: 'approval_publication_scan', action: 'swarm_publish', operation: 'swarm_publish', label: 'dist', publication });
  }, publication);
  const approve = window.locator('#agent-approval-approve');
  await expect(window.locator('#agent-approval-action')).toHaveText('Publish “dist” to Swarm?');
  await expect(window.locator('#agent-publication-permanent')).toHaveText(
    'This will be public. Anyone with the link can read it, and it can’t be deleted or taken back.');
  await expect(approve).toHaveText('Publish publicly');
  await expect(window.locator('#agent-approval-allow-conversation')).toBeHidden();
  const summary = window.locator('#agent-publication-summary');
  await expect(summary).toContainText('.env · Credential file');
  await expect(summary).toContainText('app.js.map · Source map');
  await expect(summary).toContainText('photo.jpg · Image metadata (EXIF, GPS, XMP) removed');
  await expect(summary).toContainText('app.js · sourceMappingURL comment removed');
  const groups = window.locator('.agent-publication-finding-group');
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toContainText('app.js');
  await expect(groups.nth(0)).toContainText('Stripe secret key · line 1');
  await expect(groups.nth(1)).toContainText('Ethereum private key');
  await expect(groups.nth(2)).toContainText('Email address');
  await expect(groups.nth(2).locator('.agent-publication-anyway')).toHaveCount(0);
  await expect(window.locator('#agent-approval')).not.toContainText(stripe);
  await expect(window.locator('.agent-publication-findings-status')).toContainText('must be resolved before publishing');
  await expect(approve).toBeDisabled();
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.locator('#agent-publication-permanent').scrollIntoViewIfNeeded();
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-scan-blocked-${theme}.png`) });
    await approve.scrollIntoViewIfNeeded();
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-scan-blocked-footer-${theme}.png`) });
  }

  await groups.nth(0).getByLabel('Publish anyway').check();
  await expect(approve).toBeDisabled();
  await groups.nth(1).getByRole('button', { name: 'Exclude file' }).click();
  await expect(groups.nth(1).getByRole('button', { name: 'Include file' })).toBeVisible();
  await expect(approve).toBeEnabled();
  await expect(window.locator('.agent-publication-findings-status')).toHaveText('All blocking findings are resolved.');
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.locator('#agent-publication-permanent').scrollIntoViewIfNeeded();
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-scan-resolved-${theme}.png`) });
    await approve.scrollIntoViewIfNeeded();
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-scan-resolved-footer-${theme}.png`) });
  }
  await approve.click();
  await expect.poll(() => electronApp.evaluate(() => globalThis.__publicationDecisions)).toEqual([{
    runId: 'run_publication_scan_ui', approvalId: 'approval_publication_scan', approved: true,
    publicationExclusions: ['deploy.js'], publicationAcknowledged: [scan.findings.find(finding => finding.path === 'app.js').id],
  }]);
});

// #741 E, F, G and H on the card. The payloads come from the real
// SwarmPublicationController and SwarmPostageReadiness, driven by fake
// postage reads (the core's `swarm.stamps` batch, as corePostage maps it:
// swarm-postage-readiness.test.js) and fake uploads: nothing reaches a
// network or spends postage.
// The decision IPC is replaced so the test sees what the card sends to main.
test('publication approval offers a private draft link and a stable address, with postage cost and expiry', async ({ electronApp, window, ollamaServer }, testInfo) => {
  const { SwarmPublicationController } = require('../src/main/agent/swarm-publication-controller');
  const { SwarmPostageReadiness } = require('../src/main/agent/swarm-postage-readiness');
  const batchId = 'c3'.repeat(32);
  const stampReads = [];
  const postage = ttlSeconds => ({
    selectBestBatch: async () => batchId,
    stamp: async (id) => {
      stampReads.push(id);
      return { usable: true, amount: '1210000000', ttlSeconds, remainingBytes: 400_000_000 };
    },
    globalBatch: async () => { throw new Error('no chain read in this test'); },
    chainState: async () => { throw new Error('no chain read in this test'); },
  });
  const site = {
    sourceType: 'workspace', kind: 'folder', name: 'dist', workspacePath: 'dist',
    files: [
      { path: 'index.html', bytes: Buffer.from('<!doctype html><title>Draft</title>\n<link rel="stylesheet" href="style.css">\n<script src="https://unpkg.com/confetti@1/confetti.js"></script>\n<p>Hello</p>') },
      { path: 'style.css', bytes: Buffer.from('p { color: teal }') },
    ],
  };
  site.bytes = site.files.reduce((total, file) => total + file.bytes.length, 0);
  const capture = async (input, ttlSeconds, extra = {}) => {
    let request;
    const controller = new SwarmPublicationController({
      attachmentStore: { resolvePublicationSource: async () => { throw new Error('unused'); } },
      workspaceSourceReader: { read: async () => site },
      publishData: async () => { throw new Error('no upload in this test'); },
      publishCollection: async () => { throw new Error('no upload in this test'); },
      getUploadStatus: async () => ({}), addHistoryEntry: () => ({ id: 1 }), updateHistoryEntry: () => {},
      postageReadiness: new SwarmPostageReadiness({ postage: postage(ttlSeconds) }),
      ...extra,
    });
    await controller.publish(input, { conversationId: 'e2e', requestApproval: async (value) => { request = value; return 'declined'; } }).catch(() => {});
    return request;
  };
  const draft = await capture({ workspacePath: 'dist', target: 'draft' }, 3 * 86_400 + 600);
  const stable = await capture({ workspacePath: 'dist', stableAddress: 'my-site' }, 45 * 86_400, {
    feedSigner: async () => ({ address: `0x${'5a'.repeat(20)}`, privateKey: `0x${'1'.repeat(64)}` }),
    // Live already, with no record of it in this browser (a deleted
    // conversation, a restored vault): the card must not call it new.
    readFeedState: async () => ({ exists: true, index: 1 }),
  });
  expect(stampReads).toEqual([batchId, batchId]);
  expect(draft.publication).toMatchObject({ target: 'draft', public: false, encrypted: true, postage: { status: 'ready', batchId, expiry: 'soon' } });
  expect(stable.publication).toMatchObject({ target: 'public', public: true, stableAddress: { name: 'my-site', existing: 'yes', latestIndex: 1 }, postage: { expiry: 'ok' } });
  expect(JSON.stringify(stable)).not.toContain('1'.repeat(64));

  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ ipcMain }) => {
    globalThis.__publicationDecisions = [];
    ipcMain.removeHandler('agent:approval:decide');
    ipcMain.handle('agent:approval:decide', (_event, payload) => {
      globalThis.__publicationDecisions.push(payload);
      return { ok: true, decided: true };
    });
  });
  const send = event => electronApp.evaluate(({ BrowserWindow }, event) => {
    BrowserWindow.getAllWindows().find(item => !item.isDestroyed()).webContents.send('agent:event', { runId: 'run_publication_targets', ...event });
  }, event);
  await send({ type: 'run_started', userText: 'Publish my site' });
  const show = (approvalId, request) => send({ type: 'approval_requested', approvalId, ...request });
  const approve = window.locator('#agent-approval-approve');
  const summary = window.locator('#agent-publication-summary');
  const shoot = async (label) => {
    for (const theme of ['dark', 'light']) {
      await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
      await window.locator('#agent-approval-action').scrollIntoViewIfNeeded();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`${label}-${theme}.png`) });
      await approve.scrollIntoViewIfNeeded();
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`${label}-footer-${theme}.png`) });
    }
  };

  // E + G + H: a private draft link, a batch close to expiry, a third-party script.
  await show('approval_draft', draft);
  await expect(window.locator('#agent-approval-action')).toHaveText('Create a private draft link for “dist”?');
  await expect(approve).toHaveText('Create private draft link');
  await expect(window.locator('#agent-publication-permanent')).toBeHidden();
  await expect(window.locator('#agent-publication-draft-notice')).toBeVisible();
  await expect(window.locator('#agent-publication-draft-notice')).toHaveText(
    'Private draft link. The content is encrypted, but anyone who gets the link can read it, so share it deliberately. The encrypted data is still stored on the public network and can’t be deleted or taken back.');
  await expect(window.locator('#agent-publication-stable-notice')).toBeHidden();
  await expect(window.locator('#agent-approval-allow-conversation')).toBeHidden();
  await expect(summary).toContainText('Private draft link (encrypted)');
  await expect(summary).toContainText(`${batchId.slice(0, 8)}…${batchId.slice(-8)}`);
  await expect(summary).toContainText(/≈ 0\.0000\d+ xBZZ of this batch’s prepaid storage \(about \d+ chunks\)\. Nothing new is bought\./);
  await expect(summary).toContainText('3 days');
  await expect(window.locator('#agent-publication-postage-warning')).toHaveText(
    'This postage batch expires in 3 days. After that the content can no longer be retrieved unless the batch is extended in Storage.');
  await expect(window.locator('.agent-publication-finding')).toHaveCount(1);
  await expect(window.locator('.agent-publication-finding')).toContainText('Third party · warning');
  await expect(window.locator('.agent-publication-finding')).toContainText('https://unpkg.com');
  await expect(approve).toBeEnabled();
  await shoot('publication-draft');
  await approve.click();
  await expect.poll(() => electronApp.evaluate(() => globalThis.__publicationDecisions)).toEqual([
    { runId: 'run_publication_targets', approvalId: 'approval_draft', approved: true },
  ]);
  await send({ type: 'approval_resolved', approvalId: 'approval_draft', decision: 'approved' });
  await expect(window.locator('#agent-approval')).toBeHidden();

  // F: a public publication to a stable address. Its own approval, its own
  // button, and the note that older versions stay retrievable.
  await show('approval_stable', stable);
  await expect(window.locator('#agent-approval-action')).toHaveText('Publish “dist” to Swarm?');
  await expect(approve).toHaveText('Publish publicly');
  await expect(window.locator('#agent-publication-permanent')).toBeVisible();
  await expect(window.locator('#agent-publication-draft-notice')).toBeHidden();
  await expect(window.locator('#agent-publication-stable-notice')).toHaveText(
    'Stable address. Later fixes can update this address, but they don’t remove this version: anyone holding its own reference can still retrieve it while its postage is valid.');
  await expect(summary).toContainText('my-site · owned by your Swarm identity');
  await expect(summary).toContainText('This address already exists (2 earlier versions). Publishing points it at this content, and anything linked to it, such as an ENS name, will show this publication');
  await expect(summary).not.toContainText('A new address');
  await expect(summary).toContainText('45 days');
  await expect(window.locator('#agent-publication-postage-warning')).toBeHidden();
  await expect(approve).toBeEnabled();
  await shoot('publication-stable');
  await window.locator('#agent-approval-decline').click();
  await expect.poll(() => electronApp.evaluate(() => globalThis.__publicationDecisions.length)).toBe(2);
  expect((await electronApp.evaluate(() => globalThis.__publicationDecisions))[1]).toMatchObject({ approvalId: 'approval_stable', approved: false });
});

test('publication card follows one job through waiting, confirmation and completion in both themes', async ({ electronApp, window, ollamaServer }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  await expect(window.locator('#agent-scope-help')).toHaveCount(0);
  await expect(window.locator('#agent-scope-help-text')).toHaveCount(0);
  await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
    globalThis.publicationActions = [];
    // Exercise the real buttons without opening a tab or replacing the user's clipboard.
    for (const channel of ['agent:publication:open', 'clipboard:copy-text']) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_event, value) => {
        globalThis.publicationActions.push({ channel, value });
        return { success: true };
      });
    }
    const page = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    const emit = event => page.webContents.send('agent:event', { runId: 'run_publication_ui', ...event });
    emit({ type: 'run_started', userText: 'Publish my website' });
    emit({ type: 'assistant_text_delta', text: 'Publishing the project to Swarm.' });
    emit({ type: 'tool_started', toolCallId: 'publish', operation: 'swarm_publish', intent: 'Publish site' });
  });
  const publication = { publicationId: `swarm_pub_${'c'.repeat(24)}`, kind: 'folder', name: 'dist', public: true, applicationState: 'possibly_applied' };
  for (const stage of [
    { state: 'waiting_postage', message: 'Waiting for postage · 8 more blocks' },
    { state: 'confirming', message: 'Waiting for network confirmation', progress: 80 },
    { state: 'outcome_unknown', message: 'Publication needs checking', error: `A fixture-only node error: ${'a'.repeat(256)}` },
    { state: 'completed', message: 'Published · retrieval verified', verified: true, reference: 'd'.repeat(64), bzzUrl: `bzz://${'d'.repeat(64)}` },
  ]) {
    await electronApp.evaluate(({ BrowserWindow }, publication) => {
      BrowserWindow.getAllWindows().find(item => !item.isDestroyed()).webContents.send('agent:event', {
        type: 'tool_progress', runId: 'run_publication_ui', toolCallId: 'publish', operation: 'swarm_publish',
        state: publication.state, progress: publication.progress, publication,
      });
    }, { ...publication, ...stage });
    const card = window.locator('.agent-publication');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(stage.message);
    await expect(card.getByRole('button', { name: 'Open', exact: true })).toHaveCount(stage.state === 'completed' ? 1 : 0);
    if (stage.error) {
      await expect(card.locator('details')).not.toHaveAttribute('open', '');
      await card.getByText('Technical details').click();
      await expect(card.locator('details p')).toBeVisible();
    }
    for (const theme of ['dark', 'light']) {
      await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const surfaces = await window.evaluate(() => {
        const properties = ['backgroundColor', 'backgroundImage', 'borderTopColor', 'borderRadius', 'boxShadow', 'backdropFilter'];
        const surface = selector => {
          const style = getComputedStyle(document.querySelector(selector));
          return Object.fromEntries(properties.map(key => [key, style[key]]));
        };
        return { card: surface('.agent-publication'), answer: surface('.agent-output:not(:empty)') };
      });
      expect(surfaces.card).toEqual(surfaces.answer);
      expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-${stage.state}-${theme}.png`) });
    }
  }
  const card = window.locator('.agent-publication');
  await card.getByRole('button', { name: 'Open', exact: true }).click();
  await card.getByRole('button', { name: 'Copy URL', exact: true }).click();
  expect(await electronApp.evaluate(() => globalThis.publicationActions)).toEqual([
    { channel: 'agent:publication:open', value: { bzzUrl: `bzz://${'d'.repeat(64)}` } },
    { channel: 'clipboard:copy-text', value: `bzz://${'d'.repeat(64)}` },
  ]);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    win.setMinimumSize(320, 300);
    win.setContentSize(390, 800);
  });
  await expect.poll(() => window.evaluate(() => innerWidth)).toBe(390);
  for (const theme of ['dark', 'light']) {
    await window.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`publication-narrow-${theme}.png`) });
  }
});

test('answer links keep their URL and open in a tab; quotes, code and tables are styled (#848)', async ({ electronApp, window, ollamaServer }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  const markdown = [
    'Here is a summary of **Swarm postage stamps**.',
    '',
    '> Stamps are not refundable.',
    '',
    '| Depth | Capacity |',
    '| --- | --- |',
    '| 17 | 512 MB |',
    '| 20 | 4 GB |',
    '',
    'Inline `code` and a block:',
    '',
    '```',
    'ant stamps buy --depth 20 --amount 1000000000 --label a-rather-long-label-that-overflows',
    '```',
    '',
    'Read more at [the docs](https://docs.ethswarm.org/docs/develop/access-the-swarm/buy-a-stamp-batch).',
    'Not a link: [run this](javascript:alert(1)).',
  ].join('\n');
  await electronApp.evaluate(({ BrowserWindow }, text) => {
    const host = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    for (const event of [
      { type: 'run_started', conversationId: 'markdown', userText: 'Explain Swarm postage stamps' },
      { type: 'assistant_text_delta', conversationId: 'markdown', text },
      { type: 'run_finished', conversationId: 'markdown', status: 'completed' },
    ]) host.webContents.send('agent:event', { runId: 'run_markdown', ...event });
  }, markdown);
  const output = window.locator('.agent-output.rendered-markdown');
  await expect(output).toBeVisible();

  const link = output.getByRole('link', { name: 'the docs' });
  await expect(link).toHaveAttribute('href', 'https://docs.ethswarm.org/docs/develop/access-the-swarm/buy-a-stamp-batch');
  await expect(link).toHaveAttribute('title', 'https://docs.ethswarm.org/docs/develop/access-the-swarm/buy-a-stamp-batch');
  // A scheme a tab cannot open keeps its text and loses its URL.
  await expect(output.getByRole('link', { name: 'run this' })).toHaveCount(0);
  await expect(output).toContainText('Not a link: run this.');

  const styles = await output.evaluate((element) => {
    const css = (selector) => getComputedStyle(element.querySelector(selector));
    const pre = element.querySelector('pre');
    return {
      quoteBar: css('blockquote').borderLeftWidth,
      inlineCode: css('p > code').backgroundColor,
      cellLine: css('td').borderBottomWidth,
      preScrollbar: css('pre').scrollbarColor,
      preOverflows: pre.scrollWidth > pre.clientWidth,
      copyButton: element.querySelector('.agent-code-block > .agent-code-copy')?.getAttribute('aria-label'),
      textHasNoButtonLabel: !element.textContent.includes('Copy'),
    };
  });
  expect(styles.quoteBar).toBe('3px');
  expect(styles.inlineCode).not.toBe('rgba(0, 0, 0, 0)');
  expect(styles.cellLine).toBe('1px');
  expect(styles.preScrollbar).not.toBe('auto');
  expect(styles.preOverflows).toBe(true);
  expect(styles.copyButton).toBe('Copy code');
  expect(styles.textHasNoButtonLabel).toBe(true);

  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => { if (value === 'light') document.documentElement.dataset.theme = value; else delete document.documentElement.dataset.theme; }, theme);
    await output.locator('pre').hover();
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`markdown-${theme}.png`) });
  }

  await electronApp.evaluate(({ clipboard }) => clipboard.writeText(''));
  await output.locator('.agent-code-copy').click();
  await expect(output.locator('.agent-code-copy')).toHaveAttribute('data-state', 'copied');
  expect(await electronApp.evaluate(({ clipboard }) => clipboard.readText())).toContain('ant stamps buy --depth 20');

  const chromeUrl = window.url();
  const tabsBefore = await window.locator('.tab').count();
  await link.click();
  await expect(window.locator('.tab')).toHaveCount(tabsBefore + 1);
  await expect.poll(() => window.evaluate(() => document.querySelector('webview:not(.hidden)')?.getAttribute('src') || ''))
    .toContain('docs.ethswarm.org');
  expect(window.url()).toBe(chromeUrl);
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('markdown-link-opened.png') });

  // Agent-first mode's strip lists only the conversation's pages, so a
  // background tab would be invisible there. Ctrl/Cmd+click opens the link in
  // the foreground instead, leaving agent-first for the new tab like a click.
  await window.locator('[data-test="agent-first-toggle"]').click();
  await expect(window.locator('body')).toHaveClass(/agent-first-mode/);
  const tabsInAgentFirst = await window.locator('.tab').count();
  await link.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
  await expect(window.locator('.tab')).toHaveCount(tabsInAgentFirst + 1);
  await expect(window.locator('body')).not.toHaveClass(/agent-first-mode/);
  await expect.poll(() => window.evaluate(() => document.querySelector('webview:not(.hidden)')?.getAttribute('src') || ''))
    .toContain('docs.ethswarm.org');
  expect(window.url()).toBe(chromeUrl);
  await window.screenshot({ animations: 'disabled', path: testInfo.outputPath('markdown-link-agent-first-ctrl.png') });
});

test('a narrow window shows the floating conversation as a bottom sheet, not a side column (#874)', async ({ electronApp, window, ollamaServer }, testInfo) => {
  await configureOllamaAgent(window, ollamaServer);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const host = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    for (const event of [
      { type: 'run_started', conversationId: 'narrow', userText: 'Summarise this page' },
      { type: 'assistant_text_delta', conversationId: 'narrow', text: 'The page has three top stories:\n\n- Swarm mainnet hits 10k nodes\n- ENS v2 ships\n- Freedom 0.9 released' },
      { type: 'run_finished', conversationId: 'narrow', status: 'completed' },
    ]) host.webContents.send('agent:event', { runId: 'run_narrow', ...event });
  });
  await expect(window.locator('.agent-output.rendered-markdown')).toBeVisible();
  await expect(window.locator('#agent-sidebar')).toHaveAttribute('data-presentation', 'column');
  const setWidth = width => electronApp.evaluate(({ BrowserWindow }, width) => {
    const win = BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    win.setMinimumSize(320, 300);
    win.setContentSize(width, 800);
  }, width);
  const geometry = () => window.evaluate(() => {
    const body = document.querySelector('.app-body').getBoundingClientRect();
    const panel = document.querySelector('#agent-sidebar .agent-sidebar-inner').getBoundingClientRect();
    const composer = document.querySelector('#agent-sidebar .agent-composer-wrap').getBoundingClientRect();
    const header = document.querySelector('#agent-sidebar .agent-sidebar-header').getBoundingClientRect();
    return { body, panel, composer, header, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });

  // Wide: the side column, the page keeps its left side.
  await setWidth(1000);
  await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1000);
  await expect.poll(async () => (await geometry()).panel.width).toBeLessThanOrEqual(410);

  // Narrow: one full-width sheet over the bottom half, the page keeps the top.
  await setWidth(600);
  await expect.poll(() => window.evaluate(() => innerWidth)).toBe(600);
  await expect.poll(async () => (await geometry()).panel.width).toBeGreaterThan(560);
  const { body, panel, composer, header, overflow } = await geometry();
  expect(overflow).toBe(0);
  expect(body.bottom - panel.bottom).toBeLessThanOrEqual(12);
  expect(panel.top - body.top).toBeGreaterThan(body.height * 0.4);
  expect(panel.height).toBeGreaterThan(300);
  expect(header.top).toBeGreaterThanOrEqual(panel.top);
  expect(composer.bottom).toBeLessThanOrEqual(panel.bottom + 1);
  await expect(window.locator('.agent-output.rendered-markdown')).toBeVisible();
  await expect(window.locator('#agent-composer')).toBeVisible();
  for (const theme of ['dark', 'light']) {
    await window.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await window.screenshot({ animations: 'disabled', path: testInfo.outputPath(`narrow-sheet-${theme}.png`) });
  }
});

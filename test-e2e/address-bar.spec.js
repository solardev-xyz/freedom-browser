// Address-bar input → URL normalisation pipeline.
//
// We assert at the chrome layer (input value, protocol icon) rather than
// inside the webview, since webview rendering is content-handler-specific
// and the harness already gives us deterministic content.

const { test, expect, SAMPLE_BZZ_HASH } = require('./fixtures');
const { cidV0ToV1Base32 } = require('../src/shared/cid-utils');

for (const gateway of ['ipfs.io', 'dweb.link', '127.0.0.1', 'localhost:8080']) {
  test(`gateway-form IPFS navigation through ${gateway} loads its CID without ENS lookup`, async ({
    window,
    harness,
  }) => {
    const cid = 'QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR';
    const target = `ipfs://${cidV0ToV1Base32(cid)}/`;
    await harness.setContentFixture(target, {
      body: '<!doctype html><title>Gateway fixture</title><h1>Gateway CID loaded</h1>',
    });
    const dialogs = [];
    window.on('dialog', async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });
    const input = window.locator('[data-test="address-input"]');
    await input.fill(`ipfs://${gateway}/ipfs/${cid}`);
    await input.press('Enter');
    await expect
      .poll(() => evalInActiveWebview(window, 'document.body.textContent'))
      .toContain('Gateway CID loaded');
    await expect(input).toHaveValue(target);
    expect(dialogs).toEqual([]);
  });
}

// #1582 R1-M1: a gateway address typed without `http://` is read like its
// `http://` spelling, as IPFS, not as a plain http page on the gateway host.
// With the node stopped that difference is visible: IPFS input gets the
// "node is not running" page, a plain http page would just load.
test('a scheme-less gateway host:port/ipfs/<cid> is IPFS, like its http:// spelling', async ({
  window,
  electronApp,
}) => {
  const cid = 'QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR';
  await electronApp.evaluate(() => {
    const registry = process.mainModule.require('./src/main/service-registry');
    registry.updateService('ipfs', { mode: 'disabled' });
  });
  const input = window.locator('[data-test="address-input"]');
  const pageText = () => evalInActiveWebview(window, 'document.body?.innerText || ""');
  const outcome = async (typed) => {
    await input.click();
    await input.fill(typed);
    await input.press('Enter');
    await expect.poll(pageText).toMatch(/IPFS node is not running/);
    return input.inputValue();
  };

  await outcome(`ipfs://${cid}`);
  const withScheme = await outcome(`http://127.0.0.1:8080/ipfs/${cid}`);
  for (const gateway of ['127.0.0.1:8080', 'localhost:8080', '[::1]:8080']) {
    const shown = await outcome(`${gateway}/ipfs/${cid}`);
    expect(shown).toBe(withScheme.replace('127.0.0.1:8080', gateway));
  }
  await window.screenshot({ path: test.info().outputPath('scheme-less-gateway.png') });
});

const evalInActiveWebview = (window, snippet) =>
  window.evaluate(async (source) => {
    const webview = document.querySelector('webview:not(.hidden)');
    if (!webview || typeof webview.executeJavaScript !== 'function') return null;
    try {
      return await webview.executeJavaScript(source);
    } catch {
      return null;
    }
  }, snippet);

// Prove a navigation actually went through the harness stub
// (`makeHttpStubHandler` in src/main/test-harness.js) rather than out to the
// public internet. The stub embeds the request URL in a
// <p data-test="harness-http-stub-url"> element, so the presence of that text
// inside the active webview is unambiguous evidence the request was
// intercepted at the protocol-handler layer and served in-process. Without
// this assertion a spec would still pass even if the harness regressed back
// to letting Chromium reach the network.
const expectHarnessStubServed = (window, expectedUrl) =>
  expect
    .poll(
      () =>
        window.evaluate(async () => {
          const wv = document.querySelector('webview:not(.hidden)');
          if (!wv || typeof wv.executeJavaScript !== 'function') return null;
          try {
            return await wv.executeJavaScript(
              'document.querySelector(\'[data-test="harness-http-stub-url"]\')?.textContent || null'
            );
          } catch {
            return null;
          }
        }),
      { message: 'Waiting for harness http(s) stub to be served', timeout: 5_000 }
    )
    .toBe(expectedUrl);

test('typing a 64-char hex hash normalises to bzz:// in the address bar', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(`bzz://${SAMPLE_BZZ_HASH}/`, {
    body: '<!doctype html><title>fixture</title><h1>fixture</h1>',
  });

  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(SAMPLE_BZZ_HASH);
  await input.press('Enter');

  // The renderer rewrites the input value to the canonical bzz:// form
  // synchronously inside loadTarget; no need to wait for the webview.
  await expect(input).toHaveValue(`bzz://${SAMPLE_BZZ_HASH}`);
});

test('typing a bzz:// URL with a path preserves the path in the address bar', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(`bzz://${SAMPLE_BZZ_HASH}/`, {
    body: '<!doctype html><title>fixture</title>',
  });

  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(`bzz://${SAMPLE_BZZ_HASH}/about`);
  await input.press('Enter');

  await expect(input).toHaveValue(`bzz://${SAMPLE_BZZ_HASH}/about`);
});

test('typing a bzz:// URL with a colon in a directory name navigates to it', async ({
  window,
  harness,
}) => {
  // `:` is a legal Swarm manifest directory name. The gateway URL the probe
  // and the load are both built from is composed relative to
  // `<bee-api>/bzz/<hash>/`, and a *bare* relative reference whose first
  // segment carries a `:` parses as an absolute URL with that segment as its
  // scheme (RFC 3986 §4.2) — which used to leave the composed target as the
  // bare `re:port`, drop the navigation, and strand the tab on the page it
  // was already showing.
  const target = `bzz://${SAMPLE_BZZ_HASH}/re:port/`;
  await harness.setContentFixture(target, {
    body: '<!doctype html><title>colon dir</title><p data-test="colon-dir">colon directory served</p>',
  });

  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(target);
  await input.press('Enter');

  await expect(input).toHaveValue(target);
  await expect
    .poll(
      () =>
        evalInActiveWebview(
          window,
          'document.querySelector(\'[data-test="colon-dir"]\')?.textContent || null'
        ),
      { message: 'Waiting for the colon-named directory fixture to render', timeout: 10_000 }
    )
    .toBe('colon directory served');
});

test('typing a bare HTTPS domain auto-prefixes the scheme and stays inside the harness', async ({
  window,
}) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill('example.com');
  await input.press('Enter');

  await expect(input).toHaveValue('https://example.com');
  await expectHarnessStubServed(window, 'https://example.com/');
});

test('typing a non-URL query searches with the default provider', async ({ window }) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill('best pizza near me');
  await input.press('Enter');

  await expect(input).toHaveValue('https://duckduckgo.com/?q=best%20pizza%20near%20me');
  await expectHarnessStubServed(window, 'https://duckduckgo.com/?q=best%20pizza%20near%20me');
});

test('a custom search engine added in Settings persists and handles address-bar queries', async ({
  window,
}) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill('freedom://settings/search');
  await input.press('Enter');

  await expect
    .poll(() => evalInActiveWebview(window, `!!document.getElementById('add-search-provider')`), {
      message: 'Waiting for Search settings to render',
      timeout: 10_000,
    })
    .toBe(true);

  await evalInActiveWebview(
    window,
    `(() => {
      document.getElementById('add-search-provider').click();
      const name = document.getElementById('custom-search-provider-name');
      const template = document.getElementById('custom-search-provider-template');
      name.value = 'Private Search';
      template.value = 'https://search.example/?q={searchTerms}&source=freedom';
      name.dispatchEvent(new Event('input', { bubbles: true }));
      template.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('save-search-provider').click();
      return true;
    })()`
  );

  await expect
    .poll(
      () =>
        window.evaluate(async () => {
          const settings = await window.electronAPI.getSettings();
          return {
            selected: settings.searchProvider,
            provider: settings.customSearchProviders?.[0],
          };
        }),
      { message: 'Waiting for the custom search engine to persist', timeout: 10_000 }
    )
    .toMatchObject({
      selected: expect.stringMatching(/^custom:/),
      provider: {
        name: 'Private Search',
        searchUrlTemplate: 'https://search.example/?q={searchTerms}&source=freedom',
      },
    });

  await window.reload();
  await window.waitForSelector('[data-test="address-input"]');

  const reloadedInput = window.locator('[data-test="address-input"]');
  await reloadedInput.click();
  await reloadedInput.fill('freedom browser privacy');
  await reloadedInput.press('Enter');

  const expectedUrl = 'https://search.example/?q=freedom%20browser%20privacy&source=freedom';
  await expect(reloadedInput).toHaveValue(expectedUrl);
  await expectHarnessStubServed(window, expectedUrl);
});

// ---------------------------------------------------------------------------
// Address-bar editing behaviours that have to match Chrome's omnibox.
//
// All four cases share one concept — Chrome's "user input in progress": an
// uncommitted edit belongs to the tab, survives anything the page does, and
// is ended only by the user (commit, Escape, or picking a suggestion).
//   #305 a page commit must not overwrite text the user is typing
//   #314 an unsubmitted edit survives switching tabs and back
//   #310 Escape restores the page URL and keeps focus, in Chrome's stages
//   #313 arrow keys stop at both ends and return to the typed text
//
// Asserted at the chrome layer (input value, focus, dropdown rows), which is
// where the behaviour lives; the harness serves the page content in-process.

const PAGE_A = `bzz://${SAMPLE_BZZ_HASH}/`;
const HASH_B = 'b'.repeat(64);
const PAGE_B = `bzz://${HASH_B}/`;

const addressState = (window) =>
  window.evaluate(() => {
    const input = document.getElementById('address-input');
    return {
      value: input.value,
      focused: document.activeElement === input,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
    };
  });

const suggestionRows = (window) =>
  window.evaluate(() =>
    Array.from(document.querySelectorAll('#autocomplete-dropdown .autocomplete-item')).map(
      (item) => ({
        url: item.dataset.url,
        selected: item.classList.contains('selected'),
      })
    )
  );

// Navigate the active tab and wait for the address bar to settle on the
// canonical display URL for the target.
const goTo = async (window, url) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(url);
  await input.press('Enter');
  await expect(input).toHaveValue(url);
};

// Type into the address bar the way a user does (real key events, so the
// `input` listener that marks the edit as "in progress" actually fires).
const typeInAddressBar = async (window, text) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill('');
  await window.keyboard.type(text);
};

// Open the suggestion dropdown for `query` and wait for at least `minRows`
// rows. Suggestions come from open tabs, history and bookmarks; the specs
// below seed history by actually visiting the fixtures first.
const openSuggestions = async (window, query, minRows) => {
  await typeInAddressBar(window, query);
  await expect
    .poll(async () => (await suggestionRows(window)).length, {
      message: `Waiting for ${minRows}+ autocomplete rows for "${query}"`,
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(minRows);
  return suggestionRows(window);
};

// #503: history suggestions are looked up per query in main (a bounded query
// in the history search worker), no longer from a whole-table copy refreshed
// after each navigation. A page that is only in history — not open, not
// bookmarked — must still be found by its title and its URL.
test('a page that is only in history is suggested by title and by URL (#503)', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(PAGE_B, {
    body: '<!doctype html><title>Quokka Field Notes</title><h1>B</h1>',
  });
  await harness.setContentFixture(PAGE_A, { body: '<!doctype html><title>PageA</title>' });

  await goTo(window, PAGE_B);
  await expect(window.locator('[data-test="tab"] .tab-title').first()).toHaveText(
    'Quokka Field Notes',
    { timeout: 10_000 }
  );
  // Leave it, so the only way to suggest it is from history.
  await goTo(window, PAGE_A);
  await expect(window.locator('[data-test="tab"] .tab-title').first()).toHaveText('PageA', {
    timeout: 10_000,
  });

  // The title is recorded when the page reports it; retype until it lands.
  await expect
    .poll(
      async () => {
        await typeInAddressBar(window, 'quokka FIELD');
        await window.waitForTimeout(400);
        return (await suggestionRows(window)).map((row) => row.url);
      },
      { timeout: 15_000 }
    )
    .toContain(PAGE_B);
  await window.keyboard.press('Escape');
  await expect(window.locator('#autocomplete-dropdown')).toBeHidden();
  const byUrl = await openSuggestions(window, HASH_B.slice(0, 12), 1);
  expect(byUrl.map((row) => row.url)).toContain(PAGE_B);
  await window.keyboard.press('Escape');
});

test('a page commit does not overwrite text the user is typing (#305)', async ({
  window,
  harness,
}) => {
  // Page A redirects itself a moment after load, like a login hop or a
  // shortener — the exact shape that used to wipe a half-typed address.
  await harness.setContentFixture(PAGE_A, {
    body: `<!doctype html><title>PageA</title><h1>Page A</h1><script>setTimeout(() => { location.href = '${PAGE_B}'; }, 1200);</script>`,
  });
  await harness.setContentFixture(PAGE_B, {
    body: '<!doctype html><title>PageB</title><h1>Page B</h1>',
  });

  await goTo(window, PAGE_A);

  const draft = 'my-important-note.eth/deep/link';
  await typeInAddressBar(window, draft);
  expect(await addressState(window)).toMatchObject({ value: draft, focused: true });

  // Let the page's redirect commit.
  await expect(window.locator('[data-test="tab"] .tab-title').first()).toHaveText('PageB', {
    timeout: 10_000,
  });

  // The typed text is still there, still focused, caret untouched.
  const afterRedirect = await addressState(window);
  expect(afterRedirect).toMatchObject({ value: draft, focused: true });
  expect(afterRedirect.selectionStart).toBe(draft.length);

  // …and the page's own URL was tracked underneath, so Escape still knows
  // what the tab is actually showing.
  await window.keyboard.press('Escape');
  expect(await addressState(window)).toMatchObject({
    value: PAGE_B,
    focused: true,
  });
});

test('a page-driven name resolution does not overwrite text the user is typing (#305)', async ({
  window,
  harness,
}) => {
  // Same shape as the test above, but the page redirects to an *ENS name*.
  // That route takes an extra hop: the will-navigate bounce enters
  // `loadTarget` page-initiated (which holds the edit), the name resolves
  // asynchronously, and the resolution re-enters `loadTarget` to load the
  // content. The continuation must stay page-initiated — otherwise it ends
  // the edit the outer call just held and repaints over the typed text.
  const RESOLVED_HASH = 'c'.repeat(64);
  await harness.setEnsFixture('name.eth', {
    type: 'ok',
    name: 'name.eth',
    protocol: 'bzz',
    decoded: RESOLVED_HASH,
    uri: `bzz://${RESOLVED_HASH}`,
    trust: { level: 'verified', queried: ['a.test', 'b.test'], agreed: ['a.test', 'b.test'] },
  });
  await harness.setProbeFixture(RESOLVED_HASH, { ok: true });
  await harness.setContentFixture('bzz://name.eth/', {
    body: '<!doctype html><title>ResolvedName</title><h1>resolved</h1>',
  });
  await harness.setContentFixture(PAGE_A, {
    body: `<!doctype html><title>PageA</title><h1>Page A</h1><script>setTimeout(() => { location.href = 'bzz://name.eth/'; }, 1200);</script>`,
  });

  await goTo(window, PAGE_A);

  const draft = 'my-important-note.eth/deep/link';
  await typeInAddressBar(window, draft);
  expect(await addressState(window)).toMatchObject({ value: draft, focused: true });

  // Let the scripted navigation resolve and commit.
  await expect(window.locator('[data-test="tab"] .tab-title').first()).toHaveText('ResolvedName', {
    timeout: 15_000,
  });

  const afterResolution = await addressState(window);
  expect(afterResolution).toMatchObject({ value: draft, focused: true });
  expect(afterResolution.selectionStart).toBe(draft.length);

  // The resolved page's own display URL was still tracked underneath.
  await window.keyboard.press('Escape');
  expect(await addressState(window)).toMatchObject({
    value: 'bzz://name.eth/',
    focused: true,
  });
});

test('an unsubmitted address-bar edit survives switching tabs and back (#314)', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(PAGE_A, {
    body: '<!doctype html><title>PageA</title><p>alpha</p>',
  });

  await goTo(window, PAGE_A);
  await typeInAddressBar(window, 'half-typed-url');
  // Put the caret in the middle: Chrome restores the selection too.
  await window.evaluate(() => document.getElementById('address-input').setSelectionRange(4, 9));

  await window.locator('[data-test="new-tab-btn"]').click();
  await expect(window.locator('[data-test="tab"][data-tab-id="2"]')).toHaveClass(/active/);
  // The new tab shows its own (empty) address bar, not tab 1's draft.
  expect((await addressState(window)).value).toBe('');

  await window.locator('[data-test="tab"][data-tab-id="1"]').click();
  await expect(window.locator('[data-test="tab"][data-tab-id="1"]')).toHaveClass(/active/);

  const restored = await addressState(window);
  expect(restored).toMatchObject({ value: 'half-typed-url', focused: true });
  expect([restored.selectionStart, restored.selectionEnd]).toEqual([4, 9]);

  // Escape ends the edit, so the tab goes back to showing its page URL and
  // stops carrying a draft across switches.
  await window.keyboard.press('Escape');
  await window.locator('[data-test="tab"][data-tab-id="2"]').click();
  await window.locator('[data-test="tab"][data-tab-id="1"]').click();
  expect((await addressState(window)).value).toBe(PAGE_A);
});

test('Escape with the dropdown open restores the typed text, then the page URL, keeping focus (#310)', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(PAGE_A, {
    body: '<!doctype html><title>PageA</title><p>alpha</p>',
  });
  await harness.setContentFixture(PAGE_B, {
    body: '<!doctype html><title>PageB</title><p>beta</p>',
  });

  // Two visited pages give the dropdown something to show for "bzz".
  await goTo(window, PAGE_B);
  await goTo(window, PAGE_A);

  await openSuggestions(window, 'bzz', 1);
  await window.keyboard.press('ArrowDown');
  const previewed = await addressState(window);
  expect(previewed.value).not.toBe('bzz');

  // First Escape: back to the text the user typed, dropdown closed, focus
  // kept — never a blurred fragment that looks like a committed URL.
  await window.keyboard.press('Escape');
  expect(await addressState(window)).toMatchObject({ value: 'bzz', focused: true });
  await expect(window.locator('#autocomplete-dropdown')).toHaveClass(/hidden/);

  // Second Escape: revert to the URL of the page actually on screen, still
  // focused, with the text selected.
  await window.keyboard.press('Escape');
  const reverted = await addressState(window);
  expect(reverted).toMatchObject({ value: PAGE_A, focused: true });
  expect([reverted.selectionStart, reverted.selectionEnd]).toEqual([0, reverted.value.length]);

  // Third Escape: focus leaves the bar (Chrome's "move focus to the page").
  await window.keyboard.press('Escape');
  expect(await addressState(window)).toMatchObject({
    value: PAGE_A,
    focused: false,
  });
});

test('arrow keys stop at both ends of the dropdown and return to the typed text (#313)', async ({
  window,
  harness,
}) => {
  await harness.setContentFixture(PAGE_A, {
    body: '<!doctype html><title>PageA</title><p>alpha</p>',
  });
  await harness.setContentFixture(PAGE_B, {
    body: '<!doctype html><title>PageB</title><p>beta</p>',
  });

  await goTo(window, PAGE_B);
  await goTo(window, PAGE_A);

  const rows = await openSuggestions(window, 'bzz', 2);

  // Walk to the last row…
  for (let i = 0; i < rows.length; i += 1) {
    await window.keyboard.press('ArrowDown');
  }
  expect((await addressState(window)).value).toBe(rows[rows.length - 1].url);

  // …one more ArrowDown stops there instead of wrapping to the first row.
  await window.keyboard.press('ArrowDown');
  expect((await addressState(window)).value).toBe(rows[rows.length - 1].url);

  // Walk back up: the row above the first suggestion is the typed text.
  for (let i = 0; i < rows.length; i += 1) {
    await window.keyboard.press('ArrowUp');
  }
  expect((await addressState(window)).value).toBe('bzz');
  expect((await suggestionRows(window)).some((row) => row.selected)).toBe(false);

  // …and one more ArrowUp stays on the typed text rather than teleporting to
  // the bottom of the list.
  await window.keyboard.press('ArrowUp');
  expect((await addressState(window)).value).toBe('bzz');

  // Mouse hover moves the highlight, so Enter would commit the row under the
  // cursor rather than the typed text.
  await window.locator('#autocomplete-dropdown .autocomplete-item').last().hover();
  const hovered = await suggestionRows(window);
  expect(hovered[hovered.length - 1].selected).toBe(true);
});

// Gateway-form `ipfs:` iframes/links/sub-resources redirect onto their own
// canonical origin (security audit O-3, #430). Declared here rather than in
// a spec file of its own so the `e2e-address-bar-ens` CI job runs them; see
// the header of `ipfs-gateway-form.cases.js`.
require('./ipfs-gateway-form.cases');

/**
 * rad-browser page-script tests.
 *
 * The script is a classic (non-module) page script that runs `init()` at
 * load and touches DOM globals, so it can't just be `require()`d. These
 * tests extract the specific helper under test from the source and evaluate
 * it in isolation.
 */

const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, 'rad-browser.js'), 'utf8');

/** Pull a top-level `const NAME = ...` / `[async] function NAME(...)` out of the source,
 * after `prelude` (the page globals they read). */
function loadHelpers(names, prelude = '') {
  const chunks = names.map((name) => {
    const constStart = SOURCE.indexOf(`const ${name} =`);
    let fnStart = SOURCE.indexOf(`function ${name}(`);
    // An async function keeps its `async`.
    if (fnStart !== -1 && SOURCE.slice(fnStart - 6, fnStart) === 'async ') fnStart -= 6;
    const start = fnStart !== -1 ? fnStart : constStart;
    expect(start).toBeGreaterThanOrEqual(0);
    // A function ends at its top-level closing brace; other helpers are
    // separated by a blank line at top level.
    if (fnStart !== -1) return SOURCE.slice(start, SOURCE.indexOf('\n}\n', start) + 2);
    const end = SOURCE.indexOf('\n\n', start);
    return SOURCE.slice(start, end === -1 ? undefined : end);
  });
  return new Function(`${prelude}\n${chunks.join('\n')}\nreturn { ${names.join(', ')} };`)();
}

const { escapeHtml } = loadHelpers(['HTML_ESCAPES', 'escapeHtml']);
const { parseViewerPath, serializeViewerPath } = loadHelpers([
  'FULL_REVISION_RE',
  'parseViewerPath',
  'serializeViewerPath',
]);
const { encodePathSegments } = loadHelpers(['encodePathSegments']);
const { buildViewerHref } = loadHelpers(['buildViewerHref']);
const { resolveRevision } = loadHelpers(['resolveRevision']);
const { toCount } = loadHelpers(['toCount']);
const REVISION = '0123456789abcdef0123456789abcdef01234567';

describe('escapeHtml', () => {
  test('escapes the text-context metacharacters', () => {
    expect(escapeHtml('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;');
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  // The regression: a textContent -> innerHTML escaper leaves quotes intact,
  // and this page interpolates repository-supplied names into data-path="…" on a
  // privileged internal page with full freedomAPI access.
  test('escapes quotes so attribute contexts cannot be broken out of', () => {
    expect(escapeHtml('pwn.md" onmouseover="alert(1)')).toBe(
      'pwn.md&quot; onmouseover=&quot;alert(1)'
    );
    expect(escapeHtml("pwn.md' onmouseover='alert(1)")).toBe(
      'pwn.md&#39; onmouseover=&#39;alert(1)'
    );
  });

  // No renderable metacharacter may survive, whichever context the caller
  // interpolates into. (The rendered-DOM side of this is covered by driving
  // the real page against a hostile repository fixture.)
  test('output carries no raw HTML metacharacters', () => {
    const hostile = `x" onmouseover="alert(1)" y='<b>&</b>'`;
    expect(escapeHtml(hostile)).not.toMatch(/["'<>]/);
    expect(escapeHtml(hostile)).toBe(
      'x&quot; onmouseover=&quot;alert(1)&quot; y=&#39;&lt;b&gt;&amp;&lt;/b&gt;&#39;'
    );
  });

  test('nullish input yields an empty string', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
  });
});

// #661: seed listings and repo metadata are remote JSON, and their counts go
// into innerHTML unescaped as numbers. A string where a number belongs must
// never reach the markup.
describe('toCount', () => {
  test('passes real counts through', () => {
    expect(toCount(0)).toBe(0);
    expect(toCount(7)).toBe(7);
    expect(toCount(12345)).toBe(12345);
    expect(toCount('42')).toBe(42);
    expect(toCount(3.9)).toBe(3);
  });

  test('turns hostile or missing values into 0', () => {
    expect(toCount('<img src=x>')).toBe(0);
    expect(toCount('1<style>body{display:none}</style>')).toBe(0);
    expect(toCount({ toString: () => '<iframe>' })).toBe(0);
    expect(toCount(['<b>'])).toBe(0);
    expect(toCount(null)).toBe(0);
    expect(toCount(undefined)).toBe(0);
    expect(toCount(NaN)).toBe(0);
    expect(toCount(Infinity)).toBe(0);
    expect(toCount(-5)).toBe(0);
  });
});

// Every remote count or id interpolated into innerHTML must pass through
// toCount() or escapeHtml(); these are the sites #661 found bare.
describe('remote fields reaching innerHTML', () => {
  test('seeder counts are coerced in both repo lists and the header', () => {
    expect(SOURCE).not.toMatch(/repo\.seeding \|\| 0/);
    expect(SOURCE.match(/const seeders = toCount\(repo\.seeding\);/g)).toHaveLength(2);
    expect(SOURCE).toContain('const seeding = toCount(meta.seeding);');
  });

  test('header, stats and last-commit fields are coerced or escaped', () => {
    expect(SOURCE).toContain('${escapeHtml(visibility)}');
    expect(SOURCE).toContain('${escapeHtml(sha)}');
    expect(SOURCE).not.toMatch(/formatNumber\(stats\.\w+ \|\| 0\)/);
  });
});

describe('rad-browser.html CSP (#661)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'rad-browser.html'), 'utf8');
  const policy = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)[1];
  const directives = Object.fromEntries(
    policy
      .split(';')
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name, sources])
  );

  test("falls back to 'self' for everything it does not name", () => {
    expect(directives['default-src']).toEqual(["'self'"]);
  });

  test('loads styles only from its own files', () => {
    expect(directives['style-src']).toEqual(["'self'"]);
  });

  test('README images still load from every source they did before', () => {
    // The old policy left img-src open; tightening default-src must not
    // silently break http:// badges or web3:-hosted README images.
    expect(directives['img-src']).toEqual(
      expect.arrayContaining(["'self'", 'data:', 'https:', 'http:', 'web3:'])
    );
  });

  test('img-src lists exactly the schemes DOMPurify lets through', () => {
    // README HTML goes through DOMPurify before it reaches the DOM, so an
    // image URL only loads if both DOMPurify keeps it and img-src allows
    // it. Read DOMPurify's own default URI filter out of the vendored
    // build, so a DOMPurify bump that changes it fails here.
    const purify = fs.readFileSync(
      path.join(__dirname, '..', '..', 'vendor', 'purify.min.js'),
      'utf8'
    );
    const literal = purify.match(/\/(\^\(\?:\(\?:\(\?:f\|ht\)tps\?\|[^\n]*?\$\)\))\/i/);
    expect(literal).not.toBeNull();
    const allowedUri = new RegExp(literal[1], 'i');
    const keeps = (scheme) => allowedUri.test(`${scheme}//host/logo.png`);
    // data: is let through for <img> separately (DATA_URI_TAGS); blob: is
    // the file view's own object URLs, never README markup's.
    const listed = directives['img-src'].filter(
      (s) => s.endsWith(':') && s !== 'data:' && s !== 'blob:'
    );
    expect(keeps('blob:')).toBe(false);
    for (const scheme of listed) expect([scheme, keeps(scheme)]).toEqual([scheme, true]);
    // Every dweb scheme Freedom serves that DOMPurify keeps must be listed.
    for (const scheme of ['web3:', 'ipfs:', 'ipns:', 'bzz:', 'rad:']) {
      expect([scheme, listed.includes(scheme)]).toEqual([scheme, keeps(scheme)]);
    }
  });

  test('reads only radapi: and the public seed', () => {
    expect(directives['connect-src']).toEqual(["'self'", 'radapi:', 'https://seed.radicle.xyz']);
  });

  test('every fetch target in the page script is covered by connect-src', () => {
    expect(SOURCE).toContain("const PUBLIC_SEED = 'https://seed.radicle.xyz';");
  });
});

describe('historical revision routing', () => {
  test('extracts full commit ids from tree and blob routes', () => {
    expect(parseViewerPath(`/tree/${REVISION}/src/main.rs`)).toEqual({
      logicalPath: 'tree/src/main.rs',
      revision: REVISION,
    });
    expect(parseViewerPath(`blob/${REVISION}/README.md`)).toEqual({
      logicalPath: 'blob/README.md',
      revision: REVISION,
    });
    expect(parseViewerPath(`tree/${REVISION}`)).toEqual({ logicalPath: '', revision: REVISION });
  });

  test('does not interpret branch names or abbreviated hashes as revisions', () => {
    expect(parseViewerPath('tree/main/src')).toEqual({
      logicalPath: 'tree/main/src',
      revision: null,
    });
    expect(parseViewerPath('tree/0123456/src')).toEqual({
      logicalPath: 'tree/0123456/src',
      revision: null,
    });
  });

  test('keeps subsequent navigation pinned to the selected revision', () => {
    expect(serializeViewerPath('', REVISION)).toBe(`tree/${REVISION}`);
    expect(serializeViewerPath('tree/src', REVISION)).toBe(`tree/${REVISION}/src`);
    expect(serializeViewerPath('blob/README.md', REVISION)).toBe(`blob/${REVISION}/README.md`);
    expect(serializeViewerPath('tree/src', null)).toBe('tree/src');
  });
});

describe('encodePathSegments', () => {
  // The main-process boundary decodeURIComponent()s each segment and 400s on
  // an invalid escape, so an unencoded `%` in a legitimate file name made the
  // viewer show "Failed to load file" for a file that exists.
  test('encodes names the API boundary would otherwise reject or truncate', () => {
    expect(encodePathSegments('100%.md')).toBe('100%25.md');
    expect(encodePathSegments('docs/notes#1.md')).toBe('docs/notes%231.md');
    expect(encodePathSegments('docs/a?b.txt')).toBe('docs/a%3Fb.txt');
    expect(encodePathSegments('src/lib/ünïcode.rs')).toBe('src/lib/%C3%BCn%C3%AFcode.rs');
  });

  test('keeps the segment separators and drops empty segments', () => {
    expect(encodePathSegments('src/main.rs')).toBe('src/main.rs');
    expect(encodePathSegments('/src//main.rs/')).toBe('src/main.rs');
    expect(encodePathSegments('')).toBe('');
    expect(encodePathSegments(null)).toBe('');
  });

  // Traversal segments stay verbatim: the main-process boundary is what
  // rejects them (encoding them here would smuggle them past that check).
  test('does not encode dot segments into something the boundary would accept', () => {
    expect(encodePathSegments('../secret')).toBe('../secret');
    expect(encodePathSegments('a/./b')).toBe('a/./b');
  });
});

describe('buildViewerHref', () => {
  const BASE = 'radapi://local';

  test('builds the internal viewer URL for a well-formed RID', () => {
    const href = buildViewerHref('z3gqcJUoA1n9HaHKufZs5FCSGazv5', BASE);
    const url = new URL(href, 'file:///app/src/renderer/pages/');
    expect(url.searchParams.get('rid')).toBe('z3gqcJUoA1n9HaHKufZs5FCSGazv5');
    expect(url.searchParams.get('base')).toBe(BASE);
  });

  // A seed node is untrusted input: an `&base=` smuggled through the RID
  // used to win URLSearchParams.get() and repoint this privileged page's
  // API reads at the attacker's origin.
  test('neutralizes a hostile RID that tries to inject its own base', () => {
    const href = buildViewerHref('zabc&base=https://evil.example', BASE);
    const url = new URL(href, 'file:///app/src/renderer/pages/');
    expect(url.searchParams.get('base')).toBe(BASE);
    expect(url.searchParams.get('rid')).toBe('zabc&base=https://evil.example');
    expect(url.searchParams.getAll('base')).toEqual([BASE]);
  });

  test('neutralizes hostile RIDs that try to add a fragment or extra params', () => {
    for (const hostile of ['zabc#/x', 'zabc?base=https://evil.example', 'zabc&status=offline']) {
      const url = new URL(buildViewerHref(hostile, BASE), 'file:///app/src/renderer/pages/');
      expect(url.searchParams.get('base')).toBe(BASE);
      expect(url.searchParams.get('status')).toBeNull();
      expect(url.hash).toBe('');
    }
  });
});

describe('resolveRevision', () => {
  test('a pinned object id wins over the repository head', () => {
    expect(resolveRevision('aaaa', REVISION)).toEqual({ sha: REVISION, pinned: true });
  });

  // The regression: the "no head → No commit history found" bail-out ran
  // before the deep link was parsed, so a valid pinned OID could not rescue
  // a repo whose head is unresolvable.
  test('a pinned object id serves a repo with no resolvable head', () => {
    expect(resolveRevision(null, REVISION)).toEqual({ sha: REVISION, pinned: true });
    expect(resolveRevision(undefined, REVISION)).toEqual({ sha: REVISION, pinned: true });
  });

  test('falls back to the repository head, unpinned, without a deep link', () => {
    expect(resolveRevision('aaaa', null)).toEqual({ sha: 'aaaa', pinned: false });
    expect(resolveRevision(null, null)).toEqual({ sha: null, pinned: false });
  });
});

describe('seedProgressText', () => {
  const { seedProgressText, seedPhaseText } = loadHelpers(['seedProgressText', 'seedPhaseText']);
  const WAIT = 'A large repository can take several minutes.';

  test("a peer's failure names its position; a summary of several, their count", () => {
    expect(
      seedPhaseText({ progress: { phase: 'peer-failed', nid: 'z6Mk', index: 2, total: 5 } })
    ).toBe('Trying another seed (2/5)…');
    expect(
      seedPhaseText({ progress: { phase: 'peer-failed', count: 12, reason: 'refused' } })
    ).toBe('12 seeds failed; trying another…');
    expect(seedPhaseText({ progress: { phase: 'peer-failed', count: 1, reason: 'x' } })).toBe(
      '1 seed failed; trying another…'
    );
  });

  // #1448: one seed's fetch of a repository of heartwood's size takes about
  // 5 minutes, so every line the page shows while it fetches says so.
  test('every line while the fetch runs says a large repository can take several minutes', () => {
    const statuses = [
      { progress: { phase: 'starting' }, seedersKnown: null },
      { progress: { phase: 'starting' }, seedersKnown: 3 },
      { progress: { phase: 'resolving', candidates: 2 } },
      { progress: { phase: 'connecting', addr: 'seed.example:8776', index: 1, total: 2 } },
      { progress: { phase: 'fetching', nid: 'z6Mk', index: 1, total: 2 } },
      { progress: { phase: 'peer-failed', nid: 'z6Mk', index: 1, total: 2 } },
      { progress: { phase: 'peer-failed', count: 9, reason: 'refused' } },
      { progress: null, seedersKnown: null },
    ];
    for (const status of statuses) {
      expect(seedProgressText(status)).toBe(`${seedPhaseText(status)} ${WAIT}`);
    }
    expect(seedProgressText(statuses[4])).toBe(
      'Fetching repository (1/2)… A large repository can take several minutes.'
    );
    expect(seedProgressText(statuses[0])).toBe(
      'Fetching from the network… A large repository can take several minutes.'
    );
  });
});

// freedom-core design 0008, "The raw endpoint": the file view shows images
// and offers every file as a download, from radapi:'s /raw/.
describe('raw files: images and downloads', () => {
  const ROOT = 'radapi://local/api/v1/repos/rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
  const { rawFileUrl } = loadHelpers(
    ['encodePathSegments', 'rawFileUrl'],
    `const repoApiRoot = '${ROOT}';`
  );
  const { isImageFile } = loadHelpers(['IMAGE_EXTENSIONS', 'isImageFile']);
  const { downloadLink } = loadHelpers(['HTML_ESCAPES', 'escapeHtml', 'downloadLink']);

  test("a file's raw URL is at its commit, each segment encoded", () => {
    expect(rawFileUrl(REVISION, 'docs/100%/logo #1.png')).toBe(
      `${ROOT}/raw/${REVISION}/docs/100%25/logo%20%231.png`
    );
  });

  test("the images it shows are the raw endpoint's image types", () => {
    for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'f.avif', 'favicon.ico']) {
      expect([name, isImageFile(name)]).toEqual([name, true]);
    }
    for (const name of ['logo.svg', 'photo.bmp', 'page.html', 'png.txt', 'link']) {
      expect([name, isImageFile(name)]).toEqual([name, false]);
    }
  });

  test('the download link escapes the URL and the name', () => {
    const link = downloadLink(`${ROOT}/raw/${REVISION}/x"y.bin`, 'x" onclick="alert(1)');
    expect(link).toBe(
      `<a class="file-download" href="${ROOT}/raw/${REVISION}/x&quot;y.bin" ` +
        'download="x&quot; onclick=&quot;alert(1)">Download</a>'
    );
  });

  test('"Binary file not shown." is gone: every file view the raw endpoint serves offers the download', () => {
    expect(SOURCE).not.toContain('Binary file not shown');
    expect(SOURCE.match(/downloadLink\(rawUrl, name\)/g)).toHaveLength(2);
    expect(SOURCE).toContain('renderBlob(blob, rawFileUrl(headSha, viewPath));');
  });

  // A /blob/ 413 is past the 16 MiB text view; the raw endpoint serves up to
  // 64 MiB. Its HEAD says which.
  describe('a file too large to show', () => {
    const calls = [];
    let answers = {};
    globalThis.__radBrowserFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      calls.push([method, url]);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return new Response(answer.body ?? null, { status: answer.status });
    };
    const { fetchBlob } = loadHelpers(
      ['encodePathSegments', 'rawFileUrl', 'fetchBlob'],
      `const repoApiRoot = '${ROOT}'; const fetch = globalThis.__radBrowserFetch;` +
        ' const console = { error() {} };'
    );
    afterAll(() => {
      delete globalThis.__radBrowserFetch;
    });
    beforeEach(() => {
      calls.length = 0;
    });

    test('downloads when the raw endpoint would serve it, or when its HEAD fails otherwise', async () => {
      for (const head of [{ status: 200 }, { status: 503 }, new Error('offline')]) {
        answers = { GET: { status: 413, body: '{"error":"too large"}' }, HEAD: head };
        expect(await fetchBlob(REVISION, 'dir/big.bin')).toEqual({
          name: 'big.bin',
          tooLarge: true,
          downloadable: true,
        });
      }
      expect(calls.slice(0, 2)).toEqual([
        ['GET', `${ROOT}/blob/${REVISION}/dir/big.bin`],
        ['HEAD', `${ROOT}/raw/${REVISION}/dir/big.bin`],
      ]);
    });

    test("not past the raw endpoint's own cap: its HEAD is 413", async () => {
      answers = { GET: { status: 413, body: '{}' }, HEAD: { status: 413 } };
      expect(await fetchBlob(REVISION, 'huge.bin')).toEqual({
        name: 'huge.bin',
        tooLarge: true,
        downloadable: false,
      });
    });

    test('a file the text view serves asks nothing more', async () => {
      answers = { GET: { status: 200, body: '{"binary":false,"name":"a.txt","content":"x"}' } };
      expect(await fetchBlob(REVISION, 'a.txt')).toEqual({
        binary: false,
        name: 'a.txt',
        content: 'x',
      });
      expect(calls).toEqual([['GET', `${ROOT}/blob/${REVISION}/a.txt`]]);
    });
  });

  describe('the binary file view', () => {
    const view = { innerHTML: '', querySelector: () => null };
    globalThis.__radBrowserView = view;
    const { renderBlob } = loadHelpers(
      [
        'HTML_ESCAPES',
        'escapeHtml',
        'downloadLink',
        'IMAGE_EXTENSIONS',
        'isImageFile',
        'wireDownloadLink',
        'renderBlob',
      ],
      'const fileViewerEl = globalThis.__radBrowserView; const showImage = () => {};'
    );
    afterAll(() => {
      delete globalThis.__radBrowserView;
    });
    const URL_ = `${ROOT}/raw/${REVISION}/big.bin`;
    const text = () =>
      view.innerHTML
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    test('past the raw cap: no download link, and says it can be neither opened nor downloaded', () => {
      renderBlob({ name: 'big.bin', tooLarge: true, downloadable: false }, URL_);
      expect(view.innerHTML).not.toContain('file-download');
      expect(text()).toBe('big.bin Too large to open or download here');
    });

    test('past the text view only: the download link', () => {
      renderBlob({ name: 'big.bin', tooLarge: true, downloadable: true }, URL_);
      expect(view.innerHTML).toContain(`href="${URL_}" download="big.bin"`);
      expect(text()).toBe('big.bin Download Too large to show here');
    });

    test('a binary file that is not an image: the download link', () => {
      renderBlob({ name: 'big.bin', binary: true }, URL_);
      expect(view.innerHTML).toContain('class="file-download"');
      expect(text()).toBe('big.bin Download Binary file');
    });
  });

  test('img-src allows the object URLs the file view shows images from', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'rad-browser.html'), 'utf8');
    const policy = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)[1];
    expect(policy).toMatch(/img-src [^;]*\bblob:/);
    expect(policy).not.toMatch(/img-src [^;]*radapi:/);
  });
});

// Allow seeding from private windows (freedom-core design 0008, question 11):
// the repository-not-found state offers Seed where main says this window may
// seed, which a private window may only with the setting on, and a note
// naming the setting where it may not. Main decides each seed itself too.
describe('the Seed offer (0008, question 11)', () => {
  const classes = (...initial) => {
    const set = new Set(initial);
    return {
      toggle: (name, on) => (on ? set.add(name) : set.delete(name)),
      contains: (name) => set.has(name),
    };
  };

  function page(freedomAPI) {
    const ui = {
      window: { freedomAPI, location: { reload: jest.fn() } },
      seedBtn: { classList: classes(), addEventListener: jest.fn(), disabled: true },
      seedPrivateNote: { classList: classes('hidden') },
      seedStatus: { className: 'seed-status show seeding', textContent: 'Setting seeding policy…' },
      rid: 'z3gqcJUoA1n9HaHKufZs5FCSGazv5',
    };
    globalThis.__radSeedPage = ui;
    const helpers = loadHelpers(
      [
        'refreshSeedOffer',
        'offerSeed',
        'getErrorMessage',
        'seedProgressText',
        'seedPhaseText',
        'SEED_WATCH_MS',
        'repositoryInStorage',
        'seedRepository',
      ],
      'const { window, seedBtn, seedPrivateNote, seedStatus, rid } = globalThis.__radSeedPage; let seedOffered = false;'
    );
    const shown = () => ({
      seed: !ui.seedBtn.classList.contains('hidden'),
      note: !ui.seedPrivateNote.classList.contains('hidden'),
    });
    return { ...ui, ...helpers, shown };
  }

  afterEach(() => {
    delete globalThis.__radSeedPage;
  });

  test('Seed where main says the window may seed, the note where it may not', async () => {
    const allowed = page({ getRadicleSeedAvailability: jest.fn(async () => ({ available: true })) });
    await allowed.refreshSeedOffer();
    expect(allowed.shown()).toEqual({ seed: true, note: false });

    const refused = page({ getRadicleSeedAvailability: jest.fn(async () => ({ available: false })) });
    await refused.refreshSeedOffer();
    expect(refused.shown()).toEqual({ seed: false, note: true });
  });

  test("a page that can't ask keeps the button: main refuses the seed itself if it must", async () => {
    for (const freedomAPI of [
      undefined,
      {},
      { getRadicleSeedAvailability: jest.fn(async () => undefined) },
      { getRadicleSeedAvailability: jest.fn(async () => ({ available: 'no' })) },
      {
        getRadicleSeedAvailability: jest.fn(async () => {
          throw new Error('refused');
        }),
      },
    ]) {
      const ui = page(freedomAPI);
      await ui.refreshSeedOffer();
      expect(ui.shown()).toEqual({ seed: true, note: false });
    }
  });

  test('wired once, and following the setting while the page is open', async () => {
    let available = false;
    const listeners = [];
    const ui = page({
      getRadicleSeedAvailability: jest.fn(async () => ({ available })),
      onSettingsUpdated: jest.fn((listener) => listeners.push(listener)),
    });
    await ui.offerSeed();
    await ui.offerSeed();
    expect(ui.shown()).toEqual({ seed: false, note: true });
    expect(ui.seedBtn.addEventListener).toHaveBeenCalledTimes(1);
    expect(ui.seedBtn.addEventListener).toHaveBeenCalledWith('click', expect.any(Function));
    expect(listeners).toHaveLength(1);

    available = true;
    await listeners[0]({ allowPrivateRadicleSeeding: true });
    expect(ui.shown()).toEqual({ seed: true, note: false });
  });

  test("Cancel on main's prompt leaves the page as it was", async () => {
    const ui = page({
      seedRadicle: jest.fn(async () => ({
        success: false,
        error: { code: 'RADICLE_SEED_CANCELLED', message: 'Seeding was cancelled' },
      })),
      onRadicleSeedStatus: jest.fn(() => () => {}),
    });
    await ui.seedRepository();
    expect(ui.window.freedomAPI.seedRadicle).toHaveBeenCalledWith(ui.rid);
    expect(ui.seedBtn.disabled).toBe(false);
    expect(ui.seedStatus).toEqual({ className: 'seed-status', textContent: '' });
  });

  test("main's refusal is shown as a failed seed, as before", async () => {
    const ui = page({
      seedRadicle: jest.fn(async () => ({
        success: false,
        error: {
          code: 'RADICLE_PRIVATE_WINDOW',
          message: 'Seeding is not available in private windows',
        },
      })),
      onRadicleSeedStatus: jest.fn(() => () => {}),
    });
    await ui.seedRepository();
    expect(ui.seedBtn.disabled).toBe(false);
    expect(ui.seedStatus).toEqual({
      className: 'seed-status show error',
      textContent: 'Could not fetch repository: Seeding is not available in private windows',
    });
  });

  // #1448: a seed the page watches for as long as main's bound on it, and
  // a fetch that landed after its own failure picked up by main's status
  // read (`inStorage`), once, when a seed ends otherwise.
  describe('a long fetch, and one that lands after a failure (#1448)', () => {
    const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
    const WAIT = 'A large repository can take several minutes.';
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** The page with a seed that starts, its statuses the test's to send,
     * and main's status read answering `inStorage`. */
    function seeding({ inStorage = false } = {}) {
      let push = null;
      const ui = page({
        seedRadicle: jest.fn(async () => ({
          success: true,
          status: {
            rid: RID,
            state: 'fetching',
            inStorage: false,
            progress: { phase: 'starting' },
          },
        })),
        onRadicleSeedStatus: jest.fn((listener) => {
          push = listener;
          return () => {
            push = null;
          };
        }),
        getRadicleSeedStatus: jest.fn(async () => ({
          success: true,
          status: { rid: RID, state: inStorage ? 'fetched' : 'failed', inStorage },
        })),
      });
      const done = ui.seedRepository();
      return { ...ui, done, push: (status) => push?.({ rid: RID, ...status }) };
    }

    test("the page watches past main's whole bound: 15 minutes, the service's 30 s, the hang watchdog's 15 s", () => {
      const { SEED_WATCH_MS } = page({});
      const manager = fs.readFileSync(
        path.join(__dirname, '..', '..', '..', 'main', 'radicle-manager.js'),
        'utf8'
      );
      const bound = manager.match(/^const SEED_FETCH_TIMEOUT_MS = ([\d\s*]+);$/m);
      const seedFetchTimeoutMs = new Function(`return ${bound[1]};`)();
      expect(seedFetchTimeoutMs).toBe(900_000);
      expect(SEED_WATCH_MS).toBeGreaterThan(seedFetchTimeoutMs + 30_000 + 15_000);
    });

    test('a fetch past 4 minutes is still shown as fetching, with the wait named; it opens once fetched', async () => {
      const ui = seeding();
      await settle();
      expect(ui.seedStatus).toEqual({
        className: 'seed-status show seeding',
        textContent: `Fetching from the network… ${WAIT}`,
      });
      ui.push({
        state: 'fetching',
        progress: { phase: 'fetching', nid: 'z6Mk', index: 1, total: 1 },
      });
      expect(ui.seedStatus.textContent).toBe(`Fetching repository (1/1)… ${WAIT}`);

      // heartwood's fetch from one seed: about 5 minutes.
      await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(ui.seedStatus.className).toBe('seed-status show seeding');
      expect(ui.seedStatus.textContent).toBe(`Fetching repository (1/1)… ${WAIT}`);

      ui.push({ state: 'fetched', inStorage: true, progress: { phase: 'done' } });
      await ui.done;
      expect(ui.seedStatus).toEqual({
        className: 'seed-status show success',
        textContent: 'Repository fetched! Reloading…',
      });
      await jest.advanceTimersByTimeAsync(800);
      expect(ui.window.location.reload).toHaveBeenCalledTimes(1);
      expect(ui.window.freedomAPI.getRadicleSeedStatus).not.toHaveBeenCalled();
    });

    test('past its own watch the page stops watching, and says the fetch goes on', async () => {
      const ui = seeding();
      await settle();
      await jest.advanceTimersByTimeAsync(ui.SEED_WATCH_MS - 1);
      expect(ui.seedStatus.className).toBe('seed-status show seeding');
      await jest.advanceTimersByTimeAsync(1);
      await ui.done;
      expect(ui.window.freedomAPI.getRadicleSeedStatus).toHaveBeenCalledTimes(1);
      expect(ui.seedStatus).toEqual({
        className: 'seed-status show error',
        textContent:
          'Could not fetch repository: The fetch is still running in the background — reload this page later',
      });
      expect(ui.seedBtn.disabled).toBe(false);
    });

    test('a failed seed while storage has the repository (an earlier fetch landed): it opens', async () => {
      const ui = seeding({ inStorage: true });
      await settle();
      ui.push({
        state: 'failed',
        lastError: 'peer z6Mk is not connected; cannot initiate fetch',
        progress: { phase: 'failed' },
      });
      await ui.done;
      expect(ui.window.freedomAPI.getRadicleSeedStatus).toHaveBeenCalledTimes(1);
      expect(ui.window.freedomAPI.getRadicleSeedStatus).toHaveBeenCalledWith(RID);
      expect(ui.seedStatus).toEqual({
        className: 'seed-status show success',
        textContent: 'Repository fetched! Reloading…',
      });
      await jest.advanceTimersByTimeAsync(800);
      expect(ui.window.location.reload).toHaveBeenCalledTimes(1);
    });

    test('a failed seed with nothing in storage: the failure, once asked', async () => {
      const ui = seeding({ inStorage: false });
      await settle();
      ui.push({
        state: 'failed',
        lastError: 'rad.clone is past its deadline',
        progress: { phase: 'failed' },
      });
      await ui.done;
      expect(ui.window.freedomAPI.getRadicleSeedStatus).toHaveBeenCalledTimes(1);
      expect(ui.seedStatus).toEqual({
        className: 'seed-status show error',
        textContent: 'Could not fetch repository: rad.clone is past its deadline',
      });
      expect(ui.seedBtn.disabled).toBe(false);
      await jest.advanceTimersByTimeAsync(800);
      expect(ui.window.location.reload).not.toHaveBeenCalled();
    });

    test("a status read that fails or can't be made: the failure", async () => {
      for (const getRadicleSeedStatus of [
        undefined,
        jest.fn(async () => {
          throw new Error('gone');
        }),
        jest.fn(async () => ({ success: false, error: { code: 'INVALID_RID' } })),
        jest.fn(async () => ({ success: true, status: { inStorage: 'yes' } })),
      ]) {
        let push = null;
        const ui = page({
          seedRadicle: jest.fn(async () => ({
            success: true,
            status: { rid: RID, state: 'fetching', progress: { phase: 'starting' } },
          })),
          onRadicleSeedStatus: jest.fn((listener) => {
            push = listener;
            return () => {};
          }),
          getRadicleSeedStatus,
        });
        const done = ui.seedRepository();
        await settle();
        push({ rid: RID, state: 'failed', lastError: 'no seeds found' });
        await done;
        expect(ui.seedStatus.textContent).toBe('Could not fetch repository: no seeds found');
      }
    });
  });

  test('the note names the setting and where it is', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'rad-browser.html'), 'utf8');
    const note = html.match(/<p id="seed-private-note" class="hidden">([\s\S]*?)<\/p>/);
    expect(note[1].replace(/\s+/g, ' ').trim()).toBe(
      'Seeding is off in private windows. Turn on Allow seeding from private windows under Settings &gt; Advanced.'
    );
  });
});

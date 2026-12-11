jest.mock('./logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// The service node's reads, scripted: radicle-embedded.js's `callScoped`
// (the collected `status`, `node_info` and `repo_info`), `callStream` (each
// repository path's `rad.read`, and the listing's) and `callBlob`. The
// handlers over a real node on the fake service are
// radicle/radicle-service-handlers.test.js's.
jest.mock('./radicle-embedded', () => ({
  callScoped: jest.fn(),
  callStream: jest.fn(),
  callBlob: jest.fn(),
}));
jest.mock('./radicle-manager', () => ({
  isDisabledForProfile: jest.fn(() => false),
}));
jest.mock('./webrequest-dispatcher', () => ({
  registerWebRequestHandler: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { PAGES_DIR } = require('./ipc-sender-policy');
const embedded = require('./radicle-embedded');
const { isDisabledForProfile } = require('./radicle-manager');
const {
  handleRadicleApiRequest,
  registerRadicleApiProtocol,
  guardRadicleApiRequest,
  serveRepoApi,
  decodeRepoApiPath,
  isRawRepoPath,
  rawAnswer,
  rangeParam,
  rawContentType,
  RAW_MEDIA_TYPES,
  RAW_TEXT_EXTENSIONS,
} = require('./radicle-api-protocol');

// The real viewer of this checkout — the dev layout. The match is exact
// (ipc-sender-policy's `internalPageFileForUrl`), so a made-up path such
// as file:///app/src/renderer/pages/rad-browser.html is not the viewer.
const INTERNAL_PAGE = pathToFileURL(path.join(PAGES_DIR, 'rad-browser.html')).href;

const RID = 'rad:z3gqcJUoA1n9HaHKufZs5FCSGazv5';
const REVISION = '0123456789abcdef0123456789abcdef01234567';

/** A service body: `text`'s bytes as a stream; `onCancel` when it is
 * cancelled. */
function bodyOf(text, onCancel = () => {}) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
    cancel: onCancel,
  });
}

/** callStream's answer for a JSON text: its head and its body. */
function streamed(text, onCancel) {
  return {
    head: { content_type: 'application/json', bytes: Buffer.byteLength(text) },
    body: bodyOf(text, onCancel),
  };
}

/** A read the service refused or failed, with its code (0008, Errors). */
const serviceError = (code, message) => Object.assign(new Error(message), { code });

// The collected values `callScoped` hands its scope, by op; and the reads
// that fail next, by op, each once.
let collected;
let failures;

/** The op `callStream` or `callScoped` read, failed once if `failures`
 * names it. */
function takeFailure(op) {
  const err = failures[op];
  if (!err) return;
  delete failures[op];
  throw err;
}

/** The ops the service was asked to read, in order. */
const opsRead = () =>
  [...embedded.callScoped.mock.calls, ...embedded.callStream.mock.calls].map(([op]) => op);

beforeEach(() => {
  jest.clearAllMocks();
  isDisabledForProfile.mockReturnValue(false);
  collected = {
    status: { version: '0.1.0', connectedPeers: 3 },
    node_info: { repos_total: 7, repos_error: null, connected_peers: 3 },
    repo_info: { visibility: { type: 'public' } },
  };
  failures = {};
  embedded.callScoped.mockImplementation(async (op, _args, scope) => {
    takeFailure(op);
    return scope(collected[op], { signal: null, bytes: 0 });
  });
  embedded.callStream.mockImplementation(async (op, args) => {
    takeFailure(op);
    return streamed(JSON.stringify({ op, args }));
  });
});

describe('radapi protocol', () => {
  test('serves the root health check required by the repository viewer', async () => {
    const response = await handleRadicleApiRequest(new Request('radapi://local/'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ version: '0.1.0', mode: 'embedded' });
    // The collected `status`, used in its scope, in the request's admission.
    expect(embedded.callScoped).toHaveBeenCalledTimes(1);
    expect(embedded.callScoped).toHaveBeenCalledWith('status', {}, expect.any(Function), {
      signal: expect.any(AbortSignal),
      admitted: true,
    });
  });

  test('serves node health HEAD requests without a body', async () => {
    const response = await handleRadicleApiRequest(
      new Request('radapi://local/', { method: 'HEAD' })
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('');
  });

  test('serves the node stats shape used by the Nodes panel', async () => {
    const response = await handleRadicleApiRequest(new Request('radapi://local/api/v1/stats'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      repos: { total: 7 },
      peers: { connected: 3 },
    });
    expect(opsRead()).toEqual(['node_info']);
  });

  test('gates every endpoint on the active profile node mode', async () => {
    isDisabledForProfile.mockReturnValue(true);
    for (const url of [
      'radapi://local/',
      'radapi://local/api/v1/stats',
      'radapi://local/api/v1/repos',
      `radapi://local/api/v1/repos/${encodeURIComponent(RID)}/remotes`,
    ]) {
      const response = await handleRadicleApiRequest(new Request(url));
      expect([url, response.status]).toEqual([url, 403]);
      await expect(response.json()).resolves.toEqual({
        error: 'Radicle is disabled for this profile',
      });
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(opsRead()).toEqual([]);
  });

  test('answers only GET and HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const response = await handleRadicleApiRequest(
        new Request(`radapi://local/api/v1/repos/${encodeURIComponent(RID)}`, { method })
      );
      expect([method, response.status]).toEqual([method, 405]);
      await expect(response.json()).resolves.toEqual({ error: 'method not allowed' });
    }
    expect(opsRead()).toEqual([]);
  });

  // Chromium never sends `Origin` to a custom scheme's protocol.handle, so
  // the old Origin check could not fire; a referrer, when there is one,
  // does arrive and must name the internal viewer.
  test('rejects a request referred by a page that is not the internal viewer', async () => {
    const denied = await handleRadicleApiRequest(
      new Request('radapi://local/', { referrer: 'https://hostile.example/' })
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    await expect(denied.json()).resolves.toEqual({
      error: 'radapi is restricted to internal pages',
    });
    expect(opsRead()).toEqual([]);
  });

  test('serves the internal viewer, with or without a referrer', async () => {
    const referred = await handleRadicleApiRequest(
      new Request('radapi://local/', { referrer: INTERNAL_PAGE })
    );
    expect(referred.status).toBe(200);

    // Chromium suppresses referrers from `file:` origins, so the viewer's
    // own fetches arrive with none — the frame guard covers that case.
    const unreferred = await handleRadicleApiRequest(new Request('radapi://local/'));
    expect(unreferred.status).toBe(200);
    expect(unreferred.headers.get('access-control-allow-origin')).toBeNull();
  });

  describe('frame guard', () => {
    const request = (frameUrl, url = 'radapi://local/api/v1/repos') => ({
      url,
      frame: frameUrl === null ? null : { url: frameUrl },
    });

    test('passes requests from the internal repository viewer', () => {
      expect(guardRadicleApiRequest(request(INTERNAL_PAGE))).toBeNull();
      expect(
        guardRadicleApiRequest(request(`${INTERNAL_PAGE}?rid=z3gq&base=radapi%3A%2F%2Flocal`))
      ).toBeNull();
    });

    // The demonstrated leak: node-level endpoints and private-repo reads
    // were readable by any page that asked.
    test.each([
      ['a hostile web page', 'https://hostile.example/attack.html'],
      ['a dweb page', 'bzz://somehash/index.html'],
      ['another internal page', 'file:///app/src/renderer/pages/settings.html'],
      ['a file path merely ending in the viewer name', 'file:///tmp/rad-browser.html'],
      // #662: the old suffix test accepted any file:// path ending in
      // /src/renderer/pages/rad-browser.html.
      [
        'a look-alike viewer path outside the app',
        'file:///home/user/Downloads/src/renderer/pages/rad-browser.html',
      ],
      [
        'a look-alike viewer path in another app.asar',
        'file:///opt/Other/resources/app.asar/src/renderer/pages/rad-browser.html',
      ],
      [
        'a look-alike viewer path with an encoded separator',
        'file:///tmp/x%2Fsrc%2Frenderer%2Fpages%2Frad-browser.html',
      ],
      [
        'the viewer path one directory deeper',
        pathToFileURL(path.join(PAGES_DIR, 'x', 'rad-browser.html')).href,
      ],
      [
        'a different file in the pages directory',
        pathToFileURL(path.join(PAGES_DIR, 'evil.html')).href,
      ],
      ['the viewer path over http', 'http://localhost/src/renderer/pages/rad-browser.html'],
      ['the viewer path over https', 'https://hostile.example/src/renderer/pages/rad-browser.html'],
      ['the viewer path over bzz', 'bzz://somehash/src/renderer/pages/rad-browser.html'],
      [
        'the viewer path over a custom scheme',
        'radapi://local/src/renderer/pages/rad-browser.html',
      ],
      ['no frame at all', null],
      ['a frame with no URL', undefined],
    ])('cancels a radapi request from %s', (_label, frameUrl) => {
      expect(guardRadicleApiRequest(request(frameUrl))).toEqual({ cancel: true });
    });

    // #662: refused here as well as in the frame guard — the referrer
    // check runs the same exact match.
    test.each([
      'file:///home/user/Downloads/src/renderer/pages/rad-browser.html',
      'https://hostile.example/src/renderer/pages/rad-browser.html',
    ])('the handler refuses a look-alike referrer %s', async (referrer) => {
      const denied = await handleRadicleApiRequest(new Request('radapi://local/', { referrer }));
      expect(denied.status).toBe(403);
    });

    // The packaged layout: the app's sources live in
    // <resources>/app.asar/src/…, so the viewer is a file:// URL inside the
    // asar. Load the real ipc-sender-policy as if it ran from there (only
    // its __dirname differs) and check the guard follows it.
    describe('packaged (app.asar) layout', () => {
      const ASAR_MAIN = path.join(
        path.sep,
        'opt',
        'Freedom',
        'resources',
        'app.asar',
        'src',
        'main'
      );
      const ASAR_PAGE = pathToFileURL(
        path.join(ASAR_MAIN, '..', 'renderer', 'pages', 'rad-browser.html')
      ).href;

      function packagedGuard() {
        let guard;
        jest.isolateModules(() => {
          const file = require.resolve('./ipc-sender-policy');
          const source = fs.readFileSync(file, 'utf8');
          const policy = { exports: {} };
          new Function('require', 'module', 'exports', '__dirname', '__filename', source)(
            require,
            policy,
            policy.exports,
            ASAR_MAIN,
            path.join(ASAR_MAIN, 'ipc-sender-policy.js')
          );
          jest.doMock('./ipc-sender-policy', () => policy.exports);
          guard = require('./radicle-api-protocol').guardRadicleApiRequest;
        });
        return guard;
      }

      test('passes the viewer inside app.asar', () => {
        const guard = packagedGuard();
        expect(guard(request(ASAR_PAGE))).toBeNull();
        expect(guard(request(`${ASAR_PAGE}?rid=z3gq&base=radapi%3A%2F%2Flocal`))).toBeNull();
      });

      test.each([
        ['the dev checkout viewer', INTERNAL_PAGE],
        [
          'a look-alike asar path of another app',
          'file:///opt/Other/resources/app.asar/src/renderer/pages/rad-browser.html',
        ],
        [
          'a look-alike path under the user home',
          'file:///home/user/src/renderer/pages/rad-browser.html',
        ],
        [
          'another internal page in the asar',
          ASAR_PAGE.replace('rad-browser.html', 'settings.html'),
        ],
        [
          'the asar viewer path over https',
          'https://hostile.example/opt/Freedom/resources/app.asar/src/renderer/pages/rad-browser.html',
        ],
      ])('cancels %s', (_label, frameUrl) => {
        expect(packagedGuard()(request(frameUrl))).toEqual({ cancel: true });
      });
    });

    test('cancels a top-level navigation to a node-level endpoint', () => {
      expect(
        guardRadicleApiRequest(request('https://hostile.example/', 'radapi://local/api/v1/repos'))
      ).toEqual({ cancel: true });
    });

    test('ignores requests for every other scheme', () => {
      expect(guardRadicleApiRequest(request('https://example.com/', 'https://example.com/x'))).toBeNull();
      expect(guardRadicleApiRequest(request('https://example.com/', 'rad://z3gq/tree'))).toBeNull();
    });
  });

  // Each repository path is one `rad.read`, streamed: the service's JSON
  // text is the body, byte for byte (#514) — spacing that JSON.stringify
  // would never produce proves no round trip happened on main — pinned to
  // the requested commit.
  test.each([
    ['tree', `/tree/${REVISION}/src`, 'tree_at', { rid: RID, revision: REVISION, path: 'src' }],
    [
      'blob',
      `/blob/${REVISION}/README.md`,
      'blob_at',
      { rid: RID, revision: REVISION, path: 'README.md' },
    ],
    ['readme', `/readme/${REVISION}`, 'readme_at', { rid: RID, revision: REVISION }],
    ['commit diff', `/commits/${REVISION}`, 'commit', { rid: RID, revision: REVISION }],
    [
      'commit history',
      `/commits?parent=${REVISION}&page=2&perPage=5`,
      'commits',
      { rid: RID, parent: REVISION, page: 2, per_page: 5 },
    ],
    ['repository stats', `/stats/tree/${REVISION}`, 'repo_stats', { rid: RID, revision: REVISION }],
    ['signed remotes', '/remotes', 'remotes', { rid: RID }],
  ])('a %s read is its rad.read, its JSON text untouched', async (_label, apiPath, op, args) => {
    const text = '{ "content" :  "x\\u0041" ,"binary":false }';
    embedded.callStream.mockImplementation(async () => streamed(text));
    const [pathname, search = ''] = apiPath.split('?');
    for (const allowPrivate of [false, true]) {
      embedded.callStream.mockClear();
      const response = await serveRepoApi(RID, pathname, {
        search: search && `?${search}`,
        allowPrivate,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.get('access-control-allow-origin')).toBe(
        allowPrivate ? null : '*'
      );
      await expect(response.text()).resolves.toBe(text);
      expect(embedded.callStream.mock.calls).toEqual([
        [op, args, { signal: expect.any(AbortSignal), admitted: true }],
      ]);
    }
  });

  test('repository metadata is the composed repo_meta, streamed', async () => {
    const response = await handleRadicleApiRequest(
      new Request(`radapi://local/api/v1/repos/${encodeURIComponent(RID)}`)
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ op: 'repo_meta', args: { rid: RID } });
    // radapi: reads private repositories: no visibility read.
    expect(opsRead()).toEqual(['repo_meta']);
  });

  test('preserves status and headers but strips bodies from HEAD responses', async () => {
    let cancelled = false;
    embedded.callStream.mockImplementation(async () =>
      streamed('{"rid":"x"}', () => {
        cancelled = true;
      })
    );

    const response = await handleRadicleApiRequest(
      new Request(`radapi://local/api/v1/repos/${encodeURIComponent(RID)}`, { method: 'HEAD' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    await expect(response.text()).resolves.toBe('');
    // The service's body is cancelled once the head has come.
    expect(cancelled).toBe(true);
  });

  test('still maps a missing blob to 404 and other read failures to 500', async () => {
    failures.blob_at = serviceError('failed', "the path 'x' does not exist");
    const missing = await serveRepoApi(RID, `/blob/${REVISION}/x`);
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'not found' });
    failures.commit = serviceError('failed', 'odb corrupted');
    const failed = await serveRepoApi(RID, `/commits/${REVISION}`);
    expect(failed.status).toBe(500);
    await expect(failed.json()).resolves.toEqual({ error: 'the read failed' });
  });

  // #1050: libradicle's text for a repository that isn't stored names its
  // storage path, `<radicle home>/storage/<rid>`, under the user's profile,
  // and its storage and git errors can name files there too. `rad:` answers
  // any page, so it answers the node's error with a fixed text for its
  // category; the status is still decided on the node's text.
  describe("the node's error texts", () => {
    const { handleRadRequest } = require('./radicle/rad-protocol');
    const log = require('./logger');
    const RID_Z = RID.slice('rad:'.length);
    // Today's test of a node text for a 404, the rest being a 500.
    const MISSING = /not found|does not exist|NotFound/i;

    // Absolute paths of each kind.
    const UNIX_PATH = /(?:^|[\s'"(=:,])\/(?!\/)[^\s'"/]/;
    const DRIVE_PATH = /\b[A-Za-z]:[\\/]/;
    const UNC_PATH = /(?:^|[\s'"(=:,])\\\\[^\\?\s]/;
    const VERBATIM_PATH = /\\\\\?\\/;
    const ABSOLUTE_PATHS = [UNIX_PATH, DRIVE_PATH, UNC_PATH, VERBATIM_PATH];

    // A Radicle home of each kind, under a profile directory: its label,
    // the home, its separator, and the detector that must find it.
    const HOMES = [
      ['a Unix home', '/home/alice/.config/Freedom/profiles/default/radicle', '/', UNIX_PATH],
      [
        'a Windows drive',
        'C:\\Users\\alice\\AppData\\Roaming\\Freedom\\profiles\\default\\radicle',
        '\\',
        DRIVE_PATH,
      ],
      [
        'a UNC share',
        '\\\\fileserver\\homes\\alice\\Freedom\\profiles\\default\\radicle',
        '\\',
        UNC_PATH,
      ],
      [
        'a \\\\?\\ path',
        '\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\Freedom\\profiles\\default\\radicle',
        '\\',
        VERBATIM_PATH,
      ],
    ];

    // `op` fails on `rad:`, `radapiOp` (default `op`) on `radapi:`, which
    // has no visibility read first. Each fails `failed`, the service's code
    // for libradicle's own errors.
    const ROWS = [
      {
        label: 'an unknown RID',
        path: '/',
        op: 'repo_info',
        radapiOp: 'repo_meta',
        message: (home, sep) =>
          `failed to resolve path '${[home, 'storage', RID_Z].join(sep)}': ` +
          'No such file or directory; class=Os (2); code=NotFound (-3)',
        status: 404,
        body: { error: 'repository not found' },
      },
      {
        label: 'a missing path in a public repository',
        path: `/blob/${REVISION}/docs/missing.md`,
        op: 'blob_at',
        message: () =>
          "the path 'docs/missing.md' does not exist in the given tree; " +
          'class=Tree (14); code=NotFound (-3)',
        status: 404,
        body: { error: 'not found' },
        pathless: true,
      },
      {
        label: 'a repository gone after the visibility read',
        path: `/tree/${REVISION}/src`,
        op: 'tree_at',
        message: (home, sep) =>
          `failed to resolve path '${[home, 'storage', RID_Z].join(sep)}': ` +
          'No such file or directory; class=Os (2); code=NotFound (-3)',
        status: 404,
        body: { error: 'not found' },
      },
      {
        label: 'a storage error',
        path: `/readme/${REVISION}`,
        op: 'readme_at',
        message: (home, sep) =>
          `failed to open '${[home, 'storage', RID_Z, 'objects', 'pack'].join(sep)}': ` +
          'Permission denied; class=Os (2)',
        status: 500,
        body: { error: 'the read failed' },
      },
      {
        label: 'a git error',
        path: '/remotes',
        op: 'remotes',
        message: (home, sep) =>
          'corrupted loose reference file: ' +
          `${[home, 'storage', RID_Z, 'refs', 'heads', 'main'].join(sep)}; class=Reference (4)`,
        status: 500,
        body: { error: 'the read failed' },
      },
    ];

    // A row whose text names no path runs once.
    const CASES = HOMES.flatMap(([homeLabel, home, sep, detector], index) =>
      ROWS.filter((row) => !row.pathless || index === 0).map((row) => ({
        ...row,
        homeLabel,
        home,
        detector,
        text: row.message(home, sep),
      }))
    );

    // The texts a body is checked in: its raw JSON, where `\` is escaped,
    // and its parsed error.
    const textsOf = (raw) => [raw, JSON.parse(raw).error];

    test.each(CASES.filter((c) => !c.pathless))(
      'the node text for $label names $homeLabel',
      ({ text, home, detector }) => {
        expect(text).toContain(home);
        expect(detector.test(text)).toBe(true);
      }
    );

    test.each(CASES)(
      'rad: answers $label under $homeLabel with no path and its status',
      async ({ path, op, text, home, status, body }) => {
        failures[op] = serviceError('failed', text);
        const response = await handleRadRequest(new Request(`rad://${RID_Z}${path}`));
        expect(response.status).toBe(status);
        // The status is today's, decided on the node's own text.
        expect(response.status).toBe(MISSING.test(text) ? 404 : 500);
        expect(response.headers.get('access-control-allow-origin')).toBe('*');
        const raw = await response.text();
        expect(JSON.parse(raw)).toEqual(body);
        for (const value of textsOf(raw)) {
          expect(value).not.toContain(home);
          expect(value).not.toContain(JSON.stringify(home).slice(1, -1));
          for (const absolute of ABSOLUTE_PATHS) expect(absolute.test(value)).toBe(false);
        }
        // The detail is logged as before: through redactForLog, for a read
        // that failed; never for one that is missing.
        const warnings = log.warn.mock.calls.filter((args) => args[0] === '[radapi]');
        expect(warnings).toEqual(status === 500 ? [['[radapi]', RID, path, '→', text]] : []);
      }
    );

    test.each(CASES)(
      'radapi: keeps the node text for $label under $homeLabel',
      async ({ path, op, radapiOp, text, status }) => {
        failures[radapiOp || op] = serviceError('failed', text);
        const response = await handleRadicleApiRequest(
          new Request(
            `radapi://local/api/v1/repos/${encodeURIComponent(RID)}${path === '/' ? '' : path}`
          )
        );
        expect(response.status).toBe(status);
        expect(response.headers.get('access-control-allow-origin')).toBeNull();
        await expect(response.json()).resolves.toEqual({ error: text });
      }
    );

    const TOO_LARGE = { error: 'repository data too large to serve here' };
    const CANCELLED = { error: 'request cancelled' };
    const FAILED = { error: 'the read failed' };
    test.each([
      ["libradicle's size bound", '41943040 bytes is over the limit of 33554432', TOO_LARGE],
      ["libradicle's depth bound", 'the tree is nested deeper than 64 levels', TOO_LARGE],
      ['a cancelled read', 'cancelled', CANCELLED],
      ["libradicle's clone cancel", 'clone cancelled', CANCELLED],
      [
        'a failure naming a cancelled directory',
        "failed to open '/home/alice/cancelled/radicle/storage': Permission denied",
        FAILED,
      ],
      [
        'a failure quoting a bound',
        "failed to read '/home/alice/2 bytes is over the limit of 1': Input/output error",
        FAILED,
      ],
    ])('rad: answers %s with its category and a 500', async (_label, text, body) => {
      failures.tree_at = serviceError('failed', text);
      const response = await handleRadRequest(new Request(`rad://${RID_Z}/tree/${REVISION}/src`));
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual(body);
    });
  });

  test('a missing readme is a 404', async () => {
    failures.readme_at = serviceError('not_found', 'no readme');
    const response = await serveRepoApi(RID, `/readme/${REVISION}`);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'no readme' });
  });

  test('bounds commit pagination before it reaches the service', async () => {
    const response = await serveRepoApi(RID, '/commits', {
      search: `?parent=${REVISION}&page=9999999999&perPage=9999999999`,
    });
    await response.text();
    expect(embedded.callStream).toHaveBeenCalledWith(
      'commits',
      { rid: RID, parent: REVISION, page: 1_000_000, per_page: 100 },
      { signal: expect.any(AbortSignal), admitted: true }
    );
  });

  test.each([
    ['/commits', ''],
    ['/commits', '?parent=main'],
    ['/commits/main', ''],
  ])('rejects invalid commit revisions in %s%s', async (apiPath, search) => {
    const response = await serveRepoApi(RID, apiPath, { search });
    expect(response.status).toBe(400);
    expect(embedded.callStream).not.toHaveBeenCalled();
  });

  test.each([
    '/tree/main/src',
    '/tree/0123456/src',
    '/blob/HEAD/README.md',
    '/readme/main',
    '/stats/tree/main',
  ])('rejects non-object-id revisions in %s', async (apiPath) => {
    const response = await serveRepoApi(RID, apiPath);
    expect(response.status).toBe(400);
    expect(embedded.callStream).not.toHaveBeenCalled();
  });

  // docs/security-audit-electron.md, O-12: `radapi:` serves private repos to
  // the internal viewer only; its responses carry no wildcard ACAO. `rad:`
  // (public repos, any dweb page) keeps it.
  test.each([
    ['repository metadata', `radapi://local/api/v1/repos/${RID}`, 200],
    ['a repository section', `radapi://local/api/v1/repos/${RID}/issues`, 200],
    ['an error from the repo core', `radapi://local/api/v1/repos/${RID}/nope`, 404],
    ['an invalid repo path', `radapi://local/api/v1/repos/${RID}/tree`, 400],
    ['an undecodable RID', 'radapi://local/api/v1/repos/%E0%A4%A', 400],
    ['the repository listing', 'radapi://local/api/v1/repos', 200],
    ['the node root', 'radapi://local/', 200],
  ])('radapi: %s carries no Access-Control-Allow-Origin', async (_label, url, status) => {
    collected.repo_info = { visibility: { type: 'private' } };
    const response = await handleRadicleApiRequest(new Request(url));
    expect(response.status).toBe(status);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await response.text();
  });

  test('the public rad: path keeps its wildcard ACAO', async () => {
    const ok = await serveRepoApi(RID, '');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('*');
    await ok.text();
    const bad = await serveRepoApi(RID, '/tree');
    expect(bad.status).toBe(400);
    expect(bad.headers.get('access-control-allow-origin')).toBe('*');
  });

  test('does not expose private repositories through the public repo API', async () => {
    collected.repo_info = { visibility: { type: 'private' } };
    const response = await serveRepoApi(RID, '/issues');
    expect(response.status).toBe(404);
    expect(opsRead()).toEqual(['repo_info']);
  });

  // R-2: 403 for a stored private RID beside 404 for an absent one told any
  // page which private repositories this node holds.
  test.each(['', '/issues', `/tree/${REVISION}`, `/commits/${REVISION}`])(
    'a private repository and an absent one answer alike for %s',
    async (apiPath) => {
      const shape = async (response) => ({
        status: response.status,
        headers: [...response.headers.entries()].sort(),
        body: await response.text(),
      });
      collected.repo_info = { visibility: { type: 'private', allow: [] } };
      const privateShape = await shape(await serveRepoApi(RID, apiPath));
      // Absent by the service's code, or by today's message test.
      failures.repo_info = serviceError('not_found', `repository ${RID} not found`);
      const absentByCode = await shape(await serveRepoApi(RID, apiPath));
      failures.repo_info = serviceError('failed', `repository ${RID} not found in storage`);
      const absentByText = await shape(await serveRepoApi(RID, apiPath));

      expect(privateShape).toEqual(absentByCode);
      expect(privateShape).toEqual(absentByText);
      expect(privateShape.status).toBe(404);
      expect(JSON.parse(privateShape.body)).toEqual({ error: 'repository not found' });
      expect(privateShape.body).not.toContain(RID);
      expect(embedded.callStream).not.toHaveBeenCalled();
    }
  );

  // #957, R1-M2: a stored private repo that is quarantined, or whose identity
  // document can't be read, must not answer apart from an absent RID's 404.
  test.each([
    ['', 'failed', `identity document of ${RID} is corrupt: storage is locked`],
    ['/issues', 'failed', `identity document of ${RID} is corrupt: storage is locked`],
    ['/issues', 'quarantined', `${RID} is quarantined: Radicle couldn't repair it`],
    ['/issues', 'too_large', 'the reply is too large'],
    ['/issues', undefined, 'boom'],
  ])("rad:%s answers a repo_info '%s' as an absent repository", async (apiPath, code, text) => {
    const shape = async (response) => ({
      status: response.status,
      headers: [...response.headers.entries()].sort(),
      body: await response.text(),
    });
    failures.repo_info = serviceError(code, text);
    const failed = await shape(await serveRepoApi(RID, apiPath));
    failures.repo_info = serviceError('not_found', `repository ${RID} not found`);
    expect(failed).toEqual(await shape(await serveRepoApi(RID, apiPath)));
    expect(failed.status).toBe(404);
    expect(embedded.callStream).not.toHaveBeenCalled();
  });

  // These say nothing of the repository: an absent RID meets them too.
  test.each([
    ['busy', 503],
    ['stopped', 503],
    ['radicle_unavailable', 503],
    ['deadline', 504],
  ])("a repo_info '%s' keeps its own status", async (code, status) => {
    failures.repo_info = serviceError(code, 'x');
    expect((await serveRepoApi(RID, '')).status).toBe(status);
  });

  test('logs a hidden repo_info failure, redacted in a private window', async () => {
    const log = require('./logger');
    const { runWithPrivateLogContext } = require('./private/private-log-context');
    const failure = () => serviceError('failed', `identity of ${RID} unreadable`);
    log.warn.mockClear();

    failures.repo_info = failure();
    await serveRepoApi(RID, '/issues');
    failures.repo_info = failure();
    await runWithPrivateLogContext(true, () => serveRepoApi(RID, '/issues'));

    expect(log.warn.mock.calls.filter((call) => call[0] === '[radapi]')).toEqual([
      ['[radapi]', RID, '/issues', '→', `identity of ${RID} unreadable`],
      ['[radapi]', '<private>', '<private>', '→', '<private>'],
    ]);
  });

  test('radapi: still serves private repos', async () => {
    collected.repo_info = { visibility: { type: 'private' } };
    embedded.callScoped.mockClear();
    const served = await serveRepoApi(RID, '', { allowPrivate: true });
    expect(served.status).toBe(200);
    await served.text();
    expect(embedded.callScoped).not.toHaveBeenCalled();
  });

  test.each([
    '/tree/main/..%2F..%2Fsecret',
    '/blob/main/%2e%2e',
    '/issues/%5csecret',
    '/patches/a%00b',
  ])('rejects encoded traversal and separator tricks in %s', async (apiPath) => {
    const response = await serveRepoApi(RID, apiPath);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid repository path' });
    expect(opsRead()).toEqual([]);
  });

  // The viewer builds these paths (rad-browser.js encodePathSegments). A
  // legitimately-named file has to survive the round trip: raw `%` makes the
  // decode throw (400) and `#`/`?` never even reach here — they truncate the
  // request URL in the renderer.
  test.each([
    ['100%.md', '100%25.md'],
    ['notes#1.md', 'notes%231.md'],
    ['a?b.txt', 'a%3Fb.txt'],
    ['ünïcode.rs', '%C3%BCn%C3%AFcode.rs'],
  ])('accepts %s when the viewer encodes it as %s', (name, encoded) => {
    expect(decodeRepoApiPath(`/blob/${REVISION}/${encoded}`)).toEqual([
      'blob',
      REVISION,
      name,
    ]);
  });

  test('rejects the unencoded form the viewer used to send', () => {
    expect(decodeRepoApiPath(`/blob/${REVISION}/100%.md`)).toBeNull();
  });

  test('registers the request handler on the target session', async () => {
    const targetSession = { protocol: { handle: jest.fn() } };
    registerRadicleApiProtocol(targetSession);

    expect(targetSession.protocol.handle).toHaveBeenCalledWith('radapi', expect.any(Function));
    const handler = targetSession.protocol.handle.mock.calls[0][1];
    const response = await handler(new Request('radapi://local/'));
    expect(response.status).toBe(200);
  });

  // PRIVATE MODE GUARD: a read that errs writes the RID and the repo path
  // to the persistent main.log. `rad:` already registers per session with
  // the private-log context; `radapi:` must too, and the shared log site
  // must redact — otherwise a private window leaves a history-grade trace.
  test('redacts the RID, path and error text for a private-session registration', async () => {
    const log = require('./logger');
    failures.tree_at = serviceError('failed', `tree read failed for ${RID}:/secret/plans.md`);
    const privateSession = { protocol: { handle: jest.fn() } };
    registerRadicleApiProtocol(privateSession, { privatePartition: 'private-abc' });
    const handler = privateSession.protocol.handle.mock.calls[0][1];

    const response = await handler(
      new Request(`radapi://local/api/v1/repos/${encodeURIComponent(RID)}/tree/${REVISION}/secret`)
    );

    expect(response.status).toBe(500);
    const warnings = log.warn.mock.calls.filter((call) => call[0] === '[radapi]');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(['[radapi]', '<private>', '<private>', '→', '<private>']);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret');
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(RID);
  });

  test('logs the RID and path normally outside a private session', async () => {
    const log = require('./logger');
    failures.tree_at = serviceError('failed', 'tree read failed');
    const defaultSession = { protocol: { handle: jest.fn() } };
    registerRadicleApiProtocol(defaultSession);
    const handler = defaultSession.protocol.handle.mock.calls[0][1];

    await handler(
      new Request(`radapi://local/api/v1/repos/${encodeURIComponent(RID)}/tree/${REVISION}/src`)
    );

    const warnings = log.warn.mock.calls.filter((call) => call[0] === '[radapi]');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(['[radapi]', RID, `/tree/${REVISION}/src`, '→', 'tree read failed']);
  });

  // PRIVATE MODE GUARD (#1050): the node-status and listing catches log
  // their own line, and the node's text can name its storage path. A
  // private registration logs none of it; a normal one keeps the detail.
  describe('node-status and listing failures', () => {
    const log = require('./logger');
    const HOME = '/home/alice/.config/Freedom/profiles/default/radicle';
    const DETAIL = `failed to open '${HOME}/storage/${RID.slice(4)}': Permission denied; class=Os (2)`;
    const ROUTES = [
      ['node status', 'radapi://local/', 'status', '[radapi] node status failed:', 503],
      ['node stats', 'radapi://local/api/v1/stats', 'node_info', '[radapi] node status failed:', 503],
      [
        'the repository listing',
        'radapi://local/api/v1/repos',
        'repos_meta',
        '[radapi] repository listing failed:',
        500,
      ],
    ];
    const serve = (privatePartition, url) => {
      const targetSession = { protocol: { handle: jest.fn() } };
      registerRadicleApiProtocol(targetSession, { privatePartition });
      const handler = targetSession.protocol.handle.mock.calls[0][1];
      return handler(new Request(url));
    };

    test.each(ROUTES)(
      '%s: a private registration logs no node detail',
      async (_label, url, op, prefix, status) => {
        failures[op] = serviceError('failed', DETAIL);
        const response = await serve('private-abc', url);
        expect(response.status).toBe(status);
        expect(log.warn.mock.calls.filter((args) => args[0] === prefix)).toEqual([
          [prefix, '<private>'],
        ]);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain(HOME);
      }
    );

    test.each(ROUTES)(
      '%s: a normal registration logs the node detail',
      async (_label, url, op, prefix, status) => {
        failures[op] = serviceError('failed', DETAIL);
        const response = await serve(null, url);
        expect(response.status).toBe(status);
        expect(log.warn.mock.calls.filter((args) => args[0] === prefix)).toEqual([
          [prefix, DETAIL],
        ]);
      }
    );
  });

  // The dispatcher's registry is process-wide and rejects a duplicate
  // name, so the guard must be installed once however many sessions
  // (default plus one per private window) register the protocol.
  test('installs the frame guard once, for every session the dispatcher serves', () => {
    jest.isolateModules(() => {
      const dispatcher = require('./webrequest-dispatcher');
      const fresh = require('./radicle-api-protocol');
      fresh.registerRadicleApiProtocol({ protocol: { handle: jest.fn() } });
      fresh.registerRadicleApiProtocol({ protocol: { handle: jest.fn() } });

      expect(dispatcher.registerWebRequestHandler).toHaveBeenCalledTimes(1);
      expect(dispatcher.registerWebRequestHandler).toHaveBeenCalledWith(
        'onBeforeRequest',
        'radapi-guard',
        fresh.guardRadicleApiRequest,
        // A throwing guard must cancel, not wave the request through.
        { failClosed: true }
      );
    });
  });
});

// The raw endpoint's request and types (freedom-core design 0008, "Ranges"
// and "The raw endpoint"); its answers on the service are
// radicle/radicle-service-handlers.test.js's.
describe('the raw endpoint', () => {
  test('isRawRepoPath: the first segment, decoded as the route decodes it, is raw', () => {
    for (const apiPath of [
      '/raw',
      '/raw/',
      `/raw/${REVISION}/a.png`,
      '/%72aw/x',
      '//raw/x',
      'raw/x',
    ]) {
      expect([apiPath, isRawRepoPath(apiPath)]).toEqual([apiPath, true]);
    }
    for (const apiPath of ['', '/', '/blob/raw', '/RAW/x', '/raw%2fx', '/rawx', '/%ZZ/raw', null]) {
      expect([apiPath, isRawRepoPath(apiPath)]).toEqual([apiPath, false]);
    }
  });

  test('rawAnswer: the security headers on any answer, a HEAD without its body; twice is once', async () => {
    let cancelled = false;
    const streamed = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
    const head = rawAnswer(rawAnswer(streamed, { method: 'HEAD', cors: true }), {
      method: 'HEAD',
      cors: true,
    });
    expect(head.body).toBeNull();
    expect(cancelled).toBe(true);
    expect(head.status).toBe(500);
    expect([...head.headers]).toEqual([
      ['access-control-expose-headers', 'Accept-Ranges, Content-Range, ETag'],
      ['content-security-policy', 'sandbox'],
      ['content-type', 'application/json'],
      ['x-content-type-options', 'nosniff'],
    ]);
    const get = rawAnswer(new Response('{"error":"x"}', { status: 404 }), {
      method: 'GET',
      cors: false,
    });
    expect(await get.text()).toBe('{"error":"x"}');
    expect(get.headers.get('access-control-expose-headers')).toBeNull();
    expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  });

  describe('rangeParam: one bytes= range, or none', () => {
    test.each([
      ['bytes=0-9', { start: 0, end: 9 }],
      ['bytes=5-', { start: 5 }],
      ['bytes=-10', { suffix: 10 }],
      ['bytes=0-0', { start: 0, end: 0 }],
      ['bytes=-0', { suffix: 0 }],
      ['bytes=999999-', { start: 999999 }],
      ['bytes=0-9007199254740991', { start: 0, end: 9007199254740991 }],
      // Past 2^53 - 1, clamped: no blob is that long.
      ['bytes=0-99999999999999999999', { start: 0, end: Number.MAX_SAFE_INTEGER }],
      ['bytes=99999999999999999999-', { start: Number.MAX_SAFE_INTEGER }],
      ['bytes=-99999999999999999999', { suffix: Number.MAX_SAFE_INTEGER }],
      ['Bytes=1-2', { start: 1, end: 2 }],
    ])('%s', (header, range) => {
      expect(rangeParam(header)).toEqual(range);
    });

    test.each([
      [null],
      [''],
      ['bytes=0-1,4-5'],
      ['bytes=5-2'],
      ['bytes=99999999999999999999-9999999999999999999'],
      ['bytes=abc'],
      ['bytes=-'],
      ['bytes=1.5-2'],
      ['bytes=-1-2'],
      ['bytes=١-٢'],
      ['items=0-9'],
      ['bytes 0-9'],
    ])('%p is ignored: the whole blob', (header) => {
      expect(rangeParam(header)).toBeNull();
    });
  });

  describe('rawContentType: an inert type by extension', () => {
    test('images and media as themselves', () => {
      expect(
        Object.fromEntries(
          Object.keys(RAW_MEDIA_TYPES).map((ext) => [ext, rawContentType(`a/b.${ext}`)])
        )
      ).toEqual({
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
        ico: 'image/x-icon',
        mp4: 'video/mp4',
        webm: 'video/webm',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        ogv: 'video/ogg',
      });
      expect(rawContentType('LOGO.PNG')).toBe('image/png');
    });

    test('never HTML, SVG, XML or JavaScript: those are plain text', () => {
      for (const name of ['index.html', 'page.htm', 'icon.svg', 'feed.xml', 'app.js', 'app.jsx']) {
        expect([name, rawContentType(name)]).toEqual([name, 'text/plain; charset=utf-8']);
      }
      const served = [
        ...Object.values(RAW_MEDIA_TYPES),
        'text/plain; charset=utf-8',
        'application/octet-stream',
      ];
      for (const type of served) expect(type).not.toMatch(/html|xml|svg|javascript|ecmascript/i);
    });

    test('everything else downloads', () => {
      for (const name of [
        'link',
        'page.xhtml',
        'a.tar.gz',
        'b.pdf',
        'c.wasm',
        'd.mjs',
        'e.',
        'f.bmp',
      ]) {
        expect([name, rawContentType(name)]).toEqual([name, 'application/octet-stream']);
      }
    });

    // The viewer's highlighted extensions (rad-browser.js's getLanguage),
    // and `txt`, are main's plain text; its images are main's image types.
    test("the text extensions are the viewer's, and its images main's", () => {
      const viewer = fs.readFileSync(path.join(PAGES_DIR, 'scripts', 'rad-browser.js'), 'utf8');
      const map = viewer.match(
        /function getLanguage\(filename\) \{[\s\S]*?const map = \{([\s\S]*?)\n {2}\};/
      );
      expect(map).not.toBeNull();
      const highlighted = [...map[1].matchAll(/^\s+(\w+):/gm)].map((m) => m[1]);
      expect(highlighted.length).toBeGreaterThan(50);
      expect([...RAW_TEXT_EXTENSIONS].sort()).toEqual([...highlighted, 'txt'].sort());

      const images = viewer.match(/const IMAGE_EXTENSIONS = new Set\(\[([^\]]*)\]\)/);
      expect(images).not.toBeNull();
      const shown = [...images[1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
      const served = Object.keys(RAW_MEDIA_TYPES).filter((ext) =>
        RAW_MEDIA_TYPES[ext].startsWith('image/')
      );
      expect(shown.sort()).toEqual(served.sort());
    });
  });
});

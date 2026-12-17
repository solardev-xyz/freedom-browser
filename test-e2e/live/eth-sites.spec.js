// Real-network E2E: Swarm + native IPFS cold-start → ENS resolution → page render.
//
// Steps:
//   1. Open the Nodes menu, which starts Bee peer-info polling.
//   2. Wait for Swarm connected-peer count to climb past PEER_TARGET and for
//      the native IPFS manager to report running.
//   3. Close the menu so it doesn't sit over the address bar.
//   4. Navigate to `meinhard.eth` (Swarm-hosted), assert a play-button-
//      shaped element exists in the active <webview>.
//   5. Navigate to `vitalik.eth` (IPFS-hosted blog), assert an <h1>
//      mentioning "Vitalik" exists in the active <webview>.
//   6. Navigate to `meinhard.wei` (WNS name, Swarm-hosted), assert the WNS
//      contract path dispatches to bzz:// and the same site as meinhard.eth
//      renders.
//   7. Navigate to `apoorv.gwei` (GNS-hosted site), assert it resolves through
//      a supported name transport and renders the live portfolio content.

const fs = require('fs');
const path = require('path');
const {
  test,
  expect,
  HAS_ANT_BINARY,
  ANT_BINARY_PATH,
  HAS_IPFS_NODE,
  IPFS_NODE_PATH,
  IPFS_NODE_DOWNLOAD,
} = require('../live-fixtures');

const PEER_TARGET = 20;
// Each live run starts with a *fresh* Ant/IPFS data dir
// (FREEDOM_ANT_DATA / FREEDOM_IPFS_DATA point at a per-run temp dir,
// see live-fixtures.js), so peerstores are empty and gossip starts
// from the hardcoded bootstrap nodes every time. Bee in DHT client
// mode typically crosses 20 peers in 30–180 s on a warm bootstrap
// network. 7 min keeps headroom for slow home connections without making the
// test feel infinite.
const PEER_TIMEOUT_MS = 7 * 60_000;
const NAVIGATION_TIMEOUT_MS = 90_000;
const PAGE_RENDER_TIMEOUT_MS = 60_000;
const IPFS_START_TIMEOUT_MS = 60_000;

const PLAY_BUTTON_SNIFFER = `
  (() => {
    const sel = [
      'button[aria-label*="play" i]',
      '[role="button"][aria-label*="play" i]',
      'a[aria-label*="play" i]',
      '.play-button',
      '.play',
      'button.play',
      'video',
      'audio',
    ].join(', ');
    if (document.querySelector(sel)) return true;
    const els = document.querySelectorAll('button, a, [role="button"]');
    for (const el of els) {
      if (/\\bplay\\b/i.test(el.textContent || '')) return true;
    }
    return false;
  })()
`;

const VITALIK_H1_SNIFFER = `
  (() => {
    const headings = document.querySelectorAll('h1');
    for (const h of headings) {
      if (/vitalik/i.test(h.textContent || '')) return true;
    }
    return false;
  })()
`;

const GNS_GWEI_PAGE_SNIFFER = `
  (() => {
    const hostOk = window.location.hostname === 'apoorv.gwei' || window.location.hostname === 'apoorv.xyz';
    if (!hostOk) return false;
    const protocolOk = ['bzz:', 'ipfs:', 'ipns:', 'https:'].includes(window.location.protocol);
    if (!protocolOk) return false;
    const text = (document.body?.innerText || document.body?.textContent || '').trim();
    if (!text) return false;
    if (/invalid|not found|has no contenthash|resolver error|resolution failed/i.test(text)) {
      return false;
    }
    return /Apoorv Lathey|Smart Contracts|Full-Stack Developer/i.test(
      (document.title || '') + '\\n' + text
    );
  })()
`;

// Read the textContent of a peer-count <span> and parse it as an int.
// Returns -1 for "--" / non-numeric placeholders so the polling
// comparator never accidentally satisfies `> PEER_TARGET`.
const readPeerCount = async (locator) => {
  const raw = (await locator.textContent()) || '';
  const n = parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : -1;
};

// Wait for a peer-count <span> to exceed PEER_TARGET. Polling cadence is tuned
// to the renderer's Bee fetch loop (500 ms, see bee-ui.js) — coarser polls
// would add dead air between the count crossing the threshold and Playwright
// noticing.
const waitForPeers = (locator, label) =>
  expect
    .poll(() => readPeerCount(locator), {
      message: `Waiting for ${label} connected peers > ${PEER_TARGET}`,
      timeout: PEER_TIMEOUT_MS,
      intervals: [500],
    })
    .toBeGreaterThan(PEER_TARGET);

// Diagnostics read after a failure (the ENS outcome lines below, the IPFS
// evidence in afterEach) are bounded: if the app is wedged, which is one way
// a navigation stalls, the read gives up instead of hanging until the test's
// overall timeout and losing the original assertion error with it.
const EVIDENCE_TIMEOUT_MS = 10_000;

const withTimeout = (promise, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), EVIDENCE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

// When a name never reaches its transport, say what the resolver decided, so
// a failure reads as "the public RPC quorum disagreed or every method failed"
// or as "the resolver answered and navigation still failed" without opening
// the trace. The outcome lines are main.log's `[ens] method=<m> name=<name>
// ... outcome=<O>`; nothing here changes what the assertion accepts. Where
// freedom-cored's naming core resolves names, it logs no names, so main.log
// has no such lines and the verdict says to read the outcome elsewhere.
const ensOutcomeLines = async (electronApp, name) => {
  try {
    const userData = await withTimeout(
      electronApp.evaluate(() => process.env.FREEDOM_TEST_USER_DATA),
      'reading FREEDOM_TEST_USER_DATA'
    );
    // logger.js appends info lines off the main thread; give the last ones
    // a moment to land before reading (same wait as collectIpfsEvidence).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const mainLog = fs.readFileSync(path.join(userData, 'logs', 'main.log'), 'utf8');
    const needle = ` name=${name} `;
    return mainLog
      .split('\n')
      .filter((line) => line.includes('[ens] method=') && line.includes(needle))
      .map((line) => line.replace(/^.*?\[ens\] /, ''));
  } catch (err) {
    return [`(main.log unreadable: ${err.message})`];
  }
};

const expectNameResolved = async (electronApp, input, name, pattern) => {
  try {
    await expect(input).toHaveValue(pattern, { timeout: NAVIGATION_TIMEOUT_MS });
  } catch (err) {
    const lines = await ensOutcomeLines(electronApp, name);
    const outcomes = lines.map((line) => / outcome=(\S+)/.exec(line)?.[1]).filter(Boolean);
    const last = outcomes[outcomes.length - 1];
    let verdict;
    if (!last)
      verdict =
        'main.log has no outcome line for this name (the naming core resolves names and logs ' +
        'none): see the error page in the trace for what the lookup answered';
    else if (last === 'CONFLICT')
      verdict =
        'the RPC quorum disagreed, so the browser failed closed. Check main.log (attached) ' +
        'for which endpoints answered what: either they really gave different answers, or the ' +
        'classifier counted an endpoint refusal or error as a vote (the #1543 cause, a resolver bug)';
    else if (last === 'ERROR') verdict = 'every resolution method failed (no usable RPC answer)';
    else
      verdict = `the resolver answered (${last}) yet the address bar never reached the transport`;
    err.message += `\n\nENS resolution of ${name}: ${verdict}.\n${lines.join('\n') || '(no [ens] method lines)'}`;
    throw err;
  }
};

// Drive the address bar the way a user would: focus, fill, Enter.
// Returns once the address bar has normalised to `<scheme>://<ensName>`,
// optionally with a trailing slash or path. The scheme assertion is
// strict: it pins the expected transport (bzz vs ipfs vs ipns) so a
// regression in ENS contenthash dispatch can't silently land us on the
// wrong gateway.
const navigateTo = async (electronApp, window, ensName, expectedScheme) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(ensName);
  await input.press('Enter');

  const escapedHost = ensName.replace(/\./g, '\\.');
  await expectNameResolved(
    electronApp,
    input,
    ensName,
    new RegExp(`^${expectedScheme}://${escapedHost}(/.*)?$`)
  );
};

const navigateToAnyNameTransport = async (electronApp, window, name) => {
  const input = window.locator('[data-test="address-input"]');
  await input.click();
  await input.fill(name);
  await input.press('Enter');

  const escapedHost = name.replace(/\./g, '\\.');
  await expectNameResolved(
    electronApp,
    input,
    name,
    new RegExp(`^(?:bzz|ipfs|ipns)://${escapedHost}(/.*)?$`)
  );
};

// Playwright's Electron API doesn't expose <webview> guests as Pages,
// so we route through the host renderer and use webview.executeJavaScript()
// — the same DevTools-Protocol primitive Electron exposes for guests.
const evalInActiveWebview = (window, snippet) =>
  window.evaluate(async (s) => {
    const wv = document.querySelector('webview:not(.hidden)');
    if (!wv || typeof wv.executeJavaScript !== 'function') return false;
    try {
      return await wv.executeJavaScript(s);
    } catch {
      return false;
    }
  }, snippet);

const waitForWebviewCondition = (window, snippet, message) =>
  expect
    .poll(() => evalInActiveWebview(window, snippet), {
      message,
      timeout: PAGE_RENDER_TIMEOUT_MS,
      intervals: [1_000, 2_000, 5_000],
    })
    .toBeTruthy();

// On failure, keep the native IPFS node's own view of what happened next to
// the trace and screenshot (#700: a 502 "no HTTP-capable providers found" on
// vitalik.eth left nothing but the error page to go on). Written under the
// test's output dir, which the e2e-ant job uploads as `e2e-ant-traces`:
//   - ipfs-status.json: window.ipfs.getStatus() — manager state, the node's
//     gateway stats (routing/provider counters) and progress snapshot, and
//     its version/build info;
//   - ipfs-main.log: the main-process log lines that mention IPFS/IPNS;
//   - main.log: the whole main-process log, for anything the filter misses.
// Every read is best-effort and bounded, so collecting evidence can neither
// hang the teardown nor replace the test's own failure.
const IPFS_LOG_LINE = /\bipfs\b|\bipns\b|freedom-ipfs/i;

const collectIpfsEvidence = async ({ electronApp, window }, testInfo) => {
  const problems = [];
  const write = async (name, body, contentType) => {
    const file = testInfo.outputPath(name);
    fs.writeFileSync(file, body);
    await testInfo.attach(name, { path: file, contentType });
  };

  try {
    const status = await withTimeout(
      window.evaluate(() => window.ipfs.getStatus()),
      'window.ipfs.getStatus()'
    );
    const diagnostics = { ...(status?.diagnostics || {}) };
    // The node hands these over as JSON strings; parse them so the file
    // reads as one document instead of escaped blobs.
    for (const key of ['nativeGatewayStats', 'progress', 'nativeBuildInfo']) {
      if (typeof diagnostics[key] !== 'string') continue;
      try {
        diagnostics[key] = JSON.parse(diagnostics[key]);
      } catch {
        // Keep the raw string.
      }
    }
    await write(
      'ipfs-status.json',
      JSON.stringify({ ...status, diagnostics }, null, 2),
      'application/json'
    );
  } catch (err) {
    problems.push(`IPFS status: ${err.message}`);
  }

  try {
    const userData = await withTimeout(
      electronApp.evaluate(() => process.env.FREEDOM_TEST_USER_DATA),
      'reading FREEDOM_TEST_USER_DATA'
    );
    // logger.js appends info lines off the main thread; give the last ones
    // a moment to land before reading.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const mainLog = fs.readFileSync(path.join(userData, 'logs', 'main.log'), 'utf8');
    const ipfsLines = mainLog.split('\n').filter((line) => IPFS_LOG_LINE.test(line));
    await write('ipfs-main.log', `${ipfsLines.join('\n')}\n`, 'text/plain');
    await write('main.log', mainLog, 'text/plain');
  } catch (err) {
    problems.push(`main log: ${err.message}`);
  }

  if (problems.length > 0) {
    console.warn(`[eth-sites] IPFS evidence incomplete: ${problems.join('; ')}`);
  }
};

// Binary preconditions are evaluated at describe-load (before any
// fixture runs). The previous in-test `test.skip` / `expect` form let
// Playwright launch Electron *first* and only then notice the missing
// binary — meaning a CI box without Bee/IPFS would still spawn the
// app, attempt to start the production node managers against a missing
// binary, and only fail/skip after that side-effect. Now the binary
// check happens before `electronApp` is ever requested.
test.describe('live cold-start sites', () => {
  test.skip(
    !HAS_ANT_BINARY,
    `Live E2E needs the Ant binary at ${ANT_BINARY_PATH}. Run \`npm run ant:download\` to fetch it.`
  );
  test.skip(
    !HAS_IPFS_NODE,
    `Live E2E needs the IPFS node at ${IPFS_NODE_PATH}. Run \`${IPFS_NODE_DOWNLOAD}\` to fetch it.`
  );

  // afterEach rather than a try/catch in the test body: it also runs when the
  // test hits its overall timeout, and still before the fixtures quit the app.
  test.afterEach(async ({ electronApp, window }, testInfo) => {
    if (testInfo.status === testInfo.expectedStatus) return;
    await collectIpfsEvidence({ electronApp, window }, testInfo);
  });

  test('cold-start: Bee reaches peers, native IPFS starts, ENS, WNS, and GNS sites render', async ({
    electronApp,
    window,
  }) => {
    const beeMenuButton = window.locator('#bee-menu-button');
    const beeDropdown = window.locator('#bee-menu-dropdown');
    const beePeersCount = window.locator('#bee-peers-count');

    // (1) Open the Nodes menu — kicks off Bee status polling in the renderer.
    await beeMenuButton.click();
    await expect(beeDropdown).toHaveClass(/open/);

    // (2) Wait for Swarm peers and the native IPFS manager.
    await waitForPeers(beePeersCount, 'Swarm');
    await expect
      .poll(async () => (await window.evaluate(() => window.ipfs.getStatus())).status, {
        message: 'Waiting for native IPFS manager to start',
        timeout: IPFS_START_TIMEOUT_MS,
        intervals: [500, 1000],
      })
      .toBe('running');

    // (3) Close the menu before driving the address bar. Polling stops
    // and the visible counters reset to 0 — that's expected.
    await beeMenuButton.click();
    await expect(beeDropdown).not.toHaveClass(/open/);

    // (4) meinhard.eth — Swarm-hosted; address bar must end up on bzz://.
    await navigateTo(electronApp, window, 'meinhard.eth', 'bzz');
    await waitForWebviewCondition(
      window,
      PLAY_BUTTON_SNIFFER,
      'Waiting for a play-button-shaped element on meinhard.eth'
    );

    // (5) vitalik.eth — IPFS-hosted blog; address bar must end up on
    // ipfs://. The page is content-heavy so the H1 is a stable
    // structural marker that the page actually rendered (vs an error
    // page).
    await navigateTo(electronApp, window, 'vitalik.eth', 'ipfs');
    await waitForWebviewCondition(
      window,
      VITALIK_H1_SNIFFER,
      'Waiting for an <h1> mentioning "Vitalik" on vitalik.eth'
    );

    // (6) meinhard.wei — WNS name whose contenthash is the same Swarm
    // reference as meinhard.eth, so it must dispatch to bzz:// and render
    // the site step (4) already proved retrievable. This pins the WNS
    // contract path (suffix detection → mainnet contenthash() call →
    // decode → transport dispatch) without depending on third-party IPFS
    // pinning: the previous target, wns.wei, is pinned only at Pinata and
    // advertised via IPNI alone, which a DHT-only node can never retrieve
    // (see freedom-browser#174 / freedom-ipfs#18). Revert to an
    // IPFS-hosted .wei site once delegated routing ships.
    await navigateTo(electronApp, window, 'meinhard.wei', 'bzz');
    await waitForWebviewCondition(
      window,
      PLAY_BUTTON_SNIFFER,
      'Waiting for a play-button-shaped element on meinhard.wei'
    );

    // (7) apoorv.gwei — GNS-backed page. The live GNS contenthash currently
    // points at an IPFS-hosted portfolio, so assert any supported transport
    // first and then verify page content that should only appear after the
    // name has resolved and the site has rendered.
    await navigateToAnyNameTransport(electronApp, window, 'apoorv.gwei');
    await waitForWebviewCondition(
      window,
      GNS_GWEI_PAGE_SNIFFER,
      'Waiting for Apoorv portfolio content on apoorv.gwei'
    );
  });
});

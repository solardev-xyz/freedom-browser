/**
 * Integration test: with Tor on, `bzz://`, `ipfs://` and `ipns://` pages reach
 * ordinary web servers directly and `.onion` through Tor (#1580).
 *
 * The `.onion` route used to be a mandatory PAC script, which Chromium
 * evaluates in a separate resolver process. On Linux that process rejected
 * every request from a tab whose top frame is a dweb origin
 * (`Message ... rejected by interface proxy_resolver.mojom.ProxyResolver`),
 * so each failed with ERR_MANDATORY_PROXY_CONFIGURATION_FAILED while an
 * http(s) page was fine; see the header of `src/main/tor-proxy.js` for what
 * was observed and what is inferred.
 * Only a real Electron process shows this, so this spawns one on
 * `tor-dweb-proxy-electron-probe.js` and asserts its report.
 *
 * Skipped when the Electron binary cannot be resolved; see
 * `ipfs-gateway-proxy.test.js` for why, and for `FREEDOM_ELECTRON_NET_TEST=1`,
 * which the CI job running this suite sets to make a missing binary fail.
 */

const { spawn } = require('child_process');
const path = require('path');

const REQUIRED = process.env.FREEDOM_ELECTRON_NET_TEST === '1';

function electronBinaryPath() {
  try {
    // `require('electron')` outside an Electron process resolves to the
    // installed binary's path (it reads the package's own `path.txt`), so this
    // finds it on every platform instead of assuming a Linux layout.
    const resolved = jest.requireActual('electron');
    return typeof resolved === 'string' ? resolved : null;
  } catch {
    return null;
  }
}

const ELECTRON_PATH = electronBinaryPath();
if (REQUIRED && !ELECTRON_PATH) {
  throw new Error(
    'FREEDOM_ELECTRON_NET_TEST=1 but no Electron binary is installed — fetch it with ' +
      '`node -e "require(\'electron\')"` (npm ci does not, at any --ignore-scripts setting)'
  );
}
const describeWithElectron = ELECTRON_PATH ? describe : describe.skip;

const PROBE = path.join(__dirname, 'tor-dweb-proxy-electron-probe.js');
const PROBE_TIMEOUT_MS = 120_000;

function runProbe() {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ELECTRON_PATH,
      // `--headless` keeps this runnable without a display (measured on
      // Electron 44.3.0); `--no-sandbox` is needed on CI runners where the
      // SUID sandbox helper is not configured.
      ['--no-sandbox', '--headless', PROBE],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } }
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`probe timed out after ${PROBE_TIMEOUT_MS}ms\n${stdout}\n${stderr}`));
    }, PROBE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((entry) => entry.startsWith('PROBE-RESULT '));
      if (!line) {
        reject(new Error(`probe produced no result\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      resolve(JSON.parse(line.slice('PROBE-RESULT '.length)));
    });
  });
}

describeWithElectron('Tor routing for pages on dweb schemes in a real Electron process', () => {
  let results;

  beforeAll(async () => {
    results = await runProbe();
    if (results.fatal) throw new Error(results.fatal);
  }, PROBE_TIMEOUT_MS);

  const PAGES = ['http', 'bzz', 'ipfs', 'ipns'];

  test('the session sends every .onion spelling to SOCKS5 and everything else DIRECT', () => {
    const SOCKS = /^SOCKS5 127\.0\.0\.1:\d+$/;
    for (const host of [
      'freedomprobe.onion',
      'freedomprobe.onion.',
      'freedomprobe.onion..',
      'FREEDOMPROBE.ONION',
      'sub.freedomprobe.onion',
      'onion',
      'onion.',
    ]) {
      expect([host, results.resolveProxy[host]]).toEqual([host, expect.stringMatching(SOCKS)]);
    }
    for (const host of [
      'clearnet.freedom.test',
      'clearnet.freedom.test.',
      'xonion',
      'onion.com',
      'n',
      'nion',
      '65.109.31.252',
      '[2a01:4f9::2]',
    ]) {
      expect([host, results.resolveProxy[host]]).toEqual([host, 'DIRECT']);
    }
  });

  // Fail closed: with nothing on the SOCKS port, `.onion` errors and never
  // reaches the origin it is mapped to; clearnet does not depend on Tor.
  test('Tor on but unreachable: .onion fails closed, clearnet still works', () => {
    expect(results.deadSocks.onion.error).toBeDefined();
    expect(results.deadSocks.onion.originSeen).toEqual([]);
    expect(results.deadSocks.clearnet.body).toBe('origin:clearnet.freedom.test');
  });

  test.each(PAGES)('Tor on: a %s page reaches a clearnet server directly', (page) => {
    const outcome = results.normal[page].clearnet;
    expect(outcome.error).toBeUndefined();
    expect(outcome.body).toBe('origin:clearnet.freedom.test');
    expect(outcome.socksSeen).toEqual([]);
  });

  // The invariant the fix must keep: an onion name from any page goes to Tor,
  // never to the system resolver. The probe maps the name to the local origin,
  // so a DIRECT dial would reach it with nothing at the SOCKS stub.
  test.each(PAGES)('Tor on: a %s page reaches .onion only through Tor', (page) => {
    const outcome = results.normal[page].onion;
    expect(outcome.body).toBe('origin:freedomprobe.onion');
    expect(outcome.socksSeen).toEqual([expect.stringMatching(/^freedomprobe\.onion:\d+$/)]);
  });

  test.each(PAGES)('Tor window: a %s page sends everything through Tor', (page) => {
    expect(results.torWindow[page].clearnet.socksSeen).toEqual([
      expect.stringMatching(/^clearnet\.freedom\.test:\d+$/),
    ]);
    expect(results.torWindow[page].onion.socksSeen).toEqual([
      expect.stringMatching(/^freedomprobe\.onion:\d+$/),
    ]);
  });

  // Not asserted (a later Electron may fix the resolver process); logged so a
  // run shows whether the old PAC would still fail here.
  test('records what the old PAC does for a bzz page', () => {
    console.log('old .onion PAC, bzz page to a clearnet server:', results.pacControl);
    expect(results.pacControl).toBeDefined();
  });
});

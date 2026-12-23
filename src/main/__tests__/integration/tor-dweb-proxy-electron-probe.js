/**
 * Electron-hosted probe for `tor-dweb-proxy.test.js` (#1580).
 *
 * Runs inside a real Electron main process, because what is under test is
 * Chromium's proxy resolution for requests *made by pages*: with Tor on, a
 * `bzz://`/`ipfs://` page's request to an ordinary web server failed with
 * ERR_MANDATORY_PROXY_CONFIGURATION_FAILED on Linux while the same request from
 * an `http(s)://` page worked: the `.onion` PAC's resolver process rejected
 * every request from a tab with a dweb top frame (see `src/main/tor-proxy.js`).
 *
 * It registers the dweb schemes with the app's own privileges, serves a page
 * on each, and from each page fetches:
 *   - `clearnet.freedom.test`, a name the host resolver maps to a local origin
 *     (a loopback *name* would skip proxy resolution entirely and prove
 *     nothing), which must go DIRECT;
 *   - `freedomprobe.onion`, also mapped to the local origin, which must reach
 *     the SOCKS5 stub standing in for Arti and never the origin directly (that
 *     mapping is what would make a DIRECT leak visible here).
 *
 * The session's proxy is the real one: `tor-proxy.js#applyOnionProxy` on the
 * default session, `applyTorWindowProxy` on a Tor window's partition. A
 * control run with the old PAC shows what the fix replaced.
 *
 * Results are printed as one JSON line prefixed with `PROBE-RESULT `.
 */

const { app, BrowserWindow, protocol, session } = require('electron');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { applyOnionProxy, applyTorWindowProxy } = require('../../tor-proxy');

const CLEARNET_HOST = 'clearnet.freedom.test';
const ONION_HOST = 'freedomprobe.onion';
const DWEB_SCHEMES = ['bzz', 'ipfs', 'ipns'];

// The same privileges src/main/index.js registers the dweb schemes with.
protocol.registerSchemesAsPrivileged(
  DWEB_SCHEMES.map((scheme) => ({
    scheme,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      allowServiceWorkers: true,
    },
  }))
);

app.commandLine.appendSwitch(
  'host-resolver-rules',
  `MAP ${CLEARNET_HOST} 127.0.0.1, MAP ${ONION_HOST} 127.0.0.1`
);

const PROBE_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'freedom-tor-dweb-probe-'));
app.setPath('userData', PROBE_USER_DATA);

let socksSeen = [];
let originSeen = [];

function startOrigin() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      originSeen.push(`${req.headers.host}${req.url}`);
      // A fresh connection per request: the SOCKS stub sees only a
      // connection's opening, so a reused keep-alive socket would hide which
      // route a later request took.
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        Connection: 'close',
        'Content-Type': 'text/html',
      });
      res.end(`origin:${req.headers.host.split(':')[0]}`);
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

// A SOCKS5 stand-in for Arti: records the name it was asked for (a `.onion`
// name resolves here, as at Tor) and splices the connection to the origin.
function startSocks(originPort) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write(Buffer.from([0x05, 0x00]));
        socket.once('data', (request) => {
          let host = '';
          let offset = 0;
          if (request[3] === 0x03) {
            const len = request[4];
            host = request.subarray(5, 5 + len).toString('utf8');
            offset = 5 + len;
          } else if (request[3] === 0x01) {
            host = Array.from(request.subarray(4, 8)).join('.');
            offset = 8;
          }
          socksSeen.push(`${host}:${request.readUInt16BE(offset)}`);
          const upstream = net.connect(originPort, '127.0.0.1', () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            socket.pipe(upstream);
            upstream.pipe(socket);
          });
          upstream.on('error', () => socket.destroy());
        });
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function serveDwebPages(targetSession) {
  for (const scheme of DWEB_SCHEMES) {
    targetSession.protocol.handle(
      scheme,
      () =>
        new Response(`<!doctype html><title>${scheme}</title>`, {
          headers: { 'Content-Type': 'text/html' },
        })
    );
  }
}

// Load `pageUrl` in a window on `targetSession`, then fetch each target from
// the page and report what came back. Windows stay open until the probe ends:
// a dweb load straight after destroying the previous window fails with
// ERR_FAILED here, which has nothing to do with the proxy.
async function fetchFromPage(targetSession, pageUrl, targets) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { session: targetSession, sandbox: true, contextIsolation: true },
  });
  await win.loadURL(pageUrl);
  const results = {};
  for (const [name, url] of Object.entries(targets)) {
    socksSeen = [];
    originSeen = [];
    const outcome = await win.webContents.executeJavaScript(
      `fetch(${JSON.stringify(url)}, { cache: 'no-store' }).then(
        (r) => r.text().then((body) => ({ body })),
        (e) => ({ error: String(e && e.message) })
      )`
    );
    results[name] = { ...outcome, socksSeen: [...socksSeen], originSeen: [...originSeen] };
  }
  return results;
}

async function pagesOn(targetSession, originPort) {
  const targets = {
    clearnet: `http://${CLEARNET_HOST}:${originPort}/api`,
    onion: `http://${ONION_HOST}:${originPort}/api`,
  };
  const pages = {
    http: `http://${CLEARNET_HOST}:${originPort}/page`,
    bzz: 'bzz://freedomprobe/',
    ipfs: 'ipfs://bafkqaaa/',
    ipns: 'ipns://freedomprobe/',
  };
  const out = {};
  for (const [name, pageUrl] of Object.entries(pages)) {
    out[name] = await fetchFromPage(targetSession, pageUrl, targets);
  }
  return out;
}

// Hosts whose route the test pins: every onion spelling to SOCKS5, the rest
// DIRECT (the bypass list's own unit test covers the full space in JS).
const RESOLVE_HOSTS = [
  ONION_HOST,
  `${ONION_HOST}.`,
  `${ONION_HOST}..`,
  'FREEDOMPROBE.ONION',
  `sub.${ONION_HOST}`,
  'onion',
  'onion.',
  CLEARNET_HOST,
  `${CLEARNET_HOST}.`,
  'xonion',
  'onion.com',
  'n',
  'nion',
  '65.109.31.252',
  '[2a01:4f9::2]',
];

function closedPort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function pacControl(endpoint, originPort) {
  const controlSession = session.fromPartition('freedom-tor-dweb-pac-control');
  serveDwebPages(controlSession);
  const pac = [
    'function FindProxyForURL(url, host) {',
    '  var name = String(host).toLowerCase();',
    '  while (name.charAt(name.length - 1) === ".") name = name.substring(0, name.length - 1);',
    '  if (dnsDomainIs(name, ".onion") || name === "onion") {',
    `    return "SOCKS5 ${endpoint}";`,
    '  }',
    '  return "DIRECT";',
    '}',
  ].join('\n');
  await controlSession.setProxy({
    mode: 'pac_script',
    pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString('base64')}`,
  });
  const control = await fetchFromPage(controlSession, 'bzz://freedomprobe/', {
    clearnet: `http://${CLEARNET_HOST}:${originPort}/api`,
  });
  return control.clearnet;
}

async function main() {
  const results = {};
  const originPort = await startOrigin();
  const socksPort = await startSocks(originPort);
  const endpoint = `127.0.0.1:${socksPort}`;

  const ses = session.defaultSession;
  serveDwebPages(ses);

  // Tor on, normal window: the real apply.
  await applyOnionProxy(ses, endpoint);
  // Chromium's own reading of the bypass list, host by host.
  results.resolveProxy = {};
  for (const host of RESOLVE_HOSTS) {
    results.resolveProxy[host] = await ses.resolveProxy(`https://${host}/`);
  }
  results.normal = await pagesOn(ses, originPort);

  // A Tor window: everything through Tor, dweb pages included.
  const torSession = session.fromPartition('freedom-tor-dweb-probe');
  serveDwebPages(torSession);
  await applyTorWindowProxy(torSession, endpoint);
  results.torWindow = await pagesOn(torSession, originPort);

  // Fail closed: the same normal-window config pointed at a port nothing
  // listens on. `.onion` must error, not fall back to DIRECT (the host
  // resolver would hand the probe's origin the request); clearnet is unaffected.
  const deadSession = session.fromPartition('freedom-tor-dweb-dead-socks');
  serveDwebPages(deadSession);
  await applyOnionProxy(deadSession, `127.0.0.1:${await closedPort()}`);
  results.deadSocks = await fetchFromPage(deadSession, 'bzz://freedomprobe/', {
    clearnet: `http://${CLEARNET_HOST}:${originPort}/api`,
    onion: `http://${ONION_HOST}:${originPort}/api`,
  });

  // The control: the PAC the fix replaced, verbatim, on a session of its own
  // and last (once its resolver has failed, that session's
  // closeAllConnections() never settles). Recorded, not asserted, and bounded,
  // so an Electron that fixes the resolver process, or a runner where this
  // misbehaves, cannot fail or hang the suite.
  try {
    results.pacControl = await withTimeout(pacControl(endpoint, originPort), 15_000);
  } catch (err) {
    results.pacControl = { skipped: String(err && err.message) };
  }

  process.stdout.write(`PROBE-RESULT ${JSON.stringify(results)}\n`);
}

app
  .whenReady()
  .then(main)
  .catch((err) => {
    process.stdout.write(`PROBE-RESULT ${JSON.stringify({ fatal: String(err && err.stack) })}\n`);
  })
  .finally(() => {
    fs.rmSync(PROBE_USER_DATA, { recursive: true, force: true });
    app.exit(0);
  });

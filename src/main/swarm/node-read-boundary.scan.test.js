/**
 * The read boundary is structural (#1571, Codex round 38): no file in main
 * but node-read-boundary.js names the node endpoints whose answers carry
 * what a payment ask stands on. Every module that dials the node is one of
 * the known transports, and those that can carry such a read go through
 * the boundary. A new reader that names one of those endpoints fails here,
 * and so does a new module that dials the node, until it is classified.
 */

const fs = require('fs');
const path = require('path');

const MAIN = path.join(__dirname, '..');

function sources(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      sources(full, out);
    } else if (entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

/** `text` with its comments blanked out; string and template contents kept. */
function code(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    out += c;
    i += 1;
  }
  return out;
}

const relative = (file) => path.relative(MAIN, file).split(path.sep).join('/');
const FILES = sources(MAIN).map((file) => ({ name: relative(file), code: code(fs.readFileSync(file, 'utf8')) }));

// A string or template naming one of the boundary's endpoints from the
// node's root (`/stewardship/<ref>/stamps` is another endpoint). A template
// joining a node URL to one (`${url}/batches/...`) counts too.
const ENDPOINT =
  /(?:['"`]|\$\{(?:url|base|api|root|endpoint|nodeUrl)[^}]*\})(?:\/stamps(?:['"`/?$])|\/batches\/|\/wallet['"`?]|\/chequebook\/(?:address|balance)|\/v0\/storage\/quote|\/v0\/settlement\/deposit|\/chainstate['"`?]|\/node['"`?]|\/v0\/settlement\/swap)/;
// What dials the node, or captures the backend a dial goes to.
const DIALS = /\b(?:getAntApiUrl|callAnt|antRequest|antGet|antBackend|nodeBackend)\s*\(/;

// The transports that can carry a boundary read, each going through it.
const BOUNDARY_TRANSPORTS = {
  'swarm/ant-storage-api.js': "main's own reads: readers() and antGet",
  'core/swarm-shell.js': "the core's reads: Storage, a site's storage status, the agent's batch choice and inspection",
  'node-request-controller.js': "the agent's diagnostic GETs",
  // Not a dial of its own (swarm-shell.js dials for it): the core reads a
  // site's batch on Gnosis itself, and its answer goes through the boundary.
  'page/page-swarm-core.js': "the core's own batch read for a site's swarm_addBatch (swarm.describe and the add)",
};
// Modules that dial the node, or hand a backend to one that does, without
// carrying a boundary read of their own.
const OTHER_DIALERS = {
  'swarm/node-read-boundary.js': 'the boundary itself',
  'service-registry.js': 'the node URL it registers',
  'ant-manager.js': "the bundled node's lifecycle",
  'ens-prefetch.js': 'bzz content',
  'adblock/update-manager.js': 'filter feeds over antGet, which records any boundary read itself',
  'core/swarm-own-calls.js': "the backend main's own core calls go to, dialled by swarm-shell.js",
  'swarm/ant-api-call.js': "swarm-shell.js's one dial",
  'swarm/ant-api-chrome.js': "the chrome's Nodes menu: /addresses, /health, /peers, /topology",
  'swarm/ant-api-guard.js': "the guard on pages' dials",
  'swarm/bzz-protocol.js': 'the transport and bzz content',
  'swarm/messaging-service.js': 'PSS and GSOC sockets',
  'swarm/swarm-probe.js': "the node's health",
  'swarm/swarm-provider-ipc.js': 'subscription routes',
  'swarm/browsing-credit-service.js': 'whether the bundled node is registered (its reads are ant-storage-api.js readers)',
  'agent/swarm-postage-readiness.js': "a hash of the node's URL",
};

describe('the read boundary is the only reader of what an ask stands on', () => {
  test('no other file in main names those endpoints', () => {
    const naming = FILES.filter((file) => file.name !== 'swarm/node-read-boundary.js' && ENDPOINT.test(file.code)).map((file) => file.name);
    expect(naming).toEqual([]);
  });

  test('the boundary names each of them', () => {
    const boundary = FILES.find((file) => file.name === 'swarm/node-read-boundary.js');
    for (const endpoint of ["'/stamps'", '`/stamps/', '`/batches/', "'/wallet'", "'/chequebook/address'", "'/chequebook/balance'", "'/v0/storage/quote'", "'/v0/settlement/deposit'", "'/chainstate'"]) {
      expect(boundary.code).toContain(endpoint);
    }
  });

  test('every module that dials the node is a known transport, and those that can carry a boundary read go through it', () => {
    const dialing = FILES.filter((file) => DIALS.test(file.code)).map((file) => file.name).sort();
    const known = [...Object.keys(BOUNDARY_TRANSPORTS), ...Object.keys(OTHER_DIALERS)];
    expect(dialing.filter((name) => !known.includes(name))).toEqual([]);
    for (const name of Object.keys(BOUNDARY_TRANSPORTS)) {
      const file = FILES.find((entry) => entry.name === name);
      expect(file.code).toMatch(/node-read-boundary/);
    }
  });

  test('the scan sees a reader that bypasses it', () => {
    expect(ENDPOINT.test(code("const res = await antRequest('GET', '/stamps', opts);"))).toBe(true);
    expect(ENDPOINT.test(code('fetch(`${url}/batches/${id}`)'))).toBe(true);
    expect(ENDPOINT.test(code("get('/v0/storage/quote?days=30')"))).toBe(true);
    expect(ENDPOINT.test(code("nodeGet('/chainstate', 5000)"))).toBe(true);
    expect(ENDPOINT.test(code("// GET '/stamps' in a comment\nconst label = '/batches';"))).toBe(false);
    expect(ENDPOINT.test(code('get(`/stewardship/${reference}/stamps`)'))).toBe(false);
    expect(DIALS.test(code('const r = await antGet(path);'))).toBe(true);
  });
});

/**
 * IPFS runs only on freedom-ipfsd (freedom-core design 0007, step 9): no
 * backend switch, and the in-process add-on, its loader, its event worker,
 * its fetch and smoke scripts and its packaging are gone. This keeps it so:
 * a source that reads the switch again, requires one of the removed
 * modules or loads the add-on, a removed file that comes back, or a
 * manifest or workflow that fetches, packages or selects the add-on fails
 * here.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Every JavaScript file under `dir` (relative to the repository), recursively. */
function sources(dir) {
  const out = [];
  const walk = (abs) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const file = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(file);
      } else if (/\.(c|m)?js$/.test(entry.name)) {
        out.push(file);
      }
    }
  };
  walk(path.join(ROOT, dir));
  return out;
}

// The switch, the contract suite's backend selector, and the add-on's own
// environment, as code would name them.
const SWITCHES =
  /FREEDOM_IPFS_BACKEND|FREEDOM_IPFS_CONTRACT_BACKEND|FREEDOM_IPFS_NATIVE_[A-Z_]+|FREEDOM_IPFS_RELEASE_TAG|FREEDOM_IPFS_RUST_REPO/;
// The removed modules, as a require names them, and the add-on's file.
const REMOVED_MODULES =
  /require\(\s*['"]([^'"]*(?:freedom-ipfs-native-binding|freedom-ipfs-native-node|freedom-ipfs-event-worker|fetch-freedom-ipfs-native|smoke-freedom-ipfs-native|fake-freedom-ipfs-addon|ipfs-cost-report))['"]\s*\)/g;
const ADDON_FILE = /freedom_ipfs_native\.node|freedom-ipfs-node/;
const SCANNED = ['src', 'scripts', 'test', 'test-e2e', 'config'];

describe('IPFS runs only on freedom-ipfsd (design 0007, step 9)', () => {
  test("no source reads the backend switch or the add-on's environment", () => {
    const offenders = [];
    for (const dir of SCANNED) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        if (SWITCHES.test(fs.readFileSync(file, 'utf8'))) {
          offenders.push(path.relative(ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('no source requires a removed module or loads the add-on', () => {
    const offenders = [];
    for (const dir of SCANNED) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        const rel = path.relative(ROOT, file);
        const text = fs.readFileSync(file, 'utf8');
        for (const [, name] of text.matchAll(REMOVED_MODULES)) offenders.push(`${rel}: ${name}`);
        if (ADDON_FILE.test(text)) offenders.push(`${rel}: the add-on's file`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the removed files are gone, so nothing can call them', () => {
    const removed = [
      'src/main/ipfs/freedom-ipfs-native-binding.js',
      'src/main/ipfs/freedom-ipfs-native-node.js',
      'src/main/ipfs/freedom-ipfs-event-worker.js',
      'src/main/ipfs/ipfs-protocol.native.test.js',
      'src/main/ipfs/ipfs-backend.cost.test.js',
      'scripts/fetch-freedom-ipfs-native.js',
      'scripts/smoke-freedom-ipfs-native.js',
      'test/helpers/fake-freedom-ipfs-addon.js',
      'test/helpers/ipfs-cost-report.js',
    ];
    expect(removed.filter((rel) => fs.existsSync(path.join(ROOT, rel)))).toEqual([]);
  });

  test('the manager makes only the freedom-ipfsd node', () => {
    const manager = read('src/main/ipfs-manager.js');
    const nodeModules = [...manager.matchAll(/require\(\s*'\.\/ipfs\/(freedom-ipfs[^']*)'\s*\)/g)]
      .map(([, name]) => name)
      .sort();
    expect(nodeModules).toEqual(['freedom-ipfsd-node', 'freedom-ipfsd-private']);
    expect(manager).not.toMatch(/app\.isPackaged/);
  });

  test('package.json neither fetches, smokes nor packages the add-on', () => {
    const pkg = JSON.parse(read('package.json'));
    const scripts = Object.entries(pkg.scripts);
    expect(
      scripts.filter(
        ([name, command]) =>
          /^ipfs:(download|build|native)/.test(name) ||
          /freedom-ipfs-native|ipfs:download/.test(command)
      )
    ).toEqual([]);
    const resources = [
      ...(pkg.build.extraResources || []),
      ...['mac', 'linux', 'win'].flatMap((os) => pkg.build[os]?.extraResources || []),
    ];
    expect(resources.filter((r) => ADDON_FILE.test(JSON.stringify(r)))).toEqual([]);
    // What the one node needs stays: its fetch, its smoke and its resources.
    expect(pkg.scripts['ipfsd:download']).toBe('node scripts/fetch-freedom-ipfsd.js');
    expect(pkg.scripts['ipfsd:smoke']).toBe('node scripts/smoke-freedom-ipfsd.js');
    expect(resources.some((r) => r.to === 'freedom-ipfsd')).toBe(true);
  });

  test('no workflow fetches, smokes or selects the add-on', () => {
    const dir = path.join(ROOT, '.github', 'workflows');
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const pattern of [
        /npm run ipfs:(download|build|native:smoke)/,
        SWITCHES,
        /fetch-freedom-ipfs-native|smoke-freedom-ipfs-native|ipfs-backend\.cost/,
      ]) {
        const match = text.match(pattern);
        if (match) offenders.push(`${name}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

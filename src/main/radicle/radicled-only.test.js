/**
 * Radicle runs only on freedom-radicled (freedom-core design 0008, step 7;
 * its rollback is over): no backend switch, and the in-process libradicle
 * add-on, its loader, its read admission, its fetch, check and build
 * scripts, its packaging and its cost comparison are gone. This keeps it
 * so: a source that reads the switch or the add-on's environment again,
 * requires one of the removed modules or names the add-on's file, a removed
 * file that comes back, a manager or embedded module that loads anything
 * but the service, or a manifest or workflow that fetches, packages or
 * selects the add-on fails here.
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

// The switch, the contract suite's backend selector, the cost comparison's
// settings, and the add-on's own environment and version pins, as code
// would name them.
const SWITCHES =
  /FREEDOM_RADICLE_BACKEND|FREEDOM_RADICLE_ADDON|FREEDOM_RADICLE_CONTRACT_BACKEND|FREEDOM_RADICLE_COST\w*|RADICLE_ADDON_[A-Z_]+/;
// The removed modules, as a require names them.
const REMOVED_MODULES =
  /require\(\s*['"]([^'"]*(?:radicle-backend-kind|radicle-addon-version|rad-read-admission|fetch-radicle-addon|check-radicle-addon|build-radicle-addon|radicle-cost-report))['"]\s*\)/g;
// The add-on's file, the directory it was fetched into and packaged from
// (not freedom-radicled-bin), and its npm scripts.
const ADDON_FILE = /libradicle\.node|(?<![\w-])radicle-bin\b|radicle:(download|build-addon)\b/;
const SCANNED = ['src', 'scripts', 'test', 'test-e2e', 'config'];

describe('Radicle runs only on freedom-radicled (design 0008, step 7)', () => {
  test("no source reads the backend switch or the add-on's environment", () => {
    const offenders = [];
    for (const dir of SCANNED) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        const match = fs.readFileSync(file, 'utf8').match(SWITCHES);
        if (match) offenders.push(`${path.relative(ROOT, file)}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('no source requires a removed module or names the add-on', () => {
    const offenders = [];
    for (const dir of SCANNED) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        const rel = path.relative(ROOT, file);
        const text = fs.readFileSync(file, 'utf8');
        for (const [, name] of text.matchAll(REMOVED_MODULES)) offenders.push(`${rel}: ${name}`);
        const match = text.match(ADDON_FILE);
        if (match) offenders.push(`${rel}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the removed files are gone, so nothing can call them', () => {
    const removed = [
      'src/main/radicle/radicle-backend-kind.js',
      'src/shared/radicle-addon-version.js',
      'src/main/radicle/rad-read-admission.js',
      'src/main/radicle/rad-read-admission.test.js',
      'src/main/radicle/rad-read-pipeline.test.js',
      'src/main/radicle/radicle-backend.cost.test.js',
      'scripts/fetch-radicle-addon.js',
      'scripts/fetch-radicle-addon.test.js',
      'scripts/check-radicle-addon.js',
      'scripts/check-radicle-addon.test.js',
      'scripts/build-radicle-addon.js',
      'test/helpers/radicle-cost-report.js',
      'test/helpers/radicle-cost-report.test.js',
    ];
    expect(removed.filter((rel) => fs.existsSync(path.join(ROOT, rel)))).toEqual([]);
  });

  test('the manager runs only the freedom-radicled node, and embedded loads no native code', () => {
    const manager = read('src/main/radicle-manager.js');
    const nodeModules = [...manager.matchAll(/require\(\s*'\.\/radicle\/(radicled-[^']*)'\s*\)/g)]
      .map(([, name]) => name)
      .sort();
    expect(nodeModules).toEqual([
      'radicled-client',
      'radicled-gate',
      'radicled-import',
      'radicled-node',
    ]);
    expect(manager).not.toMatch(/app\.isPackaged|embedded\.(start|shutdown|isAvailable)\(/);

    const embedded = read('src/main/radicle-embedded.js');
    // Its only requires: the logger, the log redaction and the service's
    // backend.
    const requires = [...embedded.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map(([, name]) => name);
    expect(requires.sort()).toEqual([
      './logger',
      './private/private-log-context',
      './radicle/radicle-service-backend',
    ]);
    expect(embedded).not.toMatch(/process\.(env|resourcesPath)|isPackaged/);

    const gate = read('src/main/radicle/radicled-gate.js');
    expect(gate).not.toMatch(/addonHomeRefusal|ADDON_HOME_MESSAGE|required/);
  });

  test('package.json neither fetches, builds nor packages the add-on', () => {
    const pkg = JSON.parse(read('package.json'));
    const scripts = Object.entries(pkg.scripts);
    expect(
      scripts.filter(
        ([name, command]) =>
          /^radicle:(download|build)/.test(name) ||
          /(fetch|check|build)-radicle-addon|radicle:(download|build-addon)/.test(command)
      )
    ).toEqual([]);
    const resources = [
      ...(pkg.build.extraResources || []),
      ...['mac', 'linux', 'win'].flatMap((os) => pkg.build[os]?.extraResources || []),
    ];
    expect(resources.filter((r) => ADDON_FILE.test(JSON.stringify(r)))).toEqual([]);
    // What the one node needs stays: its fetch and its resources, in every
    // build and the Linux docker builds.
    expect(pkg.scripts['radicled:download']).toBe('node scripts/fetch-freedom-radicled.js');
    expect(resources.some((r) => r.to === 'freedom-radicled')).toBe(true);
    for (const name of ['dist:linux:x64:docker', 'dist:linux:arm64:docker']) {
      expect(pkg.scripts[name]).toContain('npm run radicled:download');
    }
  });

  test('no workflow fetches, checks or selects the add-on', () => {
    const dir = path.join(ROOT, '.github', 'workflows');
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const pattern of [
        /npm run radicle:(download|build-addon)/,
        SWITCHES,
        ADDON_FILE,
        /(fetch|check|build)-radicle-addon|radicle-backend\.cost|radicle-cost/,
      ]) {
        const match = text.match(pattern);
        if (match) offenders.push(`${name}: ${match[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

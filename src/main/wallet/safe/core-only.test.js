/**
 * A Safe runs only through freedom-cored (freedom-core design 0016, SAFE-3's
 * PRs 11 and 12 together): no backend switch, and main's own protocol-kit
 * path is gone with its packages. This keeps it so: a source that reads the
 * switch again, requires one of the removed modules or packages, or sends
 * one of the requests only main's own path sent (`accounts.add_safe`,
 * `accounts.mark_safe_deployed`, `safe_pending.set`, `safe_pending.clear`),
 * or a manifest or lockfile that brings protocol-kit back, fails here.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../../..');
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

// The removed modules, as a require names them, and the removed packages,
// as a require or an import names them.
const REMOVED = [
  'safe-backend-kind',
  'safe-executor',
  'signature-collection',
  'message-sessions',
  'safe-service',
  'safe-messages',
];
const REMOVED_HELPERS = ['stub-chain', 'proxy-factory-code'];
const REMOVED_MODULES = new RegExp(
  `require\\(\\s*['"]([^'"]*/(?:${[...REMOVED, ...REMOVED_HELPERS].join('|')})(?:\\.js)?)['"]\\s*\\)`,
  'g'
);
const REMOVED_PACKAGES = /(?:require\(\s*|from\s+|import\(\s*)['"](@safe-global\/[^'"]*)['"]/g;
// The switch, its renderer argument and the chrome's copy of it.
const SWITCH = /FREEDOM_SAFE_BACKEND|freedom-safe-core|SAFE_CORE_RENDERER_ARG|safeCoreBackend|safeBackendKind|safeOnCore/;
// The requests only main's own Safe path sent: the core writes a Safe's
// record (`safe.create`), its deployed mark (`safe.deployed`) and its
// pending SafeTx (its Safe steps) itself.
const OWN_PATH_REQUESTS = /['"](accounts\.add_safe|accounts\.mark_safe_deployed|safe_pending\.set|safe_pending\.clear)['"]/g;

const SAFE_DIR = path.join(ROOT, 'src', 'main', 'wallet', 'safe');

describe('a Safe runs only through the core (SAFE-3 PRs 11 and 12)', () => {
  test('no source reads FREEDOM_SAFE_BACKEND, its renderer argument or a copy of the switch', () => {
    const offenders = [];
    for (const dir of ['src', 'scripts', 'test-e2e']) {
      // Main's, the chrome's and the specs' own code: a test may name the
      // switch to check it is gone.
      for (const file of sources(dir).filter((f) => !f.endsWith('.test.js'))) {
        if (SWITCH.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
    // Nor does CI set it for a step.
    expect(read('.github/workflows/ci.yml')).not.toMatch(/FREEDOM_SAFE_BACKEND/);
  });

  test("no source requires main's removed JS Safe modules or @safe-global/*", () => {
    const offenders = [];
    for (const dir of ['src', 'scripts', 'test', 'test-e2e']) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        const rel = path.relative(ROOT, file);
        // The reference copies of older builds' modules (test/helpers/reference-*)
        // are what an older build ran, kept for the store hand-over tests.
        if (/(^|\/)reference-[^/]*\.js$/.test(rel)) continue;
        const text = fs.readFileSync(file, 'utf8');
        for (const [, name] of text.matchAll(REMOVED_MODULES)) offenders.push(`${rel}: ${name}`);
        for (const [, name] of text.matchAll(REMOVED_PACKAGES)) offenders.push(`${rel}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the removed modules are gone, so nothing can call them', () => {
    for (const removed of REMOVED) {
      expect([removed, fs.existsSync(path.join(SAFE_DIR, `${removed}.js`))]).toEqual([removed, false]);
    }
    for (const removed of REMOVED_HELPERS) {
      const file = path.join(SAFE_DIR, '__tests__', 'helpers', `${removed}.js`);
      expect([removed, fs.existsSync(file)]).toEqual([removed, false]);
    }
  });

  test("main sends none of the requests only its own Safe path sent, and has no binding for them", () => {
    const offenders = [];
    // core-deadlines.js's table names every method the core has, checked
    // against its protocol/schema.json, whether main sends it or not.
    const TABLE = path.join(ROOT, 'src', 'main', 'core', 'core-deadlines.js');
    for (const file of sources('src/main').filter((f) => !f.endsWith('.test.js') && f !== TABLE)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const [, method] of text.matchAll(OWN_PATH_REQUESTS)) {
        offenders.push(`${path.relative(ROOT, file)}: ${method}`);
      }
    }
    expect(offenders).toEqual([]);
    // Nor the seams that sent them, or spent and presented main's own Safe
    // approvals, or read Safe state outside the core.
    const exported = {
      'src/main/identity-manager.js': ['addSafeWallet', 'markSafeDeployed'],
      'src/main/wallet/signing-confirmation.js': ['spendSafeConfirmation', 'safeAuthorization'],
      'src/main/wallet/provider-manager.js': ['getEip1193Provider'],
      'src/main/wallet/safe/pending-store.js': ['setPending', 'clearPending'],
      'src/main/wallet/safe/safe-transactions.js': ['startSafeSend', 'reserveSafeSend', 'pendingCall'],
    };
    for (const [file, names] of Object.entries(exported)) {
      const text = read(file);
      for (const name of names) {
        expect([file, name, new RegExp(`\\b${name}\\b`).test(text)]).toEqual([file, name, false]);
      }
    }
  });

  test('package.json depends on no @safe-global package, nor overrides one', () => {
    const pkg = JSON.parse(read('package.json'));
    const named = [
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {}),
      ...Object.keys(pkg.optionalDependencies || {}),
      ...Object.keys(pkg.peerDependencies || {}),
      ...Object.keys(pkg.overrides || {}),
    ];
    expect(named.filter((name) => name.startsWith('@safe-global/'))).toEqual([]);
  });

  test('the lockfile installs no @safe-global package', () => {
    const lock = JSON.parse(read('package-lock.json'));
    const installed = Object.keys(lock.packages || {}).filter((key) =>
      /(?:^|\/)node_modules\/@safe-global\//.test(key)
    );
    expect(installed).toEqual([]);
    const root = lock.packages[''];
    for (const deps of [root.dependencies, root.devDependencies, root.optionalDependencies]) {
      expect(Object.keys(deps || {}).filter((name) => name.startsWith('@safe-global/'))).toEqual([]);
    }
  });
});

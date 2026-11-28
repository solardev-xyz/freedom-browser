/**
 * The Ledger runs only through freedom-cored (freedom-core design 0016,
 * LDG-3's PR 14): no backend switch, and main's own hw-app-eth path is gone
 * with its packages. This keeps it so: a source that reads the switch again,
 * requires one of the removed modules or packages, or a manifest that brings
 * hw-app-eth, its transport or the axios overrides back fails here.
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

// The removed modules, as a require names them (`./signer`, `./transport`
// and `./account-checks` only in the Ledger's own directory: the phone's
// remote/signer.js stays), and the removed packages, as a require or an
// import names them.
const REMOVED_MODULES =
  /require\(\s*['"]([^'"]*(?:ledger-backend-kind|ledger\/transport|ledger\/signer|ledger\/account-checks)|\.\/(?:transport|signer|account-checks))['"]\s*\)/g;
const REMOVED_PACKAGES =
  /(?:require\(\s*|from\s+)['"](@ledgerhq\/(?:hw-app-eth|hw-transport-node-hid|evm-tools|domain-service)(?:\/[^'"]*)?)['"]/g;
const LEDGER_DIR = path.join('src', 'main', 'wallet', 'ledger') + path.sep;

describe('the Ledger runs only through the core (LDG-3 PR 14)', () => {
  test('no source reads FREEDOM_LEDGER_BACKEND or the renderer switch', () => {
    const offenders = [];
    for (const dir of ['src', 'scripts']) {
      // Main's and the chrome's own code: a test may name the switch to
      // check it is gone.
      for (const file of sources(dir).filter((f) => !f.endsWith('.test.js'))) {
        const text = fs.readFileSync(file, 'utf8');
        if (/FREEDOM_LEDGER_BACKEND|freedom-ledger-core|LEDGER_CORE_RENDERER_ARG/.test(text)) {
          offenders.push(path.relative(ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("no main or renderer source requires main's removed JS Ledger modules or packages", () => {
    const offenders = [];
    for (const dir of ['src/main', 'src/renderer', 'scripts']) {
      for (const file of sources(dir)) {
        if (file === __filename) continue;
        const rel = path.relative(ROOT, file);
        const text = fs.readFileSync(file, 'utf8');
        for (const [, name] of text.matchAll(REMOVED_MODULES)) {
          if (!name.startsWith('./') || rel.startsWith(LEDGER_DIR))
            offenders.push(`${rel}: ${name}`);
        }
        for (const [, name] of text.matchAll(REMOVED_PACKAGES)) offenders.push(`${rel}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the removed modules are gone, so nothing can call them', () => {
    for (const removed of ['ledger-backend-kind', 'transport', 'signer', 'account-checks']) {
      expect(fs.existsSync(path.join(__dirname, `${removed}.js`))).toBe(false);
    }
  });

  test('package.json depends on no hw-app-eth or its transport, and keeps no axios override for them', () => {
    const pkg = JSON.parse(read('package.json'));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
    for (const name of ['@ledgerhq/hw-app-eth', '@ledgerhq/hw-transport-node-hid', 'axios']) {
      expect([name, Object.hasOwn(deps, name)]).toEqual([name, false]);
    }
    for (const name of [
      '@ledgerhq/hw-app-eth',
      '@ledgerhq/evm-tools',
      '@ledgerhq/domain-service',
    ]) {
      expect([name, Object.hasOwn(pkg.overrides || {}, name)]).toEqual([name, false]);
    }
    // What main's HID host (hid-host.js) requires: direct production
    // dependencies, so a production-only install ships them (Codex round 1 on
    // #1398: a move to devDependencies must fail here).
    for (const name of ['@ledgerhq/hw-transport-node-hid-noevents', 'node-hid']) {
      expect([name, Object.hasOwn(pkg.dependencies || {}, name)]).toEqual([name, true]);
      expect([name, Object.hasOwn(pkg.devDependencies || {}, name)]).toEqual([name, false]);
    }
  });

  test("the lockfile's root lists main's HID modules as production dependencies", () => {
    const lock = JSON.parse(read('package-lock.json'));
    const root = lock.packages[''];
    for (const name of ['@ledgerhq/hw-transport-node-hid-noevents', 'node-hid']) {
      expect([name, Object.hasOwn(root.dependencies || {}, name)]).toEqual([name, true]);
      expect([name, lock.packages[`node_modules/${name}`]?.dev === true]).toEqual([name, false]);
    }
  });

  test('the lockfile installs no hw-app-eth, evm-tools, domain-service, hw-transport-node-hid or axios', () => {
    const lock = JSON.parse(read('package-lock.json'));
    const installed = Object.keys(lock.packages || {}).filter((key) =>
      /(?:^|\/)node_modules\/(?:@ledgerhq\/(?:hw-app-eth|evm-tools|domain-service|hw-transport-node-hid)|axios)$/.test(
        key
      )
    );
    expect(installed).toEqual([]);
    expect(lock.packages[''].dependencies).not.toHaveProperty('@ledgerhq/hw-app-eth');
    expect(lock.packages[''].dependencies).not.toHaveProperty('@ledgerhq/hw-transport-node-hid');
  });
});

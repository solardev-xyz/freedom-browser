/**
 * Guard for architecture-boundaries.md's Swarm client claim.
 *
 * The Ring 0 list used to name `@ethersphere/bee-js@^N` as the client library
 * Ant answers. Since the SWM plan's row 9.3 freedom-cored is the only Swarm
 * client (freedom-core design 0015): main, its tests and its scripts load no
 * bee-js, and package.json declares none. The playbook is written to be
 * trusted verbatim by agents, so the doc and the tree are kept in lockstep
 * mechanically: a doc that names the dependency as a contract again, a
 * manifest that declares it, or a source that requires it fails here.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DOC_PATH = path.join(__dirname, 'architecture-boundaries.md');
const PKG_PATH = path.join(ROOT, 'package.json');
const BEE_JS = /(?:require\(\s*|from\s+|doMock\(\s*|mock\(\s*)['"]@ethersphere\/bee-js(?:\/[^'"]*)?['"]/;

/** Every JavaScript file under `dir` (relative to the repository), recursively. */
function sources(dir) {
  const out = [];
  const walk = (abs) => {
    if (!fs.existsSync(abs)) return;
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

describe('architecture-boundaries.md: freedom-cored is the only Swarm client', () => {
  const doc = fs.readFileSync(DOC_PATH, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));

  test('the Ring 0 list names no bee-js dependency as a contract', () => {
    expect(doc).not.toMatch(/@ethersphere\/bee-js@\^\d+/);
    expect(doc).toMatch(/freedom-cored's Swarm client/);
  });

  test('package.json declares no bee-js', () => {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      expect({ field, declared: Object.hasOwn(pkg[field] || {}, '@ethersphere/bee-js') }).toEqual({
        field,
        declared: false,
      });
    }
  });

  test('no source, test or script requires bee-js', () => {
    const offenders = [];
    for (const dir of ['src', 'scripts', 'test', 'test-e2e']) {
      for (const file of sources(dir)) {
        if (BEE_JS.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});

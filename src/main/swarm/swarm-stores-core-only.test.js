/**
 * The three Swarm stores are the core's alone (freedom-core design 0015, D3;
 * the SWM-6 to SWM-9 plan's row 9.3): feed-store.js, permission-manifests.js
 * and publish-history.js are clients of the core's `swarm.identities`,
 * `swarm.manifest` and `swarm.history`, with no file writer of their own and
 * no switch to one. This keeps it so: a module that opens a file or a
 * database again, names one of the stores' files in its code, or a switch
 * that reads whether the hello names `swarm_stores` coming back fails here.
 * Each module's own suite (feed-store-core, permission-manifests-core,
 * publish-history-core) pins what it exports.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

const MODULES = ['feed-store.js', 'permission-manifests.js', 'publish-history.js'];
// What a file writer needs, as a require names it.
const WRITER_REQUIRES =
  /require\(\s*['"](fs|node:fs|fs\/promises|node:fs\/promises|path|node:path|better-sqlite3|\.\.\/freedom-root)['"]\s*\)/g;
// The stores' files: their own, their backups and temporary files, the
// database's, and the legacy history the core imports (D10).
const STORE_FILES = /swarm-feeds\.json|swarm-manifest-grants\.json|publish-history\.(sqlite|json)/;

/** `text` without its comments: what runs. */
function codeOf(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** Every non-test JavaScript file under `dir` (relative to the repository), recursively. */
function sources(dir) {
  const out = [];
  const walk = (abs) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const file = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(file);
      } else if (/\.(c|m)?js$/.test(entry.name) && !entry.name.endsWith('.test.js')) {
        out.push(file);
      }
    }
  };
  walk(path.join(ROOT, dir));
  return out;
}

describe("the Swarm stores are the core's alone (row 9.3)", () => {
  test.each(MODULES)('%s requires nothing a file writer needs', (name) => {
    const text = fs.readFileSync(path.join(__dirname, name), 'utf8');
    expect([...text.matchAll(WRITER_REQUIRES)].map(([, request]) => request)).toEqual([]);
  });

  test.each(MODULES)("%s names none of the stores' files in its code", (name) => {
    const code = codeOf(fs.readFileSync(path.join(__dirname, name), 'utf8'));
    expect(code.match(STORE_FILES)).toBeNull();
  });

  test('no main or renderer source reads a switch on the Swarm stores', () => {
    const offenders = [];
    for (const dir of ['src/main', 'src/renderer', 'src/shared']) {
      for (const file of sources(dir)) {
        if (/swarmStoresNamed|storeIsCore|assertMainStore/.test(fs.readFileSync(file, 'utf8'))) {
          offenders.push(path.relative(ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
    expect(require('../core/core-client').swarmStoresNamed).toBeUndefined();
  });
});

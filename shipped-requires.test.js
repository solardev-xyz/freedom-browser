/**
 * Every package that shipped code requires must be in the packaged app.
 *
 * electron-builder packs `src/**` (minus tests and fixtures, package.json's
 * `files`) with the production dependency tree: package-lock.json's top-level
 * `node_modules/<name>` entries not marked `dev`. A require that resolves in a
 * source checkout through a devDependency fails only in the packaged app, at
 * startup if it is at module level: `@scure/bip39`'s wordlist did, on every
 * platform's smoke test, once the JS vault's crypto packages became
 * devDependencies (b7a7a3dc3) and the publication scan (72d22d00c) required it.
 */
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

const ROOT = __dirname;
const LOCK = require('./package-lock.json').packages;
// Electron's own modules, which no package provides.
const PROVIDED = new Set([...builtinModules, 'electron', 'original-fs']);
const SKIPPED_DIRS = new Set(['__tests__', '__fixtures__', '__mocks__', 'node_modules']);
// require('x'), import('x'), and an `import … from 'x'` or `import 'x'` line.
const SPECIFIER =
  /(?:\brequire\(\s*|\bimport\(\s*|^\s*import\s[^'"\n]*?from\s+|^\s*import\s+)['"]([^'"./][^'"]*)['"]/gm;

function shippedFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) shippedFiles(file, out);
    } else if (/\.[cm]?js$/.test(entry.name) && !/\.test\.[cm]?js$/.test(entry.name)) {
      out.push(file);
    }
  }
  return out;
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** `{ name, file }` for each bare require in shipped code. */
function bareRequires() {
  const found = [];
  for (const file of shippedFiles(path.join(ROOT, 'src'))) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [, specifier] of source.matchAll(SPECIFIER)) {
      if (specifier.startsWith('node:')) continue;
      const name = packageName(specifier);
      if (!PROVIDED.has(name)) found.push({ name, file: path.relative(ROOT, file) });
    }
  }
  return found;
}

test('the scan finds the requires it checks', () => {
  const names = new Set(bareRequires().map(({ name }) => name));
  // Two the main process loads at startup.
  for (const name of ['ethers', 'electron-log']) expect(names.has(name)).toBe(true);
});

test('every package shipped code requires is in the production tree', () => {
  const missing = bareRequires()
    .filter(({ name }) => {
      const entry = LOCK[`node_modules/${name}`];
      return !entry || entry.dev === true;
    })
    .map(({ name, file }) => `${name} (${file}): ${LOCK[`node_modules/${name}`] ? 'devDependency only' : 'not installed'}`);
  expect(missing).toEqual([]);
});

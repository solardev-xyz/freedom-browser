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

const BARE = /^[^'"./][^'"]*$/;
// `const NAME = 'package'`, for require(NAME) and import(NAME).
const CONSTANT = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]/g;
// A require or import call whose argument isn't a string literal. A method
// named require or import, called (`pages.require(id)`) or defined
// (`require(tabId) {`), isn't one.
const DYNAMIC = /(?<![.\w$])(?:require|import)\(\s*([^'"`\s)][^)]*)\)(?!\s*\{)/g;

// Packages shipped code finds by path rather than by require: the file that
// does it, the name as written there, and each dynamic load that uses the
// path, as DYNAMIC matches it. Only those exact loads are exempt; any other
// in the file still fails. mcp-connections.js locates @earendil-works/pi-mcp
// through pi-coding-agent's resolver and imports its entry files by URL.
const LOCATED_BY_PATH = [
  {
    name: '@earendil-works/pi-mcp',
    file: 'src/main/agent/mcp-connections.js',
    loads: [
      "import(pathToFileURL(path.join(root, metadata.exports['.'].import)",
      "import(pathToFileURL(path.join(root, metadata.exports['./oauth'].import)",
    ],
  },
];

/** `{ name, file }` for each package shipped code loads, and the dynamic
 * loads the scan can't name. */
function scan() {
  const found = [];
  const unchecked = [];
  for (const file of shippedFiles(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file);
    const source = fs.readFileSync(file, 'utf8');
    const add = (specifier) => {
      if (specifier.startsWith('node:')) return;
      const name = packageName(specifier);
      if (!PROVIDED.has(name)) found.push({ name, file: rel });
    };
    for (const [, specifier] of source.matchAll(SPECIFIER)) add(specifier);
    const constants = new Map([...source.matchAll(CONSTANT)].map(([, name, value]) => [name, value]));
    // Each exempt load counts once: a second copy of it is unchecked too.
    const exempt = LOCATED_BY_PATH.filter((entry) => entry.file === rel).flatMap((entry) => entry.loads);
    for (const [call, argument] of source.matchAll(DYNAMIC)) {
      const value = constants.get(argument.trim());
      const at = exempt.indexOf(call);
      if (value !== undefined && BARE.test(value)) add(value);
      else if (at !== -1) exempt.splice(at, 1);
      else unchecked.push(`${rel}: ${call.trim()}`);
    }
    // An exempt load no longer in its file: the list is stale.
    for (const call of exempt) unchecked.push(`${rel}: listed in LOCATED_BY_PATH but gone: ${call}`);
  }
  for (const { name, file } of LOCATED_BY_PATH) found.push({ name, file });
  return { found, unchecked };
}

const bareRequires = () => scan().found;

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

test('every dynamic load is one the scan can name', () => {
  // A new require(variable) or import(expression): give it a constant
  // package name, or list the package in LOCATED_BY_PATH.
  expect(scan().unchecked).toEqual([]);
});

test('each package located by path is still named where it is located', () => {
  for (const { name, file, loads } of LOCATED_BY_PATH) {
    expect(fs.readFileSync(path.join(ROOT, file), 'utf8')).toContain(`'${name}'`);
    expect(loads.length).toBeGreaterThan(0);
  }
});

test('a package loaded through a constant counts (pi-sdk.js)', () => {
  expect(bareRequires()).toContainEqual({
    name: '@earendil-works/pi-coding-agent',
    file: path.join('src', 'main', 'agent', 'pi-sdk.js'),
  });
});

// Keeps the licence audit's entry for the statically linked Microsoft runtime
// true (#1316).
//
// freedom-core's Windows release builds link Microsoft's C runtime into the
// four service executables Freedom ships (`-C target-feature=+crt-static`,
// and freedom-colibrid's C/C++ core built `/MT`). So each .exe carries the
// static C runtime and Universal CRT, and freedom-colibrid.exe the static C++
// standard library too, and imports none of their DLLs. NOTICES,
// LICENSE_AUDIT.md and licenses-audit.json record that in a Windows-only
// entry of its own, beside the entry for the runtime DLLs that
// scripts/after-pack.js places beside the binaries that import them (#563).
//
// Two things can make that entry wrong, and this checks both: a service
// release that links the runtime dynamically again (its .exe then imports
// vcruntime140.dll or the UCRT's api-ms-win-crt-* DLLs), and an audit entry
// that stops naming one of the four. The import table is read with
// after-pack's own reader (win-vcruntime.js), not a second PE parser.

const fs = require('fs');
const path = require('path');
const { readPeImports } = require('./win-vcruntime');

const REPO_ROOT = path.join(__dirname, '..');

// The DLLs a dynamically linked MSVC runtime is imported from: the Visual C++
// runtime (vcruntime140*, msvcp140*, concrt140, vccorlib140) and the Universal
// CRT (ucrtbase.dll, and the api-ms-win-crt-* API sets that forward to it).
// after-pack's VC_RUNTIME_DLL leaves the UCRT out on purpose, since Windows
// 10/11 carry it and nothing needs shipping; here it counts, because a binary
// importing it no longer carries the static UCRT the entry names.
const MSVC_RUNTIME_IMPORT =
  /^(vcruntime140(_\w+)?|msvcp140(_\w+)?|concrt140|vccorlib140|ucrtbase|api-ms-win-crt-[a-z0-9-]+)\.dll$/i;

// The four freedom-core services the browser ships, each with its pin and the
// win-x64 executable its fetch script installs (win-arm64 is a copy of it).
// `cxx`: its C/C++ core also links the static C++ standard library.
const SERVICES = [
  {
    name: 'freedom-cored',
    binDir: 'freedom-cored-bin',
    pinFile: 'scripts/fetch-freedom-cored.js',
    download: 'npm run core:download',
  },
  {
    name: 'freedom-ipfsd',
    binDir: 'freedom-ipfsd-bin',
    pinFile: 'scripts/fetch-freedom-ipfsd.js',
    download: 'npm run ipfsd:download',
  },
  {
    name: 'freedom-radicled',
    binDir: 'freedom-radicled-bin',
    pinFile: 'scripts/fetch-freedom-radicled.js',
    download: 'npm run radicled:download',
  },
  {
    name: 'freedom-colibrid',
    binDir: 'freedom-colibrid-bin',
    pinFile: 'scripts/fetch-freedom-colibrid.js',
    download: 'npm run colibrid:download',
    cxx: true,
  },
];

// Where each audit file keeps the static entry, and where it keeps the DLL
// entry a dynamically linked service would move to.
const STATIC_ENTRY = {
  NOTICES: 'Microsoft Visual C++ runtime, statically linked (Windows builds only)',
  'LICENSE_AUDIT.md': '**Microsoft Visual C++ runtime, statically linked** (Windows only)',
  'licenses-audit.json': 'Microsoft Visual C++ runtime, statically linked',
};
const DLL_ENTRY = {
  NOTICES: 'Microsoft Visual C++ runtime (Windows builds only)',
  'LICENSE_AUDIT.md': '**Microsoft Visual C++ runtime DLLs** (Windows only)',
};

/** The service's win-x64 executable, relative to the repository. */
function executablePath(service) {
  return `${service.binDir}/win-x64/${service.name}.exe`;
}

/** The release tag the service is pinned to, or null. */
function pinnedTag(service, root = REPO_ROOT) {
  const source = fs.readFileSync(path.join(root, service.pinFile), 'utf8');
  return source.match(/PINNED_RELEASE_TAG = '([^']+)'/)?.[1] ?? null;
}

/** The MSVC runtime DLLs among a binary's imports. */
function runtimeImports(imports) {
  return imports.filter((name) => MSVC_RUNTIME_IMPORT.test(name));
}

const readImportsFromFile = (file) => readPeImports(fs.readFileSync(file));

/**
 * Why the static entry is wrong for `service`'s executable, or null when it
 * imports no MSVC runtime DLL. `readImports(file)` defaults to after-pack's
 * reader; the unit tests pass their own.
 */
function checkServiceImports(
  service,
  { root = REPO_ROOT, readImports = readImportsFromFile } = {}
) {
  const exe = executablePath(service);
  const imports = readImports(path.join(root, exe));
  const tag = pinnedTag(service, root);
  if (imports === null) return `${exe} (${tag}) is not a Windows PE executable`;
  const dlls = runtimeImports(imports);
  if (dlls.length === 0) return null;
  return (
    `${exe} (${tag}) imports ${dlls.join(', ')}: it links Microsoft's runtime ` +
    "dynamically, so the audit's static entry no longer holds for it. Take " +
    `${service.name} out of NOTICES' "${STATIC_ENTRY.NOTICES}", LICENSE_AUDIT.md's ` +
    `"${STATIC_ENTRY['LICENSE_AUDIT.md']}" bullet and licenses-audit.json's ` +
    `"${STATIC_ENTRY['licenses-audit.json']}" entry, and name it in the DLL entry ` +
    `instead: NOTICES' "${DLL_ENTRY.NOTICES}" and LICENSE_AUDIT.md's ` +
    `"${DLL_ENTRY['LICENSE_AUDIT.md']}" bullet, whose DLLs scripts/after-pack.js ` +
    'then places beside it (a UCRT import alone needs no DLL shipped, as Windows ' +
    '10/11 carry it, but the static entry no longer covers it).'
  );
}

/** A block of an audit file: from its first line to the next one at its indent. */
function block(text, firstLine, nextBlock) {
  const start = text.indexOf(firstLine);
  if (start < 0) return null;
  const rest = text.slice(start + firstLine.length);
  const end = rest.search(nextBlock);
  return firstLine + (end < 0 ? rest : rest.slice(0, end));
}

/** The static entry's text in each audit file, or null where it is missing. */
function staticEntries({ notices, auditDoc, audit }) {
  const json = [...(audit.dependencies ?? [])].find(
    (entry) => entry.name === STATIC_ENTRY['licenses-audit.json']
  );
  return {
    // NOTICES: the heading and its indented lines.
    NOTICES: block(notices, `\n${STATIC_ENTRY.NOTICES}\n`, /\n(?=\S)/),
    // LICENSE_AUDIT.md: the bullet and its sub-bullets.
    'LICENSE_AUDIT.md': block(
      auditDoc,
      `\n- ${STATIC_ENTRY['LICENSE_AUDIT.md']}:`,
      /\n(?=- |\n|$)/
    ),
    'licenses-audit.json': json ? JSON.stringify(json) : null,
  };
}

/**
 * What each audit file's static entry fails to say, as
 * [{ file, service?, missing }]: the entry itself, a service's executable, or
 * freedom-colibrid's static C++ standard library.
 */
function auditFindings(texts) {
  const findings = [];
  for (const [file, entry] of Object.entries(staticEntries(texts))) {
    if (entry === null) {
      findings.push({ file, missing: `the entry "${STATIC_ENTRY[file]}"` });
      continue;
    }
    for (const service of SERVICES) {
      if (!entry.includes(`${service.name}.exe`)) {
        findings.push({ file, service: service.name, missing: `${service.name}.exe` });
      }
      if (service.cxx && !/C\+\+ standard library/.test(entry)) {
        findings.push({ file, service: service.name, missing: 'the static C++ standard library' });
      }
    }
  }
  return findings;
}

/** The audit files as this repository holds them. */
function readAuditTexts(root = REPO_ROOT) {
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  return {
    notices: read('NOTICES'),
    auditDoc: read('LICENSE_AUDIT.md'),
    audit: JSON.parse(read('licenses-audit.json')),
  };
}

module.exports = {
  MSVC_RUNTIME_IMPORT,
  SERVICES,
  STATIC_ENTRY,
  DLL_ENTRY,
  executablePath,
  pinnedTag,
  runtimeImports,
  checkServiceImports,
  staticEntries,
  auditFindings,
  readAuditTexts,
};

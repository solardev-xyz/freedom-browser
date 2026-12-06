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
// release that links the runtime dynamically again (its .exe then imports or
// delay-loads vcruntime140.dll, the UCRT's api-ms-win-crt-* DLLs, or a debug
// build of either), and an audit entry that stops saying what it has to: the
// four executables, what they carry, the Windows-only scope, the terms'
// sources and the finding that no notice is required. Both import tables are
// read with after-pack's own reader (win-vcruntime.js), not a second PE
// parser, and the guard fails closed: a table it can't follow, or an empty
// one, is a failure, since each of the four imports Windows' own DLLs.

const fs = require('fs');
const path = require('path');
const { readPeImports } = require('./win-vcruntime');

const REPO_ROOT = path.join(__dirname, '..');

// The DLLs a dynamically linked Microsoft C runtime is imported from, release
// and debug builds alike: the Visual C++ runtime (vcruntime140, its _1 and
// _threads companions, msvcp140 and its _1, _2, _atomic_wait and
// _codecvt_ids parts, concrt140, vccorlib140, each also with a `d`), the
// Universal CRT (ucrtbase, ucrtbased, and the api-ms-win-crt-* API sets that
// forward to it), and the older msvcrt and msvcrNNN runtimes. Matched by
// family and version prefix, so a new companion DLL is caught too; Windows'
// own msvcp_win.dll has no version and is not matched.
// after-pack's VC_RUNTIME_DLL leaves the UCRT out on purpose, since Windows
// 10/11 carry it and nothing needs shipping; here it counts, because a binary
// importing it no longer carries the static UCRT the entry names.
const MSVC_RUNTIME_IMPORT =
  /^(vcruntime\d+|msvcp\d+|msvcr(t|\d+)|concrt\d+|vccorlib\d+|ucrtbase|api-ms-win-crt-)[\w-]*\.dll$/i;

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

/**
 * Both import tables of the PE file at `file`, as { imports, delayImports },
 * or null when it is not a PE image. Throws on a table it can't follow.
 */
function readImportTables(file) {
  const buf = fs.readFileSync(file);
  const imports = readPeImports(buf, { strict: true });
  if (imports === null) return null;
  return { imports, delayImports: readPeImports(buf, { delayLoad: true, strict: true }) };
}

/**
 * Why the static entry is wrong for `service`'s executable, or null when it
 * imports and delay-loads no MSVC runtime DLL. `readImports(file)` defaults to
 * readImportTables; the unit tests pass their own.
 */
function checkServiceImports(service, { root = REPO_ROOT, readImports = readImportTables } = {}) {
  const exe = executablePath(service);
  const tag = pinnedTag(service, root);
  const unknown = "so the guard can't tell a static runtime from a dynamic one";
  let tables;
  try {
    tables = readImports(path.join(root, exe));
  } catch (err) {
    return `${exe} (${tag}): its import tables can't be read (${err.message}), ${unknown}`;
  }
  if (tables === null) return `${exe} (${tag}) is not a Windows PE executable`;
  if (tables.imports.length === 0) {
    return (
      `${exe} (${tag}) has an empty import table, where each of the four imports ` +
      `Windows' own DLLs (kernel32.dll at least), ${unknown}`
    );
  }
  const dlls = [
    ...runtimeImports(tables.imports),
    ...runtimeImports(tables.delayImports).map((name) => `${name} (delay-loaded)`),
  ];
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

/** A block of an audit file: from the line `firstLine` finds to `nextBlock`. */
function block(text, firstLine, nextBlock) {
  const found = firstLine.exec(text);
  if (!found) return null;
  const rest = text.slice(found.index + found[0].length);
  const end = rest.search(nextBlock);
  return found[0] + (end < 0 ? rest : rest.slice(0, end));
}

/**
 * The static entry in each audit file, or null where it is missing: its text,
 * and for licenses-audit.json the entry itself. Found by its name alone, so a
 * changed scope in the heading reads as a missing scope, not a missing entry.
 */
function staticEntries({ notices, auditDoc, audit }) {
  const json = [...(audit.dependencies ?? [])].find(
    (entry) => entry.name === STATIC_ENTRY['licenses-audit.json']
  );
  const notice = block(
    notices,
    /^Microsoft Visual C\+\+ runtime, statically linked\b.*$/m,
    /\n(?=\S)/
  );
  const bullet = block(
    auditDoc,
    /^- \*\*Microsoft Visual C\+\+ runtime, statically linked\*\*.*$/m,
    /\n(?=- |\n|$)/
  );
  return {
    NOTICES: notice === null ? null : { text: notice },
    'LICENSE_AUDIT.md': bullet === null ? null : { text: bullet },
    'licenses-audit.json': json ? { text: JSON.stringify(json), entry: json } : null,
  };
}

/**
 * What every static entry has to say, by key phrase rather than sentence, so
 * rewording keeps it: `strip` removes every phrase `holds` accepts (the tests'
 * mutations use it). licenses-audit.json states the no-notice finding in its
 * structured field, `license.notice_required: false`.
 */
const FACTS = [
  {
    fact: 'the Windows-only scope',
    holds: (text) => /Windows (builds )?only/i.test(text),
    strip: /Windows (builds )?only/gi,
  },
  {
    fact: 'the static C runtime (libcmt, libvcruntime)',
    holds: (text) => /libcmt|libvcruntime|(?<!Universal )\bC runtime\b/i.test(text),
    strip: /libcmt|libvcruntime|(?<!Universal )\bC runtime\b/gi,
  },
  {
    fact: 'the static Universal C Runtime (libucrt)',
    holds: (text) => /libucrt|Universal C Runtime/i.test(text),
    strip: /libucrt|Universal C Runtime/gi,
  },
  {
    fact: "the terms' sources, Visual Studio and the Windows SDK",
    holds: (text) => /Visual Studio/.test(text) && /Windows SDK/.test(text),
    strip: /Visual Studio|Windows SDK/g,
  },
  {
    fact: 'the finding that no notice is required',
    holds: (text, entry) =>
      entry
        ? entry.license?.notice_required === false
        : /\bno notice\b|\b(neither|nor)\b[^.]*\b(asks?|requires?)\b[^.]*\bnotice/i.test(text),
    strip: /\bno notice\b|\b(neither|nor)\b[^.]*\b(asks?|requires?)\b[^.]*\bnotice/gi,
  },
];

/** What freedom-colibrid's line has to say besides the rest. */
const CXX = {
  fact: 'the static C++ standard library (libcpmt)',
  holds: (text) => /C\+\+ standard library|libcpmt/.test(text),
  strip: /C\+\+ standard library|libcpmt/g,
};

/**
 * What each audit file's static entry fails to say, as
 * [{ file, service?, missing }]: the entry itself, a service's executable, a
 * fact from FACTS, or freedom-colibrid's static C++ standard library.
 */
function auditFindings(texts) {
  const findings = [];
  for (const [file, found] of Object.entries(staticEntries(texts))) {
    if (found === null) {
      findings.push({ file, missing: `the entry "${STATIC_ENTRY[file]}"` });
      continue;
    }
    const { text, entry } = found;
    for (const service of SERVICES) {
      if (!text.includes(`${service.name}.exe`)) {
        findings.push({ file, service: service.name, missing: `${service.name}.exe` });
      }
      if (service.cxx && !CXX.holds(text)) {
        findings.push({ file, service: service.name, missing: CXX.fact });
      }
    }
    for (const { fact, holds } of FACTS) {
      if (!holds(text, entry)) findings.push({ file, missing: fact });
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
  FACTS,
  CXX,
  executablePath,
  pinnedTag,
  runtimeImports,
  readImportTables,
  checkServiceImports,
  staticEntries,
  auditFindings,
  readAuditTexts,
};

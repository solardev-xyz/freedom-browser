const fs = require('fs');
const path = require('path');

const {
  MSVC_RUNTIME_IMPORT,
  SERVICES,
  STATIC_ENTRY,
  executablePath,
  pinnedTag,
  checkServiceImports,
  auditFindings,
  readAuditTexts,
} = require('./check-static-msvc-runtime');

const REPO_ROOT = path.join(__dirname, '..');

// CI's e2e-desktop job (Linux) fetches all four pinned releases, every
// platform's archive verified, and sets this so a missing executable fails
// instead of skipping.
const REQUIRED = process.env.FREEDOM_STATIC_CRT_REQUIRED === '1';

describe('the pinned service executables carry the static runtime the audit names', () => {
  for (const service of SERVICES) {
    const exe = executablePath(service);
    const tag = pinnedTag(service);
    const present = fs.existsSync(path.join(REPO_ROOT, exe));
    const title = `${exe} (${tag}) imports no MSVC runtime DLL`;
    if (present) {
      it(title, () => {
        expect({ exe, finding: checkServiceImports(service) }).toEqual({ exe, finding: null });
      });
    } else if (REQUIRED) {
      it(title, () => {
        expect({ exe, present, fetchWith: service.download }).toEqual({
          exe,
          present: true,
          fetchWith: service.download,
        });
      });
    } else {
      it.skip(`${title} [skipped: ${exe} is absent; \`${service.download}\` fetches it]`, () => {});
    }
  }
});

describe("the audit's static entry names each service", () => {
  it("in NOTICES, LICENSE_AUDIT.md and licenses-audit.json, with freedom-colibrid's C++ library", () => {
    expect(auditFindings(readAuditTexts())).toEqual([]);
  });

  it('sits beside the DLL entry in NOTICES and LICENSE_AUDIT.md', () => {
    const { notices, auditDoc } = readAuditTexts();
    // The two entries are read together: a reader looking at what Freedom
    // ships of Microsoft's runtime finds both in one place.
    expect(notices).toMatch(
      /^Microsoft Visual C\+\+ runtime \(Windows builds only\)\n(?: {2}.*\n)+\nMicrosoft Visual C\+\+ runtime, statically linked \(Windows builds only\)$/m
    );
    expect(auditDoc).toMatch(
      /^- \*\*Microsoft Visual C\+\+ runtime DLLs\*\* \(Windows only\):.*\n- \*\*Microsoft Visual C\+\+ runtime, statically linked\*\* \(Windows only\):/m
    );
  });
});

describe('the guard itself', () => {
  const cored = SERVICES.find((s) => s.name === 'freedom-cored');
  const colibrid = SERVICES.find((s) => s.name === 'freedom-colibrid');

  it('matches the Visual C++ runtime and the Universal CRT, and nothing else', () => {
    for (const name of [
      'VCRUNTIME140.dll',
      'vcruntime140_1.dll',
      'msvcp140.dll',
      'MSVCP140_ATOMIC_WAIT.dll',
      'concrt140.dll',
      'ucrtbase.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'API-MS-WIN-CRT-HEAP-L1-1-0.DLL',
    ]) {
      expect(name).toMatch(MSVC_RUNTIME_IMPORT);
    }
    // What the four pinned executables import (read with after-pack's
    // reader on 2026-12-06): Windows itself, never the runtime.
    for (const name of [
      'kernel32.dll',
      'ntdll.dll',
      'advapi32.dll',
      'bcrypt.dll',
      'bcryptprimitives.dll',
      'api-ms-win-core-synch-l1-2-0.dll',
      'ws2_32.dll',
      'iphlpapi.dll',
      'user32.dll',
      'crypt32.dll',
      'oleaut32.dll',
      'secur32.dll',
    ]) {
      expect(name).not.toMatch(MSVC_RUNTIME_IMPORT);
    }
  });

  it('passes an executable whose imports are Windows alone', () => {
    const readImports = () => ['kernel32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'ntdll.dll'];
    expect(checkServiceImports(cored, { readImports })).toBeNull();
  });

  it('fails a service that imports VCRUNTIME140.dll, and says which entry to change', () => {
    // Mutation: the import reader answers as it would for a release built
    // without +crt-static.
    const readImports = () => ['kernel32.dll', 'VCRUNTIME140.dll'];
    const finding = checkServiceImports(cored, { readImports });
    expect(finding).toContain('freedom-cored-bin/win-x64/freedom-cored.exe');
    expect(finding).toContain('VCRUNTIME140.dll');
    expect(finding).toContain(`NOTICES' "${STATIC_ENTRY.NOTICES}"`);
    expect(finding).toContain(`"${STATIC_ENTRY['LICENSE_AUDIT.md']}"`);
    expect(finding).toContain(`licenses-audit.json's "${STATIC_ENTRY['licenses-audit.json']}"`);
    expect(finding).toContain('"Microsoft Visual C++ runtime (Windows builds only)"');
  });

  it('fails a service that imports the Universal CRT alone', () => {
    const readImports = () => ['kernel32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'ucrtbase.dll'];
    expect(checkServiceImports(colibrid, { readImports })).toMatch(
      /^freedom-colibrid-bin\/win-x64\/freedom-colibrid\.exe \(colibrid-v[^)]+\) imports api-ms-win-crt-runtime-l1-1-0\.dll, ucrtbase\.dll:/
    );
  });

  it('fails a file that is not a PE image', () => {
    expect(checkServiceImports(cored, { readImports: () => null })).toMatch(
      /freedom-cored\.exe \(cored-v[^)]+\) is not a Windows PE executable/
    );
  });

  // Mutation: each audit file loses one service's name in turn.
  it.each(SERVICES.map((s) => s.name))('fails when the audit drops %s', (name) => {
    const texts = readAuditTexts();
    const without = (text) => text.split(`${name}.exe`).join('(dropped)');
    const json = JSON.parse(JSON.stringify(texts.audit));
    const entry = json.dependencies.find((d) => d.name === STATIC_ENTRY['licenses-audit.json']);
    Object.assign(entry, JSON.parse(without(JSON.stringify(entry))));
    const dropped = auditFindings({
      notices: without(texts.notices),
      auditDoc: without(texts.auditDoc),
      audit: json,
    });
    expect(dropped).toEqual([
      { file: 'NOTICES', service: name, missing: `${name}.exe` },
      { file: 'LICENSE_AUDIT.md', service: name, missing: `${name}.exe` },
      { file: 'licenses-audit.json', service: name, missing: `${name}.exe` },
    ]);
  });

  it('reads a service named elsewhere in the file as missing from the entry', () => {
    // The services' own NOTICES entries name them too; only the static
    // entry's block counts.
    const texts = readAuditTexts();
    const heading = `${STATIC_ENTRY.NOTICES}\n`;
    const at = texts.notices.indexOf(heading);
    const end = texts.notices.indexOf('\n\n', at);
    const entry = texts.notices.slice(at, end);
    const notices =
      texts.notices.slice(0, at) +
      entry.split('freedom-ipfsd.exe').join('the IPFS service') +
      texts.notices.slice(end);
    expect(auditFindings({ ...texts, notices })).toEqual([
      { file: 'NOTICES', service: 'freedom-ipfsd', missing: 'freedom-ipfsd.exe' },
    ]);
  });

  it("fails when the entry leaves out freedom-colibrid's C++ library", () => {
    const texts = readAuditTexts();
    const auditDoc = texts.auditDoc.split('C++ standard library').join('C++ code');
    expect(auditFindings({ ...texts, auditDoc })).toEqual([
      {
        file: 'LICENSE_AUDIT.md',
        service: 'freedom-colibrid',
        missing: 'the static C++ standard library',
      },
    ]);
  });

  it('fails when an audit file has no static entry at all', () => {
    const texts = readAuditTexts();
    const audit = {
      ...texts.audit,
      dependencies: texts.audit.dependencies.filter(
        (d) => d.name !== STATIC_ENTRY['licenses-audit.json']
      ),
    };
    expect(auditFindings({ ...texts, audit })).toEqual([
      {
        file: 'licenses-audit.json',
        missing: `the entry "${STATIC_ENTRY['licenses-audit.json']}"`,
      },
    ]);
  });
});

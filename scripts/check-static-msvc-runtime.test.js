const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MSVC_RUNTIME_IMPORT,
  SERVICES,
  STATIC_ENTRY,
  FACTS,
  CXX,
  executablePath,
  pinnedTag,
  readImportTables,
  checkServiceImports,
  auditFindings,
  readAuditTexts,
} = require('./check-static-msvc-runtime');
const { fakePe, IMPORT_DIRECTORY_RVA } = require('../test/helpers/fake-pe');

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

describe("the audit's static entry says what it has to", () => {
  it("in NOTICES, LICENSE_AUDIT.md and licenses-audit.json, freedom-colibrid's C++ library included", () => {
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

describe('the import guard', () => {
  const cored = SERVICES.find((s) => s.name === 'freedom-cored');
  const colibrid = SERVICES.find((s) => s.name === 'freedom-colibrid');
  const windowsOnly = ['kernel32.dll', 'api-ms-win-core-synch-l1-2-0.dll', 'ntdll.dll'];
  const tables =
    (imports, delayImports = []) =>
    () => ({ imports, delayImports });

  it('matches every release and debug runtime DLL, and none of Windows own', () => {
    for (const name of [
      'VCRUNTIME140.dll',
      'vcruntime140_1.dll',
      'vcruntime140_threads.dll',
      'msvcp140.dll',
      'msvcp140_1.dll',
      'msvcp140_2.dll',
      'MSVCP140_ATOMIC_WAIT.dll',
      'msvcp140_codecvt_ids.dll',
      'concrt140.dll',
      'vccorlib140.dll',
      'ucrtbase.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'API-MS-WIN-CRT-HEAP-L1-1-0.DLL',
      'vcruntime140d.dll',
      'vcruntime140_1d.dll',
      'msvcp140d.dll',
      'msvcp140d_atomic_wait.dll',
      'concrt140d.dll',
      'vccorlib140d.dll',
      'ucrtbased.dll',
      'msvcrt.dll',
      'msvcr120.dll',
    ]) {
      expect(name).toMatch(MSVC_RUNTIME_IMPORT);
    }
    // What the four pinned executables import (read with after-pack's
    // reader on 2026-12-06), and Windows' own C++ library: never the runtime.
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
      'msvcp_win.dll',
    ]) {
      expect(name).not.toMatch(MSVC_RUNTIME_IMPORT);
    }
  });

  it('passes an executable whose imports are Windows alone', () => {
    expect(checkServiceImports(cored, { readImports: tables(windowsOnly) })).toBeNull();
  });

  it('fails a service that imports VCRUNTIME140.dll, and says which entry to change', () => {
    // Mutation: the import reader answers as it would for a release built
    // without +crt-static.
    const finding = checkServiceImports(cored, {
      readImports: tables(['kernel32.dll', 'VCRUNTIME140.dll']),
    });
    expect(finding).toContain('freedom-cored-bin/win-x64/freedom-cored.exe');
    expect(finding).toContain('VCRUNTIME140.dll');
    expect(finding).toContain(`NOTICES' "${STATIC_ENTRY.NOTICES}"`);
    expect(finding).toContain(`"${STATIC_ENTRY['LICENSE_AUDIT.md']}"`);
    expect(finding).toContain(`licenses-audit.json's "${STATIC_ENTRY['licenses-audit.json']}"`);
    expect(finding).toContain('"Microsoft Visual C++ runtime (Windows builds only)"');
  });

  // Mutation: a debug build's runtime.
  it.each([
    'vcruntime140d.dll',
    'msvcp140d.dll',
    'ucrtbased.dll',
    'concrt140d.dll',
    'vccorlib140d.dll',
  ])('fails a service that imports the debug runtime %s', (dll) => {
    expect(checkServiceImports(cored, { readImports: tables(['kernel32.dll', dll]) })).toMatch(
      new RegExp(
        `^freedom-cored-bin/win-x64/freedom-cored\\.exe \\(cored-v[^)]+\\) imports ${dll.replace('.', '\\.')}:`
      )
    );
  });

  it('fails a service that imports the Universal CRT alone', () => {
    const readImports = tables([
      'kernel32.dll',
      'api-ms-win-crt-runtime-l1-1-0.dll',
      'ucrtbase.dll',
    ]);
    expect(checkServiceImports(colibrid, { readImports })).toMatch(
      /^freedom-colibrid-bin\/win-x64\/freedom-colibrid\.exe \(colibrid-v[^)]+\) imports api-ms-win-crt-runtime-l1-1-0\.dll, ucrtbase\.dll:/
    );
  });

  it('fails a service that delay-loads the runtime, with nothing in its import table', () => {
    // Mutation: the runtime only in the delay-import table.
    const finding = checkServiceImports(cored, {
      readImports: tables(windowsOnly, ['vcruntime140.dll']),
    });
    expect(finding).toMatch(
      /freedom-cored\.exe \(cored-v[^)]+\) imports vcruntime140\.dll \(delay-loaded\):/
    );
  });

  it('fails closed on an empty import table', () => {
    // Mutation: the reader finds no imports at all, which none of the four
    // has; a parse that lost the table must not read as static.
    expect(checkServiceImports(cored, { readImports: tables([]) })).toMatch(
      /freedom-cored\.exe \(cored-v[^)]+\) has an empty import table.*can't tell a static runtime from a dynamic one/
    );
  });

  it('fails closed on import tables it cannot read', () => {
    const readImports = () => {
      throw new Error('the import directory ends after 20 bytes, before its null descriptor');
    };
    expect(checkServiceImports(cored, { readImports })).toMatch(
      /freedom-cored\.exe \(cored-v[^)]+\): its import tables can't be read \(the import directory ends after 20 bytes, before its null descriptor\)/
    );
  });

  it('fails a file that is not a PE image', () => {
    expect(checkServiceImports(cored, { readImports: () => null })).toMatch(
      /freedom-cored\.exe \(cored-v[^)]+\) is not a Windows PE executable/
    );
  });

  describe("reading the files with after-pack's reader", () => {
    let dir;
    const write = (name, buf) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, buf);
      return file;
    };
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-msvc-runtime-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('reads both tables', () => {
      const file = write('a.exe', fakePe(['KERNEL32.dll'], { delay: ['VCRUNTIME140.dll'] }));
      expect(readImportTables(file)).toEqual({
        imports: ['kernel32.dll'],
        delayImports: ['vcruntime140.dll'],
      });
      expect(checkServiceImports(cored, { readImports: () => readImportTables(file) })).toMatch(
        /imports vcruntime140\.dll \(delay-loaded\):/
      );
    });

    it('reads an image with no delay-import directory as delay-loading nothing', () => {
      const file = write('b.exe', fakePe(['kernel32.dll']));
      expect(readImportTables(file)).toEqual({ imports: ['kernel32.dll'], delayImports: [] });
    });

    it('throws on an import directory it cannot follow, which the guard reports', () => {
      const buf = fakePe(['kernel32.dll']);
      buf.writeUInt32LE(0x9000, IMPORT_DIRECTORY_RVA);
      const file = write('c.exe', buf);
      expect(() => readImportTables(file)).toThrow(/isn't within one section's raw data/);
      expect(checkServiceImports(cored, { readImports: () => readImportTables(file) })).toMatch(
        /its import tables can't be read/
      );
    });

    it('is null for a file that is not a PE image', () => {
      expect(readImportTables(write('d.exe', Buffer.from('\x7fELF', 'latin1')))).toBeNull();
    });
  });
});

describe('the audit-text guard', () => {
  const TEXT_FILES = { NOTICES: 'notices', 'LICENSE_AUDIT.md': 'auditDoc' };
  const jsonEntry = (audit) =>
    audit.dependencies.find((d) => d.name === STATIC_ENTRY['licenses-audit.json']);
  /** The audit texts with licenses-audit.json's static entry rewritten by `edit`. */
  const withJsonEntry = (texts, edit) => {
    const audit = JSON.parse(JSON.stringify(texts.audit));
    const entry = jsonEntry(audit);
    const edited = edit(entry);
    if (edited) Object.assign(entry, edited);
    return { ...texts, audit };
  };

  // Mutation: each audit file loses one service's name in turn.
  it.each(SERVICES.map((s) => s.name))('fails when the audit drops %s', (name) => {
    const texts = readAuditTexts();
    const without = (text) => text.split(`${name}.exe`).join('(dropped)');
    const dropped = auditFindings({
      ...withJsonEntry(texts, (entry) => JSON.parse(without(JSON.stringify(entry)))),
      notices: without(texts.notices),
      auditDoc: without(texts.auditDoc),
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

  // Mutation: each fact leaves each text file's entry in turn.
  const textCases = Object.keys(TEXT_FILES).flatMap((file) =>
    [...FACTS, CXX].map((f) => [file, f.fact, f])
  );
  it.each(textCases)('fails when %s leaves out %s', (file, fact, f) => {
    const texts = readAuditTexts();
    const key = TEXT_FILES[file];
    const stripped = { ...texts, [key]: texts[key].replace(f.strip, 'X') };
    const expected =
      f === CXX ? { file, service: 'freedom-colibrid', missing: fact } : { file, missing: fact };
    expect(auditFindings(stripped)).toEqual([expected]);
  });

  // Mutation: each fact leaves licenses-audit.json's entry in turn; the
  // no-notice finding is its structured field.
  const jsonCases = [...FACTS, CXX]
    .filter((f) => f.fact !== 'the finding that no notice is required')
    .map((f) => [f.fact, f]);
  it.each(jsonCases)('fails when licenses-audit.json leaves out %s', (fact, f) => {
    const texts = withJsonEntry(readAuditTexts(), (entry) =>
      JSON.parse(JSON.stringify(entry).replace(f.strip, 'X'))
    );
    const expected =
      f === CXX
        ? { file: 'licenses-audit.json', service: 'freedom-colibrid', missing: fact }
        : { file: 'licenses-audit.json', missing: fact };
    expect(auditFindings(texts)).toEqual([expected]);
  });

  it.each([
    ['says a notice is required', (entry) => void (entry.license.notice_required = true)],
    ['drops notice_required', (entry) => void delete entry.license.notice_required],
  ])('fails when licenses-audit.json %s', (_, edit) => {
    const texts = withJsonEntry(readAuditTexts(), edit);
    expect(auditFindings(texts)).toEqual([
      { file: 'licenses-audit.json', missing: 'the finding that no notice is required' },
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

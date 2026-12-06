const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  VC_RUNTIME_DLL,
  readPeImports,
  findRedistDir,
  bundleVcRuntime,
  missingVcRuntime,
} = require('./win-vcruntime');

// A minimal PE32+ image, enough for readPeImports (test/helpers/fake-pe.js).
const { fakePe, IMPORT_DIRECTORY_RVA, SECTION_RVA } = require('../test/helpers/fake-pe');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'win-vcruntime-'));
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

describe('readPeImports', () => {
  test('lists the imported DLL names, lower-cased', () => {
    expect(readPeImports(fakePe(['KERNEL32.dll', 'VCRUNTIME140.dll']))).toEqual([
      'kernel32.dll',
      'vcruntime140.dll',
    ]);
  });

  test('is null for anything that is not a PE image', () => {
    expect(readPeImports(Buffer.from('\x7fELF\x02\x01\x01'.padEnd(128, '\0'), 'latin1'))).toBe(
      null
    );
    expect(readPeImports(Buffer.alloc(0))).toBe(null);
  });

  test('an image with no import directory imports nothing', () => {
    const buf = fakePe([]);
    buf.writeUInt32LE(0, IMPORT_DIRECTORY_RVA);
    expect(readPeImports(buf)).toEqual([]);
  });

  test('leaves the delay-import directory out by default, as after-pack has always read it', () => {
    const buf = fakePe(['kernel32.dll'], { delay: ['VCRUNTIME140.dll'] });
    expect(readPeImports(buf)).toEqual(['kernel32.dll']);
  });

  test('reads the delay-import directory with delayLoad', () => {
    const buf = fakePe(['kernel32.dll'], { delay: ['VCRUNTIME140.dll', 'MSVCP140.dll'] });
    expect(readPeImports(buf, { delayLoad: true })).toEqual(['vcruntime140.dll', 'msvcp140.dll']);
    expect(readPeImports(buf, { delayLoad: true, strict: true })).toEqual([
      'vcruntime140.dll',
      'msvcp140.dll',
    ]);
  });

  test("reads the old Visual C++ 6 layout's addresses in the delay-import directory", () => {
    const buf = fakePe(['kernel32.dll'], { delay: ['vcruntime140d.dll'], delayAddresses: true });
    expect(readPeImports(buf, { delayLoad: true, strict: true })).toEqual(['vcruntime140d.dll']);
  });

  test('an image with no delay-import directory delay-loads nothing', () => {
    expect(readPeImports(fakePe(['kernel32.dll']), { delayLoad: true, strict: true })).toEqual([]);
    expect(readPeImports(Buffer.alloc(0), { delayLoad: true })).toBe(null);
  });

  test('skips what it cannot follow by default, and throws on it when strict', () => {
    // The import directory points outside every section.
    const lost = fakePe(['kernel32.dll']);
    lost.writeUInt32LE(0x9000, IMPORT_DIRECTORY_RVA);
    expect(readPeImports(lost)).toEqual([]);
    expect(() => readPeImports(lost, { strict: true })).toThrow(
      "the import directory's table address can't be followed"
    );

    // A DLL name's RVA points outside every section.
    const badName = fakePe(['kernel32.dll', 'vcruntime140.dll']);
    badName.writeUInt32LE(0x9000, 0x200 + 20 + 12);
    expect(readPeImports(badName)).toEqual(['kernel32.dll']);
    expect(() => readPeImports(badName, { strict: true })).toThrow(
      "the import directory's DLL name can't be followed"
    );

    // The descriptor table runs off the end of the file, unterminated.
    const open = fakePe(['kernel32.dll']);
    open.writeUInt32LE(SECTION_RVA + open.length - 0x200 - 20, IMPORT_DIRECTORY_RVA);
    expect(() => readPeImports(open, { strict: true })).toThrow(/can't be followed/);
  });
});

describe('VC_RUNTIME_DLL', () => {
  test('matches the redistributable runtime and not the Universal CRT', () => {
    for (const name of [
      'vcruntime140.dll',
      'VCRUNTIME140_1.dll',
      'msvcp140.dll',
      'msvcp140_2.dll',
    ]) {
      expect(name).toMatch(VC_RUNTIME_DLL);
    }
    for (const name of ['ucrtbase.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'kernel32.dll']) {
      expect(name).not.toMatch(VC_RUNTIME_DLL);
    }
  });
});

describe('bundleVcRuntime', () => {
  let app;
  let redist;

  beforeEach(() => {
    app = tmpDir();
    redist = tmpDir();
    for (const dll of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
      write(path.join(redist, dll), `redist ${dll}`);
    }
  });

  test('copies the runtime DLLs each binary imports into its own directory', () => {
    write(path.join(app, 'Freedom.exe'), fakePe(['kernel32.dll']));
    write(
      path.join(app, 'resources/arti-bin/arti.exe'),
      fakePe(['kernel32.dll', 'VCRUNTIME140.dll'])
    );
    write(
      path.join(app, 'resources/myotis-node/myotis-node.node'),
      fakePe(['vcruntime140.dll', 'api-ms-win-crt-heap-l1-1-0.dll'])
    );
    write(
      path.join(app, 'resources/addon/x.node'),
      fakePe(['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'])
    );
    // A Linux prebuild in the same tree is not a PE image and is left alone.
    write(path.join(app, 'resources/addon/linux-x64.node'), '\x7fELF');

    const placed = bundleVcRuntime(app, { redistDir: redist });

    expect(missingVcRuntime(app)).toEqual([]);
    expect(placed.map((p) => p.binary).sort()).toEqual(
      [
        path.join('resources', 'addon', 'x.node'),
        path.join('resources', 'arti-bin', 'arti.exe'),
        path.join('resources', 'myotis-node', 'myotis-node.node'),
      ].sort()
    );
    expect(fs.readdirSync(path.join(app, 'resources/arti-bin')).sort()).toEqual([
      'arti.exe',
      'vcruntime140.dll',
    ]);
    expect(fs.readdirSync(path.join(app, 'resources/myotis-node')).sort()).toEqual([
      'myotis-node.node',
      'vcruntime140.dll',
    ]);
    expect(fs.readdirSync(path.join(app, 'resources/addon')).sort()).toEqual([
      'linux-x64.node',
      'msvcp140.dll',
      'vcruntime140.dll',
      'vcruntime140_1.dll',
      'x.node',
    ]);
    // Nothing beside Freedom.exe, which does not import the runtime.
    expect(fs.existsSync(path.join(app, 'vcruntime140.dll'))).toBe(false);
    expect(fs.readFileSync(path.join(app, 'resources/arti-bin/vcruntime140.dll'), 'utf8')).toBe(
      'redist vcruntime140.dll'
    );
  });

  test('missingVcRuntime names what an unbundled tree lacks', () => {
    write(path.join(app, 'resources/arti-bin/arti.exe'), fakePe(['vcruntime140.dll']));
    write(path.join(app, 'resources/addon/x.node'), fakePe(['msvcp140.dll', 'vcruntime140.dll']));
    write(path.join(app, 'resources/addon/vcruntime140.dll'), 'present');
    expect(missingVcRuntime(app)).toEqual(
      expect.arrayContaining([
        { binary: path.join('resources', 'arti-bin', 'arti.exe'), missing: ['vcruntime140.dll'] },
        { binary: path.join('resources', 'addon', 'x.node'), missing: ['msvcp140.dll'] },
      ])
    );
    expect(missingVcRuntime(app)).toHaveLength(2);
  });

  test('is a no-op, and needs no redistributable, when nothing imports the runtime', () => {
    write(path.join(app, 'Freedom.exe'), fakePe(['kernel32.dll']));
    expect(bundleVcRuntime(app, { redistDir: null })).toEqual([]);
  });

  test('fails the build when a binary needs the runtime and none can be shipped', () => {
    write(path.join(app, 'resources/ant-bin/antd.exe'), fakePe(['vcruntime140.dll']));
    expect(() => bundleVcRuntime(app, { redistDir: null })).toThrow(
      /antd\.exe import the Visual C\+\+ runtime \(vcruntime140\.dll\).*FREEDOM_VCRUNTIME_DIR/
    );
  });

  test('fails the build when the redistributable lacks an imported DLL', () => {
    fs.rmSync(path.join(redist, 'msvcp140.dll'));
    write(path.join(app, 'resources/addon/x.node'), fakePe(['msvcp140.dll']));
    expect(() => bundleVcRuntime(app, { redistDir: redist })).toThrow(/msvcp140\.dll is imported/);
  });
});

describe('findRedistDir', () => {
  test('FREEDOM_VCRUNTIME_DIR wins', () => {
    expect(findRedistDir('x64', { FREEDOM_VCRUNTIME_DIR: 'C:\\crt', VCToolsRedistDir: 'x' })).toBe(
      'C:\\crt'
    );
  });

  test("resolves the developer shell's VCToolsRedistDir to its <arch> CRT directory", () => {
    const vc = tmpDir();
    fs.mkdirSync(path.join(vc, 'x64', 'Microsoft.VC143.CRT'), { recursive: true });
    fs.mkdirSync(path.join(vc, 'x64', 'Microsoft.VC143.OpenMP'), { recursive: true });
    expect(findRedistDir('x64', { VCToolsRedistDir: vc })).toBe(
      path.join(vc, 'x64', 'Microsoft.VC143.CRT')
    );
    expect(findRedistDir('arm64', { VCToolsRedistDir: vc })).toBe(null);
  });

  test('is null outside a developer shell', () => {
    expect(findRedistDir('x64', {})).toBe(null);
  });
});

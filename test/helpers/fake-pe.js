/**
 * A minimal PE32+ image for the import-table readers (scripts/win-vcruntime.js
 * and scripts/check-static-msvc-runtime.js): DOS header, PE header, an
 * optional header with 16 data directories, and one section holding the
 * import descriptors, the delay-import descriptors and the DLL name strings.
 *
 * - `fakePe(dlls)`: an image importing `dlls`, as the readers' tests used.
 * - `fakePe(dlls, { delay })`: the same image with `delay` in its
 *   delay-import directory (data directory 13), in the RVA layout Visual C++
 *   writes since 7.0 (Attributes bit 0 set).
 * - `{ delayAddresses: true }`: the old Visual C++ 6 layout, whose
 *   descriptors hold addresses (image base + RVA) and leave bit 0 clear.
 */

const SECTION_RVA = 0x1000;
const SECTION_FILE = 0x200;
const PE = 0x40;
const OPT = PE + 24;
const OPT_SIZE = 240; // PE32+ optional header with 16 data directories
const IMAGE_BASE = 0x140000000n;

function fakePe(dlls, { delay = [], delayAddresses = false } = {}) {
  // An address has to fit the descriptor's 32 bits, so the old layout gets a
  // low image base.
  const imageBase = delayAddresses ? 0x400000n : IMAGE_BASE;
  const sectionTable = OPT + OPT_SIZE;
  const descriptors = Buffer.alloc((dlls.length + 1) * 20);
  const delayDescriptors = Buffer.alloc(delay.length ? (delay.length + 1) * 32 : 0);
  const names = [];
  let nameAt = descriptors.length + delayDescriptors.length;
  const addName = (dll) => {
    const rva = SECTION_RVA + nameAt;
    names.push(Buffer.from(`${dll}\0`, 'latin1'));
    nameAt += dll.length + 1;
    return rva;
  };
  dlls.forEach((dll, i) => descriptors.writeUInt32LE(addName(dll), i * 20 + 12));
  delay.forEach((dll, i) => {
    const rva = addName(dll);
    delayDescriptors.writeUInt32LE(delayAddresses ? 0 : 1, i * 32); // Attributes
    delayDescriptors.writeUInt32LE(delayAddresses ? Number(imageBase) + rva : rva, i * 32 + 4);
  });
  const section = Buffer.concat([descriptors, delayDescriptors, ...names]);

  const buf = Buffer.alloc(SECTION_FILE + section.length);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(PE, 0x3c);
  buf.writeUInt32LE(0x00004550, PE); // PE\0\0
  buf.writeUInt16LE(1, PE + 6); // one section
  buf.writeUInt16LE(OPT_SIZE, PE + 20);
  buf.writeUInt16LE(0x20b, OPT); // PE32+
  buf.writeBigUInt64LE(imageBase, OPT + 24);
  buf.writeUInt32LE(16, OPT + 108); // NumberOfRvaAndSizes
  buf.writeUInt32LE(SECTION_RVA, OPT + 112 + 8); // import directory RVA
  buf.writeUInt32LE(descriptors.length, OPT + 112 + 12);
  if (delay.length) {
    buf.writeUInt32LE(SECTION_RVA + descriptors.length, OPT + 112 + 13 * 8); // delay imports
    buf.writeUInt32LE(delayDescriptors.length, OPT + 112 + 13 * 8 + 4);
  }
  buf.write('.idata', sectionTable, 'latin1');
  buf.writeUInt32LE(section.length, sectionTable + 8); // virtual size
  buf.writeUInt32LE(SECTION_RVA, sectionTable + 12);
  buf.writeUInt32LE(section.length, sectionTable + 16); // raw size
  buf.writeUInt32LE(SECTION_FILE, sectionTable + 20);
  section.copy(buf, SECTION_FILE);
  return buf;
}

/** Where the import directory's RVA and Size sit, to blank or redirect them. */
const IMPORT_DIRECTORY_RVA = OPT + 112 + 8;
const IMPORT_DIRECTORY_SIZE = IMPORT_DIRECTORY_RVA + 4;
/** Where the delay-import directory's RVA and Size sit. */
const DELAY_DIRECTORY_RVA = OPT + 112 + 13 * 8;
const DELAY_DIRECTORY_SIZE = DELAY_DIRECTORY_RVA + 4;
/** NumberOfRvaAndSizes, the length of the data directory array. */
const DIRECTORY_COUNT = OPT + 108;
/** The one section's VirtualSize and SizeOfRawData. */
const SECTION_VIRTUAL_SIZE = OPT + OPT_SIZE + 8;
const SECTION_RAW_SIZE = OPT + OPT_SIZE + 16;

module.exports = {
  fakePe,
  IMPORT_DIRECTORY_RVA,
  IMPORT_DIRECTORY_SIZE,
  DELAY_DIRECTORY_RVA,
  DELAY_DIRECTORY_SIZE,
  DIRECTORY_COUNT,
  SECTION_VIRTUAL_SIZE,
  SECTION_RAW_SIZE,
  SECTION_RVA,
  SECTION_FILE,
};

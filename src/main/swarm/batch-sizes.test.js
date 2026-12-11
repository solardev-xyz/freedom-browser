const { USABLE_BYTES_BY_DEPTH, usableBytesForDepth } = require('./batch-sizes');

describe('batch sizes (#1257)', () => {
  test('cover depth 17 to 34 and nothing else', () => {
    expect(Object.keys(USABLE_BYTES_BY_DEPTH).map(Number)).toEqual(
      Array.from({ length: 18 }, (_, i) => 17 + i)
    );
    expect(usableBytesForDepth(20)).toBe(687_620_000);
    expect(usableBytesForDepth(16)).toBeNull();
    expect(usableBytesForDepth(35)).toBeNull();
    expect(usableBytesForDepth('20')).toBeNull();
    expect(usableBytesForDepth(null)).toBeNull();
  });
});

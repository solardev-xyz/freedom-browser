const { parseJsonText } = require('./json-text');

describe('parseJsonText', () => {
  // Built at run time, so the text holds the mark itself.
  const bom = String.fromCharCode(0xfeff);

  test('drops a leading byte-order mark', () => {
    expect(parseJsonText(`${bom}{"theme":"dark"}`)).toEqual({ theme: 'dark' });
    expect(parseJsonText(Buffer.from([0xef, 0xbb, 0xbf, 0x5b, 0x5d]).toString('utf-8'))).toEqual([]);
  });

  test('parses text without one as JSON.parse does', () => {
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonText('null')).toBeNull();
  });

  test('a mark anywhere but the start, or two of them, is still not JSON', () => {
    expect(() => parseJsonText(`{"a":1}${bom}`)).toThrow(SyntaxError);
    expect(() => parseJsonText(`${bom}${bom}{}`)).toThrow(SyntaxError);
    expect(() => parseJsonText('{not json')).toThrow(SyntaxError);
  });
});

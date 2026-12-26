const { execFileSync } = require('child_process');
const { isHexData } = require('./hex-data');

describe('isHexData', () => {
  test.each([
    ['0x', true],
    ['0xcafe', true],
    ['0xCAFEbabe', true],
    ['0xcaf', false],
    ['0xcafg', false],
    ['0Xcafe', false],
    ['cafe', false],
    ['0x ca', false],
    ['0xcafé', false],
    [undefined, false],
    [null, false],
    [0xcafe, false],
  ])('%p → %p', (value, expected) => {
    expect(isHexData(value)).toBe(expected);
  });

  // #478: CCIP gateway answers used to be checked with
  // /^0x(?:[0-9a-fA-F]{2})*$/, which V8 runs in constant stack only while it
  // compiles regexps with optimisation. A long-lived isolate (a long in-band
  // jest run, the Electron main process) loses that, and the check then threw
  // a RangeError on a 4 MB answer — intermittently in CI, depending on
  // executable memory at the time. A child started with
  // --no-regexp-optimization is that state, deterministically.
  test('checks a 4 MB value when V8 compiles regexps without optimisation', () => {
    const child = `
      const { isHexData } = require(${JSON.stringify(require.resolve('./hex-data'))});
      const hex = '0x' + 'ab'.repeat(2 * 1024 * 1024);
      // Positive control: proves this child really is in the failing mode.
      let control;
      try { control = String(/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)); }
      catch (error) { control = error.name; }
      const outcome = {};
      for (const [name, value] of [
        ['valid', hex],
        ['oddLength', hex + 'a'],
        ['lastDigitNotHex', hex.slice(0, -1) + 'g'],
      ]) {
        try { outcome[name] = isHexData(value); }
        catch (error) { outcome[name] = error.name; }
      }
      process.stdout.write(JSON.stringify({ control, ...outcome }));
    `;
    const report = JSON.parse(
      execFileSync(process.execPath, ['--no-regexp-optimization', '-e', child], {
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '' },
      })
    );

    // If a future V8 runs the old pattern safely here, the control no longer
    // shows anything: find the engine mode that still breaks it, or drop this.
    expect(report.control).toBe('RangeError');
    expect(report).toEqual({
      control: 'RangeError',
      valid: true,
      oddLength: false,
      lastDigitNotHex: false,
    });
  });
});

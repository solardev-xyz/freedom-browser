// Handshake errors (#1478) on error.html.
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, 'error.js'), 'utf8');

describe('Handshake errors (#1478)', () => {
  const table = SOURCE.match(
    /const HNS_UNCHECKED[\s\S]*?\nconst ADDRESS_ERRORS = \{[\s\S]*?\n\};/
  )[0];
  const errors = new Function(`${table}\nreturn ADDRESS_ERRORS;`)();

  test('every way a lookup can end has its own words', () => {
    const { REASON } = require('../../../main/hns-dnslink');
    const reasons = [...Object.values(REASON), 'private', 'off', 'no-resolver', 'not-typed'];
    for (const reason of [...reasons, 'invalid-address']) {
      const { title, description } = errors[`hns_${reason.replace(/-/g, '_')}`];
      expect(title).toBeTruthy();
      expect(description).toBeTruthy();
    }
  });

  test('a lookup that failed never reads as a name without a site', () => {
    for (const reason of ['unavailable', 'refused', 'invalid', 'unconfirmed', 'expired']) {
      expect(errors[`hns_${reason}`].title).toBe("Couldn't check this name");
    }
    expect(errors.hns_missing.title).toBe('No site for this name');
  });
});

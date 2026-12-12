/**
 * The tests' site publisher key (site-publisher-keys.js) is the core's: the
 * pinned core's keys.json `sitePublisherKeys`, each site and number, the
 * edge index among them. Skipped unless the vectors are found
 * (FREEDOM_CORE_SWARM_VECTORS).
 */

const { sitePublisherAddress, sitePublisherPath } = require('./site-publisher-keys');
const { swarmVectors } = require('./swarm-vectors');

const keys = swarmVectors('keys.json');
const describeIfVectors = keys ? describe : describe.skip;

describeIfVectors("site publisher keys are keys.json's", () => {
  const vectors = (keys?.vectors || []).filter((vector) => Array.isArray(vector.sitePublisherKeys));

  test('every vector with site keys is checked', () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  test.each(
    vectors.flatMap((vector) =>
      vector.sitePublisherKeys.map((key) => [`${key.site}#${key.index}`, vector, key])
    )
  )('%s', (_name, vector, key) => {
    expect(sitePublisherPath(key.site, key.index)).toBe(key.path);
    expect(sitePublisherAddress(vector.mnemonic, key.site, key.index)).toBe(key.address);
  });
});

test('an index outside the hardened range is refused', () => {
  expect(() => sitePublisherPath('myapp.eth', -1)).toThrow('Site key index');
  expect(() => sitePublisherPath('myapp.eth', 2 ** 31)).toThrow('Site key index');
});

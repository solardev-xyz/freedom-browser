const path = require('path');
const { createReleaseFetcher } = require('./lib/freedom-core-release');

// Fetches `freedom-cored`, the Rust identity core (solardev-xyz/freedom-core,
// design 0001), into `freedom-cored-bin/<os>-<arch>/`. Its release workflow
// publishes one archive per platform, named with the same os/arch keywords as
// Ant's, plus SHA256SUMS; scripts/lib/freedom-core-release.js fetches and
// verifies them.
// The known-good release this app version is built and CI-tested against.
// Bump deliberately (with a CI run); never float on `latest`. Override with
// FREEDOM_CORE_RELEASE_TAG for local testing.
const PINNED_RELEASE_TAG = 'cored-v0.47.0';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// cored-v0.47.0: published as an immutable release (run 50761244140, from
// freedom-core a1585461, its tag's commit); this digest matches the one its
// publish job printed, the release API's asset digest and the subject of its
// provenance attestation 84485611 (release.yml at refs/tags/cored-v0.47.0).
// It wasn't re-checked here against downloaded assets: the fetch verifies
// every archive against it, in CI and on every install. It carries
// `accounts.resolve`, which answers which account the core signs as (#696),
// and bounded replies: an oversized reply no longer ends the core, and a change
// whose answer is too large comes back as `state: "unknown"` (#697). Its
// archives also hold `LICENSE` (MPL-2.0), which this fetcher doesn't extract.
const PINNED_SHA256SUMS_DIGEST = '59f8b8891c7e702449dc9cc2c3fd16eaa17a947f5f50f0ce3ff53dc63375026a';

// freedom-core tags the core's releases `cored-vX.Y.Z` from 0.6.0 on (its
// service binaries get tags of their own, `ipfsd-v*`, `radicled-v*` and
// `colibrid-v*`), and tagged them `vX.Y.Z` up to 0.5.0. Any other family is
// refused, including a service release that `latest` might name.
const TAG_PATTERN = /^(?:cored-)?v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// The archives keep `vX.Y.Z` in their names under a `cored-vX.Y.Z` tag.
module.exports = createReleaseFetcher({
  binary: 'freedom-cored',
  outputDir: path.join(__dirname, '..', 'freedom-cored-bin'),
  pinnedTag: PINNED_RELEASE_TAG,
  pinnedDigest: PINNED_SHA256SUMS_DIGEST,
  tagEnv: 'FREEDOM_CORE_RELEASE_TAG',
  tagPattern: TAG_PATTERN,
  tagPrefix: 'cored-',
  // What builds and attests cored-v* releases; CI verifies against it.
  provenanceWorkflow: 'release.yml',
});
// The previous release's fetcher (fetch-freedom-cored-previous.js) refuses
// the same tags.
module.exports.TAG_PATTERN = TAG_PATTERN;

if (require.main === module) {
  module.exports.main();
}

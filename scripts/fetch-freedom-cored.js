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
const PINNED_RELEASE_TAG = 'cored-v0.50.0';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// cored-v0.50.0: published as an immutable release (run 52079012540, its
// first attempt, from freedom-core 4687bf6c, its tag's commit); this digest
// matches the one its publish job printed, the release API's asset digest
// and the hash of the published file, a subject of its provenance
// attestation 87384362 (release.yml at refs/tags/cored-v0.50.0). It wasn't
// re-checked here against downloaded assets: the fetch verifies every
// archive against it, in CI and on every install. It carries a quorum's
// shared revert and its members' errors for a call (#711), a lookup's
// block disagreement (#710), a colon in a typed-data type's name (#712), a
// payment for another network and another wallet's feed refused (#736,
// #744), `host.lifecycle` and `broadcast_exclude_sources` (#707, #750),
// and the engine as a library an app links, whose phone parts a desktop
// doesn't run. Its archives also hold `LICENSE` (MPL-2.0), which this
// fetcher doesn't extract.
const PINNED_SHA256SUMS_DIGEST = 'b96ea1968b033bd91d07c98a1db1a47177f2e7e2d57b8879edc99a352687bc83';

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

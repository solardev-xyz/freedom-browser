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
const PINNED_RELEASE_TAG = 'cored-v0.49.0';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// cored-v0.49.0: published as an immutable release (run 51953967504, its
// first attempt, from freedom-core 0cb69750, its tag's commit); this digest
// matches the one its publish job printed, the release API's asset digest,
// the hash of the published file and a subject of its provenance
// attestation 87105557 (release.yml at refs/tags/cored-v0.49.0). It wasn't
// re-checked here against downloaded assets: the fetch verifies every
// archive against it, in CI and on every install. It carries feed and
// signing auto-approve bound to the signer they were turned on for (#753),
// a user-approved write held to the owner its prompt showed
// (`approved_owner`, `signer_changed`) and a feed's signing identity read
// (#756), and the core's own Myotis name lookup (#708). Its archives also
// hold `LICENSE` (MPL-2.0), which this fetcher doesn't extract.
const PINNED_SHA256SUMS_DIGEST = '044adfe6b10ff12ab3fc71cb0c9451845100f73fb3c1f03d69470c93c795f6d2';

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

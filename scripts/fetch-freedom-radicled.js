const path = require('path');
const { createReleaseFetcher } = require('./lib/freedom-core-release');

// Fetches `freedom-radicled`, the Radicle service (solardev-xyz/freedom-core,
// design 0008), into `freedom-radicled-bin/<os>-<arch>/`. freedom-core
// releases it beside the core, on tags of its own, with the same archive
// layout and SHA256SUMS; scripts/lib/freedom-core-release.js fetches and
// verifies all three. Radicle runs on it (0008, step 7), and its
// `hold-lock` is the Radicle home's gate.
// The known-good release this app version is built and CI-tested against.
// Bump deliberately (with a CI run); never float on `latest`. Override with
// FREEDOM_RADICLED_RELEASE_TAG for local testing.
const PINNED_RELEASE_TAG = 'radicled-v0.4.5';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// radicled-v0.4.5: published as an immutable release (run 52370261671, from
// freedom-core 4e5aea0b, its tag's commit); this digest matches the one its
// publish job printed, the release API's asset digest and the subject of its
// release and provenance attestations (release-radicled.yml at
// refs/tags/radicled-v0.4.5, read via the API), and was re-checked against
// the downloaded assets (every archive verified against it). It links
// libgit2 1.9.8, libgit2's security release (freedom-core #761), from
// solardev-xyz's fork with the same two Windows patches, and its archives
// carry freedom-core's LICENSE (MPL-2.0).
const PINNED_SHA256SUMS_DIGEST = '78c7bcc9e4c3c97b8d27a214c670464f15e2a56a42c7783c06905c5faa160048';

// freedom-core tags the service's releases `radicled-vX.Y.Z`. Any other
// family is refused, including a core or IPFS service release that `latest`
// might name. The archives keep `vX.Y.Z` in their names.
const TAG_PATTERN = /^radicled-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

module.exports = createReleaseFetcher({
  binary: 'freedom-radicled',
  outputDir: path.join(__dirname, '..', 'freedom-radicled-bin'),
  pinnedTag: PINNED_RELEASE_TAG,
  pinnedDigest: PINNED_SHA256SUMS_DIGEST,
  tagEnv: 'FREEDOM_RADICLED_RELEASE_TAG',
  tagPattern: TAG_PATTERN,
  tagPrefix: 'radicled-',
  // What builds and attests radicled-v* releases; CI verifies against it.
  provenanceWorkflow: 'release-radicled.yml',
});

if (require.main === module) {
  module.exports.main();
}

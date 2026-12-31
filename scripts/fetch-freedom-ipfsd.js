const path = require('path');
const { createReleaseFetcher } = require('./lib/freedom-core-release');

// Fetches `freedom-ipfsd`, the IPFS service (solardev-xyz/freedom-core,
// design 0007), into `freedom-ipfsd-bin/<os>-<arch>/`. freedom-core releases
// it beside the core, on tags of its own, with the same archive layout and
// SHA256SUMS; scripts/lib/freedom-core-release.js fetches and verifies both.
// The known-good release this app version is built and CI-tested against.
// Bump deliberately (with a CI run); never float on `latest`. Override with
// FREEDOM_IPFSD_RELEASE_TAG for local testing.
const PINNED_RELEASE_TAG = 'ipfsd-v0.6.6';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// ipfsd-v0.6.6: published as an immutable release (run 53030288236, from
// freedom-core b921b8ad, #778's merge and its tag's commit); this digest
// matches the one its publish job printed, the release API's asset digest
// and both attestations (release and provenance), and was re-checked
// against the downloaded assets (every archive verified against it). An
// identity CID is answered from the CID, with no network, and records on
// one URL count once toward the delegated lookup's target (freedom-ipfs
// #97, for freedom-core #767); its archives carry freedom-core's LICENSE
// (MPL-2.0).
const PINNED_SHA256SUMS_DIGEST = 'efd8fcb83acf0dc7ea75c3a847ec1e488c3134b704c5cd3b2cf22ded81d94127';

// freedom-core tags the service's releases `ipfsd-vX.Y.Z`. Any other family
// is refused, including a core or Radicle service release that `latest` might
// name. The archives keep `vX.Y.Z` in their names.
const TAG_PATTERN = /^ipfsd-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

module.exports = createReleaseFetcher({
  binary: 'freedom-ipfsd',
  outputDir: path.join(__dirname, '..', 'freedom-ipfsd-bin'),
  pinnedTag: PINNED_RELEASE_TAG,
  pinnedDigest: PINNED_SHA256SUMS_DIGEST,
  tagEnv: 'FREEDOM_IPFSD_RELEASE_TAG',
  tagPattern: TAG_PATTERN,
  tagPrefix: 'ipfsd-',
  // What builds and attests ipfsd-v* releases; CI verifies against it.
  provenanceWorkflow: 'release-ipfsd.yml',
});

if (require.main === module) {
  module.exports.main();
}

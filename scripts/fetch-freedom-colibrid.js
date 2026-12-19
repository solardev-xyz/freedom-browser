const path = require('path');
const { createReleaseFetcher } = require('./lib/freedom-core-release');

// Fetches `freedom-colibrid`, the Colibri service (solardev-xyz/freedom-core,
// design 0014), into `freedom-colibrid-bin/<os>-<arch>/`. freedom-core
// releases it beside the core, on tags of its own, with the same archive
// layout and SHA256SUMS; scripts/lib/freedom-core-release.js fetches and
// verifies all four. It is Colibri's verifier, for chain reads and Myotis's
// checkpoint check.
// The known-good release this app version is built and CI-tested against.
// Bump deliberately (with a CI run); never float on `latest`. Override with
// FREEDOM_COLIBRID_RELEASE_TAG for local testing.
const PINNED_RELEASE_TAG = 'colibrid-v0.2.2';
// In-repo trust root: the sha256 of the pinned release's SHA256SUMS asset
// (the freedom-core release workflow prints it). Without it, a compromised
// release could swap binaries and checksums together. Update with the tag.
// colibrid-v0.2.2: published (run 50518969578, from freedom-core 9e52b7df,
// its tag's commit, #695); this digest matches the one its publish job
// printed and the release API's asset digest, and was re-checked against the
// downloaded assets (every archive verified against it). Its C core is
// Colibri 3.2.5's code, to which the provers send the ZK sync proof again
// (#1541).
const PINNED_SHA256SUMS_DIGEST = '5c9e89560ff2efb11e1dd6b94b9f2eeba6fa6ba6b2b97cfa7f291dcc147bbbc1';

// freedom-core tags the service's releases `colibrid-vX.Y.Z`. Any other
// family is refused, including a core, IPFS or Radicle service release that
// `latest` might name. The archives keep `vX.Y.Z` in their names.
const TAG_PATTERN = /^colibrid-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

module.exports = createReleaseFetcher({
  binary: 'freedom-colibrid',
  outputDir: path.join(__dirname, '..', 'freedom-colibrid-bin'),
  pinnedTag: PINNED_RELEASE_TAG,
  pinnedDigest: PINNED_SHA256SUMS_DIGEST,
  tagEnv: 'FREEDOM_COLIBRID_RELEASE_TAG',
  tagPattern: TAG_PATTERN,
  tagPrefix: 'colibrid-',
  // What builds and attests colibrid-v* releases; CI verifies against it.
  provenanceWorkflow: 'release-colibrid.yml',
});

if (require.main === module) {
  module.exports.main();
}

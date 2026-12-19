// Captures a live Myotis checkpoint through the production check
// (src/main/myotis/checkpoint-colibrid.js) and the pinned freedom-colibrid,
// as colibri-v3-2026-09/capture.cjs and gnosis-recovery-2026-09/capture.cjs
// captured them through the WASM worker before COL-6: the proof the prover
// sent, every quorum answer by URL, and the checkpoint it verified.
//
//   node docs/audits/evidence/colibri-3.2.5-2026-12/capture.cjs <chain 1|100> <out dir> [offline index]
//
// The optional index (0, 1 or 2) injects a transport failure for that source
// of the chain's quorum, as gnosis-recovery-2026-09's did. The binary is
// freedom-colibrid-bin/'s (npm run colibrid:download), or FREEDOM_COLIBRID_PATH,
// which capture.json then records as an override, with its SHA-256. A body
// past the check's own bound (64 KiB for metadata, 4 MiB for the proof) is
// recorded by size alone.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '../../../..');
const { acquireColibridCheckpoint } = require(
  path.join(ROOT, 'src/main/myotis/checkpoint-colibrid')
);
const { networkFor } = require(path.join(ROOT, 'src/main/myotis/checkpoint-verifier'));
const { makeHop } = require(path.join(ROOT, 'src/main/core/naming-shell'));
const { ColibriFetchPool } = require(path.join(ROOT, 'src/main/ens/colibri-fetch-pool'));
const { PINNED_COLIBRID_VERSION, COLIBRI_VERSION } = require(
  path.join(ROOT, 'src/main/ens/colibrid-pin')
);
const { CHECKPOINT_PROOF_PAYLOAD } = require(
  path.join(ROOT, 'src/main/ens/colibri-fetch-contract')
);

const chainId = Number(process.argv[2]);
const out = path.resolve(process.argv[3]);
const offline = process.argv[4] === undefined ? null : Number(process.argv[4]);
const config = networkFor(chainId);
if (offline !== null && !(offline in config.sources)) throw new Error('Invalid source index');
const arch = { arm64: 'arm64', x64: 'x64' }[process.arch];
const os = { darwin: 'mac', linux: 'linux', win32: 'win' }[process.platform];
const command =
  process.env.FREEDOM_COLIBRID_PATH ||
  path.join(
    ROOT,
    'freedom-colibrid-bin',
    `${os}-${arch}`,
    process.platform === 'win32' ? 'freedom-colibrid.exe' : 'freedom-colibrid'
  );
fs.mkdirSync(out, { recursive: true });

const started = Date.now();
const responses = {};
const diagnostics = [];
let proof;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const KIB = 1024;
const METADATA_MAX = 64 * KIB;
const PROOF_MAX = 4 * KIB * KIB;

/** A response's bytes, read no further than `max` (and one chunk more, to know). */
async function readCapped(response, max) {
  const reader = response.body?.getReader();
  const chunks = [];
  let size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        // Not awaited: a tee's branch can't finish cancelling while the
        // other, the production reader's, waits for this wrapper to return.
        reader.cancel().catch(() => {});
        return { over: true, size };
      }
      chunks.push(value);
    }
  }
  return { over: false, bytes: Buffer.concat(chunks) };
}
acquireColibridCheckpoint(
  chainId,
  { onDiagnostic: (value) => diagnostics.push(value) },
  {
    command,
    serviceVersion: process.env.FREEDOM_COLIBRID_PATH ? null : PINNED_COLIBRID_VERSION,
    shellVersion: 'capture',
    log: quiet,
    fetchPool: new ColibriFetchPool(),
    // The quorum's GETs.
    fetch: async (url, init) => {
      if (offline !== null && new URL(url).origin === config.sources[offline])
        throw new Error('Injected provider outage');
      const response = await fetch(url, init);
      const read = await readCapped(response.clone(), METADATA_MAX);
      responses[url] = read.over
        ? { status: response.status, over_bound: true, bytes_at_least: read.size }
        : { status: response.status, body: read.bytes.toString('utf8') };
      return response;
    },
    // The proof's POST to the prover.
    hop: makeHop({
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        const read = await readCapped(response.clone(), PROOF_MAX);
        if (read.over) {
          response.body?.cancel().catch(() => {});
          throw new Error(`the proof passed ${PROOF_MAX} bytes`);
        }
        proof = read.bytes;
        return response;
      },
    }),
  }
)
  .then((checkpoint) => {
    fs.writeFileSync(path.join(out, 'proof.ssz'), proof);
    fs.writeFileSync(path.join(out, 'responses.json'), JSON.stringify(responses, null, 2) + '\n');
    fs.writeFileSync(
      path.join(out, 'verified-checkpoint.json'),
      JSON.stringify(checkpoint, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(out, 'capture.json'),
      JSON.stringify(
        {
          startedAt: new Date(started).toISOString(),
          elapsedMs: Date.now() - started,
          offline: offline === null ? null : config.sources[offline],
          colibriVersion: COLIBRI_VERSION,
          colibrid: process.env.FREEDOM_COLIBRID_PATH ? 'override' : PINNED_COLIBRID_VERSION,
          colibridSha256: crypto
            .createHash('sha256')
            .update(fs.readFileSync(command))
            .digest('hex'),
          proofRequest: JSON.parse(CHECKPOINT_PROOF_PAYLOAD),
          proofSha256: crypto.createHash('sha256').update(proof).digest('hex'),
          diagnostics,
        },
        null,
        2
      ) + '\n'
    );
    console.log(
      JSON.stringify({
        chainId,
        elapsedMs: Date.now() - started,
        offline: offline === null ? null : config.sources[offline],
        slot: checkpoint.slot,
        sources: checkpoint.sources,
        diagnostics: diagnostics.length,
      })
    );
  })
  .catch((error) => {
    console.error(
      JSON.stringify({
        chainId,
        elapsedMs: Date.now() - started,
        offline,
        code: error.code,
        message: error.message,
      })
    );
    process.exitCode = 1;
  });

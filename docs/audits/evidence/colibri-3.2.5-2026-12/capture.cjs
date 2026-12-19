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
// freedom-colibrid-bin/'s (npm run colibrid:download), or FREEDOM_COLIBRID_PATH.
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
      responses[url] = { status: response.status, body: await response.clone().text() };
      return response;
    },
    // The proof's POST to the prover.
    hop: makeHop({
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        proof = Buffer.from(await response.clone().arrayBuffer());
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
          colibrid: PINNED_COLIBRID_VERSION,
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

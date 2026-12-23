// Captures a live Myotis checkpoint through the production worker
// (src/main/myotis/checkpoint-verifier-worker.js) and the installed Colibri
// WASM, as colibri-v3-2026-09/capture.cjs and gnosis-recovery-2026-09/capture.cjs
// did for 3.0.x: the proof the prover sent, every quorum answer by URL, and the
// checkpoint the worker verified. Run from the repository root:
//
//   node docs/audits/evidence/colibri-3.2.5-wasm-2026-12/capture.cjs <chain 1|100> <new out dir> [offline index]
//
// The optional index (0, 1 or 2) injects a transport failure for that source of
// the chain's quorum; every other response is live. Use a new output directory
// for every attempt, so a failed one never looks like an earlier success. No
// Myotis node, user profile or wallet is involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '../../../..');
const { verifyCheckpoint } = require(path.join(ROOT, 'src/main/myotis/checkpoint-verifier-worker'));
const { networkFor } = require(path.join(ROOT, 'src/main/myotis/checkpoint-verifier'));
const { clientVersion } = require(path.join(ROOT, 'src/main/ens/colibri-runtime'));
const PKG = path.dirname(require.resolve('@corpus-core/colibri-stateless/package.json', { paths: [ROOT] }));
const version = require(path.join(PKG, 'package.json')).version;
assert.equal(version, '3.2.5');

const chainId = Number(process.argv[2]);
const config = networkFor(chainId);
const out = path.resolve(process.argv[3]);
const offline = process.argv[4] === undefined ? null : Number(process.argv[4]);
if (offline !== null && !(offline in config.sources)) throw new Error('Invalid source index');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.mkdirSync(out);

const started = Date.now();
const responses = {};
const diagnostics = [];
let proof;
let proofRequest;
const timer = setTimeout(() => {
  console.error('Capture deadline exceeded');
  process.exit(1);
}, 90000);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

verifyCheckpoint(chainId, {
  onDiagnostic: (value) => diagnostics.push(value),
  fetch: async (url, options) => {
    if (offline !== null && new URL(url).origin === config.sources[offline]) {
      throw new Error('Injected provider outage');
    }
    const response = await fetch(url, options);
    if (url === config.prover) {
      proof = Buffer.from(await response.clone().arrayBuffer());
      proofRequest = JSON.parse(options.body);
    } else {
      responses[url] = { status: response.status, body: await response.clone().text() };
    }
    return response;
  },
})
  .then((checkpoint) => {
    const capture = {
      startedAt: new Date(started).toISOString(),
      elapsedMs: Date.now() - started,
      offline: offline === null ? null : config.sources[offline],
      colibriVersion: version,
      clientVersion,
      wasmSha256: sha256(fs.readFileSync(path.join(PKG, 'c4w.wasm'))),
      proofRequest,
      proofSha256: sha256(proof),
      diagnostics,
    };
    fs.writeFileSync(path.join(out, 'proof.ssz'), proof);
    fs.writeFileSync(path.join(out, 'responses.json'), JSON.stringify(responses, null, 2) + '\n');
    fs.writeFileSync(
      path.join(out, 'verified-checkpoint.json'),
      JSON.stringify(checkpoint, null, 2) + '\n'
    );
    fs.writeFileSync(path.join(out, 'capture.json'), JSON.stringify(capture, null, 2) + '\n');
    console.log(JSON.stringify({ ok: true, checkpoint, bytes: proof.length, elapsedMs: capture.elapsedMs }));
  })
  .catch((error) => {
    const failure = {
      startedAt: new Date(started).toISOString(),
      elapsedMs: Date.now() - started,
      offline: offline === null ? null : config.sources[offline],
      colibriVersion: version,
      code: error.code,
      diagnostics,
    };
    fs.writeFileSync(path.join(out, 'failure.json'), JSON.stringify(failure, null, 2) + '\n');
    console.error(JSON.stringify(failure));
    process.exitCode = 1;
  })
  .finally(() => clearTimeout(timer));

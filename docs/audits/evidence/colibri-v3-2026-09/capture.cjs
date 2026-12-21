// Capture public recovery evidence through the production worker. Run from the
// repository root: node docs/audits/evidence/colibri-v3-2026-09/capture.cjs 1 <dir>
// Use a new output directory for every attempt; failed attempts never look like
// an earlier successful capture. No Myotis node or user profile is modified.
// With a third argument `--no-zk-sync`, the worker's first proof request
// advertises 3.2.4's client version (197124), so the provers send no sync data,
// as they do for every client below 3.2.5 (#1541), and the worker takes its
// seeded path. Nothing else about the request or the worker changes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyCheckpoint } = require('../../../../src/main/myotis/checkpoint-verifier-worker');
const { networkFor } = require('../../../../src/main/myotis/checkpoint-verifier');
const version = require('@corpus-core/colibri-stateless/package.json').version;
assert.equal(version, '3.2.5');
const chainId = Number(process.argv[2]);
const config = networkFor(chainId);
const out = path.resolve(process.argv[3]);
const noZkSync = process.argv[4] === '--no-zk-sync';
if (process.argv[4] !== undefined && !noZkSync) throw new Error('Unknown option ' + process.argv[4]);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.mkdirSync(out);
const responses = {};
const proofs = [];
const timer = setTimeout(() => {
  console.error('Capture deadline exceeded');
  process.exit(1);
}, 90000);
verifyCheckpoint(chainId, {
  fetch: async (url, options) => {
    if (url === config.prover && noZkSync && proofs.length === 0) {
      const body = JSON.parse(options.body);
      assert.equal(body.zk_proof, true);
      options = { ...options, body: JSON.stringify({ ...body, version: 197124 }) };
    }
    const response = await fetch(url, options);
    if (url === config.prover) {
      assert.equal(response.status, 200);
      proofs.push({
        bytes: Buffer.from(await response.clone().arrayBuffer()),
        request: JSON.parse(options.body),
      });
    } else {
      responses[url] = { status: response.status, body: await response.clone().text() };
    }
    return response;
  },
})
  .then((checkpoint) => {
    // The proof the worker verified is the last one it requested.
    const { bytes: proof, request: proofRequest } = proofs.at(-1);
    assert.equal(proofs.length, noZkSync ? 2 : 1);
    if (noZkSync) fs.writeFileSync(path.join(out, 'no-sync-proof.ssz'), proofs[0].bytes);
    fs.writeFileSync(path.join(out, 'proof.ssz'), proof);
    fs.writeFileSync(path.join(out, 'responses.json'), JSON.stringify(responses, null, 2) + '\n');
    fs.writeFileSync(
      path.join(out, 'verified-checkpoint.json'),
      JSON.stringify(
        {
          ...checkpoint,
          colibriVersion: version,
          ...(noZkSync ? { noSyncProofRequest: proofs[0].request } : {}),
          proofRequest,
          proofSha256: crypto.createHash('sha256').update(proof).digest('hex'),
        },
        null,
        2
      ) + '\n'
    );
    console.log(JSON.stringify({ ok: true, checkpoint, bytes: proof.length }));
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => clearTimeout(timer));

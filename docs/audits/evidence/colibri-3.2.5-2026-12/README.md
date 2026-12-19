# Checkpoint captures for Colibri 3.2.5's code (#1541)

Myotis's checkpoint check through `freedom-colibrid` (freedom-core design 0014),
captured live with the pinned binary, for `checkpoint-colibrid.test.js`'s
real-binary cases. They replace `colibri-v3-2026-09/captures/` and
`gnosis-recovery-2026-09/capture/` there: those carry ZK sync proofs from the
retired guest program, which Colibri's 3.2.5 code refuses. Since 2026-12-16 the
hosted provers send the ZK sync proof only to clients at 3.2.5 or later
(corpus-core/colibri-stateless#496), and freedom-colibrid 0.2.2 is built from
that code (upstream `dev` at `717b724d8` with freedom-core's fork commits).

- `captures/mainnet/`, `captures/gnosis/`: every source live.
- `gnosis-outage/`: Gnosis Checkpointz's transport failure injected (source 0),
  so the quorum is DAppNode and PublicNode, PublicNode's endorsement through its
  block root's `finalized` flag, as `gnosis-recovery-2026-09` captured it.

Each holds the prover's `proof.ssz`, every quorum answer by URL
(`responses.json`), the checkpoint the check verified
(`verified-checkpoint.json`), and `capture.json` (when, which source was off,
the release and its binary's SHA-256, the proof request and its SHA-256, the
diagnostics). A body past the check's own bound would be recorded by size
alone.

`capture.cjs` makes them through the production check
(`src/main/myotis/checkpoint-colibrid.js`) and the binary in
`freedom-colibrid-bin/` (`npm run colibrid:download`):

```sh
node docs/audits/evidence/colibri-3.2.5-2026-12/capture.cjs 1 /tmp/c/mainnet
node docs/audits/evidence/colibri-3.2.5-2026-12/capture.cjs 100 /tmp/c/gnosis
node docs/audits/evidence/colibri-3.2.5-2026-12/capture.cjs 100 /tmp/c/gnosis-outage 0
```

They're captured again once the pin moves to the published v3.2.5. The 3.0.3
captures stay for `checkpoint-evidence.test.js`, which checks the quorum's and
the header's rules on them without verifying a proof.

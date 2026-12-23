# Colibri 3.2.5 on main: checkpoint captures and re-validation — 23 December 2026

Freedom's `main` now pins `@corpus-core/colibri-stateless` 3.2.5 (was 3.0.3),
run in-process as WASM (`src/main/ens/colibri-runtime.js`). Since 2026-12-16
the hosted Colibri provers (`v3.2.4-52`, corpus-core/colibri-stateless
9401bc54) send the ZK sync proof only to clients that advertise 3.2.5 or later
(corpus-core/colibri-stateless#496). With 3.0.3 the checkpoint proof came
without sync data, Colibri asked for the head finality to bootstrap, the
checkpoint worker refused that request, and Myotis's stale-anchor recovery
stopped with "Checkpoint could not be verified. Sync is paused." on Ethereum
and Gnosis (#1541). On `integration/rust-core` the same fix went through
freedom-colibrid (#1558, #1560); these are main's own captures, made through
the WASM checkpoint worker.

## Captures

Made live with `capture.cjs` through the production worker
(`src/main/myotis/checkpoint-verifier-worker.js`) and the installed 3.2.5
WASM (`c4w.wasm` sha256 `c9c04133…`), advertising client version 197125:

| Capture | Slot | Root | Quorum |
| --- | --- | --- | --- |
| `captures/mainnet` | 15933568 | `0xc05ca99b…7bdb808f` | sigp, ethstaker, chainsafe |
| `captures/gnosis` | 31806848 | `0x6a78adbd…7d4c041` | Gnosis Checkpointz, DAppNode, PublicNode |
| `gnosis-outage` | 31807743 | `0x74953952…0fa236fb` | DAppNode, PublicNode (Gnosis Checkpointz offline) |

Each holds the prover's `proof.ssz`, every quorum answer by URL
(`responses.json`), the checkpoint the worker verified
(`verified-checkpoint.json`), and `capture.json` (when, which source was off,
the package and WASM, the proof request and its SHA-256, the diagnostics).
`gnosis-outage` injects Gnosis Checkpointz's transport failure (source 0), so
the quorum is DAppNode and PublicNode. PublicNode's head had already finalized
the next epoch (1987985, another root) when it answered, so its vote rests on
the requested block root's own `finalized` flag: the worker's historical
branch, as `gnosis-recovery-2026-09` captured it for 3.0.x. (DAppNode's head
was still at the requested checkpoint, so its slots history isn't asked for;
unit tests cover that path.) It took ten tries 20 seconds apart to catch a head
one epoch ahead; most captures see the same epoch at every source.

`checkpoint-verifier-worker.test.js` replays them offline with the real WASM
and the capture clock: each verifies, the worker asks the prover exactly as
`capture.json` recorded, and corrupted, wrong-chain, stale, legacy v2 and
malformed proofs are refused. They replace the 3.0.x captures there. Only the
two ordinary September captures, `colibri-v3-2026-09/captures/mainnet` and
`gnosis`, are still replayed, as rejection controls: they carry ZK sync proofs
from the provers' retired guest program, which 3.2.5 refuses
(`CHECKPOINT_MISMATCH`; 3.0.3 still verifies them). The September outage
capture, `gnosis-recovery-2026-09/capture/`, is replaced by `gnosis-outage` and
no longer replayed.

To capture again, from the repository root, into new directories:

```sh
node docs/audits/evidence/colibri-3.2.5-wasm-2026-12/capture.cjs 1 /tmp/c/mainnet
node docs/audits/evidence/colibri-3.2.5-wasm-2026-12/capture.cjs 100 /tmp/c/gnosis
node docs/audits/evidence/colibri-3.2.5-wasm-2026-12/capture.cjs 100 /tmp/c/gnosis-outage 0
```

## What changed with the package

- `_c4w_get_current_version_number()` on the shipped 3.2.5 WASM returns
  197125 (3.0.3: 196611), which is what `colibri-runtime.js` encodes from the
  package version; `colibri-runtime.test.js` now reads it from the WASM.
- `zk_proof: true` also sets `VERIFY_FLAG_ACCEPT_ZK_PROOF` (bit 12) in 3.2.5's
  JS client; without it the verifier refuses ZK sync data. Both the
  checkpoint worker and the chain-data/ENS worker ask for ZK proofs.
- 3.2.5 refreshes the fork schedule from a beacon API
  (`/eth/v1/config/fork_schedule`) before a proofable or local read, and
  overlays it on the built-in fork table. Freedom keeps the table built in:
  both workers set `skip_fork_schedule` (bit 13), as freedom-colibrid does on
  integration. In the ENS worker the refresh would otherwise go to the
  package's built-in public beacon APIs, unverified; the checkpoint worker's
  fetch would refuse it anyway.
- The no-local-proving stop (#1059) still holds: the RPC context's runtime
  signature, the prover modes (remote 1, proxy 3) and `MethodType.PROOFABLE`
  are unchanged, and `c4w.wasm` still falls back to a local prover when a
  remote proof fails (`rpc_handle_remote_proof`). 3.2.5's C core adds its own
  stop, `VERIFY_FLAG_NO_LOCAL_FALLBACK` (bit 14), which its JS client never
  sets; the runtime now sets it on every remote and proxy context, so the stop
  also holds when a context asks for something (the fork schedule) before
  the proof. `colibri-no-local-proving.test.js` runs both cases on the real
  WASM.
- `decodeProof` now throws on a rejected proof instead of returning nothing;
  the checkpoint worker already maps a decode failure to
  `CHECKPOINT_UNAVAILABLE`.
- The WASM trap and its recovery: an unknown-hash
  `eth_getTransactionReceipt` against the mainnet prover still ends in
  "memory access out of bounds" after about 5 s; the runtime retires the
  instance and the next read (`eth_blockNumber`) succeeds on a fresh one. The
  `--wasm-enforce-bounds-checks` note stays as written. The WASM's own stack
  (`STACK_SIZE=1048576` in upstream's emscripten build) is unchanged.
- The defaults for chains 1 and 100 (RPCs, beacon APIs, provers,
  checkpointz) are unchanged; the new defaults are for L2s Freedom doesn't
  ask Colibri about. A `checkpointz` request no longer falls back to the
  prover.

## In the app

The real app, launched from source on a new scratch profile through Playwright
without `FREEDOM_TEST_MODE` (official Myotis 0.1.18 addon, whose built-in
anchor is stale, Ant, IPFS, Radicle and Tor off), macOS arm64, Electron
45.2.1, 2026-12-23:

| | Ethereum | Gnosis |
| --- | --- | --- |
| This change (3.2.5) | `STALE_ANCHOR`, "Updating sync checkpoint…", "Checkpoint verified. Restarting sync…", ready after 29.8 s; slot 15933664, root `0xb749247a…75294a7c` | the same, ready after 13.8 s; slot 31807056, root `0x3db459b8…ec79433c` |
| `main` before it (3.0.3) | `STALE_ANCHOR`, blocked after 3.8 s: "Checkpoint could not be verified. Sync is paused." | blocked after 4.5 s, the same message |

With the change, `vitalik.eth` then resolved through Myotis (content and
address, `trust.method` `myotis`), and the address bar's trust popover read
"ENS resolution verified", "Verified by: Myotis light client". Before it, the
same lookup fell back to the RPC quorum ("Verified by: 2 of 3 public RPCs").

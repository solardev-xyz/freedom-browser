# Colibri 3 recovery qualification — 18 September 2026

Freedom pins `@corpus-core/colibri-stateless` 3.0.0. This release changes the
proof wire format and ZK guest; a v3 verifier cannot consume the v2 proofs
previously requested by the recovery worker. Manual requests now advertise the
installed verifier's encoded client version through the existing WASM runtime
wrapper. The required quorum, proof verification, freshness, checkpoint binding,
and Myotis ABI 26 import policy are unchanged. Native Colibri remains disabled.

## Offline fixtures

`captures/mainnet` and `captures/gnosis` contain public SSZ proofs, each
authority's actual HTTP response body/status, and the resulting authenticated
checkpoint. The manifest records Colibri's version, the outgoing proof request,
capture time and proof SHA256. No user profile, credential, wallet or private
address is involved. The original v2 captures remain historical evidence and
are also used as rejection controls. Since 3.2.5 these 3.0.0 captures are
rejection controls too, and the positive replays use `captures-3.2.5/` (see
the 3.2.5 section).

`checkpoint-verifier-worker.test.js` restores the capture clock and runs the
real pinned WASM in a fresh process. It verifies both fixtures and rejects
corrupted proofs, wrong-network evidence, stale proofs, legacy v2 proofs and
malformed responses. Separate policy tests retain quorum disagreement,
unavailability, finality, request-boundary, cancellation and retry coverage.
Replay makes no network requests. Wrong-chain controls deliberately replay the
same wrong-network metadata at the other chain's endpoints, so a missing
fixture cannot be mistaken for a successful chain-binding check.

To capture new evidence, run from the repository root with a new output path:

```sh
node docs/audits/evidence/colibri-v3-2026-09/capture.cjs 1 /private/tmp/new-mainnet-capture
node docs/audits/evidence/colibri-v3-2026-09/capture.cjs 100 /private/tmp/new-gnosis-capture
```

The capture script calls the production worker without replacing its runtime
or changing its request. Keep successful fixtures only after reviewing their
proof hash, version and actual quorum provenance.

## Live and application checks

- Both strict native recovery campaigns passed with official Myotis 0.1.10 /
  ABI 26, Colibri 3.0.0, Electron 44.4.1 and Node 24.21.0 on macOS arm64.
  Ethereum completed in 84.9 seconds and Gnosis in 21.8 seconds. Both observed
  native `STALE_ANCHOR`, obtained a quorum-verified replacement, served verified
  account reads, stopped, restarted the same authenticated generation, served
  another verified read, and confirmed final stops. All four reads had valid
  peer, BLS and beacon-chain proof flags. Ethereum had two bounded caller
  timeouts before its successful reads; Gnosis had none. No snapshots
  were produced: these runs qualify checkpoint rebootstrap, not snapshot restore.
  All four active/unknown ownership rejection controls passed.
  [The summary](live-summary.json) records source/artifact hashes and outcomes.
  Those `sourceSha256` digests record the tree the campaign ran on, PR #386 at
  `9deb49d8` (2026-09-19), and are not rewritten afterwards. The review fix
  `6a257d69` later changed two of the attested files without re-running the
  campaign: `src/main/ens/colibri-runtime.js` (stricter client-version parse;
  same encoded value 196608 for the pinned 3.0.0, re-derived from the WASM's
  `_c4w_get_current_version_number()`) and this directory's `electron-main.cjs`
  (the harness now reports failed runs on any host). Check the digests against
  `9deb49d8`, not against `main`.
- All 297 focused Myotis and Colibri runtime tests passed across eight suites.
- Both production checkpoint workers verified live Ethereum and Gnosis proofs
  from an ASAR archive under Electron 44.4.1 on macOS arm64.
- The real ENS suite passed all six scenarios: contenthash, address, reverse
  lookup, verified missing-name revert, CCIP-Read and repeated cached lookups.
  Run with `NODE_OPTIONS=--experimental-vm-modules ENS_COLIBRI_E2E=1 npm test -- -- --runInBand src/main/__tests__/integration/colibri-e2e.test.js`.
  The VM-module flag is required; without it the normal fallback can return
  RPC-quorum results, which correctly fail the suite's Colibri-specific assertions.
- Electron UI harness: 11 ENS/settings tests passed; two optional live ENSv2
  content checks were skipped. This is separate from cryptographic verification.
- Full unit run: 242 suites passed, five skipped, two failed; 5,102 tests passed,
  28 skipped, three failed. The failures reproduce on unchanged main with the
  same test environment: two platform-dependent shortcut assertions in
  `settings-store.test.js`, and the local-Anvil Safe orchestration test that
  omits the now-required chain ID. These do not load the Colibri verifier.
- Lint passes. Existing formatting warnings in package.json and three touched
  test/worker files also reproduce on main; unrelated formatting is retained.

The `electron-main.cjs` harness uses the real manager, official Myotis 0.1.10
addon and supervisor, and fresh isolated directories. It seeds authentic
historical root/slot values with **synthetic persisted verification metadata**
solely to exercise staleness. The seeded native API marker is ABI 26; otherwise
the product correctly migrates the older ABI 25 record to a bundled generation
and the run does not exercise Colibri recovery. Success requires an observed
stale-anchor event, a schema-v2 quorum-verified replacement, verified account
reads before and after restarting the same generation, and confirmed stops.
Active and unknown ownership records must also block startup.

After `MYOTIS_DOWNLOAD_TARGET=darwin-arm64 npm run myotis:download` and
`npm run myotis:build-supervisor`, run with this checkout's Electron executable:

```sh
node_modules/electron/dist/Electron.app/Contents/MacOS/Electron \
  docs/audits/evidence/colibri-v3-2026-09/electron-main.cjs \
  "$PWD" /private/tmp/new-recovery-run 100 300
```

Use an existing empty run directory and chain ID 1 or 100. No personal profile
is opened and no transaction is sent; all node state and results stay in that
directory. The historical review-fixed harness alone is insufficient because
it did not require a verified replacement checkpoint in its success condition.

These checks do not qualify signed installers, other operating systems, native
Colibri, or long-duration network availability.

## 3.0.1 re-validation — 7 October 2026

Freedom now pins 3.0.1. The package changes only `c4w.js`, `c4w.wasm` and the
native prebuilds; `package.json` exports, the `node` conditional export and the
`C4_DISABLE_NATIVE` escape hatch are unchanged. `c4w.wasm` is `86c981e7…`,
1371514 bytes (3.0.0: `d5d9f3d9…`, 1364256). The verifier-relevant upstream
changes are lazy-fetching the verified EVM header for `eth_call`
(corpus-core/colibri-stateless#392), caching light-client updates only once
finality is proven (#393) and rejecting a short light-client update list (#394).
#390 also touches the shared `eth_call` verifier and EVM code
(`verify_call.c`, `call_evmone.c`, `call_ctx.c`, `verify_simulate.c` and the
evmone C wrapper) to add two opt-in `colibri_simulateTransaction` flags
(`state_values`, `positions`). Both default off and Freedom sets neither, but
a regression in `eth_call` verification after 3.0.1 should be checked against
#390 as well as #392. The rest of the release is the explainer and playground.

- `_c4w_get_current_version_number()` on the shipped 3.0.1 WASM returns 196609,
  which is what `colibri-runtime.js` encodes from the package version.
- The offline fixtures above, captured on 3.0.0, still verify on 3.0.1, and
  every rejection control still rejects (`checkpoint-verifier-worker.test.js`,
  73 tests).
- `capture.cjs` (with its version assertion pointed at 3.0.1, not committed)
  verified live Ethereum (slot 15380480) and Gnosis (slot 30479536) checkpoints
  through the production worker against a three-authority quorum, advertising
  client version 196609. Those captures were not kept as fixtures.
- The real ENS suite passed all six scenarios.
- Linux x64, Node 24.21.0. The native Myotis recovery campaigns on macOS arm64
  were not re-run.

## 3.0.2 re-validation — 7 October 2026

Freedom now pins 3.0.2. The package changes only `c4w.wasm` and the native
prebuilds (and its own version field); `c4w.js`, the `package.json` exports,
the `node` conditional export, the `C4_DISABLE_NATIVE` escape hatch and the
MIT `LICENSE` are unchanged. `c4w.wasm` is `d84bac79…`, 1371569 bytes (3.0.1:
`86c981e7…`, 1371514). The one upstream change is
corpus-core/colibri-stateless#395 in `header_cache.c`: a header-only update
freed a cached execution body but kept the pointer, so the next one freed it
again. In the WASM build that corrupted the heap — repeated `eth_getLogs`
eventually trapped in `free`, and receipts then failed with a sticky
`invalid merkle root!`. That is the same instance-poisoning symptom
`colibri-runtime.js` recovers from by replacing the WASM instance after a
trap; the recovery stays, since #395 removes one cause, not the trap path.

- `_c4w_get_current_version_number()` on the shipped 3.0.2 WASM returns 196610,
  which is what `colibri-runtime.js` encodes from the package version.
- The offline fixtures above, captured on 3.0.0, still verify on 3.0.2, and
  every rejection control still rejects (`checkpoint-verifier-worker.test.js`
  and `colibri-runtime.test.js`, 83 tests).
- `capture.cjs` (with its version assertion pointed at 3.0.2, not committed)
  verified live Ethereum (slot 15381472) and Gnosis (slot 30481920) checkpoints
  through the production worker against a three-authority quorum, advertising
  client version 196610. Those captures were not kept as fixtures.
- The real ENS suite (`ENS_COLIBRI_E2E=1`) passed all six scenarios, and the
  live `test-e2e/live/eth-sites.spec.js` cold start (ENS, WNS and GNS sites
  rendered in the real Electron main process, native addon still disabled)
  passed on Electron 44.7.0.
- Linux x64, Node 24.21.0. The native Myotis recovery campaigns on macOS arm64
  were not re-run.

## 3.0.3 re-validation — 30 October 2026

Freedom now pins 3.0.3. `c4w.wasm` is `3244888b…`, 1372803 bytes (3.0.2:
`d84bac79…`, 1371569), and `c4w.js` changes only where the emscripten glue
follows the new WASM (constant offsets, import names). The other JS files and
type declarations change only their copyright line; the `package.json` exports,
the `node` conditional export, `prebuilds/` for the same five platforms and the
`C4_DISABLE_NATIVE` escape hatch are unchanged, so `colibri-runtime.js` keeps
disabling native. Two upstream changes reach the shipped WASM:

- corpus-core/colibri-stateless#407: outside PAP, an `eth_call` that reads or
  writes a storage slot missing from the proof now fails instead of verifying
  as zero. Empty storage roots and accounts created in the same transaction
  still read as zero. This is the verifier every ENS content-hash lookup goes
  through, so a prover that omitted a slot used to yield a verified zero.
- corpus-core/colibri-stateless#403: the `op_zstd` wrapper compiled into every
  binding, the WASM included, carried a PolyForm-Noncommercial-1.0.0 header
  (#401). It is MIT now, so the whole package is MIT.

Checks:

- `_c4w_get_current_version_number()` on the shipped 3.0.3 WASM returns 196611
  (3.0.2: 196610), which is what `colibri-runtime.js` encodes from the package
  version.
- The offline fixtures above, captured on 3.0.0, still verify on 3.0.3, and
  every rejection control still rejects (`checkpoint-verifier-worker.test.js`,
  `colibri-runtime.test.js` and the rest of `src/main/ens`, 772 tests).
- `capture.cjs` (with its version assertion pointed at 3.0.3, not committed)
  verified live Ethereum (slot 15542688) and Gnosis (slot 30868768) checkpoints
  through the production worker against a three-authority quorum. Those
  captures were not kept as fixtures.
- The real ENS suite (`ENS_COLIBRI_E2E=1`) passed all six scenarios, including
  the `.box` CCIP-Read lookup that ends in a proven `eth_call`, and the live
  `test-e2e/live/eth-sites.spec.js` cold start (ENS, WNS and GNS sites rendered
  in the real Electron main process, native addon still disabled) passed on
  Electron 45.1.0.
- Linux x64, Node 24.22.1. The native path (`C4_DISABLE_NATIVE` unset) and the
  macOS native Myotis recovery campaigns were not re-run.

## 3.2.4 re-validation — 17 December 2026

Freedom now pins 3.2.4. `c4w.wasm` is `799475c7…`, 1454971 bytes (3.0.3:
`3244888b…`, 1372803). The registry tarball's sha512 matches the lockfile,
its `gitHead` is upstream's `v3.2.4` tag (`1c5aad13`), it was published by
the same maintainer as 3.0.3 (`scorpus`) without npm provenance (as before),
and it has no dependencies and no install script. The `package.json` exports,
the `node` conditional export, `prebuilds/` for the same five platforms and
`runtime_node.js`'s `C4_DISABLE_NATIVE` check are unchanged, so
`colibri-runtime.js` keeps disabling native. `LICENSE` is byte-identical MIT.
The JS adds a chain-config hook (`configureChain`), L1/L2 RPC routing in
`http.js` and default endpoints for L2s Freedom does not configure, and now
sets `VERIFY_FLAG_ACCEPT_ZK_PROOF` from `zk_proof`. Verifier changes that
reach Freedom's reads (re-read in the upstream source between `v3.0.3` and
`v3.2.4`):

- 3.1.1: account reads, `eth_call` and block receipts compare the requested
  block number or hash with the proven header (`eth_check_requested_block`);
  a missing block, `pending` and `earliest` are rejected. The router still
  asks for account reads only at `latest` (appending it when absent).
- 3.2.1: `safe` and `finalized` need a finality proof (`c4_verify_block`).
  `eth_blockNumber` has no block parameter in `eth_block_tag_index`, so its
  args[0] is still matched with any proven block; the router keeps asking it
  only without params. `check_hex` no longer passes `0X10` or `1x10`.
- 3.2.3 (corpus-core/colibri-stateless#463): ZK sync data is accepted only
  with `VERIFY_FLAG_ACCEPT_ZK_PROOF` and is always anchored against
  checkpointz, not only beyond the weak subjectivity period.
- Unchanged and re-checked: the remote-proof error still falls back to local
  proving (`colibri_common.c:589-596` at `v3.2.4`, still stopped by `refuseLocalProving`),
  unproofable methods and tags still go to a public RPC, the PAP `eth_call`
  still runs code fetched without a code-hash check (#1076 stands), the PAP
  receipt lookup still does not compare the transaction hash, and
  `eth_maxPriorityFeePerGas` is still a hard-coded 1 gwei.

Checks:

- `_c4w_get_current_version_number()` on the shipped 3.2.4 WASM returns 197124
  (3.0.3: 196611), which is what `colibri-runtime.js` encodes.
- The offline fixtures above, captured on 3.0.0, still verify on 3.2.4, and
  every rejection control still rejects (`checkpoint-verifier-worker.test.js`
  and `colibri-runtime.test.js`, 83 tests; `src/main/ens`, `src/main/myotis`
  and `src/main/networks`, 1807 tests). `colibri-runtime.test.js` passed with
  `FREEDOM_COLIBRI_TRAP_PROBE_REQUIRED=1` under Electron 45.8.1 (runtime
  `wasm`).
- **`capture.cjs` failed on both chains, on 3.2.4 and on 3.0.3 alike**
  (`CHECKPOINT_MISMATCH`). The hosted provers report
  `v3.2.4-52-ge214dd4b`, which includes corpus-core commit `9401bc54`
  (2026-12-16): ZK sync data goes only to clients from 3.2.5 on. For the
  worker's request (empty client, `zk_proof: true`, version 197124 or 196611)
  `mainnet1` and `gnosis` now return a proof without `sync_data`, so the
  verifier bootstraps itself and first asks checkpointz for
  `/eth/v1/beacon/states/head/finality_checkpoints`. The worker admits only
  the quorum-checked `/eth/v1/beacon/blocks/<slot>/root` and refuses it.
  Myotis checkpoint recovery is therefore unavailable against the hosted
  provers on any shipped Freedom until the worker gains a quorum-checked
  bootstrap path or a 3.2.5 client is pinned; the bump neither causes nor
  fixes this.
- The colibri worker's own service and client config, with fresh in-memory
  storage, verified every read the router sends to Colibri on mainnet and
  Gnosis against the hosted provers: `eth_blockNumber`,
  `eth_getBlockByNumber` at `latest` (with and without transactions) and at
  a number, `eth_getBlockByHash`, `eth_getTransactionByHash`,
  `eth_getTransactionReceipt`, `eth_getBalance`, `eth_getTransactionCount`
  and `eth_getCode`. 3.0.3 answered the same set. Those reads bootstrap from
  the package's default checkpointz, which this worker does not restrict.
- The live `test-e2e/live/eth-sites.spec.js` cold start (ENS, WNS and GNS
  sites rendered in the real Electron main process, native addon still
  disabled) passed on Electron 45.8.1.
- The real ENS suite (`ENS_COLIBRI_E2E=1`) passed all six scenarios once in
  four runs; the other runs failed one to three quorum-labelled lookups as
  `unverified`. Two runs on 3.0.3 failed the same way. Names never reach
  Colibri (#1076), so this is public-RPC quorum flakiness, not the verifier.
- Linux x64, Node 24.24.0. The native path (`C4_DISABLE_NATIVE` unset), the
  macOS native Myotis recovery campaigns and the Electron recovery harness
  were not re-run.

## 3.2.5 re-validation — 22 December 2026

Freedom now pins 3.2.5 (published 2026-12-21). `c4w.wasm` is `c9c04133…`,
1465263 bytes (3.2.4: `799475c7…`, 1454971). The registry tarball's sha512
matches the lockfile, its `gitHead` is upstream's `v3.2.5` tag (`68ccb831`),
it was published by the same maintainer as 3.2.4 (`scorpus`) without npm
provenance (as before), and it has no dependencies and no install script. The
`package.json` exports, the `node` conditional export, `prebuilds/` for the
same five platforms and `runtime_node.js`'s `C4_DISABLE_NATIVE` check are
unchanged, so `colibri-runtime.js` keeps disabling native. `LICENSE` is
byte-identical MIT. The JS adds `set_fixed_time` and `skip_fork_schedule`,
passes the latest-block age to the C core instead of a timestamp, reports why
`decode_proof` rejects a proof, stops asking the prover for checkpointz
answers, and lists more default beacon and checkpointz hosts for L2s Freedom
does not configure. No new `process.env` access or dynamic code loading.

Verifier changes (re-read in the upstream source between `v3.2.4` and
`v3.2.5`):

- The ZK sync guest is rotated and bound to its own program identity
  (corpus-core/colibri-stateless#405, #485, #486). 3.2.5 pins the new
  program: a proof from the old guest fails with
  `unregistered zk program hash!`. That is why the hosted provers send ZK sync
  data only to 3.2.5 clients (see the 3.2.4 section).
- #404 checks the weak subjectivity period before it stores a sync committee,
  and now verifies a bootstrap's committee branch. #478 rejects duplicate or
  skipped light-client update periods and accepts ZK sync data only with a
  `CheckpointProof` anchor.
- #472 adds a fork-schedule refresh: before a read, the RPC context fetches
  `/eth/v1/config/fork_schedule` from the package's built-in beacon APIs, then
  the prover, and lets the answer override the compiled fork epochs. That
  contacts hosts the user never configured, which #1059 rules out, and the
  first request of a read is then no longer the prover request
  `refuseLocalProving` watches for. `colibri-worker.js` sets
  `skip_fork_schedule`, so reads ask the prover only, as at 3.2.4
  (`colibri-no-local-proving.test.js` pins this). The checkpoint worker's
  `verifyProof` never makes that request.
- The `"latest"` freshness bound is computed in the C core from the time the
  request started; the bound Freedom sets (`max_latest_age_seconds: 60`) is
  unchanged.
- Unchanged and re-checked: every Colibri behaviour the router and resolver
  comments cite still holds; only `colibri_common.c`'s local-proving fallback
  moved, to lines 817-831. 3.2.5 adds `VERIFY_FLAG_NO_LOCAL_FALLBACK` in the C
  core, but the JS config can't set it, so `refuseLocalProving` stays.

Checks:

- `_c4w_get_current_version_number()` on the shipped 3.2.5 WASM returns 197125
  (3.2.4: 197124), which is what `colibri-runtime.js` encodes.
- **`capture.cjs` passed on both chains**: Ethereum slot 15922464 (sigp,
  EthStaker, ChainSafe) and Gnosis slot 31780223 (gnosischain, DAppNode,
  PublicNode). With client version 197125 the provers send ZK sync data again,
  and Colibri's only checkpointz request is `/eth/v1/beacon/blocks/<slot>/root`,
  which the worker answers from its quorum. This fixes
  [#1541](https://github.com/solardev-xyz/freedom-browser/issues/1541). Its
  version assertion now reads 3.2.5, and these captures are kept as fixtures
  in `captures-3.2.5/`.
- The offline fixtures in `captures/`, captured on 3.0.0, no longer verify:
  their ZK proofs come from the old guest. They stay as historical evidence,
  and `checkpoint-verifier-worker.test.js` now replays them as a rejection
  control. The positive replays use `captures-3.2.5/`, and the Gnosis
  Checkpointz-offline replay uses
  `../gnosis-recovery-2026-09/capture-3.2.5/`, captured live the same day with
  that script's injected outage of `checkpoint.gnosischain.com`. Every other
  rejection control still rejects (`checkpoint-verifier-worker.test.js`, 73
  tests).
- `colibri-runtime.test.js` passed with `FREEDOM_COLIBRI_TRAP_PROBE_REQUIRED=1`
  under Electron 45.8.1 (runtime `wasm`).
- The colibri worker's own service and client config, with fresh in-memory
  storage, verified every read the router sends to Colibri on mainnet and
  Gnosis against the hosted provers (the same set as at 3.2.4). Besides the
  prover, the only request was the ZK anchor's
  `/eth/v1/beacon/blocks/<slot>/root` to the package's first default
  checkpointz host, as before.
- The live `test-e2e/live/eth-sites.spec.js` cold start passed on Electron
  45.8.1, on the second run; the first stopped at `meinhard.wei`, a WNS name
  resolved by RPC quorum, which never reached Colibri.
- The real ENS suite (`ENS_COLIBRI_E2E=1`) passed all six scenarios.
- Linux x64, Node 24.24.0. The native path (`C4_DISABLE_NATIVE` unset), the
  macOS native Myotis recovery campaigns and the Electron recovery harness
  were not re-run.

## Seeded recovery — 22 December 2026

When the prover sends no sync data at all, the checkpoint worker now seeds
the Colibri client with a checkpoint the quorum endorses (`trusted_checkpoint`,
corpus-core/colibri-stateless#496) instead of failing as in #1541. The trust
model is in `docs/myotis-process-isolation.md`.

`capture.cjs <chain> <dir> --no-zk-sync` makes the worker's first proof request
advertise 3.2.4's client version (197124). The hosted provers then send no
sync data, as they do for every client below 3.2.5, and the worker takes the
seeded path. Nothing else changes. `captures-seeded/` holds both proofs
(`no-sync-proof.ssz`, then the seeded `proof.ssz`), every authority response
and the manifest with both requests.

- Live, both chains passed seeded: Ethereum slot 15922528 (sigp, EthStaker,
  ChainSafe) and Gnosis slot 31780384 (gnosischain, DAppNode, PublicNode).
  The seeded request was `{"method":"eth_getBlockByNumber","params":["latest",false],"version":197125,"c4":"0x02<root>"}`,
  and the bootstrap came back for exactly that root. The ZK path, run
  seconds later on the same code, ended at the same slot and root on both
  chains.
- The worker asked only the endpoints it asked before: one
  `finality_checkpoints` read to propose the slot, then each voter's
  `blocks/<slot>/root` and `finality_checkpoints`. Colibri asked for nothing
  on the seeded path.
- With the real 3.2.5 WASM, the captured seeded proof verifies only from its
  own root: seeded with another root, Colibri fails with `Bootstrap header
  blockhash does not match trusted checkpoint`; unseeded, with `bootstrap data
  found, but no checkpoint set!`. Neither attempt made a request.
- `checkpoint-verifier-worker.test.js` replays both captures with the real
  WASM. A flipped byte in a committee key or in the committee branch, a
  quorum that endorses another root, a seeded answer without a bootstrap and
  a two-minute-old replay are each rejected. The bootstrap's execution header
  is neither checked by Colibri nor used by the worker; a flipped byte there
  still verifies, and is not a control.

# License Audit Report for Freedom Browser

**Intended License:** MPL-2.0 (Mozilla Public License 2.0)
**Audit Date:** 2026-10-31
**Baseline:** `0.8.8`
**Auditor:** Automated analysis, re-derived from the installed tree

> **DISCLAIMER:** This is a practical engineering audit, not legal advice. For final licensing decisions, consult a qualified attorney.

> **What changed in this revision.** Re-derived for the 0.8.8-rc.1 cut against the installed tree. The production walk below went from 273 to 388 unique `name@version` entries. The same walk over a v0.8.7 install counts 113 package names that are new in 0.8.8, almost all of them the agent's npm stack: `@earendil-works/pi-coding-agent` 1.0.2 and its siblings (MIT), the model provider SDKs `openai`, `@google/genai` and `@aws-sdk/client-bedrock-runtime` with its `@aws-sdk/*`/`@smithy/*` helpers (Apache-2.0) and `@anthropic-ai/sdk` (MIT), `@phala/dcap-qvl` 0.6.5 (Apache-2.0), `protobufjs` (BSD-3-Clause) and `pdfjs-dist` 6.3.289. Every one declares a licence; none is GPL or AGPL by its licence field, the new licence families are `Unlicense` (`fast-sha256`) and `BSD-2-Clause` (`webidl-conversions`), and no new Apache-2.0 package ships a `NOTICE` file. Reading inside the packages found what the licence fields hide: `pdfjs-dist` shipped **GPL-2.0 Liberation Sans 1.x fonts**, and its optional dependency `@napi-rs/canvas` packaged a Skia addon Freedom never loads. Per the maintainer's decision in [#962](https://github.com/solardev-xyz/freedom-browser/issues/962) both are now left out of the package (_pdfjs-dist_ below), Liberation Sans 2.1.5 (OFL-1.1) ships in `src/renderer/assets/pdf-fonts/` instead, and `NOTICES` attributes pdfjs-dist's remaining bundled parts. Shipped components that moved since 0.8.7, each licence re-read at the version being shipped: npm `electron` 44.7.0 → 45.2.1 (MIT), `@ghostery/adblocker` 2.18.2 → 2.20.3 (MPL-2.0), Ethersphere's Swarm JavaScript client 13.1.0 → 13.2.0 (BSD-3-Clause; removed since, see below), `@ledgerhq/hw-app-eth` 7.10.0 → 7.11.1 (Apache-2.0), `@safe-global/protocol-kit` 8.0.7 → 8.0.11 (MIT), `@x402/core` and `@x402/evm` 2.28.0 → 2.29.0 (Apache-2.0), `electron-updater` 6.8.9 → 6.8.11 (MIT), `@corpus-core/colibri-stateless` 3.0.2 → 3.0.3 (MIT; up to 3.0.2 its WASM compiled in an `op_zstd` wrapper marked PolyForm-Noncommercial, which 3.0.3 relicenses to MIT, corpus-core/colibri-stateless#403); bundled Ant v0.5.61 → v0.5.77 and freedom-ipfs v0.4.5 → v0.4.6 (`MIT OR Apache-2.0`, license files unchanged across the range), Myotis v0.1.14 → v0.1.18 (see the dated updates below). Arti 2.7.0 and libradicle 0.8.0 did not move. whisper.cpp and the Codex Windows sandbox are new in this cycle and were recorded when they landed.
>
> **integration/rust-core, on merging 0.8.8 (2026-11-05):** on this branch the vault and identity run in freedom-cored, so `@metamask/browser-passworder`, `@scure/bip39` and `micro-key-producer` are dev dependencies (only the legacy identity tests use them). With the transitive packages only they reached, among them the MPL-2.0 `@ethereumjs/{rlp,tx,util}`, they leave the production walk: 28 `name@version` entries, from 388 to 360 (MIT 21, ISC 2, MPL-2.0 3, Apache-2.0 1, 0BSD 1). freedom-cored and freedom-ipfsd join the shipped binaries (_freedom-cored_ and _freedom-ipfsd_ below).
>
> **integration/rust-core, freedom-radicled (2026-11-08):** freedom-radicled `radicled-v0.1.0`, the Radicle service, joins the shipped binaries, though nothing runs it yet (_freedom-radicled_ below). Its license is freedom-core's, still to be chosen. It is the first shipped binary whose notices name an LGPL library without a linking exception: libgit2 1.9.6 bundles LibXDiff (LGPL-2.1-or-later). libgit2 itself is GPL-2.0 under libgit2's linking exception. It also links one MPL-2.0 crate, `colored` 2.2.0. `NOTICES` names the exact source of each, and freedom-radicled's complete source for relinking.
>
> **integration/rust-core, freedom-ipfsd 0.4.1 and freedom-radicled 0.1.1 (2026-11-12):** both pins move to releases carrying freedom-core's dependency advisory fixes. `ipfsd-v0.4.1`'s `THIRD-PARTY-NOTICES` now names the C library its SQLite crate bundles, SQLite 3.54.1 (public domain), built from `libsqlite3-sys` 0.39.1's amalgamation; `ipfsd-v0.4.0` already linked one, SQLite 3.51.3 from `libsqlite3-sys` 0.37.0 (its binary's source ID says so), without its notices naming it. `NOTICES` names it now. Its other moves are permissive crates: hickory-net, hickory-proto and hickory-resolver 0.26.3 (beside 0.25.2), rustix 1.1.6, libp2p-quic 0.13.1, rusqlite 0.41.1, hashlink 0.12.2, and fastbloom, libm, prefix-trie and siphasher new. `radicled-v0.1.1` bundles the same C libraries as `radicled-v0.1.0` (libgit2 1.9.6, zlib 1.3.2, SQLite 3.49.1), and its crate moves are permissive too (hickory-proto 0.26.3, rustix 1.1.6, rand 0.10.3, chacha20 0.10.2 new; rand 0.9, getrandom 0.3, slab and futures-* gone). Each release's MPL-2.0 crate is the one before (attohttpc 0.30.1, colored 2.2.0), with the same `Cargo.lock` checksum, as are libgit2-sys's, and the Linux binaries need the same libraries, at most `GLIBC_2.17`.
>
> **integration/rust-core, freedom-radicled 0.1.2 (2026-11-13):** the pin moves to `radicled-v0.1.2`, which fixes a stall between a `node_info` read and a `rad.unseed` beside it (freedom-core #338). Only freedom-radicled's own code changed: its `Cargo.lock` differs from `radicled-v0.1.1`'s in the crate's own version line alone, and every archive's `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `radicled-v0.1.1`'s. So the C libraries (libgit2 1.9.6, zlib 1.3.2, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0) and the Linux binaries' needs (at most `GLIBC_2.17`) are as before.
>
> **integration/rust-core, freedom-ipfsd 0.4.2 (2026-11-13):** the pin moves to `ipfsd-v0.4.2`, which carries quinn-udp 0.5.16 for RUSTSEC-2026-0538 (freedom-core #355). Its `THIRD-PARTY-NOTICES` differs from `ipfsd-v0.4.1`'s there alone: quinn-udp 0.5.14 becomes 0.5.16 (MIT OR Apache-2.0), and windows-sys 0.60.2, windows-targets 0.53.5 and windows_x86_64_msvc 0.53.1 (MIT OR Apache-2.0) leave it, with their license texts' "Used by" lines following. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `ipfsd-v0.4.1`'s. So the C library (SQLite 3.54.1, from `libsqlite3-sys` 0.39.1), the MPL-2.0 crate (attohttpc 0.30.1, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before.
>
> **integration/rust-core, freedom-radicled 0.1.3 (2026-11-14):** the pin moves to `radicled-v0.1.3`, which carries three Radicle robustness fixes: a seed is dialled again after the transport (Arti) restarts (libradicle #37), and the node's calls that wait on its reactor are bounded by each request's deadline (freedom-core #340 and #363). Its `Cargo.lock` moves libradicle to `36b176bc` and Radicle Heartwood to `bef1fc97` with every third-party crate at the same version, and freedom-core's own path crates to 0.15.0. Its `THIRD-PARTY-NOTICES` differs from `radicled-v0.1.2`'s in libradicle's entry alone, because libradicle now ships its own license files (libradicle #35): its MIT text is libradicle's `LICENSE-MIT` ("Copyright (c) the libradicle contributors") in place of the vendored SPDX text, its Apache-2.0 attribution joins the shared `LICENSE-APACHE` text, and the vendored Apache-2.0 copy leaves the file. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `radicled-v0.1.2`'s. So the C libraries (libgit2 1.9.6, zlib 1.3.2, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`) are as before.
>
> **integration/rust-core, freedom-radicled 0.1.4 (2026-11-19):** the pin moves to `radicled-v0.1.4`, which carries libz-sys 1.1.33 and with it zlib 1.4, for RUSTSEC-2026-0544 (freedom-core #402). In its `Cargo.lock` that is the only third-party change (libz-sys 1.1.31 becomes 1.1.33), besides freedom-core's own path crates moving to 0.20.0; libradicle (`36b176bc`) and Radicle Heartwood (`bef1fc97`) are as before. Its `THIRD-PARTY-NOTICES` differs from `radicled-v0.1.3`'s in those versions alone: libz-sys 1.1.33 (MIT OR Apache-2.0) and zlib 1.4 (Zlib), built from libz-sys 1.1.33's copy, take the places of libz-sys 1.1.31 and zlib 1.3.2 in the crate and C-library lists and in the license texts' "Used by" lines; zlib's license text and libz-sys's are unchanged. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `radicled-v0.1.3`'s. So the other C libraries (libgit2 1.9.6, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before.
>
> **integration/rust-core, freedom-colibrid (2026-11-24):** freedom-colibrid `colibrid-v0.1.1`, the Colibri service (freedom-core design 0014), joins the shipped binaries, though nothing runs it yet: Colibri stays on the WASM workers (_freedom-colibrid_ below). Its license is freedom-core's, still to be chosen. Its `THIRD-PARTY-NOTICES` lists only permissive crates (no MPL-2.0, GPL or LGPL one) and the C and C++ libraries Colibri's verifier-only build compiles: Colibri 3.0.3's C core and trezor-crypto (MIT), Mbed TLS's `ripemd160.c`, blst 0.3.13, evmone 0.23.0 with EVMC and intx 0.15.0 (Apache-2.0, none of them with a `NOTICE` file). Its Linux binaries carry glibc's startup objects under glibc's linking exception, as freedom-ipfsd's and freedom-radicled's do, and Zig's LLVM libc++, libc++abi and libunwind (Apache-2.0 WITH LLVM-exception) for evmone's C++.
>
> **integration/rust-core, Colibri on freedom-colibrid alone (2026-11-24):** COL-6 (freedom-core design 0014) makes freedom-colibrid Colibri's only verifier and removes the WASM path, so `@corpus-core/colibri-stateless` 3.0.3 (MIT) is no longer a dependency: its `c4w.wasm` (1.37 MB, in `app.asar`) and its five platforms' native add-ons (7.2 MiB in `app.asar.unpacked`, which the app never loaded) leave the package. It had no dependencies of its own, so the production walk loses that one entry: from 360 to 359 (MIT 233 to 232). freedom-colibrid's own entry is unchanged: the crate of the same name it statically links is the Rust binding, listed in its `THIRD-PARTY-NOTICES`.
>
> **integration/rust-core, freedom-ipfsd 0.5.0 and freedom-radicled 0.2.0 (2026-11-27):** both pins move to the releases with the memory cap (freedom-core design 0010, #528): 2 GiB on Linux and Windows, none on macOS, and exit 71 when a native library runs out of memory. Both come from freedom-core `d1cab2fe`. In each `Cargo.lock` the only third-party moves are url 2.5.8 to 2.5.9 and form_urlencoded 1.2.2 to 1.2.3 (MIT OR Apache-2.0, RUSTSEC-2026-0592), besides freedom-core's own path crates moving to 0.29.0 and the git pins: freedom-ipfs `40df11b6` to `8083b764` in both, and libradicle `36b176bc` to `6a991c4d` in freedom-radicled (Radicle Heartwood stays at `bef1fc97`). Each release's `THIRD-PARTY-NOTICES` differs from the one before (`ipfsd-v0.4.2`'s, `radicled-v0.1.4`'s) in those two crates' versions alone, in the crate list and in the license texts' "Used by" lines. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to the previous release's. So the C libraries (SQLite 3.54.1 in freedom-ipfsd; libgit2 1.9.6, zlib 1.4 and SQLite 3.49.1 in freedom-radicled), the MPL-2.0 crates (attohttpc 0.30.1 and colored 2.2.0, with the same `Cargo.lock` checksums, as is libgit2-sys's) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before.
>
> **integration/rust-core, the Ledger on freedom-cored alone (2026-11-28):** LDG-3's last step (freedom-core design 0016) makes freedom-cored's device lane the only way Freedom drives a Ledger, and removes main's hw-app-eth path, so `@ledgerhq/hw-app-eth` 7.11.1 and `@ledgerhq/hw-transport-node-hid` 6.33.5 (Apache-2.0) are no longer dependencies, nor are the `axios` overrides that held hw-app-eth's `axios`. The HID layer main keeps (`src/main/wallet/ledger/hid-host.js`) uses `@ledgerhq/hw-transport-node-hid-noevents` 6.36.0 (Apache-2.0, no `NOTICE` file) and `node-hid` 2.1.2 (MIT OR X11), which were already shipped through `@ledgerhq/hw-transport-node-hid` and are now direct dependencies at the same versions. With the packages only the removed two reached, the production walk loses 64 entries and gains none: from 359 to 295 (MIT 232 to 178, Apache-2.0 58 to 48). Among them are `axios` 1.21.0 and its helpers, `@ledgerhq/evm-tools`, `@ledgerhq/domain-service`, `@ledgerhq/types-live`, the `@ethersproject/*` 5.8.0 packages, `usb` 2.9.0 and `keccak` 3.0.4 with their native add-ons, `rxjs` and `react`.
>
> **integration/rust-core, Swarm on freedom-cored alone (2026-11-29):** the SWM plan's row 9.3 (freedom-core design 0015) leaves freedom-cored the only Swarm client, so Ethersphere's Swarm JavaScript client 13.2.0 (BSD-3-Clause) is no longer a dependency. `@ethersphere/core-sdk` 0.2.2 (BSD-3-Clause), which only that client brought in, stays as a dev dependency (test fixtures use its chunk helpers), and `cafe-utility` 34.0.0 and `isomorphic-ws` 5.0.0 (MIT) go with it. `zod` stays in the production walk through `@x402/core`, `@x402/evm` and others. So the production walk loses 4 entries and gains none: from 295 to 291 (MIT 178 to 176, BSD-3-Clause 17 to 15).
>
> **integration/rust-core, Radicle on freedom-radicled alone (2026-11-29):** freedom-core design 0008's rollback ends: the libradicle add-on (`libradicle.node`, MIT OR Apache-2.0) and its development rollback (`FREEDOM_RADICLE_BACKEND=addon`) are removed, so `resources/radicle-bin/` no longer ships and the add-on's `NOTICES` entry goes with it. libradicle's code, and Radicle Heartwood's, still ship inside freedom-radicled, statically linked and attributed in that binary's `THIRD-PARTY-NOTICES` (_freedom-radicled_ below). No npm package moves: the production walk is unchanged.
>
> **integration/rust-core, IPFS on freedom-ipfsd alone (2026-11-29):** freedom-core design 0007's step 9 removes the freedom-ipfs add-on (`freedom_ipfs_native.node`, MIT OR Apache-2.0) and its development rollback, so `resources/freedom-ipfs-node/` no longer ships and the add-on's `NOTICES` entry goes with it. freedom-ipfs's code still ships inside freedom-ipfsd, statically linked and attributed in that binary's `THIRD-PARTY-NOTICES` (_freedom-ipfsd_ below). No npm package moves: the production walk is unchanged.
>
> **integration/rust-core, Safes on freedom-cored alone (2026-11-29):** SAFE-3's removal step (freedom-core design 0016) makes freedom-cored's `safe.*` methods the only way Freedom runs a Safe, and removes main's own Safe path, so `@safe-global/protocol-kit` 8.0.11 (MIT) is no longer a dependency. The packages only it reached leave with it: `@safe-global/safe-deployments` 1.37.66, `@safe-global/safe-modules-deployments` 3.0.13 and `@safe-global/types-kit` 4.0.1 (all MIT, none with a `NOTICE` file). `viem`, `abitype` and `semver`, which protocol-kit also used, stay through their other dependents (`@x402/evm` among them). The production walk loses 4 entries and gains none: from 291 to 287 (MIT 176 to 172). `NOTICES` named none of the four, as their MIT licences don't ask for a notice beyond the package's own.
>
> **integration/rust-core, freedom-radicled 0.3.0 (2026-12-03):** the pin moves to `radicled-v0.3.0`, whose `rad.start` takes the inventory mode that "Don't announce what I seed" sends (freedom-core #560). It comes from freedom-core `5fc09612` (#569). In its `Cargo.lock` the only third-party moves are curve25519-dalek 5.0.0 to 5.1.0 (BSD-3-Clause, RUSTSEC-2026-0620, freedom-core #561; x25519-dalek 3 links it) and pin-project-lite 0.2.17 to 0.2.19 (Apache-2.0 OR MIT; 0.2.17 was yanked, #562), besides freedom-core's own path crates moving to 0.36.0 and the git pins: libradicle `6a991c4d` to `5ae6edcc` and Radicle Heartwood `bef1fc97` to `633bf00f`, at the same crate versions (libradicle 0.8.0, radicle 0.25.1). Its `THIRD-PARTY-NOTICES` differs from `radicled-v0.2.0`'s in those two crates' versions, in the crate list and in the license texts' "Used by" lines, and in one line of curve25519-dalek's BSD-3-Clause text, where 5.1.0's `LICENSE` adds "Copyright (c) 2025-2026 The Beneficial AI Foundation. All rights reserved."; nothing else changes. curve25519-dalek 4.1.3, which ed25519-dalek 2 and Heartwood's radicle-crypto link, stays as before. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `radicled-v0.2.0`'s. So the C libraries (libgit2 1.9.6, zlib 1.4, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0, with the same `Cargo.lock` checksum, as is libgit2-sys's) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before, and the Windows binary still imports no `winhttp.dll`.
>
> **integration/rust-core, freedom-cored 0.37.0 (2026-12-03):** the pin moves to `cored-v0.37.0`, from freedom-core `56824bd3` (#574): a folder's list in pieces (#559) and PRF-7's key-store helper with its Linux (Secret Service) and Windows (DPAPI) backends. Its `THIRD-PARTY-NOTICES` lists 50 crates more than `cored-v0.36.0`'s (190 against 140), the Secret Service client and its D-Bus stack among them (secret-service 5.2.0, MIT OR Apache-2.0; zbus 5.19.0, zvariant 5.15.1 and their helpers, MIT; the async-* and futures-* crates, Apache-2.0 OR MIT), each MIT, Apache-2.0 or both (unicode-ident 1.0.26 adds Unicode-3.0); no MPL-2.0, GPL or LGPL crate. curve25519-dalek moves from 5.0.0 to 5.1.0 (BSD-3-Clause, RUSTSEC-2026-0620, freedom-core #561). No C library is added (SQLite 3.54.1 as before), every archive carries that same file, and `THIRD-PARTY-NOTICES-rust-std.html` is byte-identical to `cored-v0.36.0`'s. The Linux binaries stay static (no `NEEDED` entry, no interpreter); the Windows binary's imports add `crypt32.dll` (DPAPI), a Windows system library, to `cored-v0.36.0`'s.
>
> **integration/rust-core, freedom-cored 0.38.0 (2026-12-03):** the pin moves to `cored-v0.38.0`, from freedom-core `f6caa8ba` (#579): Bee's keystore password in the OS key store, with the hand-off to antd and the adoption of #946's seal or `config.yaml`'s line (PRF-7g, PRF-7h). In its `Cargo.lock` only freedom-core's own path crates move (0.37.0 to 0.38.0), and `freedom-cored` now also links `fc-bee`, one of them; no third-party crate is added, removed or moved. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `cored-v0.37.0`'s, and every archive carries the same two files. The Linux binaries stay static (no `NEEDED` entry, no interpreter), and the Windows binary imports the same system libraries as `cored-v0.37.0`'s.
>
> **integration/rust-core, freedom-colibrid 0.2.0 (2026-12-04):** the pin moves to `colibrid-v0.2.0`, from freedom-core `b468fec5` (#592): on Windows each of its three processes relaunches itself under the restricted token (freedom-core design 0010, D4; #586), and `--data-dir` and `--lock-dir` must be absolute (#591). In its `Cargo.lock` only freedom-core's own path crates move (0.28.0 to 0.38.0), and `fc-sys` now also depends on `zeroize` 1.9.2, which the lock already had; no third-party crate is added, removed or moved. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `colibrid-v0.1.1`'s, and every archive carries the same two files. Colibri's C core is built from the same commit of solardev-xyz/colibri-stateless (`24d095198005e74bf3ed0a97d12d8fc7645aa93a`, which the tag's `services/freedom-colibrid/Cargo.toml` pins), so the C and C++ libraries are as before. The Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before; the Windows binary's imports add `advapi32.dll` (the restricted token and the ACLs), `user32.dll` (the window station and desktop) and `bcrypt.dll` (`BCryptGenRandom`), Windows system libraries, to `colibrid-v0.1.1`'s.
>
> **integration/rust-core, freedom-ipfsd 0.6.1 (2026-12-05):** the pin moves to `ipfsd-v0.6.1`, from freedom-core `73260896` (#600): on Windows, NAT64 discovery asks a placeholder DNS address (`fec0:0:0:ffff::1` to `::3`) only when the adapter that lists it is the one Windows routes it through (#598). In its `Cargo.lock` only freedom-core's own path crates move (0.38.0 to 0.39.0); no third-party crate is added, removed or moved, and freedom-ipfs stays at `8083b764`. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `ipfsd-v0.6.0`'s, so the C library (SQLite 3.54.1), the MPL-2.0 crate (attohttpc 0.30.1) and the binaries' needs are as before.
>
> **integration/rust-core, freedom-ipfsd 0.6.0 (2026-12-04):** the pin moves to `ipfsd-v0.6.0`, from freedom-core `1ac37a83` (#593): on Windows both its `serve` processes relaunch themselves under the restricted token (freedom-core design 0010, D4; #588), and `serve`'s `--data-dir` and `--lock-dir` must be absolute (#588). In its `Cargo.lock` the only third-party moves are snow 0.9.6 to 0.9.7 (Apache-2.0 OR MIT, RUSTSEC-2026-0626) and pin-project-lite 0.2.17 to 0.2.19 (Apache-2.0 OR MIT; 0.2.17 was yanked), both from freedom-core #562, besides freedom-core's own path crates moving (0.29.0 to 0.38.0); `fc-sys` now also depends on `zeroize` 1.8.2, which the lock already had, and freedom-ipfs stays at `8083b764`. Its `THIRD-PARTY-NOTICES` differs from `ipfsd-v0.5.0`'s in those two crates' versions alone, in the crate list and in the license texts' "Used by" lines. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `ipfsd-v0.5.0`'s. So the C library (SQLite 3.54.1), the MPL-2.0 crate (attohttpc 0.30.1, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before; the Windows binary's imports add `user32.dll` (the window station and desktop), a Windows system library, to `ipfsd-v0.5.0`'s.
>
> **integration/rust-core, freedom-cored 0.39.0 (2026-12-04):** the pin moves to `cored-v0.39.0`, from freedom-core `c4fa6c58` (#594): on Windows `serve` relaunches itself under the restricted token (freedom-core design 0010, D4; #589), and `serve`'s `--data-dir` and `--lock-dir` must be absolute (#589). In its `Cargo.lock` freedom-core's own path crates move (0.38.0 to 0.39.0), and the lock adds six crates (ipconfig 0.3.4, socket2 0.6.5, widestring 1.2.1, windows-registry 0.6.1, windows-result 0.4.1, windows-strings 0.5.1), all for the Windows dev-dependencies of `fc-service`'s restricted-token compatibility test (#580), which no binary links; no third-party crate moves or is removed. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `cored-v0.38.0`'s, and every archive carries the same two files. The Linux binaries stay static (no `NEEDED` entry, no interpreter); the Windows binary's imports add `user32.dll` (the window station and desktop) and `bcrypt.dll` (`BCryptGenRandom`), Windows system libraries, to `cored-v0.38.0`'s, and the restricted token's and the ACLs' calls (`CreateRestrictedToken`, `CreateProcessAsUserW`, `SetEntriesInAclW` and others) from `advapi32.dll`, which it already imported.
>
> **integration/rust-core, freedom-radicled 0.4.2 (2026-12-06):** the pin moves to `radicled-v0.4.2`, from freedom-core `0bfb290b` (#610): a dirty restart's cache rebuild loads each COB as heartwood's own load does, so a COB history heartwood leaves out is left out instead of quarantining the repository's cache (#604: libradicle `fd7b179f`, heartwood `b52de82d`), a dynamic main-network home whose `preferredSeeds` is empty dials the 14 shipped seeds, and `rad.connect_seeds` counts a seed only once its session is connected (#609: libradicle `ec0e9939`; solardev-xyz/libradicle#48 and #49); libradicle and heartwood are solardev-xyz's forks. In its `Cargo.lock` only freedom-radicled's own version line and the libradicle and heartwood git sources move (libradicle `0b4aedcf` to `ec0e9939` at the same crate version, 0.8.0; heartwood's 16 packages `2124367b` to `b52de82d` at the same versions); no crates.io crate is added, removed or moved, and libgit2 is the same fork commit. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `radicled-v0.4.1`'s (compared from the linux-amd64 archives, and every archive carries the same two files), so the C libraries (libgit2 1.9.6 with LibXDiff, zlib 1.4, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0) and the binaries' needs are as before. `NOTICES`' source for relinking moves to the tag `radicled-v0.4.2`.
>
> **integration/rust-core, freedom-radicled 0.4.1 (2026-12-05):** the pin moves to `radicled-v0.4.1`, from freedom-core `f1866690` (#602): its SQLite keeps temp files in memory under a 256 MiB hard heap limit (#599), heartwood's COB counts need no sort (#601: libradicle `0b4aedcf`, heartwood `2124367b`, both solardev-xyz's forks), and on Windows NAT64 discovery asks a placeholder DNS address only through the adapter that routes it (#598). In its `Cargo.lock` only the libradicle and heartwood git sources move (to those commits); no crates.io crate is added, removed or moved, and libgit2 is the same fork commit. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `radicled-v0.4.0`'s, so the C libraries (libgit2 1.9.6 with LibXDiff, zlib 1.4, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0) and the binaries' needs are as before. `NOTICES`' source for relinking moves to the tag `radicled-v0.4.1`.
>
> **integration/rust-core, freedom-radicled 0.4.0 (2026-12-04):** the pin moves to `radicled-v0.4.0`, from freedom-core `f5301ec5` (#595): on Windows its `serve` process relaunches itself under the restricted token (freedom-core design 0010, D4, set S1-L; #587), while `import` and `hold-lock` stay on step 1, and `serve`'s `--home` and `--lock-dir` must be absolute. libgit2 is now solardev-xyz's fork of libgit2 1.9.6 with two patches, both for Windows under the restricted token: `p_realpath` keeps the full path when a parent directory can't be listed (`src/util/win32/posix_w32.c`; reported upstream as libgit2/libgit2#7527), and the owner check trusts a path Administrators owns when the token holds that group deny-only (`src/util/fs_path.c`; reported upstream as libgit2/libgit2#7529). Its source is <https://github.com/solardev-xyz/libgit2> at `e519d7a746296041faf9578809993da59085991f` (libgit2 v1.9.6 and those two commits), which libgit2-sys 0.18.7+1.9.6 builds as its `libgit2` submodule from <https://github.com/solardev-xyz/git2-rs> at `39fe2663a093959ad166f0325409d7d8f921cbfa` (freedom-radicled's `[patch.crates-io]`, until a libgit2-sys release carries both fixes). Its licence is libgit2's, as before: GPL-2.0-only with libgit2's linking exception. LibXDiff (`deps/xdiff`) and the rest of the code libgit2 bundles are unmodified. In its `Cargo.lock` libgit2-sys's source moves from crates.io to that commit, libradicle moves from `5ae6edcc` to `9abfc115` at the same crate version (0.8.0), and freedom-core's own path crates move (0.36.0 to 0.39.0); no other third-party crate is added, removed or moved, and Radicle Heartwood stays at `633bf00f`. Its `THIRD-PARTY-NOTICES` differs from `radicled-v0.3.0`'s in libgit2's entry alone: its name and source paragraph, which now name the two changes and the fork's commits in place of the crates.io archive, and the "Used by" line of libgit2's `COPYING`. Every archive carries that same file, and a `THIRD-PARTY-NOTICES-rust-std.html` byte-identical to `radicled-v0.3.0`'s. So zlib 1.4, SQLite 3.49.1, the MPL-2.0 crate (colored 2.2.0, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before; the Windows binary still imports no `winhttp.dll`, and its imports add `user32.dll` (the window station and desktop) and `bcrypt.dll` (`BCryptGenRandom`), Windows system libraries, to `radicled-v0.3.0`'s.
>
> **integration/rust-core, the statically linked Microsoft runtime (2026-12-06):** the Windows builds of freedom-cored, freedom-ipfsd, freedom-radicled and freedom-colibrid link Microsoft's C runtime and Universal C Runtime statically, and freedom-colibrid's also links the static C++ standard library, none of which an audit file recorded: the Visual C++ entry covered only the DLLs placed beside binaries that import them (#1316). Each file now has a Windows-only entry for them beside the DLL entry (_Distribution Model_ below), with the Visual Studio and Windows SDK terms, none of which asks for a notice. The Windows SDK's REDIST.TXT covers the static UCRT, but no Microsoft term or list grants the right to redistribute MSVC's static C runtime and C++ library linked into a program: that is a release blocker in the checklist, to be confirmed by Microsoft or avoided by switching the services to the dynamic runtime. With it, the verdict reads BLOCKED, here and in `licenses-audit.json`, whose `blockers` now list both release blockers (this one and freedom-core's missing license, which the verdict had left out) and whose `summary.red` counts the five red entries. `scripts/check-static-msvc-runtime.test.js` holds the entry to the pinned executables' import tables.
>
> **integration/rust-core, the statically linked Microsoft runtime accepted (2026-12-06):** the maintainer accepted MSVC's static C runtime and C++ library in the four services' Windows builds as standard practice: "re microsoft runtime: Accept it as standard practice." The runtime DLLs, the alternative, are on Visual Studio's Distributable List; static linking rests on Microsoft's documentation, which presents it as a deployment method. So it is no longer a release blocker: its checklist item is ticked, `licenses-audit.json`'s `blockers` lists freedom-core's license alone, the entry's risk is green, and `summary.red` counts the four red entries. The verdict stays BLOCKED on freedom-core's license. The static runtime is still in the four executables and still recorded, and the guard is unchanged. Microsoft's distribution requirements stay open in the checklist.
>
> **integration/rust-core, freedom-radicled 0.4.3, the first pin with freedom-core's license (2026-12-06):** the pin moves to `radicled-v0.4.3`, from freedom-core `5d66f2a9` (#625): a stop in a fresh node's first gossip window is clean, since heartwood no longer computes an unused proof of work for each node announcement it receives and a stop preempts its reactor (#612, #617: libradicle `1037d090`, heartwood `4d348eb2`; solardev-xyz/libradicle#51 and solardev-xyz/heartwood#36), and a clone's thread is bounded by its `timeout_ms` (#614: solardev-xyz/libradicle#50); libradicle and heartwood are solardev-xyz's forks. **Its archives are the first of any pinned freedom-core service to carry freedom-core's license:** freedom-core is MPL-2.0, the maintainer's decision (freedom-core #620, 2026-12-06), and every `radicled-v0.4.3` archive holds its `LICENSE`, byte-identical to freedom-core's at the tag and to Freedom's own `LICENSE` (sha256 `86cf9656…`), which every artifact ships as `resources/LICENSE`. So freedom-radicled's entry records MPL-2.0 and leaves the `freedom-core-license` blocker, its risk goes from red to orange (LibXDiff's LGPL-2.1, below), and LibXDiff's §6 terms are met: MPL-2.0 grants modification and sets no term against reverse engineering. The blocker stays, and with it the verdict BLOCKED, for freedom-cored (`cored-v0.39.0`), freedom-ipfsd (`ipfsd-v0.6.1`) and freedom-colibrid (`colibrid-v0.2.0`), whose pinned releases carry no license; `summary.red` counts those three. The fetch still installs the binary and the two notice files alone, and `package.json` ships those; `NOTICES` names the license, its text in `resources/LICENSE`, and the source at the tag, as MPL-2.0 §3.2(a) asks of an executable. In its `Cargo.lock` only freedom-radicled's own version line, the libradicle and heartwood git sources (libradicle `ec0e9939` to `1037d090` at the same crate version, 0.8.0; heartwood's 16 packages `b52de82d` to `4d348eb2` at the same versions) and the sources of freedom-ipfs's two crates (`freedom-ipfs-addr` and `freedom-ipfs-socks` 0.4.6, `8083b764` to `1f87e6f0`, with freedom-ipfsd's pin, #618) move, and `radicle-protocol`, already in the graph at the same commit, joins freedom-radicled's dev-dependencies; no crates.io crate is added, removed or moved, and libgit2 is the same fork commit. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `radicled-v0.4.2`'s (compared from the linux-amd64 archives, and every archive carries the same two files), so the C libraries (libgit2 1.9.6 with LibXDiff, zlib 1.4, SQLite 3.49.1), the MPL-2.0 crate (colored 2.2.0) and the binaries' needs are as before: the Linux binaries need the same libraries, at most `GLIBC_2.17`, and the Windows binary imports the same DLLs, still no `winhttp.dll` and no Microsoft runtime DLL. `NOTICES`' source for relinking moves to the tag `radicled-v0.4.3`.
>
> **integration/rust-core, freedom-cored 0.40.0, its first pin with freedom-core's license (2026-12-06):** the pin moves to `cored-v0.40.0`, from freedom-core `1a83e3e5` (#628): typed data that names its `primaryType` hashes that type's tree (#622), an ENS name's address on any EVM chain falls back to its default and Ethereum records (#623), and on Windows `serve` reaches the restricted token in an administrator's filtered token (#621). **Its archives are the first freedom-cored ones to carry freedom-core's license** (#620): every `cored-v0.40.0` archive holds `LICENSE`, byte-identical to freedom-core's at the tag and to Freedom's own `LICENSE` (sha256 `86cf9656…`), which every artifact ships as `resources/LICENSE`. So freedom-cored's entry records MPL-2.0 and leaves the `freedom-core-license` blocker, and its risk goes from red to yellow: its obligations are notices, MPL-2.0 §3.2(a)'s source pointer and the statically linked crates' `THIRD-PARTY-NOTICES`, which lists no copyleft code. The blocker stays, and with it the verdict BLOCKED, for freedom-ipfsd (`ipfsd-v0.6.1`) and freedom-colibrid (`colibrid-v0.2.0`), whose pinned releases carry no license; `summary.red` counts those two. The fetch still installs the binary and the two notice files alone, and `package.json` ships those; `NOTICES` names the license, its text in `resources/LICENSE`, and the source at the tag, as MPL-2.0 §3.2(a) asks of an executable. In its `Cargo.lock` only freedom-core's own path crates move (0.39.0 to 0.40.0), and every package now declares `license = "MPL-2.0"`; no third-party crate is added, removed or moved. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `cored-v0.39.0`'s (compared from the linux-amd64 archives), and every archive carries the same two files. The Linux binaries stay static (no `NEEDED` entry, no interpreter); the Windows binary imports the same DLLs, still no Visual C++ or UCRT DLL, with two more functions from Windows system libraries it already imported: `GetKernelObjectSecurity` from `advapi32.dll` (#621's ACL walk) and `LocalAlloc` from `kernel32.dll`.
>
> **integration/rust-core, freedom-ipfsd 0.6.2, its first pin with freedom-core's license (2026-12-07):** the pin moves to `ipfsd-v0.6.2`, from freedom-core `48d9dd42` (#627): its DNS configuration follows the system's when it changes, read again before a lookup once 30 s have passed and at once after a lookup that reached no server, where it kept the first network's servers before (#618, for #616: on a Windows 11 desktop, after a switch from home Wi-Fi to a phone hotspot, every delegated-routing lookup failed and uncached IPFS content returned 502), and `ipfs.stats` gains `network.dns`; on Windows its confinement reaches the restricted token in an administrator's filtered token (#621). **Its archives are the first freedom-ipfsd ones to carry freedom-core's license** (#620): every `ipfsd-v0.6.2` archive holds `LICENSE`, byte-identical to freedom-core's at the tag and to Freedom's own `LICENSE` (sha256 `86cf9656…`), which every artifact ships as `resources/LICENSE`. So freedom-ipfsd's entry records MPL-2.0 and leaves the `freedom-core-license` blocker, and its risk goes from red to yellow: its obligations are notices, MPL-2.0 §3.2(a)'s source pointers for the binary and for `attohttpc` 0.30.1, the one MPL-2.0 crate it links, and attribution for glibc's startup objects under glibc's exception. The blocker stays, and with it the verdict BLOCKED, for freedom-colibrid (`colibrid-v0.2.0`), whose pinned release carries no license; `summary.red` counts it alone. The fetch still installs the binary and the two notice files alone, and `package.json` ships those; `NOTICES` names the license, its text in `resources/LICENSE`, and the source at the tag, as MPL-2.0 §3.2(a) asks of an executable. In its `Cargo.lock` freedom-core's own path crates move (0.39.0 to 0.40.0), freedom-ipfs's ten crates move from `8083b764` to `1f87e6f0` at the same version (0.4.6; freedom-ipfs #93, the process's shared DNS configuration), and freedom-ipfsd now depends on `hickory-resolver` 0.26.3 directly, which the lock already had; no third-party crate is added, removed or moved. Its `THIRD-PARTY-NOTICES` and `THIRD-PARTY-NOTICES-rust-std.html` are byte-identical to `ipfsd-v0.6.1`'s, and every archive carries the same two files, so the C library (SQLite 3.54.1), the MPL-2.0 crate (attohttpc 0.30.1, with the same `Cargo.lock` checksum) and the Linux binaries' needs (at most `GLIBC_2.17`, the same libraries) are as before; the Windows binary imports the same DLLs, still no Visual C++ or UCRT DLL, with two more functions from Windows system libraries it already imported: `GetKernelObjectSecurity` from `advapi32.dll` (#621's ACL walk) and `LocalAlloc` from `kernel32.dll`. It was built on the same Windows image as `ipfsd-v0.6.1` (`windows-2025-vs2026` 20261129.326.1, linker 14.52), with `+crt-static`.
>
> **2026-10-25 update (v0.1.18):** Myotis is now pinned to v0.1.18. `LICENSE` and `NOTICE` are byte-identical to v0.1.16 (`git diff v0.1.16 v0.1.18 -- LICENSE NOTICE` is empty; `NOTICE` sha256 still `ee84afd3…`), so the existing attribution still applies. The addon's Rust lockfile changes only upstream's own crate versions (0.1.16 to 0.1.18) and gives `myotis-engine` a direct dependency on `libc`, already in the lock; no crate is added or removed.
>
> **2026-10-16 update (v0.1.16):** Myotis is now pinned to v0.1.16. `LICENSE` and `NOTICE` are byte-identical to v0.1.15 (`git diff v0.1.15 v0.1.16 -- LICENSE NOTICE` is empty; `NOTICE` sha256 still `ee84afd3…`), so the existing attribution still applies. The addon's Rust lockfile changes only upstream's own crate versions (0.1.15 to 0.1.16); no crate is added or removed.
>
> **2026-10-15 update (v0.1.15):** Myotis is now pinned to v0.1.15. `LICENSE` and `NOTICE` are byte-identical to v0.1.14 (`git diff v0.1.14 v0.1.15 -- LICENSE NOTICE` is empty; `NOTICE` sha256 still `ee84afd3…`), so the existing attribution still applies. The addon's Rust lockfile adds two crates, upstream's own `myotis-wire` (`MIT OR Apache-2.0` in its `Cargo.toml`, as the addon's other crates) and `libp2p-mplex` 0.43.1 (MIT, like the libp2p crates already linked).
>
> The previous revision (2026-08-19) described a pre-0.8.5 tree — electron 39.2.7, ant v0.5.21, libradicle 0.3.0, "downloaded binaries: 2", no Myotis, no Arti — and reported `Copyleft (GPL/AGPL/LGPL): 0`, which was already untrue of the tree it was written against. Because `release-process.md` §4's pre-tag license check reads these files, it was passing on stale data. Since 0.8.5 these files are re-derived from the installed dependency tree and from what `package.json`'s `build` config actually packages, and `licenses-audit.test.js` fails the build when either drifts from what is written here.

---

## Local dictation runtime and model (2026-10-21)

The **whisper.cpp** 1.9.5 CLI is compiled from checksum-pinned upstream source
and bundled under `resources/dictation-runtime/`. Its ggml
engine is MIT; included decoder utilities use MIT (stb_vorbis) and MIT-0
(miniaudio). No Python, server, CURL downloader, or ONNX Runtime is included.
The **optional local dictation notices** in
`src/main/agent/dictation-local-notices.txt` ship in `app.asar` and alongside the
CLI. Selecting local dictation downloads only the checksum-pinned multilingual
Whisper Base model (MIT), with the same notices. No npm dependency was added.

## Executive Summary

**VERDICT: BLOCKED — not shippable until one release blocker is resolved:** freedom-core's license (MPL-2.0, chosen on 2026-12-06), which the pinned release of freedom-colibrid doesn't carry yet; freedom-radicled's, `radicled-v0.4.3`, freedom-cored's, `cored-v0.40.0`, and freedom-ipfsd's, `ipfsd-v0.6.2`, do (see _Downloaded Runtime Artifacts_). It is unchecked in the _Checklist Before Release_ and listed in `licenses-audit.json`'s `blockers`. MSVC's static C runtime and C++ library, linked into their Windows builds, are no longer a blocker: the maintainer accepted them as standard practice on 2026-12-06, "re microsoft runtime: Accept it as standard practice." (see _Distribution Model_). Otherwise compatible with MPL-2.0, with the notice obligations in `NOTICES` met as written.

### Key Findings

| Category                                                                                        | Count       | Status                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| Production npm packages (unique name@version)                                                   | 287         | See distribution below                                                                                                  |
| Dev npm dependencies                                                                            | not bundled | Do not affect the distributed product                                                                                   |
| External binaries / native addons shipped in `resources/`                                       | 9           | Ant, Myotis, Arti, freedom-cored, freedom-ipfsd, freedom-radicled, freedom-colibrid, Codex Windows sandbox, whisper.cpp |
| Vendored renderer bundles in `src/renderer/vendor/`                                             | 4           | OpenLV, highlight.js, marked, DOMPurify                                                                                 |
| Strong copyleft (GPL/AGPL)                                                                      | 0           | Two found and removed — see below and #962                                                                              |
| GPL-3.0 ad-blocking data and scriptlets (`assets/adblock/`)                                     | 2 files     | Shipped alongside, not combined — **decided** (Brave parity, #410)                                                      |
| Weak copyleft (MPL-2.0)                                                                         | 10 packages | Compatible; MPL-2.0 is our own license                                                                                  |
| Weak copyleft (MPL-2.0) in the freedom-ipfsd binary                                             | 1 crate     | Source pointer in `NOTICES`, as §3.2(a) requires — see below                                                            |
| Weak copyleft (MPL-2.0) in the freedom-radicled binary                                          | 1 crate     | Source pointer in `NOTICES`, as §3.2(a) requires — see below                                                            |
| LGPL-2.1+ glibc startup objects in freedom-ipfsd, freedom-radicled and freedom-colibrid (Linux) | 3 sets      | glibc's linking exception: notice only — see below                                                                      |
| GPL-2.0 libgit2 in freedom-radicled                                                             | 1 library   | libgit2's linking exception: notice only — see below                                                                    |
| Weak copyleft (LGPL-2.1+) LibXDiff in freedom-radicled's libgit2                                | 1 library   | Source and relinking pointers in `NOTICES`; §6's terms met by its MPL-2.0 — see below                                   |
| Microsoft's static C runtime and C++ library in freedom-core's Windows executables              | 4 binaries  | Accepted as standard practice — **decided** (the maintainer, 2026-12-06; see _Distribution Model_)                      |
| Weak copyleft (LGPL-3.0)                                                                        | 5 packages  | Compatible via the isolated OpenLV bundle                                                                               |
| Weak copyleft (LGPL-2.1) in the Linux AppImage runtime                                          | 1 library   | Separate program, upstream source — **decided** (see below)                                                             |

### Resolved during this audit: a GPL-3.0 library was shipping

`src/renderer/vendor/qrious.min.js` (QRious 4.0.2, **GPL-3.0**) was committed under `src/renderer/vendor/` and therefore shipped inside `app.asar` via the `src/**/*` files pattern, while being referenced by no source file at all. GPL-3.0 is strong copyleft and is **not** compatible with distributing Freedom under MPL-2.0. The prior audit's blanket no-copyleft-found line missed it because the audit only ever looked at npm metadata, never at committed vendor files.

It has been deleted, along with two other unreferenced vendor files that came in with the same commit: `qrcode.esm.js`, and `qrcode.min.js` — the latter a 64-byte jsDelivr _"Couldn't find the requested file"_ error body saved as JavaScript. The app's QR rendering has always used the npm `qrcode` package (MIT) from the main process (`src/main/wallet/wallet-ipc.js`).

### Resolved during this audit: macOS shipped no Chromium notices

`NOTICES` told every user to "see LICENSES.chromium.html in app bundle". No macOS artifact contained one: electron-builder deletes the file Electron ships beside the executable when it builds a `.app`, and the `.dmg` and `-mac.zip` carry only `Freedom.app`, so the reference resolved nowhere on the one platform where it needed an explicit copy. Freedom now ships that file in every artifact — see [_Electron Framework_](#electron-framework) for the per-platform path and the guards that keep it there.

---

## Distribution Model

Freedom Browser is distributed as:

- **Electron desktop application** (DMG for macOS, DEB, AppImage and pacman for Linux, NSIS installer and portable zip for Windows)
- **Bundled node_modules** in `app.asar`
- **Committed vendor bundles** under `src/renderer/vendor/`, shipped inside `app.asar` by the `src/**/*` files pattern
- **Native addons** unpacked from asar, shipped under `resources/`:
  - `better-sqlite3`
  - `myotis-node.node` (`resources/myotis-node/`)
- **External binaries** shipped in `resources/`:
  - Ant (`antd`, Swarm node)
  - `freedom-cored` (Rust identity core) — the vault, keys and signing of every build; MPL-2.0; see below
  - `freedom-ipfsd` (IPFS service) — the IPFS node of every build; MPL-2.0; see below
  - `freedom-radicled` (Radicle service) — the Radicle node of every build; MPL-2.0; see below
  - `freedom-colibrid` (Colibri service) — Colibri's verifier; the pinned `colibrid-v0.2.0` predates freedom-core's MPL-2.0 and carries no license; see below
  - Arti (Tor client) — macOS, Linux and Windows x64; no Windows ARM64 package is built
  - `myotis-supervisor` — compiled from Freedom's own C sources (`src/main/myotis/native/`), not third-party
- **Microsoft Visual C++ runtime DLLs** (Windows only): `vcruntime140.dll`, plus `msvcp140.dll` / `vcruntime140_1.dll` where a binary imports them. `scripts/after-pack.js` places unmodified copies beside each bundled binary that imports them (#563). These are "Distributable Code" under the Microsoft Visual Studio license terms, which permit app-local deployment. They're proprietary but freely redistributable with an application, and they're recorded in `NOTICES`.
- **Microsoft Visual C++ runtime, statically linked** (Windows only): `freedom-cored.exe`, `freedom-ipfsd.exe`, `freedom-radicled.exe` and `freedom-colibrid.exe` carry Microsoft's C runtime (`libcmt.lib`, `libvcruntime.lib`) and Universal C Runtime (`libucrt.lib`) linked into the executable, and `freedom-colibrid.exe` also the static C++ standard library (`libcpmt.lib`). They import no Visual C++ or UCRT DLL, so `scripts/after-pack.js` places none beside them and the entry above doesn't cover them. `NOTICES` and `licenses-audit.json` record them too (#1316).
  - **How they're built:** freedom-core's release workflows build the `x86_64-pc-windows-msvc` target with `RUSTFLAGS=-C target-feature=+crt-static` (`release.yml` at `cored-v0.40.0`, `release-ipfsd.yml` at `ipfsd-v0.6.2`, `release-radicled.yml` at `radicled-v0.4.1`, `release-colibrid.yml` at `colibrid-v0.2.0`; freedom-core has no `.cargo/config.toml`), and the C libraries their crates build follow it, as the import tables below show. freedom-colibrid's C/C++ core is built by CMake, which the Colibri fork's `6feb0287` sets to the static runtime (`CMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded`, `/MT`) under `+crt-static`; the fork commit `colibrid-v0.2.0` pins, `24d09519`, contains it. All four releases were built on GitHub's `windows-2025-vs2026` image 20261129.326.1: Visual Studio Enterprise 2026 18.12, MSVC 14.52.37029, Windows SDK 10.0.26100.0.
  - **Checked (2026-12-06):** each pinned release's `windows-amd64` archive (its `SHA256SUMS` matching the in-repo digest), read with `scripts/win-vcruntime.js`'s import reader and `objdump -p`: no `vcruntime140*`, `msvcp140*`, `api-ms-win-crt-*` or `ucrtbase.dll` import and no delay-load imports, only Windows' own DLLs (`kernel32`, `ntdll`, `advapi32`, `bcrypt` and the like). Each linker version reads 14.52, and `freedom-colibrid.exe` carries the MSVC C++ library's type names (`std::basic_filebuf`, `std::ctype_base`).
  - **Terms, the C runtime and C++ library:** they are Visual Studio's (MSVC's `lib\x64`). The Visual Studio 2026 license terms (<https://visualstudio.microsoft.com/license-terms/vs2026-ga-pro-enterprise/>), _Distributable Code_: "You may copy and distribute the object code form of code listed on the Distributable List located at https://aka.ms/vs/18/redistribution." That list names the runtime DLLs and merge modules (`VC\redist`), not the static libraries, and the terms say nothing about code linked from them. Microsoft's CRT documentation (<https://learn.microsoft.com/cpp/c-runtime-library/crt-library-features>) lists `libcmt.lib`, `libvcruntime.lib`, `libucrt.lib` and `libcpmt.lib` for `/MT` and marks only their debug variants "Not redistributable", and its deployment guide offers static linking as a way to deploy: "You can statically link a static library to your application, that is, link the library object code directly into the application" (<https://learn.microsoft.com/cpp/windows/deployment-in-visual-cpp>). No Microsoft license term or list names the release static libraries, so the right to redistribute them linked into a program rests on that documentation. **Accepted as standard practice (decided by the maintainer, 2026-12-06):** "re microsoft runtime: Accept it as standard practice." It was a release blocker until then, with two ways out: Microsoft's confirmation, or the dynamic runtime, whose DLLs are on the Distributable List and which `scripts/after-pack.js` already places beside the binaries that import them. The four services stay statically linked, and the checklist item is ticked.
  - **Terms, the Universal C Runtime:** `libucrt.lib` is the Windows SDK's. Its license terms (<https://aka.ms/WinSDKLicenseURL>) make the files on its REDIST.TXT list Distributable Code, and the list (<https://learn.microsoft.com/legal/windows-sdk/redist>) names "the .lib files under" `Lib\<version>\ucrt\x64`, which "may be distributed unmodified when built as part of your program". The terms add: "For any Distributable Code having a filename extension of .lib, distribute only the results of running such Distributable Code through a linker with your program".
  - **No notice or attribution:** neither set of terms asks for a notice or attribution of Microsoft or its code, so the `NOTICES` entry is a record, not a fulfilled obligation. What their _Distribution Requirements_ ask of whoever distributes the code: add significant primary functionality to it; "require distributors and external end users to agree to terms that protect the Distributable Code at least as much as" the license; indemnify Microsoft; leave Microsoft's notices in it unaltered; and, in the SDK's terms, "Display your valid copyright notice on your programs". Those are still to be settled (see the checklist), under freedom-core's MPL-2.0, which governs the four executables once their pins carry it.
  - **Not in the services' `THIRD-PARTY-NOTICES`** (decided): freedom-core's `scripts/third-party-notices.py` lists what Cargo links, and this audit is the record of what Freedom ships, so the static runtimes are recorded here and the services' notices stay as they are.
  - **Guard:** `scripts/check-static-msvc-runtime.test.js` reads each pinned service's `win-x64` executable with after-pack's reader, its import and delay-import tables both, and fails, naming the entries to change, if one imports or delay-loads a Visual C++ or UCRT DLL, release or debug build; a table it can't follow, or an empty one, fails too. It also fails if this entry, `NOTICES`' or `licenses-audit.json`'s stops naming the four executables, the static C runtime, the UCRT, freedom-colibrid's C++ standard library, the Windows-only scope, Visual Studio and the Windows SDK, or the no-notice finding (in the JSON, `notice_required: false`). CI's `e2e-desktop` job runs it on Linux, where all four pinned releases are fetched, with `FREEDOM_STATIC_CRT_REQUIRED=1`; elsewhere an absent executable is skipped by name.
- **AppImage runtime** (Linux `.AppImage` only): the executable header of the AppImage file, AppImage/type2-runtime 20251108, added by electron-builder from `build.toolsets.appimage`. A separate program that mounts the image and starts Freedom; see _AppImage runtime_ below.

---

## License Classification

### Risk Levels

- **Green:** Permissive license, no special action beyond including license text
- **Yellow:** Permissive but requires explicit notice/attribution
- **Orange:** Copyleft that requires careful handling (LGPL relinking, etc.)
- **Red:** Incompatible with MPL-2.0 distribution model

---

## Downloaded Runtime Artifacts

Versions here are the pinned values in the repo, not observed downloads; each row names its pin so a drift is checkable. `licenses-audit.test.js` asserts these match.

### freedom-cored (Rust Identity Core) — MPL-2.0

- **Pin:** `cored-v0.40.0` (an immutable release) in `scripts/fetch-freedom-cored.js`, together with the sha256 of its `SHA256SUMS` (`PINNED_SHA256SUMS_DIGEST`).
- **Integration:** a separate binary under `resources/freedom-cored/`, shipped on every platform; the Windows x64 binary is copied for Windows ARM64 emulation.
- **License:** MPL-2.0, freedom-core's license (the maintainer's decision, 2026-12-06; freedom-core #620). `cored-v0.40.0` is the first freedom-cored release that carries it: every archive holds freedom-core's `LICENSE`, byte-identical to the repository's at the tag (sha256 `86cf9656…`). Up to `cored-v0.39.0` the releases carried no license. The fetch doesn't install that `LICENSE`; it is the same file as Freedom's own, which every artifact ships as `resources/LICENSE`, and `NOTICES` names the license, that file and freedom-cored's source, freedom-core at the tag `cored-v0.40.0`, which is what MPL-2.0 §3.2(a) asks of an executable. Its `THIRD-PARTY-NOTICES` lists no copyleft code.
- **Notices:** every release archive carries `THIRD-PARTY-NOTICES` (the statically linked crates; since `cored-v0.23.0` the C library they bundle, SQLite 3.54.1, public domain; plus the Rust toolchain runtime: the standard library's crates, compiler-builtins and, on Linux, musl and LLVM's libunwind and crt objects) and `THIRD-PARTY-NOTICES-rust-std.html` (the Rust project's notice file for the standard library). `scripts/fetch-freedom-cored.js` installs both next to the binary, `package.json` ships them in `resources/freedom-cored/`, and `scripts/check-binaries.js` requires them.
- **Source:** <https://github.com/solardev-xyz/freedom-core>.

### freedom-ipfsd (IPFS Service) — MPL-2.0

- **Pin:** `ipfsd-v0.6.2` (an immutable release) in `scripts/fetch-freedom-ipfsd.js`, together with the sha256 of its `SHA256SUMS` (`PINNED_SHA256SUMS_DIGEST`).
- **Integration:** a separate binary under `resources/freedom-ipfsd/`, shipped on every platform; the Windows x64 binary is copied for Windows ARM64 emulation. Every build runs it as its IPFS node, the service, and as `hold-lock`, the IPFS data directory's gate, which profile delete holds (freedom-core design 0007, step 6, "Lifetime lock"). The in-process add-on it replaced, and its development rollback, are removed (step 9).
- **License:** MPL-2.0, freedom-core's license (the maintainer's decision, 2026-12-06; freedom-core #620). `ipfsd-v0.6.2` is the first freedom-ipfsd release that carries it: every archive holds freedom-core's `LICENSE`, byte-identical to the repository's at the tag (sha256 `86cf9656…`). Up to `ipfsd-v0.6.1` the releases carried no license. The fetch doesn't install that `LICENSE`; it is the same file as Freedom's own, which every artifact ships as `resources/LICENSE`, and `NOTICES` names the license, that file and freedom-ipfsd's source, freedom-core at the tag `ipfsd-v0.6.2`, which is what MPL-2.0 §3.2(a) asks of an executable. The MPL-2.0 crate it links, `attohttpc`, has a source pointer of its own (below).
- **Linking (Linux):** since `ipfsd-v0.1.1` the Linux binaries (x86_64 and aarch64) are dynamically linked against the system's GNU C Library, needing at most `GLIBC_2.17` (`libc`, `libm`, `libpthread`, `libdl` and the dynamic loader), and built with cargo-zigbuild. They statically carry only glibc's startup and libc_nonshared objects, as Zig 0.15.2 builds them for a glibc 2.17 target, and LLVM's libunwind (Zig's copy); musl is gone. glibc itself is the user's system library and is not distributed. macOS and Windows are unchanged.
- **Notices:** every release archive carries `THIRD-PARTY-NOTICES` (the statically linked crates, freedom-ipfs's among them; since `ipfsd-v0.4.1` the C library they bundle, SQLite 3.54.1; and the Rust toolchain runtime: the standard library's crates, compiler-builtins and, on Linux, glibc's startup objects and LLVM's libunwind) and `THIRD-PARTY-NOTICES-rust-std.html` (the Rust project's notice file for the standard library). The notices are the same file in every archive. `scripts/fetch-freedom-ipfsd.js` installs both next to the binary, `package.json` ships them in `resources/freedom-ipfsd/`, and `scripts/check-binaries.js` requires them.
- **Copyleft — MPL-2.0 `attohttpc` 0.30.1:** the one weak-copyleft crate in `ipfsd-v0.6.2`'s `THIRD-PARTY-NOTICES` on every platform, as in `ipfsd-v0.6.1`'s, `ipfsd-v0.6.0`'s, `ipfsd-v0.5.0`'s, `ipfsd-v0.4.2`'s, `ipfsd-v0.4.1`'s, `ipfsd-v0.4.0`'s, `ipfsd-v0.3.0`'s, `ipfsd-v0.2.1`'s, `ipfsd-v0.2.0`'s, `ipfsd-v0.1.1`'s and `ipfsd-v0.1.0`'s (no GPL or LGPL crate is listed), statically linked and unmodified. MPL-2.0 is file-level copyleft, so it reaches no other code. But Freedom distributes it in executable form, so §3.2(a) applies although it is unmodified: its source must be available and recipients told how to obtain it. The "unmodified, no obligation beyond notice" reading below does not cover this binary. **Fulfilled by `NOTICES`**, which names the exact source: the crates.io archive <https://static.crates.io/crates/attohttpc/attohttpc-0.30.1.crate> (sha256 `16e2cdb6d5ed835199484bb92bb8b3edd526effe995c61732580439c1a67e2e9`, the `checksum` freedom-ipfsd's `Cargo.lock` records at `ipfsd-v0.1.0`, `ipfsd-v0.1.1`, `ipfsd-v0.2.0`, `ipfsd-v0.2.1`, `ipfsd-v0.3.0`, `ipfsd-v0.4.0`, `ipfsd-v0.4.1`, `ipfsd-v0.4.2`, `ipfsd-v0.5.0`, `ipfsd-v0.6.0`, `ipfsd-v0.6.1` and `ipfsd-v0.6.2` alike) and the repository <https://github.com/sbstp/attohttpc>. Since `ipfsd-v0.1.1` the release's own `THIRD-PARTY-NOTICES` names the same source too (freedom-core #145), so the obligation is met twice over; `NOTICES` keeps its pointer all the same, as Freedom's own attribution file and the one `licenses-audit.test.js` checks for every pin. On every pin bump, re-read the release's crate list for MPL-2.0 crates and keep the pointer on the versions it links.
- **Copyleft — LGPL-2.1-or-later glibc startup objects (Linux):** `Scrt1.o` (`sysdeps/x86_64/start.S`, `sysdeps/aarch64/start.S`), `__libc_csu_init` and `__libc_csu_fini` (`csu/elf-init-2.33.c`), `stat64`, `fstat64` and `lstat64` (`io/*stat64-2.32.c`), and on aarch64 `__pthread_atfork` (`sysdeps/pthread/pthread_atfork.c`), statically linked and unmodified. Each file carries the GNU C Library's exception to the LGPL, which gives "unlimited permission to link the compiled version of this file with other programs, and to distribute those programs without any restriction coming from the use of this file". So linking them into freedom-ipfsd, and distributing the result, puts no LGPL obligation on the binary: no relinking requirement (§6) and no source offer for them, unlike the AppImage runtime's libfuse below. The LGPL still applies to the files themselves (modified, or distributed unlinked), and Freedom does neither. What remains is attribution, which the release's `THIRD-PARTY-NOTICES` carries with the license text and the exception, and `NOTICES` names. The libunwind copy is Apache-2.0 WITH LLVM-exception, permissive.
- **Permissive C library:** SQLite 3.54.1 (public domain, with SQLite's blessing in place of a license), built from `libsqlite3-sys` 0.39.1's amalgamation, which `ipfsd-v0.4.1`'s, `ipfsd-v0.4.2`'s, `ipfsd-v0.5.0`'s, `ipfsd-v0.6.0`'s, `ipfsd-v0.6.1`'s and `ipfsd-v0.6.2`'s `THIRD-PARTY-NOTICES` name. `ipfsd-v0.4.0` linked SQLite 3.51.3, from `libsqlite3-sys` 0.37.0, without its notices naming it.
- **Source:** <https://github.com/solardev-xyz/freedom-core>.

### freedom-radicled (Radicle Service) — MPL-2.0

- **Pin:** `radicled-v0.4.3` (an immutable release) in `scripts/fetch-freedom-radicled.js`, together with the sha256 of its `SHA256SUMS` (`PINNED_SHA256SUMS_DIGEST`).
- **Integration:** a separate binary under `resources/freedom-radicled/`, shipped on every platform; the Windows x64 binary is copied for Windows ARM64 emulation. Every build runs it as its Radicle node, the service, and as `hold-lock`, the Radicle home's gate (freedom-core design 0008, step 7).
- **License:** MPL-2.0, freedom-core's license (the maintainer's decision, 2026-12-06; freedom-core #620). `radicled-v0.4.3` is the first freedom-radicled release that carries it: every archive holds freedom-core's `LICENSE`, byte-identical to the repository's at the tag. Up to `radicled-v0.4.2` the releases carried no license. The fetch doesn't install that `LICENSE`; it is the same file as Freedom's own, which every artifact ships as `resources/LICENSE`, and `NOTICES` names the license, that file and freedom-radicled's source, freedom-core at the tag `radicled-v0.4.3`, which is what MPL-2.0 §3.2(a) asks of an executable.
- **Linking (Linux):** the Linux binaries (x86_64 and aarch64) are dynamically linked against the system's GNU C Library, needing at most `GLIBC_2.17` (`libc`, `libm`, `libpthread`, `libdl` and the dynamic loader), and built with cargo-zigbuild, as freedom-ipfsd's are. glibc itself is the user's system library and is not distributed.
- **Notices:** every release archive carries `THIRD-PARTY-NOTICES` (the statically linked crates, libradicle's and Radicle Heartwood's among them; the C libraries they bundle, libgit2 1.9.6, zlib 1.4 and SQLite 3.49.1; and the Rust toolchain runtime, with glibc's startup objects and LLVM's libunwind on Linux) and `THIRD-PARTY-NOTICES-rust-std.html` (the Rust project's notice file for the standard library). The notices are the same file in every archive. `scripts/fetch-freedom-radicled.js` installs both next to the binary, `package.json` ships them in `resources/freedom-radicled/`, and `scripts/check-binaries.js` requires them.
- **libgit2 1.9.6 — GPL-2.0 with libgit2's linking exception:** statically linked. Since `radicled-v0.4.0` it is solardev-xyz's fork of libgit2 1.9.6 with two patches, both for Windows under the restricted token: `p_realpath` keeps the full path when a parent directory can't be listed (`src/util/win32/posix_w32.c`; reported upstream as libgit2/libgit2#7527), and the owner check trusts a path Administrators owns when the token holds that group deny-only (`src/util/fs_path.c`; reported as libgit2/libgit2#7529). It is built as `libgit2-sys` 0.18.7+1.9.6's `libgit2` submodule, <https://github.com/solardev-xyz/libgit2> at `e519d7a746296041faf9578809993da59085991f`, from <https://github.com/solardev-xyz/git2-rs> at `39fe2663a093959ad166f0325409d7d8f921cbfa`; up to `radicled-v0.3.0` it was unmodified, built from the crates.io `libgit2-sys` 0.18.7+1.9.6's copy. The licence is the same: the patched files stay under GPL-2.0 with the linking exception, and the release's `THIRD-PARTY-NOTICES` names both changes and their files, whose dated commits are the fork's. The exception gives "unlimited permission to link the compiled version of this library into combinations with other programs, and to distribute those combinations without any restriction coming from the use of this file", so libgit2's GPL puts no obligation on freedom-radicled. What remains is attribution: the release's `THIRD-PARTY-NOTICES` carries libgit2's `COPYING`, and `NOTICES` names it.
- **Copyleft — LGPL-2.1-or-later LibXDiff (in libgit2):** libgit2 bundles LibXDiff (`deps/xdiff`), which carries no linking exception, statically linked and unmodified. So LGPL-2.1 §6 applies to the executable, as it does to the AppImage runtime's libfuse below: a recipient must be able to get the library's source and relink the program against a modified copy, and the program's terms must permit "modification of the work for the customer's own use and reverse engineering for debugging such modifications".
  - **The source:** `NOTICES`, like the release's own `THIRD-PARTY-NOTICES`, names the exact source the binary was built from, <https://github.com/solardev-xyz/libgit2> at `e519d7a746296041faf9578809993da59085991f` (libgit2 1.9.6 with the two patches; LibXDiff as in 1.9.6), the `libgit2` submodule of <https://github.com/solardev-xyz/git2-rs> at `39fe2663a093959ad166f0325409d7d8f921cbfa`, which freedom-radicled's `Cargo.lock` records as `libgit2-sys`'s source at `radicled-v0.4.0`, `radicled-v0.4.1`, `radicled-v0.4.2` and `radicled-v0.4.3`, and freedom-radicled's complete source for relinking, freedom-core at the tag `radicled-v0.4.3`. Up to `radicled-v0.3.0` it was the crates.io archive <https://static.crates.io/crates/libgit2-sys/libgit2-sys-0.18.7+1.9.6.crate> (sha256 `23c7391e4b9f4ffab1a624223cc1d7385ff9a678f490768add717de7ea2f4d89`, the `checksum` that `Cargo.lock` records at `radicled-v0.1.0` to `radicled-v0.3.0`).
  - **The terms:** met since `radicled-v0.4.3`, whose license is MPL-2.0: §2.1 grants recipients the right to modify the program and distribute it modified, and nothing in MPL-2.0 restricts reverse engineering, so its terms permit the modification for the customer's own use and the reverse engineering §6 asks for. Up to `radicled-v0.4.2` freedom-radicled had no license, so nothing granted them.
  - libgit2's `COPYING` also lists LGPL-2.1 winhttp definition files, which only its Windows HTTPS transport uses. freedom-radicled builds `git2` without default features, and its Windows binary imports no `winhttp.dll`.
- **Copyleft — MPL-2.0 `colored` 2.2.0:** the one weak-copyleft crate in `radicled-v0.4.3`'s `THIRD-PARTY-NOTICES`, as in `radicled-v0.4.2`'s, `radicled-v0.4.1`'s, `radicled-v0.4.0`'s, `radicled-v0.3.0`'s, `radicled-v0.1.0`'s, `radicled-v0.1.1`'s, `radicled-v0.1.2`'s, `radicled-v0.1.3`'s, `radicled-v0.1.4`'s and `radicled-v0.2.0`'s, statically linked and unmodified. As with freedom-ipfsd's `attohttpc`, §3.2(a) applies to the executable form: **fulfilled by `NOTICES`**, which names the exact source, the crates.io archive <https://static.crates.io/crates/colored/colored-2.2.0.crate> (sha256 `117725a109d387c937a1533ce01b450cbde6b88abceea8473c4d7a85853cda3c`, the `checksum` freedom-radicled's `Cargo.lock` records at `radicled-v0.1.0`, `radicled-v0.1.1`, `radicled-v0.1.2`, `radicled-v0.1.3`, `radicled-v0.1.4`, `radicled-v0.2.0`, `radicled-v0.3.0`, `radicled-v0.4.0`, `radicled-v0.4.1`, `radicled-v0.4.2` and `radicled-v0.4.3`) and the repository <https://github.com/mackwic/colored>. The release's own `THIRD-PARTY-NOTICES` names the same source.
- **Copyleft — LGPL-2.1-or-later glibc startup objects (Linux):** `Scrt1.o`, `__libc_csu_init` and `__libc_csu_fini`, `stat`, `fstat` and `lstat` with their 64-bit forms, and `fstatat64`, statically linked and unmodified, each under the GNU C Library's exception, as in freedom-ipfsd (above): attribution only. The libunwind copy is Apache-2.0 WITH LLVM-exception, permissive.
- **Permissive C libraries:** zlib 1.4 (Zlib) and SQLite 3.49.1 (public domain, with SQLite's blessing in place of a license).
- **Source:** <https://github.com/solardev-xyz/freedom-core>.

### freedom-colibrid (Colibri Service) — no license in the pinned release

- **Pin:** `colibrid-v0.2.0` (an immutable release) in `scripts/fetch-freedom-colibrid.js`, together with the sha256 of its `SHA256SUMS` (`PINNED_SHA256SUMS_DIGEST`).
- **Integration:** a separate binary under `resources/freedom-colibrid/`, shipped on every platform; the Windows x64 binary is copied for Windows ARM64 emulation. It is Colibri's verifier: since COL-6 (freedom-core design 0014) the app runs no other, and the npm package whose WASM build it replaced is no longer a dependency.
- **License:** none in the pinned release. freedom-core is MPL-2.0 (the maintainer's decision, 2026-12-06; freedom-core #620), but `colibrid-v0.2.0` predates it: neither its archives nor its tag's tree carry a `LICENSE`. No license is inferred from Freedom Browser's license or from freedom-core's later one. The release blocker's fix is a pin update to a freedom-colibrid release that carries freedom-core's `LICENSE`.
- **Linking (Linux):** the Linux binaries (x86_64 and aarch64) are dynamically linked against the system's GNU C Library, needing at most `GLIBC_2.17` (`libc`, `libpthread`, `libdl` and the dynamic loader, and nothing else), and built with cargo-zigbuild, as freedom-ipfsd's are. Zig links its own copies of LLVM's libc++ and libc++abi for evmone's and intx's C++, and LLVM's libunwind. glibc itself is the user's system library and is not distributed.
- **Notices:** every release archive carries `THIRD-PARTY-NOTICES` (the statically linked crates, colibri-stateless's among them; the C and C++ libraries it builds; and the Rust toolchain runtime, with glibc's startup objects and LLVM's libunwind, libc++ and libc++abi on Linux) and `THIRD-PARTY-NOTICES-rust-std.html` (the Rust project's notice file for the standard library). `scripts/fetch-freedom-colibrid.js` installs both next to the binary, `package.json` ships them in `resources/freedom-colibrid/`, and `scripts/check-binaries.js` requires them.
- **Permissive C and C++ libraries:** built by colibri-stateless 3.0.3 from solardev-xyz's fork (<https://github.com/solardev-xyz/colibri-stateless> at `24d095198005e74bf3ed0a97d12d8fc7645aa93a`, Colibri 3.0.3 with backported fixes, the commit `colibrid-v0.2.0`'s `Cargo.toml` pins, as `colibrid-v0.1.1`'s did), verifier-only:
  - Colibri's C core, with its evmone and intx wrappers (MIT), and trezor-crypto in its `libs/crypto` (MIT);
  - Mbed TLS's `ripemd160.c` in the same directory (Apache-2.0, whose header the release's `THIRD-PARTY-NOTICES` reproduces);
  - blst 0.3.13, evmone 0.23.0 with the EVMC it carries, and intx 0.15.0, as Colibri's CMake fetches them (Apache-2.0). None ships a `NOTICE` file at those versions (checked upstream: `supranational/blst` v0.3.13, `ipsilon/evmone` v0.23.0 and its `evmc/`, `chfast/intx` v0.15.0), so §4(d) asks for nothing beyond the license text, which the release's `THIRD-PARTY-NOTICES` carries.
  - No prover or server source is compiled or included (freedom-core's license gate, design 0014 "Licenses"), so none of the sources Colibri's tree labels PolyForm-Noncommercial-1.0.0 (`src/server/`, and 12 files of `src/chains/eth/server/`) is in the binary.
- **Crates:** every crate `colibrid-v0.2.0`'s `THIRD-PARTY-NOTICES` lists (the same file as `colibrid-v0.1.1`'s), the Rust standard library's included, is under permissive terms; none is MPL-2.0, GPL or LGPL.
- **Copyleft — LGPL-2.1-or-later glibc startup objects (Linux):** `Scrt1.o`, `__libc_csu_init` and `__libc_csu_fini`, `stat64`, `fstat64`, `lstat64` and `fstat`, and `fstatat64`, statically linked and unmodified, each under the GNU C Library's exception, as in freedom-ipfsd (above): attribution only. The libunwind, libc++ and libc++abi copies are Apache-2.0 WITH LLVM-exception, permissive.
- **Source:** <https://github.com/solardev-xyz/freedom-core>.

### Ant (antd, Swarm Node)

- **Source:** https://github.com/freedom-hq/ant
- **Version:** `v0.5.77` (pin: `scripts/fetch-ant.js` `PINNED_RELEASE_TAG`)
- **License:** MIT OR Apache-2.0 (upstream ships `LICENSE-MIT` and `LICENSE-APACHE`)
- **Risk:** Green
- **Integration:** Separate process via IPC
- **Action Required:** MIT/Apache notice in `NOTICES` ✔

### Myotis (Native Wallet-Engine Addon) — _new in 0.8.5_

- **Source:** https://github.com/biafra23/myotis
- **Version:** `v0.1.18` (pin: `scripts/myotis-release.json` `releaseTag`)
- **License:** **Apache-2.0** (single-licensed, not dual)
- **Risk:** **Yellow**
- **Integration:** Native addon (`myotis-node.node`), run out-of-process under Freedom's own supervisor
- **Action Required:** Apache-2.0 **section 4(d)** — upstream ships a `NOTICE` file, so its attribution text must be reproduced verbatim in any redistribution. Copyright 2026 Dirk Jäckel. Reproduced in `NOTICES` ✔. **Re-read the upstream `NOTICE` on every version bump.** Checked at v0.1.18 (sha256 `ee84afd3b5c6a7c9d1bd9f1c22c915f86a8b42886e3eea8c7cad283603de53e1`, byte-identical to v0.1.10, v0.1.12, v0.1.13, v0.1.14, v0.1.15 and v0.1.16): unchanged; the existing attribution still matches.

### Arti (Tor Client) — _new in 0.8.5_

- **Source:** https://gitlab.torproject.org/tpo/core/arti (crates.io crate `arti`)
- **Version:** `2.7.0` (pin: `scripts/fetch-arti.js` `PINNED_ARTI_VERSION`)
- **License:** MIT OR Apache-2.0 (crate `license` field; `LICENSE-MIT` reads _Copyright 2019-2025, The Tor Project, Inc._)
- **Risk:** Green
- **Platforms:** macOS, Linux and Windows x64 (no Windows ARM64 package is built)
- **Integration:** Separate process, reached over SOCKS
- **Notes:** Built with `cargo install arti --locked`, so the shipped binary **statically links the crate's entire dependency tree**. Upstream distributes that tree under permissive licenses; re-check the `Cargo.lock` license set on any `ARTI_VERSION` bump.
- **Action Required:** MIT/Apache notice in `NOTICES` ✔

### AppImage runtime (Linux AppImage only) — _new in 0.8.7_

- **Source:** https://github.com/AppImage/type2-runtime, release `20251108` (complete source, build scripts and the libfuse patch)
- **Version:** `20251108` (pin: `package.json` `build.toolsets.appimage` `1.0.3`, which electron-builder maps to `appimage-tools-runtime-20251108`)
- **License:** the runtime itself MIT; it statically links libfuse 3.15.0 (**LGPL-2.1**, with upstream's `patches/libfuse/mount.c.diff`), squashfuse 0.5.2 (BSD-2-Clause), musl (MIT), zstd (BSD-3-Clause OR GPL-2.0, used as BSD-3-Clause), zlib (Zlib) and mimalloc (MIT)
- **Risk:** Orange (decided)
- **Integration:** Separate program — the ELF header of the `.AppImage` file mounts the squashfs image and execs Freedom; no Freedom code is linked into it. The `.deb` and pacman packages do not contain it.
- **Notes:** Arrived with #566, which switched to the static runtime so the AppImage starts without `libfuse2`. The previous runtime (appimage-12.0.1) `dlopen()`ed the system `libfuse.so.2`, so 0.8.7 is the first release whose AppImage carries LGPL-2.1 code. `licenses-audit.test.js` cannot see it: its inventory comes from `build.extraResources` and `src/`, and this arrives through electron-builder's toolset. The runtime's own `--appimage-help` lists every component except mimalloc. Re-read this list on every `build.toolsets.appimage` or electron-builder bump.
- **Action Required:** Attribution in `NOTICES` ✔. **Decided by the maintainer (2026-10-07):** pointing to upstream's public source is sufficient. LGPL-2.1 §6 lets a statically linked program ship when the user can obtain the library's source and relink; AppImage/type2-runtime publishes the complete runtime source, its build scripts and the libfuse patch at release `20251108`, and `NOTICES` names that release and libfuse 3.15.0. Freedom does not mirror the source. Keep the pointer on the release that ships when `build.toolsets.appimage` moves.

---

## Vendored Renderer Bundles (`src/renderer/vendor/`)

These are pre-built third-party files committed into the repo. They are **not** covered by the "npm dependencies" line in `NOTICES` and need their own attribution — the gap that let a GPL-3.0 library ship unnoticed.

| File                                               | Component                                                                | Version       | License                  | Risk       |
| -------------------------------------------------- | ------------------------------------------------------------------------ | ------------- | ------------------------ | ---------- |
| `openlv.esm.js`                                    | OpenLV (`@openlv/{core,session,signaling,transport}`) + `websocket-mqtt` | 0.2.0 / 0.0.7 | LGPL-3.0-only / LGPL-3.0 | **Orange** |
| `highlight.min.js`, `hljs-github-{dark,light}.css` | highlight.js                                                             | 11.11.1       | BSD-3-Clause             | Green      |
| `marked.min.js`                                    | marked                                                                   | 15.0.7        | MIT                      | Green      |
| `purify.min.js`                                    | DOMPurify                                                                | 3.2.5         | MPL-2.0 OR Apache-2.0    | Green      |

### The LGPL question: OpenLV

`@openlv/*` and the `websocket-mqtt` signaling backend they pull in are **LGPL-3.0**. Freedom ships them, so LGPL-3.0 §4 applies: a user must be able to relink the application against a modified version of the library.

This is met by construction, and deliberately so. `scripts/bundle-openlv.js` emits **one standalone ES module** (`src/renderer/vendor/openlv.esm.js`) containing only upstream code and no Freedom code; the renderer loads it by dynamic import (`src/renderer/lib/wallet/remote-session.js`). A user can replace that single file inside `app.asar`, or re-run `npm run vendor:openlv` against their own build of the upstream packages. `NOTICES` states this.

**The constraint this places on future work:** never inline `openlv.esm.js` into an app bundle, and never mix Freedom code into it. Either would convert a satisfied obligation into one Freedom cannot meet.

### MPL-2.0 packages

10 production packages are MPL-2.0: `@ghostery/adblocker` and its `@remusao/*` / `@ghostery/url-parser` helpers, and DOMPurify under its MPL arm. MPL-2.0 is file-level weak copyleft and is Freedom's own license, so combination is unproblematic; Freedom consumes all of them unmodified, so no source-disclosure obligation is triggered.

---

## Electron Framework

- **Version:** 45.2.1 (lockfile-resolved)
- **License:** MIT
- **Risk:** Yellow (requires notice)
- **Notes:** Electron bundles Chromium, which contains hundreds of third-party components under various permissive licenses.

### Chromium's third-party notices

Electron generates every Chromium third-party notice into a single `LICENSES.chromium.html` and ships it in its dist directory, beside the executable. Freedom distributes that file with every package, and `NOTICES` names its per-platform location:

| Platform | Location in the shipped artifact                        | How it gets there                                          |
| -------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| Linux    | beside `freedom` (`/opt/Freedom/`, AppImage mount root) | copied verbatim from the Electron dist by electron-builder |
| Windows  | beside `Freedom.exe` in the installation directory      | same                                                       |
| macOS    | `Freedom.app/Contents/Resources/LICENSES.chromium.html` | `package.json` `build.mac.extraResources`                  |

The macOS row is an explicit copy because electron-builder before 26.18 **deleted** the file on the macOS path — `unlinkIfExists(path.join(appOutDir, "LICENSES.chromium.html"))` in `app-builder-lib/out/electron/electronMac.js` — and, even unremoved, it would sit beside `Freedom.app` rather than inside it, so neither the `.dmg` nor the `-mac.zip` (both of which carry only the `.app`) would have contained it. Until this revision `NOTICES` pointed macOS users at a file no macOS artifact shipped. electron-builder 26.18 moves the file into `Contents/Resources` itself ([electron-builder#9407](https://github.com/electron-userland/electron-builder/issues/9407)); the explicit copy stays so the shipped file does not hinge on electron-builder internals, and `licenses-audit.test.js` notices if the installed electron-builder stops moving it.

### Electron's own licence text

Electron's dist also carries its MIT `LICENSE` beside the executable. electron-builder 26.18 renames it to `LICENSE.electron.txt` (so it cannot be mistaken for Freedom's own `LICENSE`) and keeps it where the Chromium notices go: beside `freedom` / `Freedom.exe` on Linux and Windows, and in `Freedom.app/Contents/Resources/` on macOS (the same `retainElectronLicenseFiles` step in `app-builder-lib/out/electron/ElectronFramework.js`). Freedom has no explicit copy of this file, so `licenses-audit.test.js` fails if the installed electron-builder stops renaming it, and the packaged notices smoke (`test-e2e/packaged/notices.spec.js`) checks that every artifact carries it. The `electron-builder` range in `package.json` starts at 26.18 for the same reason.

`scripts/build.js` fails the build if `node_modules/electron/dist/LICENSES.chromium.html` is absent (an install that skipped Electron's binary download), and `licenses-audit.test.js` fails if the macOS `extraResources` entry is dropped.

---

## Native Addons

### better-sqlite3

- **Version:** 13.0.3
- **License:** MIT
- **Bundled Component:** SQLite (public domain)
- **Risk:** Green
- **Notes:** SQLite is in the public domain and creates no licensing obligations. The better-sqlite3 wrapper is MIT licensed. Since #197 it ships N-API prebuilds rather than being rebuilt per-Electron.

### node-hid

- **Version:** 2.1.2, a direct dependency (main's Ledger HID host, `src/main/wallet/ledger/hid-host.js`), the version `@ledgerhq/hw-transport-node-hid-noevents` 6.36.0 pins
- **License:** MIT OR X11
- **Risk:** Green

### pdfjs-dist — _new in 0.8.8_

- **Version:** 6.3.289 (exact pin), the agent's PDF processor
- **License:** Apache-2.0 for PDF.js itself. The package also ships, each with its licence text beside it: PDFium's JBIG2 decoder (`wasm/jbig2.wasm`), BSD-3-Clause; OpenJPEG (`wasm/openjpeg.wasm`), BSD-2-Clause; qcms and QuickJS (`wasm/qcms_bg.wasm`, `wasm/quickjs-eval.wasm`), MIT; Adobe CMaps (`cmaps/`), BSD-3-Clause; ICC profiles (`iccs/`), CC0-1.0
- **Risk:** Green
- **Excluded from the package:** `standard_fonts/`, whose Liberation Sans 1.x is **GPL-2.0** with a font exception that covers documents embedding the font, not redistributing the font files; and the optional dependency `@napi-rs/canvas`, a Skia addon of about 37 MB per platform that the PDF processor never loads (it runs PDF.js in a sandboxed `BrowserWindow` on Chromium's canvas). npm still installs both, so `build.files` leaves them out in the top-level list and every platform list, and `scripts/check-asar-contents.js` fails a build that packs either. `licenses-audit.test.js` could not have seen the fonts: it reads each package's licence field (Apache-2.0 here) and the files under `src/`, not files inside packages. Decided in [#962](https://github.com/solardev-xyz/freedom-browser/issues/962).
- **Standard fonts it uses instead:** `src/renderer/assets/pdf-fonts/` (see _Assets_), set as `standardFontDataUrl`. With `useSystemFonts` on, PDF.js fetches only Symbol and ZapfDingbats outright and names the Liberation Sans files as the `@font-face` fallback for Helvetica.

---

## Production Dependency License Distribution

Walk of `package.json` `dependencies` and `optionalDependencies` plus their transitive `dependencies`, `optionalDependencies` and `peerDependencies` in the installed tree, deduplicated by `name@version`. The optional and peer arms matter: npm installs both on a production install, and eight packages (`@peculiar/*`, `asn1js`, `pvtsutils`, `pvutils`, `webcrypto-core`, reached through `gun`'s optional `@peculiar/webcrypto`) ship in `app.asar` without appearing in any `dependencies` chain.

| License                           | Count   |
| --------------------------------- | ------- |
| MIT                               | 172     |
| Apache-2.0                        | 48      |
| ISC                               | 22      |
| BSD-3-Clause                      | 15      |
| MPL-2.0                           | 10      |
| LGPL-3.0-only                     | 4       |
| Apache-2.0 OR MIT                 | 3       |
| BlueOak-1.0.0                     | 3       |
| 0BSD                              | 2       |
| LGPL-3.0                          | 1       |
| MIT OR X11                        | 1       |
| MIT OR WTFPL                      | 1       |
| BSD-2-Clause OR MIT OR Apache-2.0 | 1       |
| Zlib OR MIT OR Apache-2.0         | 1       |
| BSD-2-Clause                      | 1       |
| Python-2.0                        | 1       |
| Unlicense                         | 1       |
| **Total**                         | **287** |

---

## Assets

Freedom's own workspace supervisor sources in `src/main/agent/workspace-execution/native/` and the compiled macOS supervisor/Linux workspace owner in `out/macos-supervisor/` and `out/linux-workspace-owner/` are first-party MPL-2.0 code.

Two paths put non-code files in the artifacts, and both are inventoried here. `build.extraResources` copies `assets/` whole — icons plus the CC BY-SA filter-list data in `assets/adblock/`. `build.files`' `src/**/*` pattern commits everything under `src/` into `app.asar`, media included; `licenses-audit.test.js` fails on any file there this table does not account for.

| Asset                                                                            | Ships via        | Type                               | License                                                        |
| -------------------------------------------------------------------------------- | ---------------- | ---------------------------------- | -------------------------------------------------------------- |
| `assets/icon.png`, `assets/icons/*.png`                                          | `extraResources` | Icons                              | Proprietary (Freedom Team)                                     |
| `assets/adblock/*` (EasyList family)                                             | `extraResources` | Filter-list data                   | GPLv3+ or CC BY-SA 3.0+ — redistributed under the CC BY-SA arm |
| `assets/adblock/ublock-filters.txt`, `resources.json`, `COPYING.GPL-3.0.txt`     | `extraResources` | uBlock filters, scriptlets         | GPL-3.0 / GPL-3.0-or-later — see _The GPL question_ below      |
| `src/renderer/pages/images/home.png` (2.65 MB), `freedom-logo-{black,white}.svg` | `app.asar`       | Internal-page artwork and wordmark | Proprietary (Freedom Team)                                     |
| `src/renderer/assets/chains/*.png` (3)                                           | `app.asar`       | Chain marks                        | Third-party marks — see below                                  |
| `src/renderer/assets/tokens/*.png` (8)                                           | `app.asar`       | Token marks                        | Third-party marks — see below                                  |
| `src/main/myotis/native/*.c`                                                     | `app.asar`       | Myotis supervisor sources          | MPL-2.0, Freedom's own                                         |
| `src/renderer/assets/pdf-fonts/` (Liberation Sans 2.1.5, 2 Foxit fonts)          | `app.asar`       | PDF standard fonts                 | OFL-1.1 (Liberation Sans, unmodified), BSD-3-Clause (Foxit)    |

The filter lists (EasyList, EasyPrivacy, Fanboy Cookiemonster, Fanboy Annoyances) are dual-licensed **data, not code**. Freedom takes the CC BY-SA arm, which needs attribution only; the GPL arm is not exercised. Attributed in `NOTICES`.

### The GPL question: uBlock Origin filters and scriptlets (#410)

Blocking YouTube's video ads needs scriptlets, and the rules that use them live in uBlock Origin's own lists. Two files in `assets/adblock/` are therefore **GPL-only**, with no CC BY-SA arm:

- `ublock-filters.txt` — _uBlock filters_ plus _uBlock filters – Quick fixes_ from [uBlockOrigin/uAssets](https://github.com/uBlockOrigin/uAssets) (GPL-3.0). Freedom's build modifies it (evaluates `!#if` blocks, splices `!#include` files, concatenates the two lists) and says so in the file's header, as GPL-3.0 §5(a) requires. It is plain text and is its own source.
- `resources.json` — uBlock Origin's scriptlets and redirect resources (GPL-3.0-or-later, [gorhill/uBlock](https://github.com/gorhill/uBlock) `src/js/resources/`), shipped unmodified in the form @ghostery/adblocker publishes, pinned by tag (`v2.20.3`) and sha256 in `scripts/fetch-adblock-lists.js`. Its script bodies are **minified**, so under GPL-3.0 §6 it is object code: `NOTICES` and the manifest name the exact corresponding source (see _Decided_ below).

**Position.** These are separate works shipped next to Freedom, not combined with it: they sit outside `app.asar` as standalone files in `extraResources`, Freedom's MPL-2.0 code never links or includes them, and the MPL-2.0 engine (@ghostery/adblocker) only reads the list text as data and hands the scriptlet text to the web page it's injected into. That is an "aggregate" under GPL-3.0 §5's last paragraph, so the GPL applies to those files and not to Freedom. Brave (MPL-2.0) and Ghostery's own extension ship uBlock's lists and scriptlets the same way. Obligations met in this tree: licence text shipped (`COPYING.GPL-3.0.txt`, written by the same fetch script), copyright and source named in `NOTICES` and in the settings page's footer, and the modification notice in the list header.

**Decided** (maintainer, [PR #412](https://github.com/solardev-xyz/freedom-browser/pull/412#issuecomment-5803316294)): do what Brave does.

1. **The aggregation position stands.** Brave (MPL-2.0) ships uBlock Origin's lists as data straight from `uBlockOrigin/uAssets` ([`brave/adblock-resources`](https://github.com/brave/adblock-resources) `filter_lists/list_catalog.json`), and builds uBlock's scriptlets and redirect resources from a pinned uBlock source ([`brave/brave-core-crx-packager`](https://github.com/brave/brave-core-crx-packager): `submodules/uBlock` → `adblock-rs` `uBlockResources(...)`, `lib/adBlockRustUtils.js`), shipped as separate data files next to its MPL code. Freedom's arrangement is the same.
2. **Corresponding source: point to the exact public source, don't mirror it.** Brave pins uBlock as a git submodule at an exact commit; Ghostery builds `resources.json` from a uBlock release. Freedom records the same kind of exact, verifiable pin, as permanent GitHub URLs at a tag or commit, in `NOTICES` and in `assets/adblock/manifest.json`:
   - `resources.json` (sha256 `5ce0ce48…`): uBlock Origin [1.73.1b1 (a development build), commit `6788ed72`](https://github.com/gorhill/uBlock/tree/6788ed72af9bf2670bcdc1c3da3925d8b4f36443/src/js/resources) (`src/js/resources/`, `src/js/redirect-resources.js`, `src/web_accessible_resources/`; no stable release has a byte-identical `src/js/resources/`, the other two paths are identical in [1.73.0](https://github.com/gorhill/uBlock/tree/1.73.0)), brought into @ghostery/adblocker by [commit `7f5784d0`](https://github.com/ghostery/adblocker/commit/7f5784d0a1dc177171ee3d6d39a7e4ac7a7eecec) via Ghostery's [asset build script at `v2.20.3`](https://github.com/ghostery/adblocker/blob/v2.20.3/packages/adblocker/assets/update.js). Ghostery doesn't label its build with a uBlock revision, so the revision was identified by content (scriptlet set and dated source changes); the derivation is written next to the pin in `scripts/fetch-adblock-lists.js` and has to be redone on every @ghostery/adblocker bump.
   - `ublock-filters.txt`: each build resolves uAssets' published branch (`gh-pages`) to one commit and downloads every file at that commit, recording it as `https://github.com/uBlockOrigin/uAssets/tree/<commit>` in the file's header and in the manifest (`categories.ublock.source`). If GitHub can't resolve the commit at build time, the build falls back to the Pages URL and records that plus the fetch date.
3. **Sub-frame injection** (`nodeIntegrationInSubFrames`, needed for scriptlets in child frames) is accepted as established practice; see the comment at the site in `src/main/webcontents-setup.js`.

Obligations met in this tree, then: licence text shipped, copyright and exact source named in `NOTICES` and the manifest, the modification notice in the list header. As with everything here, this is an engineering position, not legal advice (see the disclaimer above).

`src/renderer/pages/images/` is Freedom's own internal-page artwork and wordmark, and `src/main/myotis/native/` is Freedom's own Myotis supervisor sources — original works under the same MPL-2.0 as the rest of the tree, needing no third-party notice. They are listed because the audit claims to describe what the artifact contains, and until this revision it named only `assets/`: a third-party file committed under `src/` outside `vendor/` was exactly how `qrious.min.js` shipped unnoticed.

**Model provider marks.** `src/renderer/assets/provider-logos/` bundles official model provider marks solely to identify the integrations. Its README records the source URLs and collection date; NOTICES attributes their owners. Per-mark redistribution terms remain unconfirmed, as with the chain and token marks below.

**Open item — the chain and token marks.** The chain marks in `src/renderer/assets/chains/` and the token marks in `src/renderer/assets/tokens/` are third-party logos (Ethereum, Gnosis, Base, Swarm, MakerDAO, Circle, Tether, Monerium). Freedom ships them to identify the chain or token each labels, which is nominative use, and `NOTICES` says so and claims no ownership. Per-mark redistribution terms have **not** been confirmed against each project's brand guidelines; several publish permissive brand kits and none is known to object, so this is recorded as a yellow open item for the maintainer rather than a blocker. Confirm before a final tag, or replace the marks with generic glyphs.

---

## Dev Dependencies (Not Bundled)

Dev dependencies are not shipped with the application and do not affect the license of the distributed product.

Notable: **caniuse-lite** is CC-BY-4.0 (attribution required if distributed — it is not). All others: MIT, ISC, BSD, Apache-2.0.

---

## Notice Requirements

`NOTICES` must carry attribution for:

1. **Electron** — MIT, and the shipped-file location of Chromium's `LICENSES.chromium.html` on each platform
2. **Ant (Swarm)** — MIT OR Apache-2.0
3. **Myotis** — Apache-2.0, _with the upstream `NOTICE` text reproduced_ (§4(d))
4. **Arti** — MIT OR Apache-2.0, Copyright 2019-2025 The Tor Project, Inc.
5. **OpenLV + websocket-mqtt** — LGPL-3.0, _with relinking instructions_
6. **highlight.js** — BSD-3-Clause
7. **marked** — MIT
8. **DOMPurify** — MPL-2.0 OR Apache-2.0
9. **@ghostery/adblocker** — MPL-2.0
10. **Ad-blocking filter lists** — CC BY-SA
11. **Chain and token marks** committed under `src/renderer/assets/` — third-party marks, terms unconfirmed (see _Assets_)
12. **All npm production dependencies** with MIT/ISC/BSD/Apache licenses
13. **AppImage runtime** (Linux `.AppImage` only) — MIT runtime with statically linked LGPL-2.1 libfuse, BSD squashfuse/zstd, MIT musl/mimalloc and Zlib zlib; not checked by `licenses-audit.test.js`, see _AppImage runtime_
14. **pdfjs-dist** — Apache-2.0, plus its bundled JBIG2, OpenJPEG, qcms, QuickJS, CMaps and ICC profiles (see _pdfjs-dist_)
15. **PDF standard fonts** in `src/renderer/assets/pdf-fonts/` — Liberation Sans 2.1.5 under OFL-1.1 with its Reserved Font Name, and the two Foxit fonts under BSD-3-Clause

freedom-core's own license, which covers freedom-cored, freedom-ipfsd, freedom-radicled and freedom-colibrid, is MPL-2.0 (the maintainer's decision, 2026-12-06), but only releases cut since carry it: freedom-radicled's pin does (`radicled-v0.4.3`, whose MPL-2.0 permits what LGPL-2.1 §6 asks; see _freedom-radicled_), and so do freedom-cored's (`cored-v0.40.0`) and freedom-ipfsd's (`ipfsd-v0.6.2`); freedom-colibrid's must move to a release that carries it before shipping. `NOTICES` must also keep the source pointers for freedom-ipfsd's MPL-2.0 crate, `attohttpc` 0.30.1, and freedom-radicled's, `colored` 2.2.0 (§3.2(a)), and freedom-radicled's libgit2 and LibXDiff source and relinking pointers (§6; see _freedom-ipfsd_ and _freedom-radicled_).

`licenses-audit.test.js` checks 2–11 against what `package.json`'s `build` config and the `src/**/*` files pattern actually ship, and fails on anything new that has not been classified.

## License files shipped in the app

`build.extraResources` puts the licence texts themselves inside every artifact, so a user who has only the installed application can read them:

- `resources/LICENSE` — MPL-2.0, Freedom Browser's own licence
- `resources/NOTICES` — this attribution set
- `LICENSES.chromium.html` — Chromium's third-party notices (see _Electron Framework_ above for the per-platform path)

---

## Copyleft Analysis

### Strong copyleft (GPL/AGPL): NONE — two found and removed

`pdfjs-dist`'s `standard_fonts/` carried Liberation Sans 1.x (GPL-2.0 with a font exception) and is now left out of the package; see _pdfjs-dist_ above and [#962](https://github.com/solardev-xyz/freedom-browser/issues/962). `src/renderer/vendor/qrious.min.js` (GPL-3.0) was shipping unreferenced; see _Resolved during this audit_ above. Nothing else in the production tree or the vendor directory is GPL or AGPL. The freedom-radicled binary links libgit2, which is GPL-2.0 with libgit2's linking exception: linked into a program, it puts no GPL obligation on that program (see _freedom-radicled_).

The EasyList-family filter lists are offered under "GPLv3+ **or** CC BY-SA 3.0+"; Freedom redistributes them under CC BY-SA, so no GPL obligation attaches. The uBlock Origin filters and scriptlets in `assets/adblock/` are GPL-only, shipped alongside Freedom as separate files rather than combined with it — see _The GPL question_ under _Assets_ for the position and the maintainer's decision.

### Weak copyleft: present and handled

- **MPL-2.0** (10 packages) — file-level copyleft, same license as Freedom itself, all consumed unmodified. No obligation beyond notice.
- **MPL-2.0 in the freedom-ipfsd binary** (1 crate, `attohttpc` 0.30.1, statically linked, unmodified) — distributed in executable form, so the line above does not apply: §3.2(a) needs its source available and recipients told where, and `NOTICES` names the exact crates.io source archive. See _freedom-ipfsd_ above.
- **LGPL-2.1-or-later glibc startup objects in freedom-ipfsd's Linux binaries** — statically linked under the GNU C Library's linking exception, so no LGPL obligation reaches the binary; attribution only. See _freedom-ipfsd_ above. freedom-radicled's and freedom-colibrid's Linux binaries carry the same kind of objects; see _freedom-radicled_ and _freedom-colibrid_ above.
- **MPL-2.0 in the freedom-radicled binary** (1 crate, `colored` 2.2.0, statically linked, unmodified) — as for freedom-ipfsd, `NOTICES` names the exact crates.io source archive (§3.2(a)). See _freedom-radicled_ above.
- **LGPL-2.1-or-later LibXDiff, bundled by libgit2 in the freedom-radicled binary** — statically linked, unmodified, with no linking exception, so §6 applies. `NOTICES` names the library's exact source and freedom-radicled's complete source for relinking; §6's other condition, terms that permit modification and reverse engineering, is met by freedom-radicled's MPL-2.0 since `radicled-v0.4.3`. See _freedom-radicled_ above.
- **LGPL-3.0** (5 packages: `@openlv/{core,session,signaling,transport}`, `websocket-mqtt`) — shipped as one isolated, regenerable bundle so §4 relinking is possible. See _The LGPL question_ above.
- **LGPL-2.1** (libfuse, statically linked into the Linux AppImage runtime) — a separate upstream program, attributed in `NOTICES`, whose published upstream source meets §6 (maintainer decision, 2026-10-07). See _AppImage runtime_ above.

### Why This Matters

MPL-2.0 is a "weak copyleft" license that:

- Requires source disclosure only for MPL-licensed files that are modified
- Is compatible with most permissive licenses (MIT, BSD, Apache, ISC)
- Does NOT require the entire combined work to be open-sourced (unlike GPL)
- Allows combination with proprietary code

Combining with **GPL-3.0** would not work: it would require the combined work to be GPL-3.0, which Freedom is not. That is why the qrious removal was necessary rather than a notice fix. **LGPL-3.0** is fine _provided the library stays relinkable_, which is what the OpenLV bundling arrangement buys.

---

## Compatibility Matrix

| Dependency License     | MPL-2.0 Compatible | Notes                                                                          |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------ |
| MIT                    | Yes                | Permissive, no conflict                                                        |
| ISC                    | Yes                | Permissive, no conflict                                                        |
| BSD-2-Clause           | Yes                | Permissive, no conflict                                                        |
| BSD-3-Clause           | Yes                | Permissive, attribution required                                               |
| Apache-2.0             | Yes                | Permissive, patent grant; NOTICE file must be reproduced if upstream ships one |
| 0BSD                   | Yes                | Public domain equivalent                                                       |
| BlueOak-1.0.0          | Yes                | Modern permissive                                                              |
| Python-2.0 (PSF)       | Yes                | Permissive                                                                     |
| CC0-1.0                | Yes                | Public domain dedication                                                       |
| CC-BY-SA-3.0           | Yes                | Attribution + share-alike on the _data_, not on our code                       |
| MPL-2.0                | Yes                | Same license; file-level copyleft only                                         |
| LGPL-3.0               | Yes, conditionally | Only while the library ships as a separately replaceable unit (§4)             |
| LGPL-2.1               | Yes, conditionally | Only inside a separate program whose source permits relinking (§6)             |
| **GPL-3.0 / AGPL-3.0** | **No**             | Would force the combined work to GPL. Must not ship.                           |
| CC-BY-4.0              | Yes*               | Attribution required, but only in dev deps                                     |

---

## Summary

The Windows build also includes the **Codex Windows sandbox**, from pinned
upstream commit `092d3acd6bec3e3a14bdc7e7a2810ab628ab759d` (Apache-2.0).
Freedom namespaces its operating-system identities and bundles the upstream
LICENSE and NOTICE beside the three helper executables. The Freedom protocol
adapter remains MPL-2.0. Its dependency versions come from the pinned upstream
Cargo.lock; native dependency notices must be checked with the Windows release artifact.
Freedom's Windows sandbox adapter manifest and Freedom's Windows sandbox adapter source
under `src/main/agent/workspace-execution/native/windows/` are first-party MPL-2.0 material.

Freedom Browser can be released under MPL-2.0 once the release blocker above is resolved (the verdict, and the _Checklist Before Release_), with these conditions:

- **Zero GPL/AGPL code ships** — true only after removing `qrious.min.js`; the one GPL-licensed library left, libgit2 in freedom-radicled, ships under libgit2's linking exception
- **Weak copyleft (MPL-2.0, LGPL-3.0) is present and handled**, not absent; **LGPL-2.1 in the Linux AppImage runtime** is attributed, and §6 is met by upstream's published source (decided); **glibc's LGPL-2.1+ startup objects in freedom-ipfsd's, freedom-radicled's and freedom-colibrid's Linux binaries** are under glibc's linking exception, attribution only; **LGPL-2.1+ LibXDiff in freedom-radicled** has its source and relinking pointers in `NOTICES`, and freedom-radicled's MPL-2.0 (since `radicled-v0.4.3`) meets the rest of §6
- **All runtime binaries and native addons in `resources/` are permissively licensed** (the AppImage runtime and freedom-radicled's libgit2 and LibXDiff are the exceptions above; freedom-core's own binaries are MPL-2.0 from the releases that carry its license, so far freedom-radicled's, freedom-cored's and freedom-ipfsd's, and the pinned freedom-colibrid has none yet; Microsoft's Visual C++ runtime, as DLLs beside some Windows binaries and linked statically into freedom-core's, is proprietary and ships under Microsoft's distribution terms; no Microsoft term names MSVC's static libraries linked into freedom-core's executables, and the maintainer accepted them as standard practice on 2026-12-06 — "re microsoft runtime: Accept it as standard practice." — see _Distribution Model_)
- **Myotis requires its upstream `NOTICE` reproduced**, per Apache-2.0 §4(d)
- **Assets are original works**, except the CC BY-SA filter-list data and the third-party chain/token marks

### Checklist Before Release

- [x] `LICENSE` file with MPL-2.0 text
- [x] `package.json` `license` field is `MPL-2.0`
- [x] `NOTICES` names every shipped binary, addon and vendor bundle
- [x] Myotis's upstream `NOTICE` reproduced verbatim
- [x] LGPL relinking instructions present in `NOTICES`
- [x] Maintainer decision recorded for the AppImage runtime's LGPL-2.1 libfuse
- [x] No GPL/AGPL code in the packaged artifact, but for libgit2 under its linking exception (freedom-radicled)
- [ ] **Release blocker:** freedom-core's license, MPL-2.0 (chosen on 2026-12-06), carried by every pinned service: freedom-radicled's pin carries it since `radicled-v0.4.3`, and its MPL-2.0 permits what LGPL-2.1 §6 asks, freedom-cored's since `cored-v0.40.0`, and freedom-ipfsd's since `ipfsd-v0.6.2`; freedom-colibrid's pin doesn't yet
- [x] Maintainer decision recorded for MSVC's static C runtime and C++ library linked into freedom-core's four Windows executables (`libcmt.lib`, `libvcruntime.lib`, `libcpmt.lib`), a release blocker until then: **accepted as standard practice (2026-12-06):** "re microsoft runtime: Accept it as standard practice." Visual Studio's Distributable List names the runtime DLLs, not the static libraries; static linking rests on Microsoft's documentation, which presents it as a deployment method. The four services stay statically linked rather than switching to the dynamic runtime. The static UCRT needs nothing more: the Windows SDK's REDIST.TXT covers it (see _Distribution Model_)
- [ ] Microsoft's distribution requirements met for the runtime statically linked into those four services' Windows builds (end users' terms, the programs' copyright notice; see _Distribution Model_)
- [ ] Add MPL-2.0 header comments to source files (optional but recommended)
- [x] Electron's `LICENSES.chromium.html` ships in every artifact, macOS included

---

_Re-derived from the installed tree on 2026-10-31 against `0.8.8`. Kept honest by `licenses-audit.test.js`._

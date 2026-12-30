# License Audit Report for Freedom Browser

**Intended License:** MPL-2.0 (Mozilla Public License 2.0)
**Audit Date:** 2026-12-27
**Baseline:** `0.8.9`
**Auditor:** Automated analysis, re-derived from the installed tree

> **DISCLAIMER:** This is a practical engineering audit, not legal advice. For final licensing decisions, consult a qualified attorney.

> **What changed in this revision.** Re-stamped for the 0.8.9 final on 2026-12-27: nothing shipped moved since rc.7. Between rc.6 and rc.7 only Pi 1.12.0, `semver` and one glob helper moved (see the addendum below), and nothing shipped moved between rc.5 and rc.6. Between rc.4 and rc.5 only the packages in the dependency refresh addendum below moved. Two earlier lockfile moves followed the rc.1 re-derivation below, Pi 1.10.0 (see its addendum) and `@corpus-core/colibri-stateless` 3.0.3 → 3.2.5 (MIT, `LICENSE` byte-identical, no dependencies; `scripts/fetch-*.js` and `build.extraResources` did not change). Re-derived for the 0.8.9-rc.1 cut against the installed tree (`npm ci` with Node 24.24.0 and npm 11.21.3, as CI runs it, on Linux x64). The production walk goes from 388 unique `name@version` entries on a v0.8.8 install to 383 at the rc.1 cut (70 dropped, 65 added) and to 381 with the Pi 1.10.0 move (see that addendum): against v0.8.8 the 381 tree drops 81 entries and adds 74, almost all of them version moves. Four package names are new: `@earendil-works/pi-schema` and `marked-cjk-friendly` (MIT) and `@isaacs/nonrecursive-glob-match` (BlueOak-1.0.0), from Pi 1.5.0 (see the #831 addendum below), and `lovely-mermaid` (Apache-2.0, no `NOTICE`), from Pi 1.10.0. Twelve names are gone: `@earendil-works/chord`, `esbuild` with its `@esbuild/<platform>` package, `cafe-utility`, `isomorphic-ws`, `proxy-from-env`, the `node-fetch` 2.7.0 chain `whatwg-url`, `tr46` and `webidl-conversions`, and, with Pi 1.10.0, `grok-mermaid`, `fast-sha256` and `@stablelib/base64`. Every package declares a licence and none is GPL or AGPL by its licence field. No licence family is new; `BSD-2-Clause` leaves the table with `webidl-conversions`, and `Unlicense` with `fast-sha256`. No new or moved Apache-2.0 package gained a `NOTICE` file, but reading every package directory found two that had shipped one since before 0.8.8 without attribution: **`@x402/core` and `@x402/evm`**, whose `NOTICE` texts `NOTICES` now reproduces (see _x402_ below). Reading inside the packages also found one weak-copyleft component the licence fields hide, shipping since the Ledger transport landed before 0.8.5: **`usb` 2.9.0 statically links libusb 1.0.26 (LGPL-2.1-or-later)** into its native addon. It is now recorded under _Native Addons_ and attributed in `NOTICES`; the maintainer decided on 2026-12-17 that what ships meets §6 (see _usb (libusb)_). Shipped components that moved since 0.8.8, each licence re-read at the version being shipped: npm `electron` 45.2.1 → 45.8.1 (MIT, `LICENSE` identical), `better-sqlite3` 13.0.3 → 13.2.0 (MIT), `@ethersphere/bee-js` 13.2.0 → 14.0.0 with `@ethersphere/core-sdk` 0.2.2 → 2.1.1 (BSD-3-Clause, licence files identical; the browser bundle's `LEGAL.txt` names only the MIT `@noble/*` code it inlines), `micro-key-producer` 0.10.2 → 0.11.0 with `micro-packed` 0.12.0 and `@noble/*`/`@scure/*` 2.5 (MIT), `@phala/dcap-qvl` 0.6.5 → 0.7.5 (Apache-2.0, still no licence or `NOTICE` file), `@earendil-works/pi-coding-agent` and its siblings 1.0.2 → 1.10.0 (MIT; see the Pi 1.10.0 addendum), `pdfjs-dist` 6.3.289 → 6.5.438 (Apache-2.0; see _pdfjs-dist_), `@x402/core` and `@x402/evm` 2.29.0 → 2.34.0 (Apache-2.0, `NOTICE` files byte-identical across the range), `@ledgerhq/hw-app-eth` 7.11.1 → 7.15.0 (Apache-2.0), `@safe-global/protocol-kit` 8.0.11 → 8.0.13, `@ensdomains/content-hash` 3.1.1 → 3.2.0, `@scure/bip39` 2.4.0 → 2.5.0, `ws` 8.22.0 → 8.23.3 and 7.5.13 → 7.5.15, `axios` 1.21.0 → 1.22.0 (all MIT, licence files identical), `cross-spawn` 7.0.6 → 7.1.2, which Pi 1.10.0 and pi-mcp now pin themselves (MIT), and the `minimatch` 11.0.13 override under Pi (BlueOak-1.0.0); bundled Ant v0.5.77 → v0.5.81 (`MIT OR Apache-2.0`, `LICENSE-MIT` and `LICENSE-APACHE` blob-identical, `Cargo.toml` licence unchanged), Arti 2.7.0 → 2.9.0 (`MIT OR Apache-2.0` in the crate at both ends, `LICENSE-MIT` and `LICENSE-APACHE` byte-identical at the `arti-v2.7.0` and `arti-v2.9.0` tags, no upstream `NOTICE`; its `Cargo.lock` adds five crate names, `core_detect`, `shake`, `strobe-rs`, `tor-bin-common` and `utf_types`, all `MIT OR Apache-2.0` on crates.io, and drops six), Myotis v0.1.18 → v0.1.25 (see the dated update below; `NOTICE` sha256 re-checked at v0.1.25). freedom-ipfs v0.4.6, libradicle 0.8.0, whisper.cpp 1.9.5, the Codex Windows sandbox pin, the AppImage runtime 20251108, `@corpus-core/colibri-stateless` 3.0.3 (at the rc.1 cut; see the 3.2.5 update) and the vendored renderer bundles did not move. Packaging behaviour this revision relies on (`examples/` left out of every package, `@x402/*/NOTICE` packed into `app.asar`, and the `usb/libusb/` sources shipped beside it in `app.asar.unpacked`, since electron-builder unpacks the whole `usb` package for its `.node` files) was checked against the `app.asar` and `app.asar.unpacked` of the 2026-12-17 nightly `.deb`, which is built from `main`, not from this branch. Not re-verified here: Ant's own Rust dependency tree (as in earlier revisions, only its licence files and `Cargo.toml`), the licences of Arti's new crates beyond their crates.io metadata, and platform-specific optional packages other than Linux x64's.
>
> **2026-12-22 update (Colibri 3.2.5):** `@corpus-core/colibri-stateless` moves from 3.0.3, the version the rc.1 re-derivation lists as unmoved, to 3.2.5. Its `LICENSE` is byte-identical MIT at 3.0.3, 3.2.4 and 3.2.5, it declares MIT and has no dependencies, and the upstream tree at `v3.2.5` has the same set of non-MIT source files as at `v3.2.4`, so the 3.0.3 finding that everything compiled into the package is MIT still stands.
>
> **2026-12-17 update (v0.1.25):** Myotis is now pinned to v0.1.25, and the upstream repository moved to `VesperBats/myotis` in v0.1.21 (the old URLs redirect). `LICENSE` and `NOTICE` are byte-identical to v0.1.18 (`NOTICE` sha256 still `ee84afd3…`), so the existing attribution still applies. The addon is built with `cargo build -p myotis-node` and no features, so the optional Swarm reader (the embedded Ant node) and Tor routing are not linked. Its Rust dependency tree moves 106 crate versions; 21 crate names are new, all under licences already in the tree except one: `webpki-roots` 1.0.11, Mozilla's CA root store as data, under **CDLA-Permissive-2.0**, which `myotis-net` now links for TLS to the checkpoint-sync servers. CDLA-Permissive-2.0 asks that the agreement's text or a link to it travel with the data; `NOTICES` links it under Myotis. The other new names are MIT, Apache-2.0 or `Unlicense OR MIT` (`jiff`).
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

## Pi 1.12.0 and semver addendum (2026-12-25, after rc.6)

`@earendil-works/pi-coding-agent` and its siblings move 1.11.0 → 1.12.0 (MIT,
no licence or third-party notice text changed) and
`@isaacs/nonrecursive-glob-match` 1.1.0 → 1.1.13 (BlueOak-1.0.0, licence file
identical). The shipped `semver` copies 7.7.3, 7.7.4, 7.8.5 and 7.8.6 become one
7.8.6 (ISC, licence file identical), so the production tree goes from 380 to 377
unique `name@version` entries and `ISC` from 25 to 22. No package name is new or
gone and the bundled binaries did not move. The tables below carry these counts.

## Dependency refresh addendum (2026-12-23, after rc.4)

The refresh before the next 0.8.9 candidate moves these shipped packages, all
with unchanged licence fields and byte-identical licence and NOTICE files:
npm `electron` 45.8.1 → 45.8.2, `@earendil-works/pi-coding-agent` and its
siblings 1.10.0 → 1.11.0, `@ensdomains/content-hash` 3.2.0 → 3.2.1,
`@safe-global/protocol-kit` 8.0.13 → 9.0.0 with `types-kit` 5.0.0 and
`safe-modules-deployments` 3.1.0, `ethers` 6.17.0 → 6.18.0, `ws` 8.23.3 →
8.23.4 and 7.5.15 → 7.5.16, `jwa` 2.0.1 → 2.0.2 (all MIT), `@x402/core` and
`@x402/evm` 2.34.0 → 2.35.0 and patch releases of `@aws-sdk/*`/`@smithy/core`
(Apache-2.0). `multiformats` 13.4.2 and 14.0.5 become one 14.0.8
(`Apache-2.0 OR MIT`), so re-walking the production tree gives 380 unique
`name@version` entries instead of 381. No package name is new or gone. The
bundled binaries did not move.

## Pi 1.10.0 addendum (2026-12-17)

`@earendil-works/pi-coding-agent` 1.5.0 → 1.10.0 moves its `@earendil-works/*`
siblings with it (pi-agent-core, pi-ai, pi-codemode, pi-mcp, pi-schema,
pi-telemetry, pi-tui), all still MIT. pi-mcp and pi-schema rename their
bundled `LICENSES/` folder to `THIRD_PARTY_NOTICES/`; the MCP TypeScript SDK
and TypeBox MIT texts in it are unchanged. Pi's terminal Mermaid renderer
`grok-mermaid` 0.2.3 is replaced by `lovely-mermaid` 0.3.3 from the same
author, Apache-2.0 with the same LICENSE and copyright lines and no NOTICE file.
`@google/genai` 2.21.0 → 3.6.1 and `openai` 7.19.0 → 7.59.0 stay Apache-2.0
without NOTICE files. `standardwebhooks` 1.4.2 (MIT) bundles its own base64 and
SHA-256 code, so `fast-sha256` 1.3.0 (`Unlicense`) and `@stablelib/base64`
1.0.1 (MIT) leave the tree. The remaining moves are patch releases of
`@aws-sdk/*`/`@smithy/*` (Apache-2.0), `bowser` and `@babel/runtime` (MIT).
`cross-spawn` stays at 7.1.2, now pinned exactly by pi-coding-agent and pi-mcp
rather than by an override. Re-walking the production tree from this branch's
lockfile with the method under _Production Dependency License Distribution_
(the same walk gives 383 on the 0.8.9-rc.1 lockfile) gives 381 unique
`name@version` entries: `fast-sha256` and `@stablelib/base64` leave,
`grok-mermaid` is swapped for `lovely-mermaid`, and every other move is a
version change. `MIT` goes from 248 to 247 and the `Unlicense` family leaves
the table; the summary and distribution tables below carry these counts.

## DCAP 0.7.5 addendum (2026-12-17)

`@phala/dcap-qvl` 0.7.1 → 0.7.5 keeps Apache-2.0 in `package.json` and still
ships no licence or NOTICE file. It drops `node-fetch` 2.7.0 and with it
`whatwg-url` 5.0.0, `tr46` 0.0.3 and `webidl-conversions` 3.0.1
(BSD-2-Clause), which no other package in the tree pulls in.

## Agent pin upgrade addendum (2026-11-09, #831)

The scoped Pi 1.5.0, DCAP 0.7.1 and PDF.js 6.5.438 upgrade adds
`@earendil-works/pi-schema` 1.5.0 and `marked-cjk-friendly` 0.1.2 (MIT),
plus `@isaacs/nonrecursive-glob-match` 1.1.0 and Pi’s nested `minimatch`
11.0.3 (BlueOak-1.0.0). Package licence declarations and shipped licence files were checked. Pi-schema
declares MIT and includes the vendored TypeBox MIT licence. This is a
scoped addendum when written; the 0.8.9-rc.1 re-derivation folds it into the
release-wide counts below. Existing
PDF packaging exclusions for Liberation Sans 1.x and `@napi-rs/canvas` stay in
place; the new PDF renderer is unused by Freedom.

## Executive Summary

**VERDICT: OK TO SHIP UNDER MPL-2.0**, with the notice obligations in `NOTICES` met as written.

### Key Findings

| Category                                                    | Count       | Status                                                                           |
| ----------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------- |
| Production npm packages (unique name@version)               | 377         | See distribution below                                                           |
| Dev npm dependencies                                        | not bundled | Do not affect the distributed product                                            |
| External binaries / native addons shipped in `resources/`   | 7           | Ant, freedom-ipfs, libradicle, Myotis, Arti, Codex Windows sandbox, whisper.cpp  |
| Vendored renderer bundles in `src/renderer/vendor/`         | 4           | OpenLV, highlight.js, marked, DOMPurify                                          |
| Strong copyleft (GPL/AGPL)                                  | 0           | Two found and removed — see below and #962                                       |
| GPL-3.0 ad-blocking data and scriptlets (`assets/adblock/`) | 2 files     | Shipped alongside, not combined — **decided** (Brave parity, #410)               |
| Weak copyleft (MPL-2.0)                                     | 13 packages | Compatible; MPL-2.0 is our own license                                           |
| Weak copyleft (LGPL-3.0)                                    | 5 packages  | Compatible via the isolated OpenLV bundle                                        |
| Weak copyleft (LGPL-2.1) in the Linux AppImage runtime      | 1 library   | Separate program, upstream source — **decided** (see below)                      |
| Weak copyleft (LGPL-2.1) linked into `usb`'s native addon   | 1 library   | Source ships in `app.asar.unpacked`, addon replaceable — **decided** (see below) |
| Apache-2.0 `NOTICE` files reproduced in `NOTICES`           | 3 sources   | Myotis, `@x402/core`, `@x402/evm`                                                |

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
  - `freedom_ipfs_native.node` (`resources/freedom-ipfs-node/`)
  - `libradicle.node` (`resources/radicle-bin/`)
  - `myotis-node.node` (`resources/myotis-node/`)
  - `usb`'s addon (`prebuilds/<platform>-<arch>/*.node`, e.g. `prebuilds/win32-x64/node.napi.node` on Windows, plus `build/Release/usb_bindings.node` where the package carries one) and `node-hid`'s `HID.node` / `HID_hidraw.node` (the Ledger transport's addons, under `app.asar.unpacked/node_modules/`); `usb`'s statically links libusb, see _usb (libusb)_
- **External binaries** shipped in `resources/`:
  - Ant (`antd`, Swarm node)
  - Arti (Tor client) — macOS, Linux and Windows x64; no Windows ARM64 package is built
  - `myotis-supervisor` — compiled from Freedom's own C sources (`src/main/myotis/native/`), not third-party
- **Microsoft Visual C++ runtime DLLs** (Windows only): `vcruntime140.dll`, plus `msvcp140.dll` / `vcruntime140_1.dll` where a binary imports them. `scripts/after-pack.js` places unmodified copies beside each bundled binary that imports them (#563). These are "Distributable Code" under the Microsoft Visual Studio license terms, which permit app-local deployment. They're proprietary but freely redistributable with an application, and they're recorded in `NOTICES`.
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

### Ant (antd, Swarm Node)

- **Source:** https://github.com/freedom-hq/ant
- **Version:** `v0.5.81` (pin: `scripts/fetch-ant.js` `PINNED_RELEASE_TAG`)
- **License:** MIT OR Apache-2.0 (upstream ships `LICENSE-MIT` and `LICENSE-APACHE`)
- **Risk:** Green
- **Integration:** Separate process via IPC
- **Action Required:** MIT/Apache notice in `NOTICES` ✔

### freedom-ipfs (Native IPFS Addon)

- **Source:** https://github.com/solardev-xyz/freedom-ipfs
- **Version:** `v0.4.6` (pin: `scripts/fetch-freedom-ipfs-native.js` `releaseTag`)
- **License:** MIT OR Apache-2.0 (upstream ships `LICENSE-MIT` and `LICENSE-APACHE`)
- **Risk:** Green
- **Integration:** Native addon loaded by the Electron main process
- **Action Required:** MIT/Apache notice in `NOTICES` ✔

### libradicle (Native Radicle Addon)

- **Source:** https://github.com/solardev-xyz/libradicle
- **Version:** `0.8.0` (pin: `src/shared/radicle-addon-version.js` `RADICLE_ADDON_VERSION`)
- **License:** MIT OR Apache-2.0
- **Risk:** Green
- **Integration:** Native addon loaded by the Electron main process
- **Notes:** Upstream commits **no** `LICENSE` file; the dual-license claim rests on `license = "MIT OR Apache-2.0"` in its `Cargo.toml`, verified at tag `v0.8.0`. It statically links Radicle Heartwood (`solardev-xyz/heartwood`), whose workspace `Cargo.toml` is also `MIT OR Apache-2.0` — no copyleft enters this way.
- **Action Required:** MIT/Apache notice in `NOTICES` ✔; ask upstream to commit the license texts.

### Myotis (Native Wallet-Engine Addon) — _new in 0.8.5_

- **Source:** https://github.com/VesperBats/myotis
- **Version:** `v0.1.25` (pin: `scripts/myotis-release.json` `releaseTag`)
- **License:** **Apache-2.0** (single-licensed, not dual)
- **Risk:** **Yellow**
- **Integration:** Native addon (`myotis-node.node`), run out-of-process under Freedom's own supervisor
- **Action Required:** Apache-2.0 **section 4(d)** — upstream ships a `NOTICE` file, so its attribution text must be reproduced verbatim in any redistribution. Copyright 2026 Dirk Jäckel. Reproduced in `NOTICES` ✔. **Re-read the upstream `NOTICE` on every version bump.** Checked at v0.1.25 (sha256 `ee84afd3b5c6a7c9d1bd9f1c22c915f86a8b42886e3eea8c7cad283603de53e1`, byte-identical to v0.1.10, v0.1.12, v0.1.13, v0.1.14, v0.1.15, v0.1.16 and v0.1.18): unchanged; the existing attribution still matches.

### Arti (Tor Client) — _new in 0.8.5_

- **Source:** https://gitlab.torproject.org/tpo/core/arti (crates.io crate `arti`)
- **Version:** `2.9.0` (pin: `scripts/fetch-arti.js` `PINNED_ARTI_VERSION`)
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

13 production packages are MPL-2.0: `@ghostery/adblocker` and its `@remusao/*` / `@ghostery/url-parser` helpers, `@ethereumjs/{rlp,tx,util}`, and DOMPurify under its MPL arm. MPL-2.0 is file-level weak copyleft and is Freedom's own license, so combination is unproblematic; Freedom consumes all of them unmodified, so no source-disclosure obligation is triggered.

---

## Electron Framework

- **Version:** 45.8.3 (lockfile-resolved)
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

- **Version:** 13.2.0
- **License:** MIT
- **Bundled Component:** SQLite (public domain)
- **Risk:** Green
- **Notes:** SQLite is in the public domain and creates no licensing obligations. The better-sqlite3 wrapper is MIT licensed. Since #197 it ships N-API prebuilds rather than being rebuilt per-Electron.

### node-hid

- **Version:** 2.1.2, via `@ledgerhq/hw-transport-node-hid`
- **License:** MIT OR X11. Its addons (`HID.node`, `HID_hidraw.node`) compile in hidapi, which upstream offers under a choice of GPL-3.0, BSD-3-Clause or the original HIDAPI licence; Freedom takes the BSD arm, whose text ships as `node-hid/hidapi/LICENSE-bsd.txt`. On Linux `HID.node` links the system libusb dynamically, so no libusb ships through node-hid.
- **Risk:** Green

### usb (libusb) — _recorded in 0.8.9, shipping since before 0.8.5_

- **Version:** 2.9.0, via `@ledgerhq/hw-transport-node-hid` (its `listenDevices` hotplug watcher)
- **License:** MIT for the binding (Copyright (c) 2012 Nonolith Labs, LLC). Its native addon statically links **libusb 1.0.26, LGPL-2.1-or-later**: `binding.gyp` builds `libusb.gypi`'s `static_library` from the copy under `node_modules/usb/libusb/` unless `use_system_libusb` is set. Every prebuild Freedom ships carries it: the Linux x64 and arm64 prebuilds have no dynamic libusb dependency, the macOS `darwin-x64+arm64` prebuild links only IOKit and system libraries, and the Windows `win32-x64` prebuild embeds libusb's `core.c`/`io.c` and imports no libusb DLL.
- **Risk:** Orange (decided)
- **Integration:** The addon is its own file, unpacked from `app.asar` (the per-platform `app.asar.unpacked/node_modules/usb/prebuilds/`, plus `build/Release/usb_bindings.node` where the package carries one; the Windows nightly has none), loaded by the Ledger transport. No Freedom code is linked into it.
- **Notes:** `licenses-audit.test.js` cannot see this: `usb`'s licence field says MIT and the test does not read inside packages. Found by this re-derivation, not by the test; `usb` 2.9.0 has been in the tree since at least v0.8.5. What ships meets LGPL-2.1 §6 (see _Action Required_): the complete libusb source and its `COPYING` ship in `app.asar.unpacked/node_modules/usb/libusb/` (electron-builder's smart unpack moves the whole `usb` package out of `app.asar` because it holds `.node` files), the binding's source is public at [node-usb/node-usb v2.9.0](https://github.com/node-usb/node-usb/tree/v2.9.0), and a user can rebuild the addon against a modified libusb and overwrite the addon file the package ships with it: `build/Release/usb_bindings.node` where the package carries one (the loader, `node-gyp-build`, tries it before `prebuilds/`), otherwise the platform's prebuild under `prebuilds/<platform>-<arch>/`, keeping its file name. It has to overwrite a shipped file: `node-gyp-build` lists those directories through `app.asar`'s header, which names only the files packed at build time, so a file added beside them (such as a `build/Release/` addon on the Windows nightly, which ships none) is never loaded. `NOTICES` now names libusb, its licence and that route.
- **Action Required:** Attribution in `NOTICES` ✔. **Decided by the maintainer (2026-12-17):** what ships meets LGPL-2.1 §6, as for the AppImage runtime's libfuse. The addon is a separate, replaceable file, the complete libusb source and `COPYING` ship beside it in `app.asar.unpacked/node_modules/usb/libusb/` (checked on the 2026-12-17 nightly: the Linux `.deb`, the macOS `arm64-mac.zip` and the Windows `win.zip` each carry `libusb/COPYING` and the libusb source there), the binding's source is public, and `NOTICES` names the route to rebuild the addon against a modified libusb and replace it. LGPL-2.1 has no anti-tivoisation clause, so code-signing the app does not conflict. Keep the libusb source shipping and the `NOTICES` route current on every `usb` bump. Dropping `usb` altogether (the Ledger transport only uses it for hotplug events Freedom does not listen to) is tracked in [#1549](https://github.com/solardev-xyz/freedom-browser/issues/1549).

### pdfjs-dist — _new in 0.8.8_

- **Version:** 6.5.438 (exact pin), the agent's PDF processor
- **License:** Apache-2.0 for PDF.js itself. The package also ships, each with its licence text beside it: PDFium's JBIG2 decoder (`wasm/jbig2.wasm`), BSD-3-Clause; OpenJPEG (`wasm/openjpeg.wasm`), BSD-2-Clause; qcms and QuickJS (`wasm/qcms_bg.wasm`, `wasm/quickjs-eval.wasm`), MIT; Adobe CMaps (`cmaps/`), BSD-3-Clause; ICC profiles (`iccs/`), CC0-1.0. Since 6.5.438 QuickJS's own licence ships too (`wasm/LICENSE_QUICKJS`, Fabrice Bellard and Charlie Gordon, MIT), with `wasm/LICENSE_PDFJS_QUICKJS` (MIT, Mozilla Foundation) for PDF.js's wrapper around it, beside the existing `wasm/LICENSE_PDFJS_{JBIG2,OPENJPEG,QCMS}` for the other wrappers; the licence files 6.3.289 already shipped are byte-identical. The new `build/pdf.renderer*.mjs` is Apache-2.0 PDF.js code that Freedom does not load
- **Risk:** Green
- **Excluded from the package:** `standard_fonts/`, whose Liberation Sans 1.x is **GPL-2.0** with a font exception that covers documents embedding the font, not redistributing the font files; and the optional dependency `@napi-rs/canvas`, a Skia addon of about 37 MB per platform that the PDF processor never loads (it runs PDF.js in a sandboxed `BrowserWindow` on Chromium's canvas). npm still installs both, so `build.files` leaves them out in the top-level list and every platform list, and `scripts/check-asar-contents.js` fails a build that packs either. `licenses-audit.test.js` could not have seen the fonts: it reads each package's licence field (Apache-2.0 here) and the files under `src/`, not files inside packages. Decided in [#962](https://github.com/solardev-xyz/freedom-browser/issues/962).
- **Standard fonts it uses instead:** `src/renderer/assets/pdf-fonts/` (see _Assets_), set as `standardFontDataUrl`. With `useSystemFonts` on, PDF.js fetches only Symbol and ZapfDingbats outright and names the Liberation Sans files as the `@font-face` fallback for Helvetica.

### x402 (`@x402/core`, `@x402/evm`)

- **Version:** 2.35.0
- **License:** Apache-2.0, Copyright 2026 x402 Foundation
- **Risk:** Yellow (requires notice)
- **Notes:** Both packages ship a `NOTICE` file, and did at 2.29.0, the version 0.8.8 shipped: Apache-2.0 §4(d) obliges us to reproduce it, and until this revision `NOTICES` did not. `@x402/evm`'s adds that its auth-capture scheme was contributed by the x402r team and incorporates code from `@agentokratia/x402-escrow` (MIT). Both files are packed into `app.asar` unchanged, and `NOTICES` now reproduces them. Re-read them on every `@x402/*` bump; the test does not compare them.

---

## Production Dependency License Distribution

Walk of `package.json` `dependencies` and `optionalDependencies` plus their transitive `dependencies`, `optionalDependencies` and `peerDependencies` in the installed tree, deduplicated by `name@version`. The optional and peer arms matter: npm installs both on a production install, and eight packages (`@peculiar/*`, `asn1js`, `pvtsutils`, `pvutils`, `webcrypto-core`, reached through `gun`'s optional `@peculiar/webcrypto`) ship in `app.asar` without appearing in any `dependencies` chain. Counted on a Linux x64 install, leaving out `@napi-rs/canvas` and its platform package, which npm installs but `build.files` excludes. Counts follow each package's declared licence field, so code a package compiles in under another licence (libusb in `usb`, hidapi in `node-hid`) is recorded on its entry above instead.

| License                           | Count   |
| --------------------------------- | ------- |
| MIT                               | 247     |
| Apache-2.0                        | 59      |
| ISC                               | 22      |
| BSD-3-Clause                      | 17      |
| MPL-2.0                           | 13      |
| BlueOak-1.0.0                     | 4       |
| LGPL-3.0-only                     | 4       |
| Apache-2.0 OR MIT                 | 2       |
| 0BSD                              | 3       |
| LGPL-3.0                          | 1       |
| MIT OR X11                        | 1       |
| MIT OR WTFPL                      | 1       |
| BSD-2-Clause OR MIT OR Apache-2.0 | 1       |
| Zlib OR MIT OR Apache-2.0         | 1       |
| Python-2.0                        | 1       |
| **Total**                         | **377** |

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
3. **freedom-ipfs** — MIT OR Apache-2.0
4. **libradicle** — MIT OR Apache-2.0
5. **Myotis** — Apache-2.0, _with the upstream `NOTICE` text reproduced_ (§4(d))
6. **Arti** — MIT OR Apache-2.0, Copyright 2019-2025 The Tor Project, Inc.
7. **OpenLV + websocket-mqtt** — LGPL-3.0, _with relinking instructions_
8. **highlight.js** — BSD-3-Clause
9. **marked** — MIT
10. **DOMPurify** — MPL-2.0 OR Apache-2.0
11. **@ghostery/adblocker** — MPL-2.0
12. **Ad-blocking filter lists** — CC BY-SA
13. **Chain and token marks** committed under `src/renderer/assets/` — third-party marks, terms unconfirmed (see _Assets_)
14. **All npm production dependencies** with MIT/ISC/BSD/Apache licenses
15. **AppImage runtime** (Linux `.AppImage` only) — MIT runtime with statically linked LGPL-2.1 libfuse, BSD squashfuse/zstd, MIT musl/mimalloc and Zlib zlib; not checked by `licenses-audit.test.js`, see _AppImage runtime_
16. **pdfjs-dist** — Apache-2.0, plus its bundled JBIG2, OpenJPEG, qcms, QuickJS, CMaps and ICC profiles (see _pdfjs-dist_)
17. **PDF standard fonts** in `src/renderer/assets/pdf-fonts/` — Liberation Sans 2.1.5 under OFL-1.1 with its Reserved Font Name, and the two Foxit fonts under BSD-3-Clause
18. **x402** (`@x402/core`, `@x402/evm`) — Apache-2.0, _with both upstream `NOTICE` texts reproduced_ (§4(d)); not checked by `licenses-audit.test.js`, see _x402_
19. **usb** — MIT binding with statically linked LGPL-2.1-or-later libusb 1.0.26, _with the route to replace it_; not checked by `licenses-audit.test.js`, see _usb (libusb)_

`licenses-audit.test.js` checks 2–13 against what `package.json`'s `build` config and the `src/**/*` files pattern actually ship, and fails on anything new that has not been classified.

## License files shipped in the app

`build.extraResources` puts the licence texts themselves inside every artifact, so a user who has only the installed application can read them:

- `resources/LICENSE` — MPL-2.0, Freedom Browser's own licence
- `resources/NOTICES` — this attribution set
- `LICENSES.chromium.html` — Chromium's third-party notices (see _Electron Framework_ above for the per-platform path)

---

## Copyleft Analysis

### Strong copyleft (GPL/AGPL): NONE — two found and removed

`pdfjs-dist`'s `standard_fonts/` carried Liberation Sans 1.x (GPL-2.0 with a font exception) and is now left out of the package; see _pdfjs-dist_ above and [#962](https://github.com/solardev-xyz/freedom-browser/issues/962). `src/renderer/vendor/qrious.min.js` (GPL-3.0) was shipping unreferenced; see _Resolved during this audit_ above. Nothing else in the production tree or the vendor directory is GPL or AGPL.

The EasyList-family filter lists are offered under "GPLv3+ **or** CC BY-SA 3.0+"; Freedom redistributes them under CC BY-SA, so no GPL obligation attaches. The uBlock Origin filters and scriptlets in `assets/adblock/` are GPL-only, shipped alongside Freedom as separate files rather than combined with it — see _The GPL question_ under _Assets_ for the position and the maintainer's decision.

### Weak copyleft: present and handled

- **MPL-2.0** (13 packages) — file-level copyleft, same license as Freedom itself, all consumed unmodified. No obligation beyond notice.
- **LGPL-3.0** (5 packages: `@openlv/{core,session,signaling,transport}`, `websocket-mqtt`) — shipped as one isolated, regenerable bundle so §4 relinking is possible. See _The LGPL question_ above.
- **LGPL-2.1** (libfuse, statically linked into the Linux AppImage runtime) — a separate upstream program, attributed in `NOTICES`, whose published upstream source meets §6 (maintainer decision, 2026-10-07). See _AppImage runtime_ above.
- **LGPL-2.1-or-later** (libusb 1.0.26, statically linked into `usb`'s native addon) — a separately loaded, replaceable addon whose libusb source ships in `app.asar.unpacked`, attributed in `NOTICES`. §6 is met by the shipped source and the replaceable addon (decided 2026-12-17). See _usb (libusb)_ above.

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

Freedom Browser can be released under MPL-2.0, with these conditions:

- **Zero GPL/AGPL code ships** — true only after removing `qrious.min.js`
- **Weak copyleft (MPL-2.0, LGPL-3.0) is present and handled**, not absent; **LGPL-2.1 in the Linux AppImage runtime** is attributed, and §6 is met by upstream's published source (decided); **LGPL-2.1-or-later libusb in `usb`'s addon** is attributed and its source ships, and §6 is met by that and the replaceable addon (decided)
- **All runtime binaries and native addons in `resources/` are permissively licensed** (the AppImage runtime is the exception above; `usb`'s addon, unpacked from `app.asar`, is the other)
- **Myotis and x402 require their upstream `NOTICE` reproduced**, per Apache-2.0 §4(d)
- **Assets are original works**, except the CC BY-SA filter-list data and the third-party chain/token marks

### Checklist Before Release

- [x] `LICENSE` file with MPL-2.0 text
- [x] `package.json` `license` field is `MPL-2.0`
- [x] `NOTICES` names every shipped binary, addon and vendor bundle
- [x] Myotis's upstream `NOTICE` reproduced verbatim
- [x] `@x402/core`'s and `@x402/evm`'s upstream `NOTICE` files reproduced verbatim
- [x] LGPL relinking instructions present in `NOTICES`
- [x] Maintainer decision recorded for the AppImage runtime's LGPL-2.1 libfuse
- [x] Maintainer decision recorded for `usb`'s statically linked LGPL-2.1-or-later libusb (2026-12-17, see _usb (libusb)_)
- [x] No GPL/AGPL code in the packaged artifact
- [ ] Add MPL-2.0 header comments to source files (optional but recommended)
- [x] Electron's `LICENSES.chromium.html` ships in every artifact, macOS included

---

_Re-derived from the installed tree on 2026-12-25 against `0.8.9` (re-stamped on 2026-12-27, nothing shipped moved since rc.7), which carries the dependency refresh of 2026-12-23 and the Pi 1.12.0 and semver update of 2026-12-25 (see their addenda), with otherwise only Pi 1.10.0 and Colibri 3.2.5 moved since the 2026-12-17 re-derivation for `0.8.9-rc.1`. Kept honest by `licenses-audit.test.js`._

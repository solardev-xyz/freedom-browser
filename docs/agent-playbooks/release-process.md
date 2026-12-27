# Release Process Playbook

Use this playbook when cutting a new Freedom release (any `MAJOR.MINOR.PATCH` bump).

It complements `changelog-process.md` — that playbook covers the mechanics of writing `CHANGELOG.md`; this one covers the surrounding branch, version-bump, build, tag, and publish steps.

**Builds are made by CI, not on a laptop.** Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds every platform on GitHub-hosted runners, signs and notarizes macOS, and attaches the artifacts to a GitHub Release. A release therefore needs no `.env`, no Mac, no Docker and no Windows VM to _build_ — only to _test_ (§6). The version string is the marker for what a build is: `<version>-rc.N` tags become public **Pre-releases** for testing, the bare `<version>` tag becomes a **draft** that is published after the smoke test. Tags are never moved; a bad build means a new number. Building locally remains possible as a fallback (Appendix A).

The flow at a glance:

1. Branch `release/<version>` off `main` (§0), set the version to `<version>-rc.1` (§1), refresh dependencies (§2), draft the changelog (§3), check licenses and UI consistency (§4).
2. Once CI is green on the branch head, tag `v<version>-rc.1` and push (§5). CI publishes a pre-release. Smoke-test it on every platform (§6). Fix on the release branch, bump to `rc.2`, wait for CI to go green on the bump, tag again — until a candidate is clean.
3. Set the bare `<version>`, finalize the changelog, and once CI is green on that commit, tag `v<version>` (§5). CI produces a draft release from the same tree that just passed. Re-check the draft's assets (§6, short form).
4. Upload the draft's assets to `freedom.baby`, update the website, publish the draft (§7). Merge the branch into `main` (§8) and open the next dev cycle (§9).

An Electron security fix with a deadline does not wait for this cycle: it takes the [Security release (Electron)](#security-release-electron) fast path below, which reuses §1 and §4–§9 and skips the rest.

Myotis packaging also builds the checked-in native supervisor before binary
preflight (`scripts/build.js`). Native macOS builds compile every requested
architecture; Linux builds use the target host compiler; Windows release CI
activates its already installed x64 MSVC tools. No supervisor step downloads a
compiler. A foreign-target local build must supply the matching source-built
helper in `myotis-bin/<os>-<arch>/`. See
[Myotis isolation](../myotis-process-isolation.md) for outstanding runtime and
Windows qualification; source compilation alone is not a release pass.

## 0. Create a release branch first

All release work happens on a dedicated branch off `main`, never on `main` directly.

Naming convention (matches prior releases like `release/0.6.2`):

```
release/<version>
```

For example, for 0.8.5:

```
git checkout main
git pull --ff-only
git checkout -b release/0.8.5
```

Rationale:

- Keeps `main` unblocked while the release is being stabilized.
- Gives a clear target for last-minute build/changelog fixups without polluting feature history.
- Every tag — candidates and the final — is created on this branch, so CI builds exactly the tree you stabilized here, and a broken build is fixed here before anything lands on `main`.

Push the branch as soon as it exists (`git push -u origin release/<version>`): the changelog link on the website (§7) points at it, and fixes during the candidate loop arrive as PRs against it.

## 1. Set the version

Between releases, `main` carries a `<next>-dev` version (see §9). On the release branch the version goes through candidates and ends at the bare release number:

- `<version>-rc.1`, `<version>-rc.2`, … for each candidate build (use `-alpha.N` for builds you do not yet believe are shippable);
- `<version>` for the final.

Each bump touches exactly two files:

- `package.json` — top-level `"version"`.
- `package-lock.json` — the two top-level `"version"` entries (root object and the `""` package entry). Ignore any `0.X.Y` strings inside transitive dependency version ranges (e.g. `iconv-lite`).

`npm version <value> --no-git-tag-version` edits both; check the diff, because it also normalises unrelated escapes in `package.json` (it rewrote the `\u2013` in `description` once — revert that). No other source file hard-codes the version: the renderer, `electron-builder` and `electron-updater` all read it from `package.json` at runtime/build time, and the release workflow refuses to build a tag that does not match it.

If the release version differs from the in-flight `<next>-dev` (for example, the cycle was opened as `0.8.1-dev` but is being shipped as `0.8.5`), set the new version directly — the dev suffix exists to make local builds self-identify, not to commit you to a specific number. Rename the matching GitHub milestone at the same time so its issues stay attached.

Commit style:

```
chore(release): cut <version>-rc.1
chore(release): bump version to <version>      # the final
```

Why semver pre-release identifiers and not a separate branch or tag scheme: they show up in every artifact name, in About, and in the update manifests; electron-updater orders them correctly (`<version>` is newer than `<version>-rc.N`, so a tester on a candidate is upgraded to the final automatically); and the release workflow keys its behaviour on them (a hyphen in the tag means "public pre-release", none means "draft").

## 2. Refresh dependencies

On the release branch, before finalizing the changelog, bring npm packages and bundled binaries to their latest versions. Until 1.0 that includes new majors, and holding a package back needs a named reason ([`dependency-updates.md` § Target version](dependency-updates.md#target-version-the-latest-until-10)). Per `AGENTS.md` rule 9, **this requires explicit releaser approval per bump** — agents working through this step should triage and propose, not unilaterally upgrade.

**Land the refresh through a pull request into the release branch, not a direct push.** Branch off `release/<version>` (for example `chore/deps-<version>`), make the approved commits there, and open the pull request against `release/<version>`, so the work is reviewed before it lands and still stays out of `main`. Its description follows `dependency-updates.md` § Pull request format. The 0.8.9 refresh was pushed straight to the release branch, and its review ([#1535](https://github.com/solardev-xyz/freedom-browser/pull/1535)) could only come after the fact, between two snapshot branches.

### npm dependencies

Run `npm outdated --json` and triage:

- **In-range bumps** (`wanted == latest`): patch and minor updates that semver guarantees back-compat for. Default to taking them all unless one has a known regression.
- **Out-of-range bumps** (`wanted < latest`): a new major (or a constrained range still pointing at an older line). Until 1.0, default to taking it, together with the code changes it forces, on `main` at the start of a release cycle; after the first rc, move it to the start of the next one. These three checks show what the bump needs, and whether something outside Freedom blocks it:
  1. **Own-API check**: read the release's breaking-changes notes and `grep` the codebase for each removed/deprecated API. Zero hits is necessary but **not sufficient** on its own — see #2.
  2. **Native-module compatibility check** (mandatory for Electron majors and anything else that brings a new V8 / Node major): run `npm install --save-dev <pkg>@<target>` followed by `npm ci` and watch `electron-builder install-app-deps` rebuild every native module against the new headers. If **any** rebuild fails, the bump is **blocked by upstream**, regardless of how clean #1 came out. Check the failing module's GitHub issues for a `<bump>` compatibility tracker — there is usually a public one. **The 0.7.2 cycle hit this**: `better-sqlite3@12.10.0` could not compile against Electron 42's V8 14.8 because V8 removed `PropertyCallbackInfo::Holder()`; upstream had explicitly rolled back Electron 42 prebuilds ([WiseLibs/better-sqlite3#1470](https://github.com/WiseLibs/better-sqlite3/pull/1470)). The Electron 41 `grep` audit showed zero affected APIs in our own code — the breakage surface was entirely in the native-module ecosystem.

     **This check no longer covers `better-sqlite3`.** Since the v13 bump it is deliberately excluded from the `install-app-deps` pass: it ships Node-API prebuilds for every target we package and `scripts/better-sqlite3-prebuilds.js` deletes its unused `binding.gyp` from `postinstall`, so `@electron/rebuild` never classifies it as native and never touches it. A clean `install-app-deps` therefore says **nothing** about better-sqlite3 — do not read it as a pass. That is safe by construction (Node-API is ABI-stable across Node/V8 majors, which is exactly why upstream ships one addon per platform instead of one per Electron version, and why the 0.7.2-era `PropertyCallbackInfo::Holder()` breakage cannot recur), but the bump still has to be validated at _runtime_ rather than at rebuild time: on the new Electron, run the harness e2e specs that exercise the SQLite-backed stores — `npx playwright test --project=harness private-windows.spec.js --reporter=list` (prefix with `xvfb-run -a` on Linux; the mac release host of §5 has no `xvfb-run`), which writes and reads back real history and downloads-history rows — plus `npm test` (the `src/main/history.test.js`, `payment-history.test.js` and `downloads/*` suites open real databases). Same rule for any other dependency that ships Node-API prebuilds and gets pruned out of the rebuild pass.

  3. **Build-pipeline check**: for changes that alter install behavior (e.g. Electron 42 removed its own `postinstall` in favor of lazy download), verify the docker linux build pipeline still produces working artifacts. `npm ci` inside a container can behave differently from a local install.

  Merge the bump once all three checks pass **and** the verification budget for manual cross-platform smoke testing (mandatory for Chromium-level changes, since `npm test` will not catch web-platform behavior shifts) is available. If a check fails because of Freedom's own code, fix that code as part of the bump. If upstream blocks it, or the smoke-testing budget is missing, hold the package back with that as the named reason, and move the bump to the start of the next cycle. Electron majors in particular are usually large enough to lead their own release ("`Upgraded Electron 41 to 42 (Chromium 148, Node 24.15)`" as a top-line `Changed` entry, matching `0.7.0`'s "Upgraded Electron to 41").

A patch or minor bump can add a **native addon** to a dependency that had none — and `install-app-deps` will not tell you, because a Node-API prebuild is never rebuilt (same blind spot as better-sqlite3 above, arrived at from the other direction). Watch for a new `prebuilds/` directory or a new `node` condition in the package's `exports` map in the diff of `npm outdated`'s candidates, and validate the affected feature at _runtime under Electron_, not just under `node`: an addon that is clean in a plain `node` process can still crash Electron's main process, which links a different allocator and a differently-configured V8. See "Known regressions and in-repo workarounds" below for the one case we carry.

Apply approved bumps with `npm update` (matches `0.7.1`'s `chore(deps): refresh in-range bumps` commit). This updates `package-lock.json` to the resolved versions without touching the declared `^` ranges in `package.json`, because the ranges already permit those versions. Use `npm install <pkg>@<version>` only when you need to widen a `^` range or pin an exact version. Re-run `npm ci && npm run lint && npm test` before committing to catch regressions.

**Re-run `npm outdated` after `npm update` and before committing.** Every approved in-range package must no longer appear in `npm outdated` (or, if it still appears, show `current == wanted == latest`): a package that is fully up to date drops out of the list, so one still listed below `latest` was held back. `npm update` leaves a package where a peer range holds it and says nothing: in the 0.8.9 refresh `@babel/core` stayed at 8.0.10 under `@babel/preset-env`'s peer while the commit body listed it as 8.1.8. Such a package needs its range floor raised with `npm install <pkg>@^<version>`. Write the commit body from the lockfile diff, not from the approved list.

**Start from a tree that matches the lockfile, and resolve with the npm CI uses.** Two ways this step has produced a wrong answer, both of which survive a clean local run:

- **A stale `node_modules` makes `npm outdated` fiction.** Its `current` column is read from the installed tree, not the lockfile, so a checkout that has not been installed since the last release reports the *previous* release's versions and silently reclassifies majors as in-range. Run `npm ci` before `npm outdated`, and sanity-check that no `current` sits below its own declared range floor. `npm outdated`'s `latest` is also served from cache and can lag the registry — in the 0.8.6 cycle it reported `@babel/core`'s latest as 7.29.7 while the registry said 8.0.6, turning two ordinary in-range patches into apparent out-of-range majors. Confirm any surprising `latest` with `npm view <pkg> dist-tags`.
- **npm resolves optional dependencies differently across its own versions.** The 0.8.6 refresh was resolved with the npm bundled in Node 24.8 (11.6.0), which drops optional entries it will not install on the host platform. CI runs Node 24 as resolved by `actions/setup-node` — 24.21, npm 11.19.0 — whose ideal tree still contains them, so every job failed `npm ci` with `EUSAGE … Missing: @electron/windows-sign, cross-dirname, fs-extra, postject, commander`. A local `npm ci` on the older npm accepts the same lockfile, so the pre-commit run cannot catch it. Match the runner's Node before regenerating the lockfile (`nvm install 24.21.0`), and treat a lockfile diff that only *removes* optional transitives as the symptom.

**An Electron bump is never lockfile-only.** `scripts/check-electron-version.test.js` holds `package.json`'s range floor at the pinned version, so the bump needs `npm install --save-dev electron@<new>` rather than `npm update`, and `licenses-audit.test.js` records the lockfile-resolved version, so `licenses-audit.json` and `LICENSE_AUDIT.md` move in the same commit. All three fail together until they agree.

### Known regressions and in-repo workarounds

Bumps that are held back, or taken only together with a workaround, are recorded here so a later `npm update` does not silently undo them. Each entry says what to re-check before removing it.

- **`@corpus-core/colibri-stateless` — pinned exact, native addon force-disabled.** 2.0.5 (2026-08-14) added a native N-API addon (`prebuilds/<platform>-<arch>/colibri_native.node`) plus a `node` conditional export that prefers it over the WASM build 2.0.4 shipped exclusively. Electron's main process matches that `node` condition, and the addon segfaults the process while verifying an `eth_call` proof — i.e. every ENS content-hash lookup, so typing an `.eth` name closed the browser (found by the `e2e-ant` job's `test-e2e/live/eth-sites.spec.js` during the 0.8.5-rc.4 dependency review, [#267](https://github.com/solardev-xyz/freedom-browser/pull/267)). The same JS is clean on stock `node`, so it is not our usage. `src/main/ens/colibri-runtime.js` sets upstream's `C4_DISABLE_NATIVE=1` before the package is required, which restores the pre-2.0.5 runtime _choice_ — the WASM verifier. It does **not** restore the last known-good verifier bytes: `c4w.wasm` itself changed across the bump (2.0.4 sha256 `32eb265c…`, 1118419 bytes; 2.0.6 `7bd999c2…`, 1130756 bytes), so proof behaviour still has to be re-validated on every bump rather than assumed unchanged. `package.json` keeps an exact pin (no `^`) because the workaround depends on that opt-out continuing to exist. `src/main/ens/colibri-runtime.test.js` fails if the opt-out is dropped, if anything requires the package directly, or if a bump renames the upstream escape hatch. Observed as of 2026-09-08 against 2.0.5/2.0.6 on Electron 43.0.0 and 43.6.0; the Electron 43 -> 44 bump kept the workaround unconditional and did **not** re-run the native path, so the crash is unconfirmed either way on 44.x. **Still load-bearing at 3.0.0 on Electron 44.4.4** (0.8.6): the package continues to ship `prebuilds/` for all five packaged platforms and the `node` conditional export, so dropping the opt-out would hand Electron's main process the addon again. The WASM moved once more across the major — `c4w.wasm` is `d5d9f3d9…`, 1364256 bytes at 3.0.0, against 2.0.6's `7bd999c2…`/1130756 — and 3.0.0 also changed the proof wire format, so a v3 verifier cannot consume the v2 proofs the recovery worker used to request; [#386](https://github.com/solardev-xyz/freedom-browser/pull/386) re-derived that path and `docs/audits/evidence/colibri-v3-2026-09/` is its qualification evidence. Treat that evidence as the 3.0.0 re-validation, not as a reason to skip the next one. **Still load-bearing at 3.0.1** (2026-10-07): only `c4w.js`, `c4w.wasm` (`86c981e7…`, 1371514 bytes) and the prebuilds changed, the `node` export and `prebuilds/` remain, and the same evidence directory's 3.0.1 section records the re-validation. **Still load-bearing at 3.0.2** (2026-10-07): only `c4w.wasm` (`d84bac79…`, 1371569 bytes) and the prebuilds changed, for an upstream header-cache double free ([corpus-core/colibri-stateless#395](https://github.com/corpus-core/colibri-stateless/pull/395)); the `node` export and `prebuilds/` remain, and the evidence directory's 3.0.2 section records the re-validation, including the live `eth-sites.spec.js` run. **Still load-bearing at 3.0.3** (2026-10-28): `c4w.wasm` (`3244888b…`, 1372803 bytes), `c4w.js`'s emscripten glue and the prebuilds changed, for a stricter `eth_call` verifier ([corpus-core/colibri-stateless#407](https://github.com/corpus-core/colibri-stateless/pull/407): a read storage slot missing from the proof now fails instead of verifying as zero) and an MIT relicense of the `op_zstd` wrapper compiled into every binding ([corpus-core/colibri-stateless#403](https://github.com/corpus-core/colibri-stateless/pull/403)); the `package.json` exports, the `node` export and `prebuilds/` are unchanged, and the evidence directory's 3.0.3 section records the re-validation. **Still load-bearing at 3.2.4** (2026-12-17): `c4w.wasm` (`799475c7…`, 1454971 bytes), the JS bindings and the prebuilds changed; the `node` export, `prebuilds/` for the same five platforms and `runtime_node.js`'s `C4_DISABLE_NATIVE` check remain. 3.1.1 binds account reads to the requested block and 3.2.1 proves `safe`/`finalized`; the router still asks Colibri only for the reads it did at 3.0.3. The evidence directory's 3.2.4 section records the re-validation, and that Myotis checkpoint recovery against the hosted provers fails on 3.0.3 and 3.2.4 alike since they stopped sending fresh pre-3.2.5 clients sync data. **Still load-bearing at 3.2.5** (2026-12-22): `c4w.wasm` (`c9c04133…`, 1465263 bytes), the JS bindings and the prebuilds changed; the `node` export, `prebuilds/` for the same five platforms and `runtime_node.js`'s `C4_DISABLE_NATIVE` check remain. 3.2.5 also adds a fork-schedule refresh that asks the package's built-in beacon hosts before a read, so `colibri-worker.js` sets `skip_fork_schedule` to keep reads on the prover alone (#1059); re-check that on every bump. The evidence directory's 3.2.5 section records the re-validation, including live Myotis checkpoint recovery passing again on both chains. Before removing the workaround, re-run the native path on the current release (`C4_DISABLE_NATIVE` unset) through `npm run test:e2e:live -- test-e2e/live/eth-sites.spec.js`. No upstream issue was filed: [#292](https://github.com/solardev-xyz/freedom-browser/pull/292) §6 carries a ready-to-file draft that was left as a maintainer decision, so check `corpus-core/c4`'s issues and release notes for the crash directly (and file that draft if nothing covers it) rather than expecting a linked tracking issue.

### Audit warnings

After updating, run `npm audit` and decide per advisory:

- **Auto-fixable, non-breaking**: take `npm audit fix`.
- **Auto-fixable but `--force` required** (downgrades a top-level dep across a major): do **not** take the auto-fix. Add an `overrides` block in `package.json` pinning just the transitive to a non-vulnerable version. `0.7.1` did exactly this for `uuid` under `@metamask/utils`; the same pattern applies to anything where the auto-fix would regress a direct dependency.
- **Not exploitable in our usage**: document why in the commit body (`0.7.1`'s commit explains the `uuid.v3/v5/v6` advisory is unreachable from our import graph).

### Bundled binaries (Ant, freedom-ipfs, Radicle, Arti, Myotis)

Ant is the exception to the "resolve latest" rule: `scripts/fetch-ant.js` pins a known-good tag (`PINNED_RELEASE_TAG` in the script) so CI and releases install the exact version that was tested. To bump Ant, change the pin in the script **together with** `PINNED_SHA256SUMS_DIGEST` (the sha256 of the new release's `SHA256SUMS` asset — the in-repo trust root that makes a later swap of the release assets detectable; compute it with `shasum -a 256` on the freshly downloaded file) and let CI validate it; `ANT_RELEASE_TAG` (a tag, or `latest`) overrides for local testing only and skips the digest check. Every bump must also keep the real-binary integration test green (`src/main/identity/__tests__/integration/bee-to-ant-migration.test.js`, run in the `e2e-desktop` CI job, in the section that was the `e2e-onboarding-identity` job) — it guards the invariant that antd never self-creates `keys/swarm.key`, which the upgrade-path identity migration depends on.

`freedom-ipfs` is pinned the same way: desktop intentionally consumes a pinned GitHub release asset with a checked checksum, so updating it means changing the pinned release metadata in `scripts/fetch-freedom-ipfs-native.js`.

The remaining fetch scripts use their pinned upstream release metadata.

All six `scripts/fetch-*.js` share one download policy, `scripts/lib/fetch-with-retry.js`: 4 attempts with ~1s/3s/9s jittered backoff on HTTP 5xx, 429, connection errors and per-attempt timeouts; **no** retry on any other 4xx (a missing asset is an answer, not weather); a per-attempt deadline sized for what is being fetched (30s for release JSON and `SHA256SUMS`, 10 minutes for a binary) plus a 60s socket-inactivity timeout; and a temp-file-then-rename write, so a failed attempt can never leave a partial archive for the checksum step to find. Checksum verification deliberately sits *outside* the retry loop — a digest mismatch is corruption or tampering and fails the run immediately. `fetch-arti.js` has no HTTP of its own (cargo does the downloading), so the same loop wraps its `cargo install`, retrying only failures whose output names a crates.io/network problem and never a compile error.

| Binary                                                | Authoritative source the fetch script reads                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Ant (`scripts/fetch-ant.js`)                          | `https://api.github.com/repos/freedom-hq/ant/releases/tags/<PINNED_RELEASE_TAG>` (pinned in the script; `ANT_RELEASE_TAG` overrides) |
| freedom-ipfs (`scripts/fetch-freedom-ipfs-native.js`) | pinned GitHub release in the fetch script                                                                                            |
| libradicle (`scripts/fetch-radicle-addon.js`)         | pinned GitHub release in the fetch script                                                                                            |
| Arti (`scripts/fetch-arti.js`)                        | `ARTI_VERSION` in the script — a crates.io version, built from source (`ARTI_VERSION` overrides for local testing)                   |
| Myotis (`scripts/fetch-myotis.js`)                    | `scripts/myotis-release.json` — `releaseTag`, the `abi` gate, the `SHA256SUMS` digest and a per-target digest for all five addons    |

To check whether the bundled binary is stale, compare its self-reported version against the source above:

```
./ant-bin/<arch>/antd --version
./arti-bin/<platform>-<arch>/arti --version      # arti.exe on Windows
```

For native addons, compare the pinned release in its fetch script against the release you intend to ship, then update the asset name/checksum together.

Arti is the one binary compiled rather than downloaded, so its bump has two extra steps. Read the [Arti changelog](https://gitlab.torproject.org/tpo/core/arti/-/blob/main/CHANGELOG.md) across the whole range for CLI and `arti.toml` changes — `src/main/tor-manager.js` drives the binary by `arti proxy -c <config>` and by config keys, and Arti removes long-deprecated options at major versions (2.0.0 dropped `proxy.socks_port`). Check `cargoFeatures()` in the same script while you are there: the Windows build passes Arti's `static-sqlite` feature (Windows has no system SQLite, and without it the link fails with `LNK1181: cannot open input file 'sqlite3.lib'`), and a major version may rename or drop that feature. Then bump `MIN_RUST_VERSION` in the fetch script alongside `ARTI_VERSION` when the release raises its MSRV: the release runners reuse a preinstalled toolchain when one is present, and this check turns a too-old one into an immediate failure instead of a compile error minutes into the build. Finally, check on Windows that Tor reaches "Sufficiently bootstrapped": a dependency of Arti 2.7.0 hung on Windows only, so Tor never bootstrapped there while macOS and Linux worked ([#925](https://github.com/solardev-xyz/freedom-browser/issues/925)).

Myotis is the one binary whose bump can require **code** changes, because the loader gates on an exact engine ABI. If `abi` moves in `scripts/myotis-release.json`, `src/main/myotis/myotis-child.js`'s `EXPECTED_ABI` and `checkpoint-store.js`'s `nativeCheckpointApi` move with it — and the latter means generations recorded against the old number are preserved and replaced rather than resumed, so the upgrade re-syncs once and that belongs in the changelog. Read the release notes across the **whole** range for what each ABI step changed: v0.1.11's 26 -> 29 made `eth_call` enforce its block argument (previously ignored by the Node addon) and refuse a NULL `to`; v0.1.13's 32 -> 36 changed what calls, estimates and sends answer (a permanent `-32602` refusal, `infeasible`, a `rejected` send) and added the transaction-object entry points, without touching the checkpoint contract, so `nativeCheckpointApi` stayed 29 and generations resume. v0.1.14's 36 -> 38 extended two payloads only (37: an `unwatch` key in the log-index config Freedom does not use; 38: `snap2ServingPeers`, a subset of `snapServingPeers`, in the status JSON), so no entry point, no readiness input and again not `nativeCheckpointApi` moved. v0.1.15's 38 -> 45 added entry points Freedom does not call (39 DNS discovery, 40 `createAccessListJson`, 43 Tor storage directories, 45 a handle-less send check), result keys it does not read (41 `blockTimestamp` on account and ENS results, 42 an `ownership` ENS method) and one behaviour change it does: 44 refuses bytes that are no relayable transaction with the permanent `-32602` instead of gossiping them, which `myotis-manager.js` now maps to a definite refusal rather than an uncertain broadcast. `nativeCheckpointApi` again stayed 29. v0.1.16's 45 -> 47 added two entry points Freedom does not call (46 `getProofJson` for `eth_getProof`, 47 `resolveBlockHashJson` for EIP-1898 block-hash selectors, which also widened `getProofJson`'s `block` to a hash) and no status key; the router sends Myotis only `latest` reads, so nothing Freedom parses moved and `nativeCheckpointApi` stayed 29. v0.1.18's 47 -> 50 (via v0.1.17's 49) changed payloads Freedom does not use (48 topic entries in the log-index config, 49 a `reverseClaim` in `ensRecordJson`'s offchain envelope) and added `dataUsage`/`networkMetering` to the status JSON (50, dropped by the allowlist) with a metering call Freedom does not make; again only constants moved and `nativeCheckpointApi` stayed 29. v0.1.25's 50 -> 62 (via v0.1.19 to v0.1.24) added engine calls the Node addon does not export (51 address activity, 53 raw-transaction reads, 54 `debug_traceCall`, 55 `eth_simulateV1`, 57 listen ports, 58-59 the stale-anchor refresh and its policy, 60-62 the address history on Swarm), a `blockHash` key on account and `eth_call` results (52) and status keys the allowlist drops (56 `allowMetered`/`meteredHold`, plus `checkpointAlarm`); the addon's own exports did not change, so again only constants moved and `nativeCheckpointApi` stayed 29. The upstream repository moved to `VesperBats/myotis` during that range (v0.1.21); `biafra23/myotis` URLs redirect, and release attestations verify under the new name only. The 0.8.6 bump also found the ABI hard-coded in two places the pin does not reach — `scripts/verify-myotis-checkpoint-addon.js`, which fails `npm run myotis:download` outright, and `ci.yml`'s Myotis ABI check in the `native-addons` job (formerly `myotis-addon-load`), which fails every platform in CI and cannot fail locally. Both now read `abi` from the pin; keep it that way rather than adding a third literal. Myotis is also Apache-2.0 with an upstream `NOTICE`, so §4(d) applies on every bump (see the note above).

For each binary/addon that's behind, re-run its fetch script (`npm run ant:download` / `ipfs:download` / `radicle:download` / `tor:download` / `myotis:download`, the Arti one being the build above) and verify the result still passes `npm run check-binaries`. Downloaded binary directories are gitignored, so the refresh usually produces no file-tree change. Document versions in the changelog and the matching build commit.

### Commit style

Match `0.7.1`'s grouping: one commit for npm refresh (lockfile + any `overrides`), a separate commit per bundled-binary group only if the upstream version changed. Body lists the bumps as `name old -> new` lines (no decorative arrows) and documents any audit decisions taken (see Audit warnings above).

```
chore(deps): refresh in-range bumps[ and clear <advisory> audit advisory]
chore(build): update bundled <binary> to <version>
```

### Changelog placement

Per `changelog-process.md` § Categorising dependency updates, dependency updates inside an active major series default to `Security` (they almost always carry upstream security fixes). The next step (§3 Finalize the changelog) is where this lands.

## 3. Finalize the changelog

Follow `changelog-process.md` in full. Key points for release branches:

- **Baseline is the previous release's tag** (`git rev-list -n 1 v<prev>`), not "the last version bump commit" — on a release branch the last bump is the `cut <version>-rc.N` commit and would yield an empty range. Sweep merged PRs in that window as well as commits; read PR descriptions, not titles.
- **Two phases.** During the candidate loop the section stays under `## [Unreleased]`: write and review it early (ideally before `rc.1`, at the latest while `rc.1` is being tested) so testers read the same notes the release will ship. When the bare version is cut, replace the heading with `## [<version>] - <YYYY-MM-DD> "<Codename>"` (date from `git show -s --format="%ad" --date=short HEAD`) in the same commit as the version bump or right after it.
- **Codename.** Since 0.8.8 a release can carry a one-word codename (0.8.8 is "Goa"). The releaser picks it before the final is cut; how to pick one is in the [org runbook](https://github.com/solardev-xyz/freedom-org/blob/main/releases/RELEASING.md). It appears in exactly two places: the version heading above, and the GitHub Release title in §7 (`Freedom <version> "<Codename>"`). Never in the version string, a tag or an artifact name (`0.8.8`, `v0.8.8` stay plain), and never as an entry in the notes. A release without one keeps the plain `## [<version>] - <YYYY-MM-DD>` heading; the tooling that reads the heading (the release dashboard, `changelog:assemble`) matches on the `## [<version>]` prefix and accepts either.
- Do **not** leave an empty `## [Unreleased]` section behind, and do not expect the next feature PR to bring it back: under the fragment flow no pull request edits `CHANGELOG.md` at all, so nothing re-introduces the heading until the next release assembles. `changelog-process.md` step 9 is where it comes back — add it above the latest released version before assembling, or `npm run changelog:assemble` exits 1 (dry run and `--write` alike) with `CHANGELOG.md has no '## [Unreleased]' heading to assemble into`.
- `CHANGELOG.md` is not read by §4 (license and UI checks) or by candidate builds (§5, `rc.N` tags), so those run in parallel with the review. The **final** tag (§5) and the website update (§7) freeze the changelog state visible to end users and must wait until the reviewed text is on the release branch.

Commit style:

```
docs(changelog): add user-facing <version> release notes
```

**Review gate (when drafted by an agent).** Agent-drafted changelog text is not committed to the release branch until the releaser has approved it. Two ways to hold that, pick by who is drafting:

- _Releaser working in their own checkout with an agent:_ leave the `CHANGELOG.md` edits — the assembled fragments plus the drafted section, `changelog-process.md` step 9 — unstaged, present the diff, create the `docs(changelog): …` commit only after explicit approval. Corrections before approval are edits in the working tree, not amends.
- _Agent working on its own branch (the alan flow used for 0.8.5):_ the agent opens a PR **against `release/<version>`** (explicit `--base`; the default is `main`) touching only `CHANGELOG.md` and the `changelog.d/` fragments it consumes — the assemble and the `git rm changelog.d/*--*.md` of `changelog-process.md` step 9 belong in that same PR, so the merge approves the assembled text and retires the fragments together — with a per-entry "verified against" list in the description. The PR is the presentation; the releaser's merge is the approval. Corrections land as further commits on the PR branch — do not amend — and the PR description must state which entries changed and any judgement calls left for the releaser (category placement, whether to announce a feature whose PR is still open, link targets). Expect more than one round: the 0.8.5 changelog took an alan review plus two maintainer-directed fix rounds before merge. `alan fix <repo> <pr> "<numbered instructions>"` is the tool for those rounds.

Either way, run the side-by-side comparison in `changelog-process.md` § Review gate against the previous shipped section before presenting, and again after each fix round; the rules there were written from what the 0.8.5 draft got wrong.

## 4. Check licenses and UI consistency

CI covers what `npm test` and `npm run lint` used to cover here: every push to the release branch runs the full CI matrix (macOS and Windows included, unlike a pull request into `main` without the `full-ci` label — see "The merge queue" below), and the release workflow runs `check-binaries` itself before packaging. What remains manual:

**License check.** `NOTICES`, `LICENSE_AUDIT.md`, and `licenses-audit.json` must describe what the artifacts actually contain. Most of that is now enforced: `licenses-audit.test.js` derives the bundled-component inventory from `package.json`'s `build.extraResources` (every scope) and from everything `build.files`' `src/**/*` pattern commits into `app.asar` — `src/renderer/vendor/` and the assets beside it — fails on any component that ships without being classified and attributed, holds the audit's baseline to `package.json`'s version, cross-checks each recorded version against its pin (`fetch-ant.js`, `fetch-myotis.js`, `fetch-arti.js`, `fetch-freedom-ipfs-native.js`, `radicle-addon-version.js`, the lockfile), and rejects any GPL/AGPL-licensed vendor file or production package. It runs in the normal `npm test` matrix, so a red branch tells you before you tag.

Presence in the _artifact_ is checked separately, because config alone cannot prove it: `test-e2e/packaged/notices.spec.js` runs on all six release smoke legs (§6) and asserts the built package really carries `resources/NOTICES`, `resources/LICENSE` and Chromium's `LICENSES.chromium.html`. macOS is why — the `.dmg`/`-mac.zip` carry only the bundle, and electron-builder before 26.18 deleted the `LICENSES.chromium.html` Electron ships beside the executable when it built a `.app`, so `build.mac.extraResources` puts a copy inside `Contents/Resources` and this spec is what notices if that entry ever goes. electron-builder 26.18 moves the file into the bundle itself; the explicit copy stays so the guarantee does not rest on its internals.

What the guard cannot check, and you must do by hand before tagging:

- **Upstream licenses are unchanged at the pinned versions.** The guard knows a component is attributed; it cannot know whether upstream relicensed. Re-read the license for anything whose pin moved this cycle: Ant (`MIT OR Apache-2.0`, `LICENSE-MIT` / `LICENSE-APACHE`), freedom-ipfs and Arti (same), libradicle (`license` field in its `Cargo.toml` — it publishes no license file), Myotis (`Apache-2.0`).
- **Myotis's upstream `NOTICE`.** Apache-2.0 §4(d) obliges us to reproduce it verbatim, and `NOTICES` does. Re-read `https://github.com/VesperBats/myotis/blob/<pinned tag>/NOTICE` on every bump and copy across any change — the guard checks that Myotis is attributed, not that the notice text still matches.
- **Re-stamp the audit at the final cut.** `licenses-audit.json`'s `audit_baseline` and `LICENSE_AUDIT.md`'s `**Baseline:**` and footer must name `package.json`'s version, so `npm version 0.8.5` turns the suite red until you update all three and refresh `Audit Date`. That is the reminder; it is not evidence the audit was re-derived, so re-read what changed since the last candidate before re-stamping. The one exception is the `<next>-dev` bump of §9, which ships nothing: there the guard accepts the audit still naming the release just shipped (a bare version below the dev number), so do not re-stamp it to `0.8.6-dev`.
- **The OpenLV bundle is still relinkable.** `src/renderer/vendor/openlv.esm.js` is LGPL-3.0 and ships only because it is one standalone generated file containing no Freedom code, which is what makes LGPL §4 relinking possible. If a change inlines it into an app bundle or mixes Freedom code into it, that stops being true.

The 0.8.5 cycle is why this is written down: Myotis and Arti reached the artifacts with no attribution at all, the audit files still described a pre-0.8.5 inventory, and a GPL-3.0 QR library (`qrious.min.js`) had been shipping unreferenced inside `app.asar` — all while this step was passing.

**UI consistency audit**, once per cycle, on the release branch before the first release candidate is tagged. The 0.8.5 audit found 28 issues (#223–#242, #249–#260), and CI now catches the theme half of that class: `theme-parity.spec.js` renders every surface the tour reaches in both themes and fails on a page that ignores the Appearance setting or text below WCAG AA contrast, `renderer-screenshots.spec.js` diffs committed screenshot baselines in both themes, and `renderer-styles.test.js` rejects colour literals outside the token files (#261). What CI cannot see is sibling drift — surfaces that are each legible but disagree with each other: three sidebar header layouts, three counter conventions, mixed button verbs, heading sizes, focus rings. Nor can it see a baseline that was committed looking wrong, since a screenshot test only reports change from it, or a surface the tour does not visit. That is what this audit is for. Run the tour in both themes from the release branch:

```
NODE_PATH=$PWD/node_modules xvfb-run -a -s "-screen 0 1440x900x24" \
  node .claude/skills/run-freedom/tour.js both
```

It writes `<d|l>-<nn>-<surface>.png` for every chrome surface, settings section and internal page into `/tmp/freedom-shots` (override with `SHOTS_DIR`), takes about four minutes per theme, and exits non-zero listing any step that failed — a failed step contaminates the shots after it, so re-run rather than reading past it. Then walk the shots against `ui-consistency.md`: each surface next to its nearest sibling, in both themes, plus that playbook's checklist (heading sizes, button style and verb, input fonts, focus rings, empty states, counters, shortcut label format). File what you find as issues on the milestone; fix on the release branch what is worth holding the release for and let the rest ride to the next cycle. Skipping this step is how a cycle ships with no light-theme coverage at all.

## 5. Build with CI: candidates and the final

Every build is triggered by pushing an annotated tag from the release branch. The tag must equal `v` + the `package.json` version, or the workflow fails in its first minute.

**Before every tag, CI is green** on the release branch head you are about to tag (`gh pr checks` on the branch's PR, or the Actions tab). The release workflow does not gate on CI, so a red branch produces a red release. This holds for each candidate and for the final, not once per cycle: every cut commits to the branch (the version bump, at the final also the changelog and audit stamp), and CI starts over on that commit. Green on **attempt 2** counts as green: `.github/workflows/auto-retry.yml` re-runs a failed run's failed jobs once, automatically (Appendix B). Green on attempt 1 after a red attempt is not a thing — the retry only ever moves a run from red towards green, never the reverse — but a run that is *still* red on attempt 2 has failed twice and is a real failure to investigate, not a flake to re-run a third time.

```
git tag -a v<version>-rc.1 -m "Release candidate <version>-rc.1"
git push origin release/<version> v<version>-rc.1
```

What `.github/workflows/release.yml` then does:

| Job                   | Runner                                              | Output                                                                                                                                                |
| --------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mac-arm64`           | `macos-15`                                          | signed + notarized `.dmg` / `-mac.zip`, `latest-mac.yml`                                                                                              |
| `linux-x64`           | `ubuntu-latest`                                     | `Freedom-<v>.AppImage`, `freedom-browser_<v>_amd64.deb`, `freedom-browser-<v>.pacman`, `latest-linux.yml`                                             |
| `linux-arm64`         | `ubuntu-24.04-arm`                                  | `Freedom-<v>-arm64.AppImage`, `freedom-browser_<v>_arm64.deb`, `freedom-browser-<v>-aarch64.pacman`, `latest-linux-arm64.yml`                         |
| `windows-sandbox`     | `windows-latest`                                    | Windows sandbox helpers + dictation runtime: a workflow artifact for `windows-x64`, never a release asset                                             |
| `windows-arti`        | `windows-latest`                                    | `arti.exe` for Windows x64 (when Tor is bundled), handed to `windows-x64` the same way                                                                |
| `windows-x64`         | `windows-latest`                                    | `Freedom-Setup-<v>.exe`, `Freedom-<v>-win.zip`, `latest-win-x64.yml` (unsigned)                                                                       |
| `smoke-mac-arm64`     | `blacksmith-6vcpu-macos-15` (`macos-15` on a retry) | §6 steps 1/2/6 + site permissions + the signed app's media entitlements, against the app from the `.dmg` and the `-mac.zip`                           |
| `blacksmith-watchdog` | `ubuntu-latest`                                     | nothing; cancels the run if `smoke-mac-arm64` gets no Blacksmith runner, once every other job has finished or at 240 min ("The merge queue", below)   |
| `smoke-linux-x64`     | `ubuntu-latest`                                     | §6 steps 1/2/6 + site permissions against the installed `.deb` and the extracted AppImage                                                             |
| `smoke-linux-arm64`   | `ubuntu-24.04-arm`                                  | the same two legs on arm64 hardware                                                                                                                   |
| `smoke-windows-x64`   | `windows-latest`                                    | §6 steps 1/2/6 + site permissions against the silently installed NSIS package and the portable zip, a runner each                                     |
| `release`             | `ubuntu-latest`                                     | after **all four builds and all four smoke jobs** succeeded: one GitHub Release with every file above and the `.blockmap`s                            |

- **Candidate tag** (`v<version>-rc.N`, anything with a hyphen): the release is created as a draft, the assets are uploaded, then it is flipped to a published **Pre-release**. Public, direct download links, excluded from "Latest release". Hand these to testers. Once the next candidate's pre-release is published, delete this one's release (`gh release delete v<version>-rc.N --yes`), keeping the tag: only the candidate under test stays on the Releases page.
- **Final tag** (`v<version>`): the release stays a **draft** until you publish it in §7. Drafts are visible and downloadable only to people with write access to the repo.
- A failed leg means no release. Fix the cause, then "Re-run failed jobs" on that run: the successful legs' artifacts are kept and the `release` job runs again. If the fix needs a code change, it lands on the release branch as a PR and the next candidate (`rc.N+1`) picks it up; never move a tag.
- Re-running onto a tag whose release is already published fails on purpose rather than overwriting files people may have downloaded.
- Expect 20–30 minutes per run, plus a few minutes for the smoke job that follows each build. macOS takes longest (two notarizations: electron-builder's afterSign hook notarizes and staples the `.app`, a dedicated step then notarizes and staples the `.dmg` and refreshes its hash in `latest-mac.yml`). Every staple and `stapler validate` retries up to five times, 20/40/80/160 s apart (`scripts/staple-with-retry.sh`), because GitHub's macOS runners drop the connection to Apple's ticket service now and then ([#757](https://github.com/solardev-xyz/freedom-browser/issues/757)); a run that hits those drops can take up to five minutes longer per staple. Arti (Tor) is compiled from crates.io on the macOS, Linux and Windows x64 runners; that step took 8m30s on the Windows runner in the 2026-09-09 dispatch that first exercised it (17m for the whole `windows-x64` job, against its 90-minute limit). Once the Windows sandbox helpers (about 12 minutes of Rust from a cold start) joined it, building every Windows native serially inside `windows-x64` took that job to 34 minutes on the 2026-10-24 nightly, so the natives now build side by side in `windows-sandbox` and `windows-arti`, and `windows-x64` packages what they upload. Those are workflow artifacts of the same run, not a cache (#635); the packaging step sets `FREEDOM_WINDOWS_WORKSPACE_PREBUILT=1` and `FREEDOM_DICTATION_RUNTIME_PREBUILT=1`, so a staged helper or dictation runtime whose manifest no longer matches `scripts/build-windows-workspace.js` or `scripts/build-dictation-runtime.js` fails the build instead of being silently recompiled. With a current pin in `scripts/prebuilt-natives.json`, none of these natives are compiled at release time at all: every build job downloads the `natives.yml` build instead (bundled-binaries.md, "Prebuilt natives").

**The Linux `.pacman` name, and where it comes from.** electron-builder's fpm target expands `${name}-${version}-${arch}.${ext}` for `pacman` and drops the `-${arch}` half on the default architecture, and `${name}` is the package `name`, not the product name — so x64 is `freedom-browser-<version>.pacman` and arm64 is `freedom-browser-<version>-aarch64.pacman` — not `-arm64`, because `builder-util`'s `getArtifactArchName` maps `arm64` to `aarch64` for the `pacman` extension the same way it does for `rpm` (`app-builder-lib/out/targets/FpmTarget.js`, `builder-util/out/arch.js`; `build.linux.artifactName` is unset, and setting it would rename the AppImage and the deb with it). The version _inside_ the package is not the same string either: fpm rejects a hyphen in `pkgver`, so electron-builder replaces every `-` with `_`, and fpm then appends its default iteration, so a `0.8.6-dev` build records `pkgver = 0.8.6_dev-1` in a file still named `…-0.8.6-dev.pacman`. `build.pacman.depends` **replaces** electron-builder's default dependency list rather than merging with it, which is the reason it is set at all: the default names `http-parser`, which is not in the official Arch repositories, so the package would refuse to install. Keep the override in step with what Electron actually needs — `gtk3`, `libnotify`, `nss`, `libxss`, `libxtst`, `xdg-utils`, `at-spi2-core`, `alsa-lib`, `libsecret` (the last one mirrors the deb default's `libsecret-1-0`: without it Chromium's `safeStorage` silently falls back to its hardcoded-key `basic_text` backend instead of the keyring, which is what quick-unlock's stored credential is encrypted with). `build.pacman.synopsis` is set because fpm's `pacman.erb` writes `pkgdesc` from only the first line of the `--description` electron-builder passes, and that line _is_ the synopsis — leaving it unset ships a package whose `pacman -Qi` description reads `None`.

**Arch does get in-app updates.** `.pacman` is an auto-update target: `FpmTarget.supportsAutoUpdate()` lists it beside `deb` and `rpm`, so the package carries `resources/app-update.yml` and a `resources/package-type` file reading `pacman`, and electron-builder writes a `.pacman` entry into `<channel>-linux[-arm64].yml` next to the AppImage and deb entries. electron-updater reads that `package-type` at startup and picks its `PacmanUpdater`, which downloads the `.pacman` and runs `pacman -U --noconfirm <file>` through `pkexec`/`sudo`. That only works once §7 has uploaded the `.pacman` files alongside the manifests; a build whose `.pacman` was never published leaves Arch users installing the next release's package by hand (`sudo pacman -U <file>`).

Windows arm64 is intentionally not built (never shipped on `freedom.baby`, no Myotis addon), so no Windows ARM64 artifact bundles Tor either — it would need the same Arti build step on an ARM64 Windows runner. No Windows code-signing certificate exists, so the installer is unsigned and SmartScreen prompts on first run. The installer is named `Freedom-Setup-<v>.exe` (`build.nsis.artifactName`), not electron-builder's default with spaces, because GitHub rewrites spaces in release-asset names to dots, which would break the `url:` in `latest-win-x64.yml`.

**The candidate loop.** Cut `rc.1` as soon as the branch is set up (§1–§4). Fix issues with PRs against `release/<version>` (or land them on `main` and cherry-pick), bump to `rc.2`, wait for CI to go green on the bump, tag, push. Repeat until a candidate passes §6 with nothing left to fix. Only then set the bare version (§1), finalize the changelog commit (§3), wait for CI to go green on it, and tag `v<version>` from that commit. The final build is then the same tree as the last candidate plus the version and changelog commits, which is the point: a final that fails §6 becomes the next patch version, not a retag.

**Manual runs** (Actions → "Release" → Run workflow) build every platform from any branch and upload one workflow artifact per platform, without creating a release. Untick `signed` for a macOS pipeline test that needs no secrets; untick `bundle_tor` to skip the Arti build. A **signed** run only starts from `main` or `release/*`: from any other branch the `mac-arm64` job is rejected by the `release-signing` environment before it runs a step (Appendix B), so use `signed: false` there. Workflow artifacts are zipped, need a GitHub login, and expire — they are for your own checks, not for handing out.

## 6. Manual cross-platform smoke testing

CI now launches every artifact it packages (steps 1, 2, 3, 5 and 6 below), but only on a runner and only through those checks. The automated legs already block a wrong native-module ABI (the launch leg fails), a missing or wrong-arch bundled binary or addon (`antd`, freedom-ipfs, `libradicle.node`, and Arti where bundled — the node legs fail naming the node), and the `extraResources` / asar-unpack mistakes those imply. Smoke testing each artifact on a real instance of its target OS still catches what a runner cannot:

- Gatekeeper and SmartScreen interaction on a real first launch (the runner only asks `spctl`; Windows is unsigned and prompts)
- Platform-specific code paths the specs do not exercise (native menus, system trust store, default-browser and URL-scheme hooks, file dialogs)
- Real-network retrieval over the bundled nodes (`bzz://`, `ipfs://`, `rad://`, onion) — CI asserts the nodes start, not that they fetch
- macOS actually handing the camera and microphone to the signed app after an in-app Allow: that is the TCC privacy dialog, and a hosted Mac runner has no camera, cannot drive the dialog headlessly, and cannot pre-seed the TCC database (SIP blocks it). Chromium's `--use-fake-device-for-media-stream` would bypass the exact OS path [#362](https://github.com/solardev-xyz/freedom-browser/issues/362) fixed, so it proves nothing. CI gets as far as asserting the entitlements and usage descriptions are in the signed bundle (step 7 below is the rest)
- Upgrade in place from the previous final with a real profile
- Installing the `.pacman` at all: no GitHub-hosted runner has `pacman`, so no smoke leg touches that artifact. `sudo pacman -U` on a real Arch Linux or Omarchy system is the only check it gets

Test the **candidate** pre-releases in full; re-check the **final** draft in short form (launch + version on each platform), since it is the same tree plus the version and changelog commits.

On Linux and Windows, the full test of a candidate is the hands-on RC test in `hands-on-rc-test.md`: every changelog entry, clicked through in a clean VM, with a report. The checklist below is the minimum for each platform.

### Getting the artifacts onto test machines

Download straight from the GitHub Release page — no LAN server, no `scp`, no USB stick. Candidates are public:

```
https://github.com/solardev-xyz/freedom-browser/releases/download/v<version>-rc.N/<file>
```

The final's draft is only visible to repo collaborators; download it while logged in, or use `gh release download v<version> --pattern '<file>'`.

Verify the download against the matching `latest-*.yml` in the same release (each file's `sha512:` field is base64):

- Linux / macOS: `openssl dgst -sha512 -binary <file> | base64 -w0` — should print the base64 hash from the manifest verbatim
- Windows (PowerShell): `(Get-FileHash -Algorithm SHA512 <file>).Hash` prints hex; compare it with the manifest's hash decoded once on any Unix host: `echo "<base64>" | base64 -d | xxd -p -c 256`

### Use a separate profile

A candidate shares the app id and profile directory with whatever Freedom is installed on the test machine. Run it against a scratch profile so migrations and node data cannot touch a real one — launch the binary directly, `open -a` does not forward environment variables:

```
# macOS
FREEDOM_TEST_USER_DATA="$HOME/freedom-rc-test" /Applications/Freedom.app/Contents/MacOS/Freedom
# Linux
FREEDOM_TEST_USER_DATA="$HOME/freedom-rc-test" ./Freedom-<version>.AppImage
# Windows (PowerShell)
$env:FREEDOM_TEST_USER_DATA="$env:USERPROFILE\freedom-rc-test"; & "$env:LOCALAPPDATA\Programs\freedom-browser\Freedom.exe"
```

The Windows install directory is `freedom-browser` (the package `name`), not `Freedom`: electron-builder only uses the product name for the install folder of an assisted or per-machine installer, and ours is one-click per-user. `smoke-windows-x64` finds it rather than assuming it, and prints the path it found.

Run the checklist twice per candidate where it matters: as a fresh install (empty scratch profile) and as an upgrade from the last final (copy a real profile into the scratch directory first).

### Test environments

- **Linux**: a VM or bare-metal Linux machine matching the target arch. `Freedom-<version>.AppImage` runs without install (`chmod +x` then double-click or launch from a terminal); `freedom-browser_<version>_amd64.deb` installs via `sudo apt install ./freedom-browser_<version>_amd64.deb`; on Arch Linux or Omarchy, `freedom-browser-<version>.pacman` installs via `sudo pacman -U ./freedom-browser-<version>.pacman`. Repeat for the arm64 artifacts on an arm64 Linux instance (e.g. a Raspberry Pi or a UTM arm64 VM on Apple Silicon).
- **Windows**: a Windows VM (UTM, Parallels, VMware Fusion) or a separate Windows host. The NSIS installer (`Freedom-Setup-<version>.exe`) runs unprivileged; the portable `Freedom-<version>-win.zip` extracts and runs without install. The installer is unsigned (no Windows certificate exists), so SmartScreen shows "Windows protected your PC" — More info → Run anyway is the expected path; outright "blocked by your administrator" is not.
- **macOS**: any Apple Silicon Mac — install the `.dmg` and run the same checklist. The workflow already ran `spctl` / `stapler` on the runner; on the test Mac just confirm the app opens with no Gatekeeper warning.

### Per-platform smoke checklist

For each platform, run through:

1. **Launch**: the app opens cleanly — no crash dialog, main window appears
2. **Version**: About / `freedom://settings` shows `<version>` from `package.json`
3. **Navigation**: type `https://example.com`, confirm a basic HTTPS page renders and the address-bar shield is in its default state
4. **Headline feature**: spot-check whatever the release leads with. For releases that touch ENS / Swarm / IPFS / Radicle, that means opening an `ens://`, `bzz://`, `ipfs://`, or `rad://` URI and confirming the documented behaviour (e.g. for `0.7.2`: Colibri verification surfaces in the address-bar shield popover)
5. **Bundled nodes**: confirm Ant, native IPFS, and Radicle start cleanly (Radicle ships on macOS, Linux, and Windows), and that Tor reaches "running" from the node-status menu on every artifact this release publishes (macOS arm64, Linux x64/arm64 and Windows x64 all bundle Arti; releases cut before Windows Arti bundling landed in September 2026 have none on Windows). The nodes manager or the relevant `freedom://` settings page surfaces this — a "node failed to start" red badge or a missing native addon/API port is the failure mode
6. **Persistence**: change one trivial setting (e.g. theme), close the app fully, reopen, confirm the change stuck
7. **Camera and microphone (macOS only)**: on a Mac, start a Google Meet call in the packaged app; Allow must reach the OS prompt and the camera must work

**Every platform runs steps 1, 2, 3, 5 and 6 automatically.** The four `smoke-*` jobs in `.github/workflows/release.yml` drive the run's own artifacts with two Playwright projects (`npm run test:e2e:packaged` runs both), each on a runner of the target OS and arch, and each twice because every platform ships two things a user can install: macOS the app copied out of the mounted `.dmg` and the app from the `-mac.zip`; Linux (x64 and arm64) `/opt/Freedom/freedom` from the installed `.deb` and the binary inside the extracted AppImage; Windows `%LOCALAPPDATA%\Programs\freedom-browser\Freedom.exe` from the silently installed NSIS package and `Freedom.exe` from the portable zip. `packaged` covers steps 1, 2 and 6 (launch, version, persistence) with the app's nodes and network stubbed out; `packaged-live` launches the same artifact without the test harness and covers steps 3 and 5 — a local page and `https://example.com` render with the shield in its default state, and the bundled Ant (including a `/health` call on the port the app publishes), native IPFS and Radicle each reach "running". Tor is asserted the same way wherever the build bundles Arti — the shipped `arti` binary must run (`arti --version`) and the node must reach "running" — and is reported as a skip with its reason where the build bundles none (any build made without `npm run tor:download`; every artifact this workflow publishes bundles one) or where Arti cannot bootstrap a circuit inside `tor-manager`'s own ~120s budget, which is a property of the runner's network path rather than of the artifact. Because that leg skips itself rather than failing when no Arti is present, every smoke job additionally asserts the file itself in both of the artifacts its platform ships — `resources/arti-bin/arti` inside the `.deb` and the extracted AppImage, `Freedom.app/Contents/Resources/arti-bin/arti` in the app copied out of the `.dmg` and in the one from the `-mac.zip`, `resources\arti-bin\arti.exe` in the installed package and the portable zip — so a dropped `extraResources` entry cannot pass as a skip on any platform. Those assertions are gated on the same `BUNDLE_TOR` expression as the build jobs, so a `bundle_tor=false` dispatch run still passes. `release` depends on all four jobs, so an artifact that cannot launch, reports the wrong version, cannot render a page, cannot start its nodes, or loses a setting across a restart never reaches a release page. Each job passes the tag version as `FREEDOM_E2E_EXPECTED_VERSION`, which is exactly the step-2 check; a signed mac run additionally asserts `spctl` accepts the app copied out of the disk image. Checks that are not checklist steps ride along on every leg for the same reason — they are packaging properties nothing else can see. `test-e2e/packaged/fuses.spec.js` reads the Electron fuse wire out of the artifact itself (the Electron Framework on macOS) and requires it to match `build.electronFuses`, then checks that `--inspect` opens no main-process inspector and that the app was loaded from its own `app.asar` ([#431](https://github.com/solardev-xyz/freedom-browser/issues/431)); the asar integrity check those fuses turn on is enforced only on macOS and Windows, where every launch on those legs validates `app.asar` against the hash electron-builder embedded (so a packaging step that rewrites the archive afterwards fails the leg), while the Linux legs cannot exercise it at all. `test-e2e/packaged/permissions.spec.js` re-checks the site-permission fixes in the built app on all six legs: an undecided site reads as promptable rather than blocked ([#361](https://github.com/solardev-xyz/freedom-browser/issues/361)), three dismissals of the anchored prompt embargo it and the fourth request is auto-denied with no prompt ([#364](https://github.com/solardev-xyz/freedom-browser/issues/364)), and an Allow with "Remember for this site" survives a full quit and relaunch against the packaged profile. `test-e2e/packaged/history-worker.spec.js` checks that address-bar history suggestions are served by the history search worker ([#503](https://github.com/solardev-xyz/freedom-browser/issues/503)), which loads better-sqlite3 from inside `app.asar` with its native binding in `app.asar.unpacked`: a worker that cannot load it falls back to the main thread silently, so the leg fails on the fallback's warning in the app log. And on a **signed** mac run only, both mac legs read the entitlements back out of the bundle's own signature — the outer `Freedom.app` and every helper bundle under `Contents/Frameworks`, which host the capture processes and are signed separately through `entitlementsInherit` (`node scripts/check-mac-entitlements.js`, mutation-tested off a Mac by `scripts/check-mac-entitlements.test.js`) — and fail the job unless every key `config/entitlements.mac.plist` grants is there in each of them — `com.apple.security.device.camera` and `.audio-input` in particular — plus `NSCameraUsageDescription` / `NSMicrophoneUsageDescription` in `Info.plist` ([#362](https://github.com/solardev-xyz/freedom-browser/issues/362)). It is gated on `SIGNED` because entitlements only reach a bundle through the `codesign` pass an unsigned dispatch run skips, so there is nothing to assert there; what `codesign -d` does on such a build (error out, or print an empty set off the ad-hoc signature the repacked Electron binaries shipped with) has not been checked against a real unsigned artifact, and the gate holds either way. The source config itself is guarded on every pull request by `config/entitlements.mac.test.js`. Step 4 (headline feature), step 7 (the macOS camera/microphone pass, which needs the TCC dialog), the wallet, and the upgrade-from-previous-version pass are **not** automated on any platform and are still done by hand as described above. To run the automated legs yourself against any packaged build:

```bash
FREEDOM_E2E_EXECUTABLE="$PWD/dist/linux-unpacked/freedom" \
  FREEDOM_E2E_NO_SANDBOX=1 xvfb-run -a npm run test:e2e:packaged
```

If any platform fails: fix on the release branch (PR), bump to the next `rc.N`, wait for CI to go green on the bump (§5), tag, push, and re-test that candidate. Do not proceed to §7 until every platform you intend to ship passes on the **same** candidate — one green build, not a patchwork of legs from different runs.

This step is intentionally separate from the source-tree checks — CI (gated before every tag in §5) and §4's license and UI checks verify the source tree; §6 verifies the **packaged artifact** that end users will install. They catch different classes of bugs.

## 7. Publish

Order matters: `freedom.baby/downloads` is what existing installs poll for updates, so it goes live together with the GitHub release, never before the smoke test and never with candidate files.

1. Download the final's assets from its draft release (`gh release download v<version> --dir dist-release`). These are the bytes to publish everywhere — do **not** rebuild locally, or GitHub and `freedom.baby` would serve two different signed builds of one version with different hashes.
2. Upload them to `https://freedom.baby/downloads`: every installer / archive / `.blockmap` plus all four manifests (`latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`, `latest-win-x64.yml`) so existing installs pick up the update via `electron-updater` (`publish.provider = generic` pointing at that URL). Never upload `rc.N` files or manifests there — the updater auto-downloads whatever the manifest advertises.
3. Update the Freedom website ([`solardev-xyz/freedom-website`](https://github.com/solardev-xyz/freedom-website); its README has the commands):
   - Bump `version` in `src/site.json`, in a PR against its `main`. Since the September 2026 redesign the build fills that one value into every download link, the `What's new` link, the source link to the `v<version>` tag and the `freedom-version` meta tag, so no page is edited by hand. Refresh the download, country and contributor counts beside it in the same change.
   - The `What's new` link is pinned to the release branch so the page shows the CHANGELOG state that matches the binaries being served: `https://github.com/solardev-xyz/freedom-browser/blob/release/<version>/CHANGELOG.md`. Do not link to `main`, which will absorb future releases' in-progress notes. The Windows installer is `Freedom-Setup-<version>.exe` (with hyphens) since releases moved to Actions.
   - Once that PR is merged, on the fra1 host bring its `freedom-website` checkout up to the merged `main` (`git checkout main && git pull --ff-only`) and confirm `src/site.json` carries the new `version` before building — a stale checkout builds the previous version's site, which would then go to both `freedom.baby` and Swarm. Then build there (`npm run build`) and rsync `dist/` into the `freedom.baby` docroot (no `--delete`: the docroot also holds `downloads/`), then click every download link.
   - Publish the same `dist/` to Swarm with `npm run deploy:swarm`, on fra1 (it uploads through the node there that holds the site's postage batch). It reads the upload back, refuses to go on unless it serves the built index, and then points the site's feed at the new reference. That is the whole Swarm step: since website PRs #25 and #27 (November 2026), `freedombrowser.eth`'s content hash is the feed manifest, which always resolves to the latest update, so a release needs no ENS transaction. `eth.limo` caches for about five minutes, so give it a moment before checking `freedombrowser.eth.limo`.
   - The weekly re-push (`deploy/freedom-swarm-repush.service` in the website repo) needs no change after a deploy. It runs with `--expect-feed`: it re-pushes the content, the feed manifest and the latest feed update, and fails rather than publish anything if `dist/` no longer matches what the feed points at.
4. Publish the draft GitHub Release (`gh release edit v<version> --draft=false`, or the Publish button). Give it the release notes from the changelog section; the workflow only wrote a one-line placeholder. If the release has a codename (§3), set the title to `Freedom <version> "<Codename>"` (`gh release edit v<version> --title 'Freedom <version> "<Codename>"'`). Confirm the page lists every artifact from the table in §5.

Once the final is published, delete the last candidate's pre-release (`gh release delete v<version>-rc.N --yes`, without `--cleanup-tag`), so no candidate of a shipped version stays on the Releases page. The release dashboard in freedom-org does this, and the per-candidate deletes of §5, on its own.

## 8. Merge the release branch into `main`

Optionally open a PR from `release/<version>` into `main` for review. Otherwise merge directly:

```
git checkout main
git pull --ff-only
git merge --no-ff release/<version>
git push origin main
```

The `--no-ff` is deliberate — it preserves the release branch as a visible bubble in `main`'s history, which matches how earlier releases landed. The tag is already on the remote (it triggered the build), so there is nothing else to push.

Housekeeping:

- Keep the `release/<version>` branch around (do not delete) — it matches the historical pattern, the website's changelog link points at it, and it is the natural base for a `hotfix/<version>.<patch>` branch later if needed.
- Any build-only fixes that landed after the version bump should have been committed on the release branch with `fix(build): ...` messages, same as the `0.6.2` cycle did.

## 9. Open the next dev cycle on `main`

Immediately after the merge, bump `main` to the next dev version so local/CI builds and the About dialog stop advertising the just-shipped release.

Default to a patch bump — e.g. after shipping `0.7.0`, set `main` to `0.7.1-dev`. If the next cycle later turns out to be a minor or major (or you decide upfront), re-bump to `0.8.0-dev` / `1.0.0-dev`; nothing downstream depends on the suffix's exact `MINOR.PATCH`.

Update the same two files as §1:

- `package.json` — top-level `"version"`.
- `package-lock.json` — both top-level `"version"` entries.

Leave `licenses-audit.json` and `LICENSE_AUDIT.md` alone: `licenses-audit.test.js` accepts a `-dev` version whose audit baseline still names the release just shipped, because the tree is what that release was audited against. Re-stamping to `<next>-dev` would claim a re-derivation that did not happen. The next candidate cut (§4) is where the audit gets re-derived and re-stamped.

Commit on `main` (not on the release branch):

```
chore(release): open <next>-dev cycle
```

Why a `-dev` suffix rather than a bare `<next>`:

- The About dialog (`app.getVersion()`) and the updater User-Agent in `src/main/updater.js` are the only surfaces that show the version. With the suffix, a screenshot or bug report from a local build self-identifies as unreleased, instead of falsely claiming the previous release.
- Per semver, `<next>-dev` sorts strictly below `<next>`, so the eventual release will always look like an upgrade to a dev install (never a downgrade).
- Note: a `-dev` suffix does **not** rescue dev installs from missing a hotfix on the previous line. By semver, `0.8.0-dev > 0.7.1` (major/minor/patch dominate; pre-release tags only break ties within the same triple). This is acceptable here because dev builds are run by developers from source, not via `electron-updater`. If you ever hand pre-release builds to non-developer testers, revisit this.

## Security release (Electron)

The fast path for Freedom's security-release rule for Electron, decided 2026-10-23 ([#644](https://github.com/solardev-xyz/freedom-browser/issues/644), roadmap item 0.2):

- a Chromium/Electron security fix on the current major reaches the stable release within **7 days** of its npm publish;
- within **72 hours** when the bug is exploited in the wild: Chrome's release notes say "an exploit … exists in the wild", or the CVE is in CISA's [Known Exploited Vulnerabilities](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) catalog;
- never ship an end-of-life Electron major (Electron supports the latest three);
- adopt each new major within 8 weeks of its first stable release.

### What starts it

`.github/workflows/electron-watch.yml` runs `scripts/electron-watch.js` every 6 hours (and on demand from the Actions tab, with a `dry_run` option). It reads the Electron that `main`'s lockfile pins and the one the latest stable release's lockfile ships, and keeps one issue per finding, labelled `security-release`:

- **`Ship Electron <x.y.z> (security release), due <date>`** — `<x.y.z>` is the newest patch on the shipped major. The issue lists every release since the shipped version that carries a security fix, why it counts, its own deadline and its CVEs; the earliest deadline is the issue's. It is updated in place as the evidence changes, closed as superseded when a newer patch on the same major becomes the target (the new issue carries the deadline forward), and closed as shipped once the latest stable release's lockfile has the target.
- **`Adopt Electron <N>, due <date>`** — opened when a new major's first stable release is on npm, due 8 weeks later. Not a fast-path bump: a major goes through §2's checks and a release of its own.
- **`Electron <N> reaches end of life on <date>`** / **`… is past end of life`** — the pinned major is the oldest supported one (or its EOL date in [Electron's schedule](https://releases.electronjs.org/schedule) is within a release cycle), or no longer supported at all.

A release counts as a security release when any of these says so; `scripts/lib/electron-watch.js` documents the phrasings, observed over 1,000 Electron releases:

- its GitHub release notes: a `Security: …` line, a CVE id, a `Backported fixes from upstream …` line (Electron's cherry-pick batches since 2026-06, which name no CVEs), a `Backported fix for <bug id>` line, or a link to one of Electron's advisories;
- one of Electron's [security advisories](https://github.com/electron/electron/security/advisories) names it as the patched version for the shipped one; these often appear weeks after the release;
- it rolls Chromium past a build whose post on [Chrome's release blog](https://chromereleases.googleblog.com/) lists security fixes.

The 72-hour window applies when one of the release's CVEs is in KEV, Chrome's release notes say it is exploited in the wild, or the notes do. Electron's cherry-pick batches name no CVEs, so an exploited Chromium bug can be fixed without any source tying it to a release: the issue then lists the Chromium CVEs CISA added since the shipped version came out, with the deadline the 72-hour rule would give, and a person checks the backport PRs. The script does not guess.

**While `main` is on a newer major than the latest release** (it has adopted the next major, which has not shipped yet), the security issue stays on the shipped major. Users run that major, and the 8-week adoption window never replaces a 7-day or 72-hour deadline. No bump goes to `main` for those fixes. One of two releases settles them:

- a fast-path release on the shipped major (step 3 applies the bump on the release branch with `node scripts/electron-watch.js bump --version <x.y.z>`); or
- a release from `main` whose Electron of the new major was published to npm strictly after the target. Electron releases each security fix on every supported major together, so such a release carries the fixes. Once it is out, the issue closes on that basis, and any later fix on the new major is tracked from that release. Nothing else closes it: a release on a new-major Electron published before the target, or an open security issue for the new major, leaves it open with its own, earlier deadline.

`main`'s own major is still watched in that state. When its newest patch carries security fixes, the bump pull request below keeps `main` current, and it points at the deadline issue, or at the adoption issue when nothing is owed on the shipped major.

Text from upstream (release notes, advisories, CISA) is written into the issues as inert text, and they link only to Electron's GitHub releases, pull requests and advisories and to Chrome's release blog. Values from releases.electronjs.org reach the changelog fragment only in their exact numeric formats.

For each security target newer than `main`'s pin on `main`'s own major, the workflow also opens the bump pull request, `chore(deps): Electron <x.y.z> (security release)`, from `electron-watch/electron-<x.y.z>` against `main`. It changes exactly what an Electron bump changes (§2, "An Electron bump is never lockfile-only"): `package.json` and `package-lock.json` (resolved with `npm install --package-lock-only --ignore-scripts`, so no package code runs in the job that can push), `licenses-audit.json`, `LICENSE_AUDIT.md`, and the Electron line of a `changelog.d/` fragment (an unreleased one is moved forward, as the 44.5.1 to 44.6.0 to 44.7.0 bumps did; otherwise a new `security--deps-electron-<x.y.z>.md`). A major is never bumped this way.

The bump job runs the same Node as `ci.yml`, so the lockfile is resolved by the npm CI's `npm ci` runs (see §2 on optional entries), and it stops if `package-lock.json` lost any entry or any entry other than the root and Electron's own changed its `os`, `cpu`, `libc` or dependency-type flags (npm 9.2, for one, strips every `libc` line). The pull request description opens with the npm version table from [`dependency-updates.md`](dependency-updates.md) § Pull request format; it has no bundled-binary table, since the bump touches none. Any other Electron update (a refresh, a major) follows `dependency-updates.md` in full.

Two GitHub rules shape what happens next:

- **CI.** A pull request or push made with a workflow's `GITHUB_TOKEN` starts no `pull_request` or `push` workflow, by GitHub's design. `workflow_dispatch` is the exception, so the same run dispatches `ci.yml` on the bump branch; its `ci-ok` lands on the pull request's head commit, which is what branch protection reads. If it is missing, start it from Actions > CI > Run workflow on the branch, or push a commit to the branch yourself.
- **Opening the pull request** needs the repository setting _Allow GitHub Actions to create and approve pull requests_ (Settings > Actions > General). With it off (`gh api repos/<owner>/<repo>/actions/permissions/workflow` reports `can_approve_pull_request_reviews: false`), the workflow pushes the branch, warns, and the issue links a ready compare page: open the pull request from there, which also starts CI normally.

### Who ships

The releaser ships: a repository admin, because only admins can create `release/**` branches and `v*` tags (Appendix B). Assign the issue to yourself when you pick it up. The issue's due date is the deadline, not the next planned release. If it cannot be met, say so in a comment with the reason and the date you expect; the body is rewritten by every run, so edits there are lost.

### Steps

1. **Merge the bump into `main`.** Review the pull request like any other, with the Electron release notes the issue links. The diff is Electron-only; check the changelog line reads well, and the NODE_MODULE_VERSION note in the description (a patch release within a major has never changed it, which is what lets this path skip §2's native-module check). Merge per `merge-process.md` once `ci-ok` is green.
2. **Branch from the last release tag, not from `main`**, which carries unreleased work:

   ```
   git fetch origin --tags
   git switch -c release/<version> v<last>
   git push -u origin release/<version>
   ```

   `<version>` is the next patch after `<last>` (`v0.8.7` gives `0.8.8`), even when `main` is already on `<version>-dev`: §1 allows the release to take the number, and `main` moves to the patch after it in step 7.

3. **Electron-only change.** `git cherry-pick -x <merge commit's bump commit>`. If `package-lock.json` conflicts because `main`'s lockfile moved since the tag, abort the pick and regenerate on the release branch instead: `node scripts/electron-watch.js bump --version <x.y.z>` makes the same edits on any checkout. Use the npm CI resolves with (§2), then commit as `chore(deps): Electron <x.y.z> (security release)`. Nothing else lands on this branch: no other dependency, no feature, no §2 refresh.
4. **One release candidate.** Set `<version>-rc.1` (§1), re-stamp the audit baseline (§4; the Electron line is the only re-derivation), assemble the changelog from the one fragment (`changelog-process.md` step 9: add `## [Unreleased]`, `npm run changelog:assemble -- --write`, `git rm` the fragment), and tag `v<version>-rc.1` (§5). §4's UI consistency audit and §3's sweep of the whole cycle do not apply: nothing but Electron changed.
5. **The automated smoke legs.** The candidate's release run must be green, all of it: the four builds and the four smoke jobs, `smoke-mac-arm64`, `smoke-linux-x64`, `smoke-linux-arm64` and `smoke-windows-x64`. Each runs the `packaged` and `packaged-live` Playwright projects against both artifacts of its platform (§6): launch, version, persistence, an `https://` page with the shield in its default state, the bundled Ant, IPFS, Radicle and Tor, the fuses, site permissions, the history worker and the notices. The push of the release branch runs `ci.yml`'s full matrix as well (§4). By hand, on one real machine: launch, About shows `<version>-rc.1`, an `https://` page renders. Add §6 step 7 (camera and microphone on macOS) when the Electron notes touch media or permissions. A failing leg is fixed on the branch and becomes `rc.2`; one candidate is the plan, not a reason to ship a red one.
6. **Ship by the due date.** Set the bare `<version>` and the changelog heading (§1, §3), tag `v<version>`, re-check the draft in short form (§6), and publish (§7): upload to `freedom.baby`, update the website, publish the draft.
7. **Back to `main`.** Merge the release branch into `main` (§8). If `main` was on `<version>-dev`, open `<version+1>-dev` (§9) and rename the milestone. The merge does **not** remove the bump's fragment from `main`: the release branch added and deleted it, so git sees no change there to bring across. `git rm` it in the merge commit, or the next release lists the Electron line a second time. If a later bump moved that fragment on `main` in the meantime, rewrite its line to start at the version just shipped instead. If `main` is on a newer major than the release branch, keep `main`'s `package.json`, `package-lock.json` and license audit in that merge; take only the version, changelog and release-branch fixes.

The next run of the workflow after the GitHub release is published sees the target in the latest release's lockfile and closes the issue.

Not automated yet: the `freedom.baby` upload (§7), and anything about how installs take the update. `src/main/updater.js` downloads it in the background with `autoInstallOnAppQuit` off, so it waits for the user to choose Install now, and a security release prompts no harder than any other.

## Nightly builds

Nightly builds exist so internal testers can run what is on `main` without building it themselves, and so the packaging path is exercised between releases instead of only on a release branch. They are **not** part of the release process above: nothing in §0–§9 changes, `freedom.baby/downloads` and the `latest` update channel are untouched, and a nightly is never promoted into a release.

### What runs, when

`.github/workflows/release.yml` also runs on a schedule, `7 22 * * *` — **22:07 UTC, 00:07 CEST / 23:07 CET**. GitHub has fired this repo's schedule about five hours late on every observed night regardless of the minute chosen, and a signed nightly takes about 35 minutes, so this slot lands the build before 07:00 CEST even with a six-hour delay and simply earlier on a punctual night. The schedule only fires on `main` (GitHub runs scheduled workflows from the default branch).

| Job              | What it does on a nightly run                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `plan`           | Decides nightly / publish / version / skip. Every other job reads its outputs.                                      |
| build jobs       | The same four builds a tag push makes — macOS signed and notarized, Linux x64/arm64, Windows x64 — all bundling Tor |
| smoke jobs       | The same §6 steps 1/2/6 and site-permission checks against every artifact, asserting the nightly version            |
| `e2e-full`       | The whole Playwright `harness` project, in four shards (CI runs curated per-job spec lists, ~26 specs unrun)        |
| `nightly`        | Publishes the artifacts to the rolling `nightly` pre-release                                                        |
| `nightly-failed` | Comments on (or opens) one `Nightly build failed` issue labelled `nightly`                                          |

A scheduled run whose head commit is already published as the current nightly skips every job: `plan` compares `github.sha` with the `commit: <sha>` line in the existing release's notes, so a day with no merges costs one runner minute instead of four builds. `e2e-full` deliberately does **not** gate publishing — a red full suite is a signal to act on in the morning, not a reason to withhold a build from testers.

The build takes as long as a release build (20–30 minutes, macOS longest because of the two notarizations).

### Triggering one by hand

Actions → "Release" → Run workflow, from any branch:

- **`nightly`** — build as a nightly: stamp a nightly version and publish on the nightly update channel. On its own this only uploads workflow artifacts, exactly like any other dispatch run.
- **`publish_nightly`** — also publish to the rolling `nightly` pre-release and move the `nightly` tag. Needs `nightly` ticked too.
- `signed` and `bundle_tor` still apply; leave them on for anything a tester will install. A signed run needs `main` or a `release/*` branch (Appendix B).

A manual nightly never skips: ticking the box is someone asking for this exact build.

### The version, the tag and the release

The version is the `package.json` version with any pre-release suffix dropped, plus the UTC date and time and the short commit:

```
0.8.6-dev  →  0.8.6-nightly.2026-09-14-220712-abc1234
```

Valid semver that sorts **below** `0.8.6`, so a nightly never looks newer than the stable build of the same version, and each build sorts above the previous one, including a second build on the same day (with the date alone, same-day builds were ordered by their commit hash and could sort backwards). Date, time and commit are one hyphenated identifier, which semver compares as text: the fixed-width, zero-padded stamp keeps that chronological, and the commit never stands alone, where an all-digit hash with a leading zero (`0123456`) would be invalid semver.

The Linux packages see the switch from the old `YYYYMMDD.<sha>` stamp as a downgrade, once. electron-builder rewrites each `-` in the version to `~` in the `.deb` and `_` in the pacman package, and dpkg and `vercmp` compare digit runs as numbers, so `2026~12~16~…` sorts below `20261216`. The in-app updater decides in semver and installs anyway, but a tester who runs `sudo apt install -y ./freedom.deb` over an old-format nightly gets "Packages were downgraded and -y was used without --allow-downgrades" (add `--allow-downgrades`, or drop `-y` and confirm). Between new-format builds, dpkg and pacman order correctly again.

The `plan` job computes it; each build job stamps it with `npm version --no-git-tag-version` before packaging. `main`'s committed version is never changed.

There is one nightly tag and one nightly release, both called `nightly`, both rolling: the `nightly` job force-moves the tag to the built commit, then deletes the previous release object and creates a fresh one on it with the new assets and notes (the version, the `commit: <sha>` line the next run's skip check reads, and the merge commits since the previous nightly). Recreating rather than editing is what keeps the release page's "released this <date>" current — GitHub sets that once at first publish and never on edit. The page is empty for the minute or two the upload takes; an updater check in that window gets a 404 and retries on its next interval.

```
https://github.com/solardev-xyz/freedom-browser/releases/tag/nightly
```

It is flagged "Pre-release", so it stays out of "Latest release" and no download link on `freedom.baby` points at it.

### The update channel

Nightly artifacts are built on the `nightly` channel against the rolling release's download URL, not on `latest` against `freedom.baby/downloads`. The workflow sets `FREEDOM_UPDATE_CHANNEL` / `FREEDOM_UPDATE_URL`; `scripts/build.js` turns them into `-c.publish.channel` / `-c.publish.url` (see `scripts/publish-channel.js`), so `app-update.yml` inside the packaged app points at the nightly feed and electron-builder writes `nightly-mac.yml`, `nightly-linux.yml`, `nightly-linux-arm64.yml` and `nightly-win-x64.yml` next to the artifacts.

The consequence, which is the whole point:

- a nightly install auto-updates to the next nightly, because that is the only channel it reads;
- a stable install reads `latest*` on `freedom.baby` and is never offered a nightly;
- nothing a nightly run does writes to `freedom.baby` at all.

To leave the nightly channel, uninstall and install a release — there is no in-app path from nightly back to stable.

### Installing one

Same artifacts as a release, from the `nightly` release page: the signed and notarized macOS `.dmg`, the Linux `.AppImage` / `.deb` / `.pacman` for x64 and arm64, and the unsigned Windows `Freedom-Setup-<version>.exe` or portable `-win.zip` (SmartScreen prompts; More info → Run anyway).

**Internal testing only.** A nightly is whatever was on `main` when the schedule fired (22:07 UTC, in practice often hours later). It has passed the packaged smoke tests and nothing else — no §6 pass, no manual checklist, no changelog. Do not hand it to users.

Run it against a scratch profile, for the same reason a release candidate gets one (§6, "Use a separate profile"): a nightly shares its app id and profile directory with an installed stable Freedom, so a half-finished migration on `main` would otherwise touch real data.

```
FREEDOM_TEST_USER_DATA="$HOME/freedom-nightly" /Applications/Freedom.app/Contents/MacOS/Freedom
```

### Real-conditions E2E on clean VMs

A separate job, outside GitHub Actions, tests each published nightly after it lands. It runs on the e2e host as a systemd timer, checking hourly between 00:20 and 11:20 UTC.

- **What it does:** installs the published assets the way a tester would, on fresh snapshots of a stock Ubuntu 24.04 desktop and Windows 11.
  - Ubuntu: `apt install` of the `.deb`, plus the `.AppImage` run as-is.
  - Windows: the NSIS installer with `/S`.
- **What it runs:** the `packaged` and `packaged-live` projects, inside the logged-in desktop session, with the Chromium sandbox on.
- **Where results go:** failures go to one `Nightly real-conditions E2E failed` issue labelled `nightly`, and a passing night closes it.

It does not gate anything. Setup, maintenance (the Windows evaluation licence needs a rebuild every ~80 days) and how to run it by hand are in [`scripts/nightly-vm-e2e/README.md`](../../scripts/nightly-vm-e2e/README.md). Tracking issue: #559.

### The merge queue

Nightlies are only as useful as `main` is green, so `main` goes through a **GitHub merge queue**: CI runs on the merged result of a batch of pull requests before any of them land, which both keeps a broken combination out of `main` (and out of the next nightly) and removes the "branch must be up to date" churn of re-running CI on every PR after every merge. As of 2026-11-24 the `main` ruleset requires the queue and the single `ci-ok` check (`gh api repos/<owner>/<repo>/rules/branches/main` shows both).

The queue is also where the macOS and Windows end-to-end suites gate a change. On a `pull_request` run into `main`, `ci.yml` skips the Windows and macOS legs of `e2e-desktop` and the macOS-only `e2e-agent` and `e2e-automation` (the macOS security jest suites included), because macOS runners are the bottleneck and every pull request push queued three of them; every Linux job and the `native-addons` build matrix still run. The queue run (`merge_group`), every push to `main`/`release/**`/`hotfix/**` and a manual dispatch run the full matrix, so a macOS- or Windows-only failure is caught before it lands, not at review time. A pull request into `release/**` or `hotfix/**` is not narrowed: those branches have no queue, and `release.yml` does not gate on CI, so the pull request's own run is the last full-matrix check before an rc tag can be cut from the result. To get them on a pull request, add the `full-ci` label and then push a commit or use **Re-run all jobs** on the latest CI run ("Re-run failed jobs" reuses the earlier decision); the label is read live by `code-changed`, so no `labeled` trigger is needed. A manual "Re-run all jobs" makes that run attempt 2, which `auto-retry.yml` never retries.

Merge-queue, `main` (and other push) and manual-dispatch runs put most Linux jobs on project-owned self-hosted Linux runners; `ci.yml` keeps a pull request's own run on GitHub-hosted runners, because in a public repository that run can carry a fork's code. That event allowlist (at the top of `jobs:` in `ci.yml`, pinned by `scripts/ci/ci-gate.test.js`) binds only runs of this repository's own workflow file: a pull request's run uses the pull request's copy, so a fork that edits `runs-on` is not held by it. As of 2026-11 what keeps a fork's code off the runners is the "Approve and run" step every outside contributor's run needs, so read a fork pull request's `.github/` diff before approving its run (see `merge-process.md`); runner-side enforcement is tracked in https://github.com/solardev-xyz/freedom-browser/issues/1332. A queue run is no review gate either: the `main` ruleset requires no approving review, so a queued pull request's code runs on these runners whether or not anyone reviewed it. `e2e-agent-linux`, `e2e-desktop` and `zizmor` need host features or tools those runners lack, `e2e-live` needs the real network, and `myotis-native-e2e` has not been qualified on them yet, so those stay GitHub-hosted on every event.

The macOS jobs follow the same event rule on a paid account, and also take pull requests from this repository's own branches. On a merge-queue, push or dispatch run, and on an own-branch pull request's run, `e2e-agent`, `e2e-automation`, the macOS leg of `e2e-desktop` (still named `e2e-desktop (macos-latest)`) and `native-addons (mac-arm64)` run on [Blacksmith](https://www.blacksmith.sh/)'s `blacksmith-6vcpu-macos-26` (Apple Silicon, macOS 26 like GitHub's `macos-latest`), because GitHub's macOS capacity was the queue's bottleneck (https://github.com/solardev-xyz/freedom-org/issues/28: in the 2026-12-14 to 16 batch 36 macOS jobs never got a runner; in the 2026-12-16/17 trial Blacksmith picked up every job in under 40 s). A fork's pull request keeps GitHub's runners, so it can't spend the account (same caveat as above: only this repository's copy of `ci.yml` is bound by that). Which of the four a pull request runs at all is unchanged: into `main` without `full-ci` only `native-addons (mac-arm64)`, into `release/**` or `hotfix/**` all four. `native-addons (mac-x64)` stays on `macos-15-intel`, since Blacksmith has no Intel Macs, and `release.yml`'s `mac-arm64` build stays on GitHub because it holds the signing secrets and the `release-signing` environment.

- **Fallback.** Only attempt 1 of a run goes to Blacksmith: on attempt 2 or later every one of those jobs resolves to its GitHub label (`macos-latest`, or `macos-15` for `native-addons`). `auto-retry.yml` re-runs a failed or cancelled attempt 1 once (Appendix B), so a job that fails on Blacksmith is retried on GitHub automatically. A manual "Re-run" is attempt 2 or later too, so it also lands on GitHub; to try Blacksmith again, push or dispatch a new run.
- **Outage watchdog.** A Blacksmith label no machine answers does not fail the job: like a self-hosted label, it stays queued for up to 24 hours. The `blacksmith-watchdog` job (`scripts/ci/blacksmith-watchdog.js`, attempt 1 of the runs above only; on the project's Linux runners, or `ubuntu-latest` for a pull request) polls the run's jobs and, when one of the four is still queued with no runner 10 minutes after it was queued, cancels the run; auto-retry then re-runs the cancelled jobs on GitHub. It exits as soon as all four have a runner, never cancels a run where they all started, and cannot turn `ci-ok` red on a healthy run (it never exits non-zero, each API request gives up after 15 seconds, it stops watching at 16 minutes and exits by itself at 19, and every step, checkout and setup-node included, is `continue-on-error` with its own timeout, under the job's 30 minutes). Its cancel takes the healthy jobs of that run down with it (GitHub cannot cancel one job), so they run again on attempt 2 as well. It watches for 16 minutes from the start of the run, so a macOS job first queued more than about 6 minutes in (for example behind a `code-changed` that waited for a runner) is not covered and can still sit queued.
- **Manual switch.** The repository variable `MACOS_RUNNER` (Settings → Secrets and variables → Actions → Variables): `github` puts all four jobs (and `release.yml`'s `smoke-mac-arm64`, below) back on GitHub's runners on every event and attempt and turns both watchdogs off; unset or `blacksmith` keeps the routing above. Set it to `github` for a Blacksmith outage that outlasts one retry, or to compare the two; delete it (or set `blacksmith`) to go back.
- **`release.yml`'s smoke job.** `smoke-mac-arm64` runs on `blacksmith-6vcpu-macos-15` on attempt 1 of a tag push, the nightly schedule or a dispatch (every trigger `release.yml` has; the event list is there so a trigger added later starts on GitHub), and on GitHub's `macos-15` on attempt 2 or later; `blacksmith-6vcpu-macos-15` is the same macOS major version as `macos-15`, so the smoke test still checks the OS the build targets. It can, because it holds no secret and asks for no environment: it only downloads the artifact `mac-arm64` uploaded. `mac-arm64` itself stays on GitHub's `macos-15`. Auto-retry covers the Release workflow too, and "Re-run failed jobs" re-runs the failed or cancelled jobs together with the jobs that need them, so `release` (or `nightly`) runs again after a retried smoke job, against the artifacts the successful build jobs of attempt 1 kept. Its watchdog is a `blacksmith-watchdog` job of its own in `release.yml`, started with the smoke job (`needs: [plan, mac-arm64]`), which watches `smoke-mac-arm64` only and differs from `ci.yml`'s in one rule: a Release run builds and signs every platform, and cancelling it cancels every job in it, so the watchdog holds its cancel while another build or smoke job is still running, up to a deadline. Once the smoke job has been queued with no runner for 10 minutes it waits until every job named in its `WAIT_FOR_JOBS` (every job that does not need the smoke job) has completed, then cancels; if the smoke job gets a runner first, it exits without cancelling. Its deadline is 240 minutes; if the smoke job is still stuck then, it cancels anyway, even with other jobs still running (left queued, it would hold `release` or `nightly` for up to 24 hours, and auto-retry re-runs every job the cancel stopped). The deadline sits over the slowest chain of other jobs (`plan`, `windows-sandbox`, `windows-x64`, `smoke-windows-x64`: 205 minutes of `timeout-minutes`), and nothing needs it, so it cannot hold up `release`. `scripts/ci/release-blacksmith.test.js` pins the routing, the watch list and those timings.

The queue was a settings change (Settings → Rules → the `main` ruleset → "Require merge queue"). The workflow half, though, is not free: a queue pushes its candidate head to `gh-readonly-queue/<base>/pr-<n>-<sha>`, which the `on: push: branches:` filter in `ci.yml` deliberately does not match, so the workflow also carries an explicit `merge_group:` trigger. Without it a queue run produces no run of `ci.yml` at all on the queue head — no `ci-ok`, no `test` — and every queued pull request waits on checks that cannot arrive until the queue's own timeout evicts it. `scripts/ci/ci-gate.test.js` pins the trigger set so that stays true. Point the queue at `ci-ok`, for the same reason branch protection should: it is the only context that can tell "ran and passed" from "never ran".

## Appendix A: building locally (fallback)

Use this only when the workflow cannot be used — for instance to debug a packaging problem the runner logs do not explain, or if GitHub Actions is down. Everything here reads the version from `package.json`; run it from the release branch.

If you publish a locally built artifact, **do not also publish the Actions build of the same tag**: the two are different signed builds with different hashes. Delete the workflow's draft instead, and note in the release which build shipped.

### macOS (signed + notarized, inline)

```
npm run dist -- --mac
```

`electron-builder`'s afterSign hook (`scripts/after-sign.js`) submits the notarization and staples it in the same invocation, before the `.dmg` and `.zip` are built from the app. The command blocks until Apple finishes notarizing — expect several minutes. This was the release flow before the workflow existed. `build.mac.notarize` itself is `false`: electron-builder's own pass staples with three retries 1–4 s apart, too few for Apple's ticket service on a bad day, so the hook does the same notarization and staples through `scripts/staple-with-retry.sh` instead (five attempts, 20/40/80/160 s apart; #757). `--no-notarize` skips both.

That pass notarizes and staples **`Freedom.app` only**. `dmg-builder` then wraps the already-stapled app in a disk image but never notarizes the image itself, so the `.dmg` this command produces has no ticket of its own (`xcrun stapler validate` on it fails, and Gatekeeper has to check it online when a user opens it). If you hand out that disk image, notarize and staple it too:

```
xcrun notarytool submit dist/Freedom-<version>-arm64.dmg \
  --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" --wait
bash scripts/staple-with-retry.sh staple dist/Freedom-<version>-arm64.dmg
```

Stapling rewrites the image, so the `.dmg` entry in `dist/latest-mac.yml` no longer matches the file you upload — refresh its `sha512`/`size` (the release workflow does this automatically). The macOS updater only reads the `.zip` entry, so this affects the checksum manifest, not updates. The async fallback below already submits and staples the `.dmg` for you.

**Fallback — async notarization.** If notarization is slow or flaky and you need to do it out-of-band (for example to retry or to free the terminal), use the split scripts instead:

```
npm run dist:mac:prepare-notary     # builds with --no-notarize
npm run dist:mac:submit-notary      # uploads to Apple
npm run dist:mac:notary-status      # polls status
npm run dist:mac:notary-log         # fetch log if it fails
npm run dist:mac:staple-notary      # staple once accepted
```

These require `.env` credentials via `dotenv-cli` and are implemented in `scripts/macos-notary.js`.

### Linux

```
npm run dist:linux:x64:docker
npm run dist:linux:arm64:docker
```

Both run `electron-builder` inside a Linux container and download the matching Radicle addon for the target arch. Each invocation produces the `.AppImage`, the `.deb` and the `.pacman` for that arch. The container installs `libarchive-tools` alongside `fpm` for the same reason the release workflow's Linux legs do — fpm writes a pacman package's `.MTREE` manifest by shelling out to `bsdtar --format=mtree`, which `node:24-trixie` does not ship, and a missing one fails the build at the pacman step with a bare `/bin/sh failed (exit code 127)`.

### Windows

```
npm run radicle:download -- --win --x64
npm run dist -- --win --x64

npm run radicle:download -- --win --arm64
npm run dist -- --win --arm64
```

Freedom Agent now requires the pinned Windows sandbox helpers built on Windows with MSVC and Rust 1.95.0 (`npm run build:windows-workspace`). The release workflow's `windows-sandbox` job performs this build on a Windows runner and `windows-x64` packages it; cross-host helper staging is not qualified. The older Electron-only cross-build instructions below do not qualify the Agent runtime. Windows x64 and ARM64 builds include the architecture-matched embedded Radicle node. They do **not** include Tor: Arti is compiled for the host, so `arti-bin/win-x64/arti.exe` only exists when `npm run tor:download` ran on a Windows machine. The release workflow's `windows-arti` job does exactly that and hands `arti.exe` to `windows-x64`, which is why its artifacts bundle Tor and a cross-built local one does not.

**The Visual C++ runtime.** Ant's `antd.exe`, `arti.exe` and the libradicle and Myotis addons import `vcruntime140.dll`. A clean Windows install doesn't have that DLL ([#563](https://github.com/solardev-xyz/freedom-browser/issues/563)), so the afterPack hook (`scripts/after-pack.js` → `scripts/win-vcruntime.js`) copies Microsoft's redistributable DLLs into the folder of each binary that imports them. The DLLs come from the Visual Studio developer shell's `VCToolsRedistDir`, which is what the release workflow packages in. On a mac or Linux host there is no such directory, so the Windows build **fails** rather than produce a package that breaks on a clean machine. Copy the target arch's `VC\Redist\MSVC\<version>\<arch>\Microsoft.VC143.CRT\` folder from a Windows machine with Visual Studio and point `FREEDOM_VCRUNTIME_DIR` at it: `FREEDOM_VCRUNTIME_DIR=~/vc143-crt-x64 npm run dist -- --win --x64`. Check a built tree with `node scripts/win-vcruntime.js --check dist/win-unpacked`.

> **Known breakage (pre-existing):** from the mac **arm64** release host this command currently dies before packaging, at `keccak` — `⨯ node-gyp does not support cross-compiling native modules from source`. `@electron/rebuild` never looks at keccak's existing `win32-x64` prebuild, and its `.forge-meta` cache key is arch-only, so an arm64 host targeting x64 always misses it. Tracked in [#204](https://github.com/solardev-xyz/freedom-browser/issues/204); until it is fixed, produce the Windows artifacts from an x64 host. This is unrelated to `better-sqlite3` (see below), which is out of the rebuild pass entirely.

Cross-building no longer disturbs the host's `better-sqlite3`. Since v13 the package ships prebuilt addons for every supported target in `node_modules/better-sqlite3/prebuilds/` (`darwin`/`linux`/`linuxmusl`/`win32` x `x64`/`arm64`) and its loader (`lib/binding.js`) prefers those over `build/Release/`, selecting the one matching the _running_ process — so a `--win` build never leaves a Windows DLL where the mac host expects a Mach-O one. `scripts/build.js` used to snapshot and restore a host-built `build/Release/better_sqlite3.node` and print a `→ Restored host better-sqlite3 binary` line; that file is no longer produced at all, so the protection — and that log line — are gone. Do not expect them, and invoking `electron-builder --win` directly is now harmless to local dev.

That only holds because better-sqlite3 is kept out of the `@electron/rebuild` pass. v13 dropped `prebuild-install` and its `prebuilds/` layout is flat files rather than the `prebuilds/<platform>-<arch>/` directories `prebuildify` emits, so `@electron/rebuild` recognises neither tool and would fall through to node-gyp purely because a (never-used) `binding.gyp` sits at the package root — and node-gyp refuses to cross-compile, failing the command above with `node-gyp does not support cross-compiling native modules from source`. `scripts/better-sqlite3-prebuilds.js` deletes that stale `binding.gyp`. The prune normally happens at **`npm ci` time**, from `postinstall`, which prints:

```
→ better-sqlite3: removed the unused binding.gyp (8 prebuilt addons available); @electron/rebuild will leave it alone
```

`scripts/build.js` re-checks before every build purely as a safety net (for an install that skipped `postinstall` — `npm ci --ignore-scripts` — or a hand-restored file; note `npm rebuild better-sqlite3` does **not** restore `binding.gyp`, it only re-runs lifecycle scripts), and only logs — `→ Pruned better-sqlite3's unused binding.gyp (prebuilt addons in use)` — if it actually had to remove something. In the normal flow above it is a **silent no-op, so expect no better-sqlite3 line at `npm run dist` time**; its absence is not a problem. (Running the script by hand on an already-pruned tree prints `→ better-sqlite3: nothing to do (binding.gyp already removed)`.) If you ever see the node-gyp cross-compiling error for `moduleName=better-sqlite3`, `npm install` restored the file and the prune did not run — `node scripts/better-sqlite3-prebuilds.js` fixes it.

`scripts/build.js` also verifies the _target's_ prebuild exists before invoking `electron-builder`, and aborts with `Error: better-sqlite3 ships no prebuilt addon for this target` if it does not — with `binding.gyp` gone there is no source-build fallback, so an unprebuilt target would otherwise package silently and throw at startup.

If you ever need to package a target upstream ships no prebuild for, use the source-build escape hatch. `npm rebuild better-sqlite3` does **not** restore the pruned `binding.gyp` (it re-runs lifecycle scripts and never re-extracts the package), so the supported path is `FREEDOM_BS3_SOURCE_BUILD=1`, set for **both** the install (which re-extracts the package with the prune skipped) and the build (which skips the per-target guard):

```
FREEDOM_BS3_SOURCE_BUILD=1 npm ci
FREEDOM_BS3_SOURCE_BUILD=1 npm run build -- --linux --x64   # or the target you need
```

Both legs log that the override is active. It requires the node-gyp toolchain (Python + a C++ compiler; MSVC on Windows) and only works for a **same-platform** build — node-gyp still refuses to cross-compile.

Each packaged app carries only the prebuild for its own target: the `mac`/`linux`/`win` blocks in `package.json` each exclude `**/node_modules/better-sqlite3/prebuilds/!(<platform>-${arch}).node`, which keeps ~15 MB of foreign-platform addons out of every installer. If you add a target platform or arch, add the matching exclusion, and sanity-check the packaged `app.asar.unpacked/node_modules/better-sqlite3/prebuilds/` holds exactly one `.node` file.

## Appendix B: the release workflow, for maintainers

`.github/workflows/release.yml`. Things a releaser needs to know that are not obvious from the run page:

- **Secrets** (Settings → Environments → `release-signing` → Environment secrets): `CSC_LINK` (Developer ID Application certificate exported from Keychain Access as a password-protected `.p12`, base64-encoded), `CSC_KEY_PASSWORD`, and `APPLE_ID` / `APPLE_TEAM_ID` / `APPLE_APP_SPECIFIC_PASSWORD` (the same values as `.env.example`). Only the macOS job reads them. electron-builder imports the certificate into a temporary keychain for the run. When the certificate is renewed, re-export and replace `CSC_LINK` + `CSC_KEY_PASSWORD` in the environment; nothing else changes. A signed run with any secret missing fails in its first step with the list of missing names.
- **The `release-signing` environment** ([#657](https://github.com/solardev-xyz/freedom-browser/issues/657)) withholds those five secrets from any run whose ref its deployment branch policy does not admit. That policy checks the ref's *name* only, so it stops a run on an unrelated branch, not a writer who can create or push a matching ref (see **The branch policy checks a ref's name, nothing else** below). It admits only branch `main`, branches `release/*` and tags `v*` (nightlies run on `main`, candidates and finals are `v*` tags, release branches may run signed pipeline tests). `mac-arm64` asks for it only on a signed run, with the same condition as its `SIGNED` env (`github.event_name != 'workflow_dispatch' || inputs.signed`); an unsigned run gets an empty environment name, which GitHub treats as no environment, so `signed: false` dispatches still work from any branch. A **signed dispatch from any other branch** fails `mac-arm64` before its first step ("Branch … is not allowed to deploy to release-signing due to environment protection rules"), and every job that needs it is skipped. Each signed run records a deployment to `release-signing` (the default; `deployment: false` is deliberately not set), rejected attempts included, so the environment's deployment history is the audit trail of every run that asked for the certificate, by ref and commit, at about one entry a night. `mac-arm64` must stay the only job that names these secrets and must keep that environment; `scripts/ci/release-signing-env.test.js` pins both. **The branch policy checks a ref's name, nothing else.** A run executes the workflow file from the ref it runs on, so anyone who can put a commit on an admitted ref, or create one, can rewrite `mac-arm64` there and send the certificate wherever they like: push a tag `v0-x` at any commit, or a branch `release/x`, and that commit's `release.yml` gets the secrets. The environment is therefore only as tight as the rules on who may create and move those refs. As of 2026-10-12 (checked with `gh api repos/solardev-xyz/freedom-browser/rulesets`) two repository rulesets cover creation, with the Admin role as the only bypass: **"Release tags (v\*): only admins create, move or delete"** (`refs/tags/v*`: creation, update, deletion) and **"Release branches (release/\*\*): only admins create or delete"** (`refs/heads/release/**`: creation, deletion). Do not loosen either, or widen the environment's policy, without tightening the other side to match. What is still open: **pushes to an existing `release/*` branch** are not restricted (ten such branches exist), and `main` needs a pull request but no approving review, so a writer can push to `release/0.8.7` or merge their own PR to `main` and then dispatch a signed run. Both leave a trace in branch history and the environment's deployment log, but neither is blocked. **Still to do by hand (admin):** (1) add the five secrets as environment secrets of `release-signing`, then delete the repository-level copies under Settings → Secrets and variables → Actions. Until the repository copies are gone the environment guards nothing, because a job without the environment still reads them; environment secrets override repository secrets of the same name, so the move breaks no release at any point. (2) Add an `update` rule (or a pull-request rule with a required approval) to the release-branch ruleset, so only admins move `release/**`; rc bumps and `fix(build)` commits on a release branch are pushed by the releaser, who is an admin and bypasses it. (3) Decide whether `main` should require one approving review; until it does, merging to `main` is the remaining path to the signing secrets for any writer.
- **Guards**: the tag must match `package.json`; a release lookup that fails for a transient API reason fails the run instead of creating a duplicate draft; more than one release on a tag aborts; re-running onto a published release aborts.
- **Ordering inside a run**: create draft → upload every asset → (candidates only) flip to published pre-release. Watchers never see an empty release.
- **Re-runs**: "Re-run failed jobs" keeps the successful legs' artifacts and re-runs `release`. "Re-run all jobs" rebuilds everything, including a fresh macOS signature and notarization — the bytes and hashes change, which is fine for a draft and forbidden for a published release (the guard above). The first "Re-run failed jobs" now happens by itself — see **Automatic retries** below.
- **Automatic retries, once per run.** `.github/workflows/auto-retry.yml` watches CI and Release (`on: workflow_run`) and presses "Re-run failed jobs" for you when a run ends `failure`, `cancelled` or `timed_out` on its **first** attempt; the rules live in `scripts/ci/auto-retry.sh`. Reading a run in this world:
  - **Telling one apart**: the run page shows an attempt selector ("Attempt #2") at the top right, `gh run view <id> --json attempt` reports `2`, and the Auto-retry workflow's own run logs one line naming the run URL and the jobs it re-ran. A run with no attempt selector was never retried.
  - **Why it was retried**: attempt 2 replaces attempt 1's job logs, so the Auto-retry run also logs, per re-run job, the step that failed and the job's failure annotation, and puts the same table in its step summary ([#535](https://github.com/solardev-xyz/freedom-browser/issues/535)). `never started` means the job has no steps at all: no hosted runner ever picked it up (annotation "The job was not acquired by Runner of type hosted even after multiple attempts", typically macOS arm64 capacity). That is infrastructure, not a hang in the test, even though it surfaces as a `cancelled` job after ~18 minutes. On a Blacksmith run, a whole run cancelled about 10 minutes in with a `blacksmith-watchdog` log line "no runner after 10 min" is the same thing for Blacksmith: the watchdog cancelled it so attempt 2 runs the macOS jobs on GitHub ("The merge queue", above). On a Release run the cancel comes later, only once every other build and smoke job has finished, after a log line "… but not cancelling while these run: …"; attempt 2 then re-runs `smoke-mac-arm64` on GitHub and the jobs that need it. A failing Playwright test names itself: on Actions, `playwright.config.js` adds the `github` reporter, which annotates every failed test and every test that passed only on a Playwright retry. The two look the same in a failed job, so the reason names only the tests its run summary lists as *failed*; one that passed on a retry next to them is left out.
  - **Seeing the trend**: `.github/workflows/flake-report.yml` runs `scripts/ci/flake-report.js` every Monday (or on demand, with a `days` input) and writes a ranked table to its step summary: the jobs auto-retry had to re-run, with their cause, and the tests Playwright passed only on retry inside otherwise green jobs. It reads only check-run annotations and the attempt-1 and attempt-2 job lists, which outlive the logs. Only runs whose attempt 2 was started by `github-actions[bot]` count as auto-retried: a person pressing "Re-run" is left out (and counted in a note), and attempt 2, not a later manual attempt, is the retry it reports on. Every REST call, each page included, comes out of one `--max-calls` budget (default 800, also clamped to the token's remaining rate limit; `GITHUB_TOKEN` gets 1,000 an hour), spent on the auto-retried runs first; a lone 5xx is retried once. Both halves walk newest runs first and stop cleanly when it runs out, and a failing call stops only its own half; either way the report is still written, with a line saying how far it got, and an API failure also turns the run red. Locally: `node scripts/ci/flake-report.js --days 14 --repo solardev-xyz/freedom-browser`.
  - **A second failure is genuine.** Attempt 2 is never retried, so anything red after a retry has failed twice and needs a look, not another button press.
  - **`cancelled` is retried on purpose**: a job killed by `timeout-minutes` reports the *run* as cancelled (observed as of 2026-09-17, run 35130040315), and a hang is exactly what this absorbs (`main` went red from one on 2026-09-16). `timed_out` — the conclusion the REST API documents for that state — is accepted at both the run and the job level too, so the retry does not depend on which of the two GitHub reports. `main` is retried like any other branch. A run superseded by a newer push on the same branch is *not* retried — `ci.yml` cancels those itself, and re-testing an obsolete commit helps nobody. A run a human cancelled deliberately looks identical to a timed-out one in the event payload and will be re-run once; cancelling attempt 2 sticks.
  - It only ever re-runs jobs. It never comments on a pull request, opens an issue, or touches the release.
- **Update channel**: `build.publish.channel` is pinned to `latest` in `package.json`; without it electron-builder derives the channel from the version's pre-release suffix and would name the manifest `rc-mac.yml`. `scripts/build.js` pins the Windows channel to `latest-win-x64` on the command line (`FREEDOM_UPDATE_CHANNEL` / `FREEDOM_UPDATE_URL` override both channel and feed — that is how nightlies stay off `latest`; see "Nightly builds").
- **Known first-run fixes** worth remembering when a leg breaks: every fetch script downloads through `scripts/lib/fetch-with-retry.js`, which uses a retrying `https` client rather than the global `fetch` because the EasyList server drops connections mid-body and undici turns that into an *uncaught* assertion (see §2, "Bundled binaries"); the Ant and IPFS fetch scripts extract archives with Windows' own bsdtar and relative paths because the Windows job runs in Git Bash, where GNU tar misreads `D:\...` as a remote host.
- **Network steps are bounded and retried, never raw.** Three classes of network step in CI can trickle forever instead of failing, and the only thing that ends either is the job's `timeout-minutes` — which reports as a _cancelled_ job, burns the whole budget, and says nothing about what stalled. Each has a wrapper, and any new step that installs or downloads something goes through the matching one rather than calling the tool directly (the third, `scripts/lib/fetch-with-retry.js` for every `scripts/fetch-*.js` binary download, is described in §2 under "Bundled binaries"):
  - **apt / `playwright install-deps`** (Linux legs): `scripts/ci/apt-hardening.sh`, used through the `.github/actions/install-playwright-deps` and `.github/actions/install-linux-native-deps` composite actions. Per-attempt `timeout`, retries, a dpkg/apt lock wait, and an azure → `archive.ubuntu.com` mirror fallback on the final attempt, because a degraded Azure mirror backend trickles a fetch at ~35 kB/s rather than failing and apt's own `Acquire::*::Timeout` is an inactivity timeout that never fires while bytes keep arriving ([#203](https://github.com/solardev-xyz/freedom-browser/pull/203)).
  - **`npm ci`** (every leg, every OS): the `.github/actions/install-node-deps` composite action, which is what every `Install dependencies` step in `ci.yml` and `release.yml` now `uses:` — pass `ignore-scripts: 'true'` for the jobs that only need the JavaScript on disk. It sets npm's own fetch bounds for the job (`fetch-retries 5`, `fetch-timeout 120000`), restores the Electron download cache, and then runs `npm ci` through `scripts/ci/npm-ci-hardening.js`: **3 attempts, 540s per attempt and 660s for the whole step on Windows, 300s/600s everywhere else**, killing the process _tree_ on a timeout (the stall can sit inside a grandchild — a registry fetch, or a `postinstall` lifecycle script — which survives signalling `npm` alone) and clearing `node_modules` between attempts. Both numbers are sized from measured step durations, and Windows has its own pair because its distribution genuinely differs — a healthy install has been clocked at up to 337s there against 77s everywhere else, on a run where three sibling Windows jobs finished the same install in 106-122s. The step budget is the load-bearing half: three full attempts always exceed it, and most `ci.yml` jobs cap themselves at `timeout-minutes: 15`, so without a total bound a stall would still end as a cancellation. Raising it means re-checking `budget + slowest preflight < 15 min` (the slowest checkout + setup-node observed is 102s); `scripts/ci/npm-ci-hardening.test.js` pins that arithmetic. Override per job with `FREEDOM_CI_NPM_ATTEMPTS` / `FREEDOM_CI_NPM_ATTEMPT_TIMEOUT` / `FREEDOM_CI_NPM_TOTAL_TIMEOUT` (seconds). The Electron cache is keyed on the exact `electron` version in `package-lock.json` plus the runner's OS and arch, and each job logs `Electron download cache HIT`/`MISS` before installing; it is skipped for `ignore-scripts: 'true'` jobs, which never launch Electron and so have nothing to cache, and turned off with `electron-cache: 'false'` in every `release.yml` job, which builds the signed releases and nightlies and so restores no cache of any kind, `cache: npm` included ([#635](https://github.com/solardev-xyz/freedom-browser/issues/635)). `npm ci` itself never downloads Electron: the `electron` package ships no postinstall script, and `node_modules/electron/index.js` fetches the ~100 MB zip on the first `require('electron')` — a Playwright launch or a build, i.e. a later step of the job — which is also why a job that sets `ignore-scripts: 'true'` and then does require Electron would download it uncached. `postinstall`'s other half, `scripts/better-sqlite3-prebuilds.js`, downloads nothing — the prebuilt addons ship inside the npm tarball `actions/setup-node`'s `cache: npm` already covers in `ci.yml` — so there is no second directory to cache ([#379](https://github.com/solardev-xyz/freedom-browser/issues/379)).
- **Smoke gate**: `smoke-linux` (a matrix over x64/arm64), `smoke-mac-arm64` and `smoke-windows-x64` each run after their build job and before `release` (§6). They need no secrets and rebuild nothing — a scripts-free install (`install-node-deps` with `ignore-scripts: 'true'`), then Playwright against the run's own artifacts. A failure in any of them blocks the release job; each uploads its Playwright traces as `smoke-<platform>-report`, or `smoke-windows-x64-<installer|portable>-report` for the two Windows legs (deliberately not matching the `freedom-*` pattern the `release` job downloads, so traces can never become release assets). The mac job reads the signing state off the artifact name it downloaded (`freedom-mac-arm64-signed` / `-unsigned`) and only assesses Gatekeeper when there is a signature to assess, so an unsigned dispatch run still passes.
- **Cost**: the repo is public, so runner minutes are free. A full run is four parallel build jobs of 10–25 minutes (`mac-arm64`, the two `linux` legs and `windows-x64`, the last of which first waits for `windows-sandbox` and `windows-arti` to build its natives side by side), plus a smoke job per platform of a few minutes each (also in parallel, each waiting only on its platform's build job (the two Linux smoke legs wait on the whole Linux build matrix, since `needs` cannot target one matrix leg)).

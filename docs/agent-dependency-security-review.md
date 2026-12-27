# Agent dependency upgrade security review — 2026-11-09

Scope: #831, Pi 1.0.2 → 1.5.0, DCAP 0.6.5 → 0.7.1, PDF.js 6.3.289 → 6.5.438.
The candidates were already installed in an isolated worktree before the user
introduced the mandatory pre-install security gate. This is a retrospective
review, not evidence that the new ordering was followed. Future updates must
follow the gate before installation.

## Provenance and registry checks

All three direct releases use GitHub OIDC publishing and carry verified SLSA
provenance from their upstream release tags. The previous pins also identify
the registry publisher as GitHub Actions. The registry maintainer list is
package-wide, not historical evidence of unchanged ownership:

| Package | Published (UTC) | Repository tag / commit |
| --- | --- | --- |
| Pi | 2026-11-02 | `earendil-works/pi` `v1.5.0` / `f9a26365568127461c47a07a37dcb42c140a3ac5` |
| DCAP | 2026-11-03 | `Phala-Network/dcap-qvl` `v0.7.1` / `05c200b752ecb824b73e5b1ae63cc047f1702ab2` |
| PDF.js | 2026-11-01 | `mozilla/pdf.js` `v6.5.438` / `0a4153349dc473ba950fc17941c5ca7eda43c1de` |

`npm audit signatures` verified registry signatures for all 1,123 installed
packages and provenance attestations for 367. All 35 changed/added lock entries
have registry.npmjs.org HTTPS URLs and SHA-512 integrity. None has an install
script. The npm install omitted lifecycle execution; the existing project
postinstall was then run explicitly to install the unchanged Electron pin and
rebuild existing native addons. No newly introduced lifecycle script was run.

## Source and dependency changes inspected

Pi's runtime, schema validation, codemode output and worker boundaries, MCP auth,
ChatGPT OAuth, credential handling and telemetry defaults were compared with the
previous pin. Freedom does not use the removed TypeBox-specific schema features.
The new JSON Schema validator avoids eval. The new Markdown CJK helper and glob
matching code were inspected for unexpected execution, filesystem, network or
credential access. No such additions were found. DCAP still gets public collateral
through Freedom's preinstalled destination/size/redirect guard. PDF's new renderer
worker is not configured or loaded by Freedom; existing font/native-canvas
packaging exclusions remain.

Pi siblings move together to 1.5.0. New packages are pi-schema, marked-cjk-friendly,
Pi's nested minimatch 11.0.3, and @isaacs/nonrecursive-glob-match 1.1.0. Pi also
re-resolved AWS/Smithy and Babel runtime patch dependencies. Those are disclosed
rather than presented as three isolated tarball changes. The existing scoped
Undici override is retained deliberately: it resolves to 8.12.4, rather than
Pi's own 8.12.3 pin. Undici 8.12.4 has upstream nodejs/undici provenance.

**Evidence gap:** minimatch 11.0.3 and
@isaacs/nonrecursive-glob-match 1.1.0 have registry signatures but no build
provenance. Minimatch is newly nested and pinned exactly by Pi; its matcher entry
point and imports were checked for unexpected I/O or execution paths. The glob
matcher was published November 5 and has no registry repository
field. The glob matcher’s shipped code was inspected: it contains only string
matching and internal module
imports, with no process, filesystem, network or eval access. No minimum release
age is mandated by the gate; this is an explicit engineering assessment, not a
claim that signatures or package popularity prove safety. Their BlueOak licences
are recorded in LICENSE_AUDIT.md.

The advisory count changes from 38 (11 low, 27 moderate) to 37 (11 low,
26 moderate), with zero high/critical findings in either lock. Existing findings
include Elliptic chains through wallet/DCAP dependencies and development/build
packages; this scoped upgrade does not claim to repair them all.

## Compatibility and limits

The review found and fixed a Claude codemode loadout API change and preserved
error diagnostics after Pi joined text output. Native Responses fixtures now
recognise supported models' `additional_tools` representation. DCAP's pure
TD-relaunch advisory remains advisory and preserves previously supported
OutOfDate encryption; configuration-needed, revoked and unknown statuses remain
blocked. The upstream Intel-QVL status convergence change is documented.

The full unit suite, native Electron codemode/MCP including ASAR, and sandboxed
PDF extraction/rendering passed. Claude independently reviewed Freedom’s changed integration points, selected
upstream modules and the compatibility fixes. No live paid provider requests or packaged Windows/Linux
smoke were performed. These checks reduce risk; they cannot establish that every
upstream line or release workflow is free of malicious code.

# DCAP 0.7.1 → 0.7.5 review — 2026-12-17

Reviewed before installation: both tarballs were fetched with lifecycle
scripts disabled and compared file by file, and the lockfile was resolved with
`--package-lock-only --ignore-scripts`. Every release from 0.7.2 to 0.7.5 is
published by GitHub Actions with SLSA provenance; 0.7.5 is `v0.7.5` /
`221d346b280e1a9a05e5e53fd944973538e6ec4c`, published 2026-12-12. None has an
install script.

What changed in the shipped JavaScript (`src/verify.js`, `collateral.js`,
`tcb_info.js`, `utils.js`, `index.d.ts`):

- **GHSA-hm75-537v-xx2c** (high, fixed in 0.7.4): `verify()` checked the
  signature over one collateral value and parsed the policy from another when
  a field was not a string. 0.7.5 verifies and parses the same string and
  refuses non-string JSON fields. Freedom was not exposed (its collateral
  always comes from `getCollateral()`), but the fix is now in the pin.
- Hardening aligned with the Rust verifier: RFC 3339 date parsing for the
  TCB Info and QE Identity windows, an Intel QE vendor ID check, a PEM count
  check, at most four intermediate certificates, and TCB levels ordered the
  way Intel's QVL orders them before matching.
- Collateral fetching drops `node-fetch` for Node's own `fetch`, adds one
  30-second deadline per `getCollateral*` call and an optional
  signal/deadline argument. The library now resolves `fetch` at call time, so
  Freedom's guarded `globalThis.fetch` in `privacy-attestation-worker.js`
  (destination allowlist, no redirects, 10-second and 2 MB bounds) still
  sees every request. The only new URL, the Intel SGX root CA on
  `certificates.trustedservices.intel.com`, is already on that allowlist.

The calls Freedom makes (`getCollateral(PHALA_PCCS_URL, quote)`,
`QuoteVerifier.newProd().verify(quote, collateral, now)`, `asTd10()`,
`status`, `advisory_ids`) keep their signatures; the new options argument is
optional. The worker now reports `dcap-qvl/0.7.5`, and stored sessions keep
their 0.6.5 and 0.7.1 verifier labels. The unit suite passed; no live
attestation against a provider was run in this review.

# Pi 1.5.0 → 1.10.0 review — 2026-12-17

Approved by the releaser for 0.8.9. Reviewed before installation: the eight
`@earendil-works/*` tarballs of both versions were fetched with
`npm pack --ignore-scripts` and compared, the lockfile was resolved with
`npm install --package-lock-only --ignore-scripts`, and the changed
transitives were fetched and compared the same way. Only then was the tree
installed with `npm ci --ignore-scripts` and the repository's three postinstall
steps run by hand. No lifecycle script of a new or changed package ran; none
of them declares one, and `@google/genai` 3.6.1 drops the no-op `preinstall`
that 2.21.0 had.

## Provenance

All eight family packages (pi-coding-agent, pi-agent-core, pi-ai, pi-codemode,
pi-mcp, pi-schema, pi-telemetry, pi-tui) were published 2026-12-11 by GitHub
Actions over OIDC, with SLSA provenance naming `earendil-works/pi`
`refs/tags/v1.10.0`, commit `23b38e60d3506a7fefc2b31db65e680f4d7a8350`, built by
`.github/workflows/build-binaries.yml`, the same workflow that built 1.5.0. The
upstream tag resolves to that commit, a "Release v1.10.0" commit by Armin
Ronacher, and the GitHub release was created by `github-actions[bot]`. The
registry maintainer list (mitsuhiko, badlogic, rwachtler) is unchanged from
1.5.0. Pi's four published advisories (GHSA-7v5m-pr3q-6453, GHSA-r95r-rj6r-c39x,
GHSA-jfgx-wxx8-mp94, GHSA-mqxh-6gq7-558m) affect only releases before 0.79.0.

After installation `npm audit signatures` verified registry signatures for all
1,113 installed packages and provenance attestations for 374.

## Resolved tree

Every `@earendil-works/*` entry moves to 1.10.0; Pi pins its siblings and its
own direct dependencies exactly. Of the other changed entries:

- `@google/genai` 2.21.0 → 3.6.1 (major, Pi-ai's pin) and `openai` 7.19.0 →
  7.59.0. Compared for new hosts, environment reads and process execution:
  genai adds only a `GOOGLE_GENAI_API_VERSION` read and an `aistudio` help URL;
  its v3 default API version change does not reach Pi, which sets the version
  itself. openai adds regional `api.openai.com` hosts and an opt-in Vertex
  provider (`GOOGLE_CLOUD_PROJECT`, Google auth) that Freedom does not configure.
  openai is signed with provenance; genai, as before, is published by
  `google-wombot` without it.
- `grok-mermaid` 0.2.3 is replaced by `lovely-mermaid` 0.3.3, same author, with
  provenance, published 2026-08-15. Its code is string layout only, with no
  imports beyond its own modules.
- `standardwebhooks` 1.1.1 → 1.4.2 (openai's) now bundles its base64 and
  SHA-256 code, so `fast-sha256` and `@stablelib/base64` leave the tree. No new
  dependencies, no I/O.
- `cross-spawn` 7.0.6 → 7.1.2 at the top level: Pi now pins 7.1.2 itself and
  npm dedupes the development tools (electron-builder, eslint, execa, …) onto
  it. 7.1.2 was already in the tree under the old override and fixes
  GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f.
- AWS SDK and Smithy patch releases follow Pi-ai's new exact pin of
  `@aws-sdk/credential-provider-node` 3.972.82. The `@aws-sdk/*` ones are
  published by `aws-sdk-bot` without provenance, as before, several only on
  2026-12-16; the `@smithy/*` ones carry provenance. None adds a host,
  environment read or process execution. `bowser` and `@babel/runtime` move by
  a patch.

Overrides: Pi now pins `cross-spawn` 7.1.2 and `undici` 8.12.4, both at or above
what the scoped overrides asked for, so those overrides are removed. Keeping
the `undici` one would have re-resolved its caret to 8.14.1, an unreviewed move
inside this change; without it `undici` stays at 8.12.4. Pi pins
`minimatch` 11.0.9, which GHSA-3924-r96c-gp9w (fixed in 11.0.10) affects, so
the scoped `minimatch` override stays and keeps 11.0.13. `npm audit` goes from
46 findings (9 low, 35 moderate, 1 high, 1 critical) to 45 (9 low, 35 moderate,
1 high, 0 critical): the critical was the top-level `cross-spawn` 7.0.6.

## Source changes inspected

Pi's family was diffed for new hosts, environment variables and process
execution. New hosts are the regional OpenAI endpoints, Google OAuth for a
"Google AI Ultra" subscription provider and renamed Qwen gateways, all reached
only when a user selects those providers. pi-mcp gains loopback OAuth
client-settings validation and a Windows `taskkill` on stdio shutdown; Freedom
uses Streamable HTTP only. Install telemetry (`/api/report-install`,
`enableInstallTelemetry`, `PI_TELEMETRY`) is removed upstream. The
openai-chatgpt OAuth flow that Freedom's login mirrors changes only in a comment.

The breaking changes in 1.5.1 to 1.10.0 were checked against Freedom's use:
`GrepOperations.readFile`, `getShellConfig()`, `SessionManager.open()`, the
`openrouter-images` rename, `showCacheMissNotices` and extension `render()`
are not used. Freedom's grep, find and ls replace Pi's `execute()` and keep
their own glob rules, which already match Pi's new description (a pattern
without `/` matches file names at any depth). Edit now preserves untouched
line endings; Freedom does not read its result details.

## Codemode port

Pi 1.10's codemode extension also registers a `before_agent_start` hook and
reads `getActiveTools()` and `getPendingNamespaces()`, so the minimal host in
`pi-codemode.js` failed with `pi.on is not a function`. That broke codemode for
the main agent and every helper (helpers always enable it), which is why the
installed-Pi delegation tests saw the child make no request and no read. The
list of tools scripts can call also moved from the tool's description into a
`codemode` system prompt section written by that hook. Freedom loads no Pi
extensions, so the host now captures the hook and calls it once per session:
Pi sessions get the section in their system prompt, the Claude CLI gets it in
the codemode tool's description, as in 1.5. Freedom keeps 1.5's 3,000-token
declaration budget and drops the line pointing at Pi's docs by install path.
Unit tests assert what reaches the model on both paths.

## Limits

The full unit suite, the agent harness end-to-end specs including the native
Electron codemode/MCP and ASAR worker round-trip (`agent-mcp.spec.js`), and lint
passed on Linux. No live paid provider requests, macOS or Windows runs, or
packaged smoke were performed. These checks reduce risk; they cannot establish
that every upstream line or release workflow is free of malicious code.

## Anthropic message threads

Pi 1.10 turns on Anthropic message threads for every model whose base URL is
`api.anthropic.com` (`compat.supportsMessageThreads` defaults to true there):
requests carry `thread: { type: "create" }` or a `continue` with the previous
reply's ID and the `message-threads-2026-08-12` beta, and Anthropic holds the
thread for a few minutes. By the releaser's decision Freedom turns them off.
`provider-resolver.js` already wraps every `stream`, `streamSimple`, `complete`
and `completeSimple` call of each runtime it hands out, so the main agent, its
helpers and the classifiers all pass through it; there it sets
`compat.supportsMessageThreads: false` on any `anthropic-messages` model. Each
request then carries the whole conversation and neither the `thread` field nor
the beta, as with Pi 1.5. A unit test runs a real Pi session against a fake
Anthropic endpoint and asserts both: without Freedom's runtime wrapper Pi sends
`thread: { type: "create" }` and the beta, and with it neither appears. The
Claude subscription path runs the Claude CLI and makes no Pi request.

# Pi 1.10.0 → 1.11.0 and dependency refresh review — 2026-12-23

Requested by the releaser for the next 0.8.9 candidate ("latest versions" is
the pre-1.0 policy). Reviewed before installation: the tarballs of both
versions of every moved package were fetched with `npm pack --ignore-scripts`,
checked against the lockfile's SHA-512 integrity and compared; the lockfile was
resolved with `--package-lock-only`. Only then was the tree installed with
`npm ci --ignore-scripts` and the repository's postinstall steps run by hand.
No moved package adds a lifecycle script.

## Provenance

All eight Pi family packages were published 2026-12-21 by GitHub Actions over
OIDC, with SLSA provenance naming `earendil-works/pi` `refs/tags/v1.11.0`,
commit `968e93846beaa5c881d32ed95dd8b7be072e323f`, built by
`.github/workflows/build-binaries.yml`. The upstream tag resolves to that
commit, "Release v1.11.0" by Armin Ronacher; the GitHub release was created by
`github-actions[bot]` and the maintainer list is unchanged. Pi's four published
advisories affect only releases before 0.79.0.

`electron`, `ethers`, `ws`, `aedes`, `globals`, the Safe packages and the
`@aws-sdk/*` packages carry registry signatures but no build provenance, as
before. `jwa` and `multiformats` are now published by GitHub Actions from their
own repositories; `safe-modules-deployments` 3.1.0 comes from a different
listed maintainer than 3.0.15. aedes, x402, globals, Pi and protocol-kit were
one to three days old when reviewed. `npm audit signatures` verified registry
signatures for all 1,113 packages and attestations for 375. `npm audit` stays
at 41 findings (9 low, 31 moderate, 1 high, 0 critical).

## Source changes inspected

Read as diffs: Pi's file tools, codemode, SDK entry, model registry,
sign-in flows and Anthropic adapter; `ws` 8 and 7; `ethers`; `content-hash`;
`@x402/core`; `protocol-kit` and `types-kit`; `globals`; `jwa`. Scanned only
for new hosts, environment reads, process execution and `eval`: the rest of
Pi, `aedes`, `multiformats`, Playwright, `@x402/evm` and the AWS/Smithy
patches. Nothing unexpected was found. Electron ships as a prebuilt binary and
was checked by its published checksum only.

- Pi's file tools no longer strip a leading `@` from paths. Freedom's own
  read, grep, find, ls and approval labels did the same strip, so a write to
  `@types/x` would have been shown and recorded as `types/x`. Freedom now
  takes the path as written too, with a test across the tools.
- Pi's edit tries other spellings (decomposed accents, curly apostrophe,
  special spaces) when a path is absent, which it recognises only by the code
  `ENOENT`. Freedom's controller reports `WORKSPACE_PATH_NOT_FOUND`, so the
  lookup stops at the path as written and the approved file is the edited one.
- Pi sends its client name only to `pi.dev`; other providers see version and
  platform. The ChatGPT flow Freedom's login mirrors changes one page text.
- Pi pins `minimatch` 11.0.13 itself, so the scoped override is removed.
- protocol-kit 9 is a major release. The calls Freedom makes keep their
  behaviour: the wallet suites pass, including deploy and execute against a
  local fork of Gnosis Chain.

`@openlv/core` and `@openlv/session` 0.3 were reviewed for compatibility and
not installed: 0.3 changes the pairing encryption, so a 0.2 and a 0.3 peer never
link. They move together with the bridge page and the mobile apps.

## Limits

Linux only. No live paid provider requests, no hardware wallet, no packaged
smoke, and no macOS or Windows run beyond CI. These checks reduce risk; they
cannot establish that every upstream line is free of malicious code.

# Pi 1.11.0 → 1.12.0 and semver review — 2026-12-25

Requested by the releaser after 0.8.9-rc.6. Reviewed before installation: the
tarballs of both versions of the moved packages were fetched with
`npm pack --ignore-scripts` and compared, and the lockfile was resolved with
`--package-lock-only`. Only then was the tree installed with
`npm ci --ignore-scripts` and the repository's postinstall steps run by hand.
No moved package adds a lifecycle script.

## Provenance

Pi 1.12.0 was published 2026-12-25 by GitHub Actions with SLSA provenance
naming `earendil-works/pi`; the tag `v1.12.0` resolves to commit
`145f6b3a1f9239e82e587ad60a17290227ae1b55`, "Release v1.12.0" by Armin
Ronacher, and the maintainer list is unchanged. It was hours old when reviewed.
`semver` 7.8.6, 6.3.2 and 5.7.3 and `tar` 7.5.24 carry GitHub Actions
provenance; `glob` 13.0.7 was published by its author without one.
`npm audit signatures` verified registry signatures for all 1,109 packages and
attestations for 377.

## Source changes inspected

- Pi: the readable sources were read as diffs. Changes are reworded sign-in and
  MCP messages, the shell tool counting its run time from when `spawn()`
  returned, one more optional field in the Radius sign-in, model data, and
  `semver` 7.8.6. The minified bundle was compared for hosts, environment reads,
  process execution and `eval`: no difference. The ChatGPT flow Freedom's login
  mirrors is unchanged.
- `semver`: the fix for GHSA-rfgr-cjwv-66j6 replaces the whitespace regular
  expression with a scanner.
- `glob`, `tar`, `minimatch` 11.0.26 and `@isaacs/nonrecursive-glob-match` 1.1.13:
  read in part; hardening and formatting changes, no network, process or new
  environment access found.

## Advisories

`npm audit` goes from 41 (9 low, 31 moderate, 1 high) to 34 (10 low, 23
moderate, 1 high), and the production tree from 17 (9 low, 8 moderate) to 10
(all low). `semver` below 7.8.6 caused every moderate finding in the production
tree. `electron-updater`, `app-builder-lib` and the Ledger packages ask for older
versions, so they need `overrides`; drop each one when its parent catches up.

What remains:

- `elliptic` 6.6.1 (low), under `@phala/dcap-qvl` and `@ethersproject/signing-key`.
  No fixed version exists.
- `glob`, `minimatch` and `tar` (one high) in build and test tools only, not
  shipped. The rest of their fixes need newer majors than their parents accept.

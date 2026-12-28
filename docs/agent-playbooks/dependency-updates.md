# Dependency Updates Playbook

Use this playbook for any dependency update: "update all dependencies", an
Electron bump, a refresh outside the release cycle. The triage rules
(in-range vs out-of-range, native-module checks, audit handling) live in
[`release-process.md` § 2](release-process.md#2-refresh-dependencies); this
file covers scope, the pitfalls a refresh has hit, and the pull request
format. [#830](https://github.com/solardev-xyz/freedom-browser/pull/830) is
the worked example.

## Security gate — before installation

User approval to update a package does not replace this review. Complete it
before installing a new version or running any of its lifecycle scripts, for
direct dependencies and the changed transitive dependency tree. The purpose is
to catch compromised releases as well as known vulnerabilities.

Steps 1-4 are written for npm packages (registry, tarball, lockfile,
lifecycle scripts). The gate covers the other two kinds of update in
[Scope](#scope) too, through their own trust roots rather than the npm steps:

- **Bundled node binaries** (Ant, freedom-ipfs, libradicle, Arti, Myotis):
  step 1's provenance check applies as written (repository, release tag,
  publisher, publication date, release notes against the components Freedom
  actually ships). Steps 2-3 are replaced by re-deriving the trust root from
  the upstream release yourself before any fetch script runs: the
  `SHA256SUMS` digest for Ant and libradicle, the `myotis-node.SHA256SUMS`
  digest for Myotis, each asset's sha256 for freedom-ipfs, the crates.io
  version (plus the patched Windows crates' sha256) for Arti, per
  [`bundled-binaries.md`](bundled-binaries.md#bumping-the-other-binaries).
  Myotis is out of that playbook's scope: its `SHA256SUMS` digest and
  per-target addon digests live in `scripts/myotis-release.json`, per
  [`release-process.md` § Bundled binaries](release-process.md#bundled-binaries-ant-freedom-ipfs-radicle-arti-myotis).
  Never copy a digest from the release page or the PR under review.
- **Pinned upstream data** (the uBlock scriptlets in
  `scripts/fetch-adblock-lists.js`, which are code injected into pages): check
  the new pin's upstream tag, read the diff of the pinned content, and derive
  its sha256 yourself before re-pinning.

Step 4's "stop and report if suspicious" applies to all three kinds.

1. **Establish provenance.** Check the exact package name, upstream repository,
   release tag, registry publisher/maintainer history and publication date. Look
   for unexpected ownership changes, anomalous releases or security notices.
   Verify registry signatures/provenance where available; record missing evidence
   rather than treating a popular name, download count or clean audit as proof.
2. **Inspect without executing.** Retrieve metadata and tarballs with lifecycle
   scripts disabled. Compare the candidate with the installed version and the
   matching upstream source/release. Review new or changed install scripts,
   executable/native code, bundled or obfuscated code, download destinations,
   credential/environment access and unexpected network activity. Unpack only
   in a disposable review directory, never over the working tree.
3. **Review the resolved tree.** Resolve a candidate lockfile without installing
   packages or executing scripts. Inspect newly added and changed transitives,
   their integrity/provenance and lifecycle scripts, prioritising code that runs
   during installation or with application privileges. Check vulnerability
   advisories against both the current and candidate locks. Do not hide an
   unrelated dependency refresh in the change.
4. **Decide before execution.** If provenance or changed code is suspicious,
   stop that upgrade and report the evidence; seek user input if a real tradeoff
   remains. Otherwise record what was checked and its limits, install in an
   isolated worktree with lifecycle scripts disabled (`npm ci --ignore-scripts`),
   and run only reviewed, necessary build steps explicitly. Then run
   compatibility and native tests.

   Disabling scripts also skips the repo's own root `postinstall`, which a
   working checkout needs. Run its three steps by hand, in this order, after
   reviewing any of them the update touches:

   1. `npx install-electron`: fetches the Electron binary (the `electron`
      package's `install.js`); without it nothing that launches Electron runs.
   2. `node scripts/better-sqlite3-prebuilds.js`: prunes better-sqlite3's
      `binding.gyp`. It must run **before** step 3, or `@electron/rebuild`
      misclassifies better-sqlite3 and falls through to a node-gyp build
      ([#197](https://github.com/solardev-xyz/freedom-browser/pull/197)).
   3. `npx electron-builder install-app-deps`: rebuilds the remaining native
      modules for Electron's ABI.

   Separately, these locked packages declare their own install scripts, which
   `--ignore-scripts` also skips: `esbuild`, `keccak`,
   `node-hid`, `protobufjs`, `usb`, and the dev-only `@parcel/watcher`,
   `electron-winstaller` and `unrs-resolver`. List the current set with
   `node -e 'for (const [k, v] of Object.entries(require("./package-lock.json").packages)) if (k && v.hasInstallScript) console.log(k, v.version)'`.
   Any of them the update adds or changes is reviewed under step 2; run only
   the ones a failing test shows are needed, by hand
   (`npm rebuild <name>`), and name them in the PR.

A successful `npm audit`, signature check or test run does not establish that a
package is free of malicious code. The PR must summarise provenance, source/tree
review, scripts executed and remaining uncertainty. Never claim a retrospective
review happened before installation.

## Target version: the latest, until 1.0

Until Freedom 1.0, every update goes to the latest version, new majors and
exactly pinned packages included, and the update fixes whatever that breaks in
Freedom. A breaking change is work to plan, not a reason to stay behind.

- **Latest means the newest finished release**: npm's `latest` tag, or the
  newest upstream release for a bundled binary. No alphas, betas or release
  candidates. (Myotis publishes only pre-releases; see [Scope](#scope).)
- **Holding a package back needs a named reason**: a failing native build, a
  regression with a link or a failing test, a finding from the security gate,
  or another product that has to move at the same time (`@openlv/*` changes how
  phones pair, so the bridge page and the mobile apps move with it). "It is a
  major" or "it is pinned" is not a reason. Say what would unblock it, and open
  or link an issue so the next release picks it up.
- **Big jumps go in early.** Majors and anything that needs a port land on
  `main` at the start of a release cycle, not in the release branch's refresh. Once a release has its first rc, take in-range
  updates and security fixes only, and move the rest to the start of the next
  cycle.
- **Let a new npm version age a few days** before proposing it, so a
  compromised release has time to be found and pulled. Security fixes don't
  wait.

This changes which version to propose. The security gate above and the user's
approval (`AGENTS.md` rule 9) still apply to every update.

## Scope

An update covers all three, not only npm:

- **npm packages**: `npm outdated`, triaged per `release-process.md` § 2.
- **Bundled node binaries**: Ant, freedom-ipfsd, freedom-radicled, Arti and
  Myotis. Compare each pin with its latest upstream release and bump the
  stale ones per [`bundled-binaries.md`](bundled-binaries.md). Myotis
  publishes only pre-releases; take the newest non-`rc` tag.
- **Pinned upstream data that tracks a package**: an `@ghostery/adblocker`
  bump re-pins the uBlock scriptlets in `scripts/fetch-adblock-lists.js`
  (`fetch-adblock-lists.test.js` fails until it does), including the GPL-3.0
  source re-derivation its comment block describes.

## Pitfalls

- **Exact pins move on purpose, never as part of a refresh.**
  `@earendil-works/pi-coding-agent`, `@phala/dcap-qvl` and `pdfjs-dist` are pinned exactly because each is
  qualified or approved at that version, so `npm update` must leave them
  alone. Check each for a newer version all the same, and propose the bump as
  its own change with its own qualification. If one stays, list it in the "held
  back" table with its latest version, the reason and whether an advisory
  affects the pin.
- **An exact pin does not freeze its siblings.** Older Pi releases (through 1.2) declared their own
  `@earendil-works/*` packages with caret ranges, so a plain `npm update` could
  move them underneath the pinned agent. Pi 1.5.0 and later pin their siblings exactly;
  still review every family entry in the lockfile rather than assuming this. Pass `npm update` the package
  names to update with the pinned family left out, and confirm the lockfile
  diff has no `@earendil-works/` version change.
- **A Pi bump is a port, not a lockfile change.** Freedom builds Pi's codemode
  tool outside Pi's extension system (`createFreedomCodemode()` in
  `src/main/agent/pi-codemode.js` hands the extension a minimal host object),
  so a release whose notes look harmless can still break it. 1.10.0 calls
  host methods that object does not have (`pi.on is not a function`), moved
  the codemode tool catalogue from `prepareLoadout()` into a
  `before_agent_start` system-prompt section that Freedom's sessions never
  load, and changed how delegated children call their tools. Before proposing
  a Pi bump, install it in a scratch worktree and run
  `src/main/agent/pi-codemode.test.js`, `claude-session.test.js`,
  `pi-session-factory.test.js`, `pi-subagent-tools.test.js`,
  `mcp-codemode.test.js` and `pi-sdk.test.js`, which drive the real
  package. Diff the host calls the codemode extension makes against the
  old release. The extension ships in `@earendil-works/pi-coding-agent`, not
  in `@earendil-works/pi-codemode`, so run
  `grep -o 'pi\.[a-zA-Z]*' node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js | sort -u`
  in each tree; no output means a wrong path, not an unchanged host API.
- **A transitive advisory under an exact pin takes an override.** When the
  pinned package itself pins the vulnerable version (Pi 1.10.0 pinned
  `minimatch` 11.0.9 exactly; 1.11.0 caught up), upgrading the parent does not help; add an
  `overrides` entry scoped to that parent, within the same major. When the
  parent's own pin catches up, drop the override in the bump that does it:
  a leftover caret range re-resolves to the newest release and moves the
  package without review.
- **Trace advisories, don't only count them.** "Same number as before" hides
  fixable ones: a parent that pins an old version keeps it through every
  refresh. For each advisory name the package it starts from, whether that
  package ships, and whether a fix exists; take the fixes that exist, with an
  override if a parent holds them back, and list the rest with the reason.
- **Resolve with the npm CI uses** (Node 24, npm 11.19), as `release-process.md`
  § 2 explains (`nvm install 24` if the host's differs).
- **npm rewrites `package.json`.** `npm install` reflows short arrays such as
  `build.*.extraResources[].filter`. Check `git diff package.json` and keep
  only the version lines you meant to change.
- **An Electron major needs a runtime pass, not just a rebuild.** Experimental
  Chromium APIs move between majors: Electron 45 changed WebMCP's
  `executeTool()` input from JSON text to an object, which only the harness
  e2e specs caught. Run the full harness suite, and re-run any failure on the
  previous Electron before calling it a regression; several specs depend on
  the host (downloaded node binaries, the Linux workspace owner helper).

## Commits

One commit per kind of change, so each can be reverted alone:

1. `chore(deps): refresh in-range bumps, …`: the in-range npm refresh.
2. `build(electron): upgrade Electron to <version>`: an Electron major, with
   any code it forces. Any other major, or an exact pin, likewise gets its own
   commit.
3. One commit per bundled binary, in that binary's own commit style.
4. `fix(deps): …`: overrides for transitive advisories.

Each carries its changelog fragment per
[`changelog-process.md`](changelog-process.md).

## Pull request format

Open the description with version tables, before any prose:

```markdown
| npm package | Before | After  |
| ----------- | ------ | ------ |
| electron    | 44.7.0 | 45.0.0 |

| Bundled       | Before       | After              |
| ------------- | ------------ | ------------------ |
| Ant           | v0.5.71      | v0.5.76            |
| freedom-ipfsd | ipfsd-v0.5.0 | unchanged (latest) |
```

- The npm table lists every direct dependency that moved, plus any transitive
  one moved by an override.
- The bundled table lists **every** bundled binary, unchanged ones included,
  so a reader sees each was checked. The one exception is the Electron
  security bump the `electron-watch` workflow opens
  (`chore(deps): Electron <x.y.z> (security release)`): it touches no bundled
  binary, so its description has the npm table only
  ([`release-process.md`](release-process.md), "Security release
  (Electron)"). Don't add a bundled table to that pull request or flag it as
  missing.
- Under the tables: the Electron Chromium/Node versions, everything held
  back (current, latest, the reason, advisory at the current version), then one
  paragraph per commit, the `npm audit` count before and after with what remains, and a Testing
  section that names what was **not** run (other platforms, packaged smoke,
  screenshots).

Show the same tables when reporting the update to the user.

# Agent Instructions

This file defines mandatory constraints for automated agents and contributors. In case of conflict or ambiguity, this file takes precedence over `README.md`.

## Core Rules (Always Apply)

1. Never delete files unless the user specifically asks for it or confirms it.
2. Do not commit secrets, credentials, API keys, or tokens.
3. Do not comment out code to disable it; remove code instead.
4. Before writing code, read `eslint.config.js` and follow active linting conventions.
5. After code changes, run `npm run lint` and fix any introduced errors or warnings.
6. Do not change top-level package boundaries or module responsibilities described in `README.md` unless explicitly instructed.
7. Match existing naming and file conventions in nearby code. Do not reformat or change behavior outside the requested scope.
8. Run `npm test` after modifying files that have corresponding `.test.js` files.
9. Do not add or upgrade dependencies without user approval. Before installing any new or upgraded dependency (npm package, bundled node binary or pinned upstream data), complete the security review in `docs/agent-playbooks/dependency-updates.md`; an advisory scan alone is not sufficient.
10. Before opening a GitHub issue, search open and closed issues and PRs with several synonyms (for example `gh issue list --state all --search "<term>"`). If one already covers the topic, comment there instead of filing a new one; if a duplicate was already filed, close it and move its content to the older issue.
11. Process rules for agents live in this file, `docs/agent-playbooks/`, or repo-side automation (CI, GitHub Actions). Do not put them in vendor-specific agent configuration such as hooks or per-tool settings files; every agent and contributor must be bound by the same rules.

## Task Routing (Read On Demand)

Before executing task-specific work, read the corresponding playbook:

- Architecture-sensitive changes _(adding files to `src/main/` or `src/renderer/`, creating new IPC channels, moving logic between processes)_: `docs/agent-playbooks/architecture-boundaries.md`
- Renderer/UI changes _(anything under `src/renderer/`: chrome, sidebar, settings, internal pages; reviewing such changes; and attaching screenshots to a pull request or issue)_: `docs/agent-playbooks/ui-consistency.md`
- Settings placement _(adding, moving or renaming a setting, or a feature that needs a user-facing preference; and reviewing such changes)_: `docs/agent-playbooks/settings-placement.md`
- Commit message conventions _(any git commit)_: `docs/agent-playbooks/commit-messages.md`
- Merging approved pull requests, and stacking dependent ones _(landing one, a batch or a stack on `main`; opening a pull request that builds on another open one)_: `docs/agent-playbooks/merge-process.md`
- Changelog entries _(any user-visible change: add a `changelog.d/` fragment on the pull request that makes it, never a `CHANGELOG.md` edit; also version bumps and release prep)_: `docs/agent-playbooks/changelog-process.md`
- Cutting a release _(release branch, version bump, tag, build, publish)_: `docs/agent-playbooks/release-process.md`
- Hands-on RC test _(testing a release candidate by clicking through the changelog in Linux and Windows VMs, with a report and suggested issues)_: `docs/agent-playbooks/hands-on-rc-test.md`
- Electron security release _(an open `security-release` issue, or the `electron-watch/electron-*` bump pull request)_: `docs/agent-playbooks/release-process.md` § Security release (Electron), plus `docs/agent-playbooks/dependency-updates.md` for the bump pull request's format
- Dependency updates _(npm refreshes, Electron bumps, "update all dependencies"; scope, pitfalls and the pull request format)_: `docs/agent-playbooks/dependency-updates.md`
- Bundled node binaries (Ant, freedom-ipfsd, Radicle, Arti) _(bumping a pinned release, debugging a download/checksum failure, or anything a task calls "ant"/"antd")_: `docs/agent-playbooks/bundled-binaries.md`
- Security checklist _(before commit or PR)_: `docs/agent-playbooks/security-checklist.md`
- Windows build in a UTM VM _(building/running a native Windows build on macOS for testing)_: `docs/agent-playbooks/windows-utm-build.md`

If multiple categories apply, read all relevant playbooks.

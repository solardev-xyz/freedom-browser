# Agent Playbooks

This directory contains task-specific guidance referenced by `AGENTS.md`.

Use these files on demand:

- `architecture-boundaries.md`: guardrails for architectural changes.
- `bundled-binaries.md`: bundled node binaries (Ant, freedom-ipfsd, Radicle, Arti) — what they are, where they land, and how to bump a pin.
- `dependency-updates.md`: scope, pitfalls and the pull request format for dependency updates (npm, Electron, bundled binaries).
- `code-style-and-linting.md`: lint-aware implementation workflow.
- `commit-messages.md`: commit title/body conventions.
- `changelog-process.md`: changelog fragments day to day, and assembling them at release.
- `merge-process.md`: landing one or a batch of approved pull requests on `main`, and opening and merging stacked pull requests.
- `release-process.md`: release branch, version bump, tag, build, and publish steps.
- `hands-on-rc-test.md`: testing a release candidate by hand in Linux and Windows VMs, changelog entry by entry, with a report and suggested issues.
- `ui-consistency.md`: conventions and checks for renderer/UI changes, and how to attach screenshots to pull requests and issues; pairs with the `run-freedom` skill in `.claude/skills/`.
- `settings-placement.md`: which Settings entry a new setting belongs in, and the routing, search and test steps for adding or moving one.
- `security-checklist.md`: pre-commit and pre-PR security checks.
- `windows-utm-build.md`: build and run a native Windows build in a UTM VM on macOS.

Keep `AGENTS.md` short and stable. Put detailed examples and process notes here.

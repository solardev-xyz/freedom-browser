# Documentation

Freedom's README is the short project overview. Use these guides for detailed setup, behavior, and maintenance information.

## For users and site authors

- [Features](features.md) — browser capabilities, protocols, settings, and built-in pages.
- [Agent codemode and MCP](agent-codemode-mcp.md) — connected services, browser sign-in, and sandboxed tool scripts.
- [Experimental domain management](domain-management.md) — registration, renewal and records through the shared wallet-backed naming service.
- [Configuration](configuration.md) — managed nodes, external endpoints, profiles, command-line flags, and Ethereum RPC configuration.
- [Troubleshooting](troubleshooting.md) — common node, naming, and content-loading problems.
- [Swarm content retrieval](protocols/swarm.md) — `bzz://` behavior and site migration guidance.
- [IPFS and IPNS content retrieval](protocols/ipfs.md) — native schemes, canonicalization, gateways, and site migration guidance.
- [Contract-hosted applications](protocols/onchain-apps.md) — `web3://` ERC-8244 apps, their chain-scoped origins, and the sandbox they run in.
- [Swarm provider API](swarm-provider-api.md) — the `window.swarm` API for publishing, chunks, feeds, signing, and messaging.
- [Radicle provider API](radicle-provider-api.md) — the `window.radicle` API exposed to decentralized applications.

## For contributors and maintainers

- [Contributing](../CONTRIBUTING.md) — contribution policy and pull request workflow.
- [Development](development.md) — local setup, scripts, tests, debugging, and builds.
- [Desktop IPFS integration](ipfs-desktop.md) — the freedom-ipfsd service process, its data, packaging and checks.
- [Electron security audit](security-audit-electron.md) — threat model, the IPC sender policy and other hardening, and open security items.
- [Agent playbooks](agent-playbooks/README.md) — detailed maintenance and release procedures.

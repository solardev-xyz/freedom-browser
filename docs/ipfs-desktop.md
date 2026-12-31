# Desktop IPFS Integration

Electron serves `ipfs://` and `ipns://` resources through the bundled
`freedom-ipfs` node, which runs in its own process: `freedom-ipfsd`, a service
of freedom-core (design 0007, "The freedom-ipfs service process"). Main talks
to it over the service's frame protocol on its stdio pipes; nothing listens on
a loopback port. It is the only bundled IPFS node: the in-process Node add-on
it replaced, and its development rollback, are gone (design 0007, step 9).

## Shape

```text
Electron protocol handler (src/main/ipfs/ipfs-protocol.js)
  -> core plan (dweb.open) and plan executor (src/main/dweb/)
  -> ipfs-manager.js ipfsBackend()
  -> FreedomIpfsdNode (src/main/ipfs/freedom-ipfsd-node.js)
  -> ServiceClient frames and stream rings (src/main/core/)
  -> freedom-ipfsd -> GatewayCore
```

Private windows get instances of their own in a second, ephemeral
`freedom-ipfsd` process (`src/main/ipfs/freedom-ipfsd-private.js`; design
0007, "Private windows").

## The binary

```sh
npm run ipfsd:download
```

downloads and verifies the pinned release (`src/main/ipfs/ipfsd-pin.js`,
`scripts/fetch-freedom-ipfsd.js`) into `freedom-ipfsd-bin/<os>-<arch>/`, with
its `THIRD-PARTY-NOTICES`. A development build runs it from there, or from
`FREEDOM_IPFSD_PATH`; a packaged build runs the copy in its resources
(`extraResources` `freedom-ipfsd/`), and `scripts/check-binaries.js` refuses
to package without it.

## Runtime Notes

- Node data is stored under `ipfs-data/freedom-ipfs/` in the profile (or the
  `freedom-ipfs/` child of `FREEDOM_IPFS_DATA` when that override is set):
  `freedom-ipfs.sqlite3`, the same store the add-on kept, so no migration was
  needed when the service took over. The service holds the directory's lock
  for its whole life, and a profile delete takes the same lock
  (`src/main/ipfs/ipfsd-gate.js`).
- **Upgrade behavior (Kubo → freedom-ipfs).** A pre-v0.8.0 install carries a
  Kubo-shaped `ipfs-data/` repo (`config`, `blocks/`, pins). On upgrade this
  repo is **not** migrated: the node uses its own `ipfs-data/freedom-ipfs/`
  subdirectory, so no Kubo identity (PeerID), blocks, or pins carry over —
  IPFS identity is ephemeral and content reloads from the network on demand.
  The app starts cleanly with the old repo present; this isolation is
  verified by `src/main/__tests__/integration/v08-upgrade.test.js`.
- **Legacy Kubo repo cleanup (#101).** Policy: the orphaned Kubo repo is
  **deleted**, once, on the first launch that finds it; everything in
  `ipfs-data/` goes except `ipfs-data/freedom-ipfs/`, which is never touched.
  Nothing in it is worth keeping: the blockstore is a content-addressed cache
  freedom-ipfs re-fetches from the network and cannot import; the Kubo identity
  in `config` was either vault-derived (re-derivable from the seed) or Kubo's
  own `ipfs init` key with nothing published under it; and Freedom never
  created IPNS keys in `keystore/` or added/pinned content. The one accepted
  loss is content a user pinned into Freedom's node by hand through Kubo's
  local API port 5001, which that node has not served since 0.8.0. Leaving it
  would hold up to several GB of the user's disk forever. `setAsideLegacyKuboRepo()` in
  `src/main/migrate-user-data.js` renames the entries into
  `<profile>/.legacy-kubo-data-pending-delete/` before IPFS starts (instant,
  so startup is not slowed), and `purgeSetAsideLegacyKuboData()` deletes that
  off the main thread once the first window is up. It is retry-safe without a
  marker file: it acts while any Kubo marker entry (`blocks/`, `datastore/`,
  `keystore/`, `datastore_spec`, `version`, `config`) is still in `ipfs-data/`,
  moves those markers last (`config` last of all) and stops at the first
  failed rename, so an interrupted run leaves a marker for the next launch; an
  unfinished purge is picked up the same way. A `FREEDOM_IPFS_DATA` override
  skips the cleanup, since that directory is not Freedom's to judge.
- **Content discovery.** The node finds providers for a CID (and IPNS
  records) through two delegated routers, queried in parallel with the answers
  merged: `https://delegated-ipfs.dev/routing/v1` and
  `https://cid.contact/routing/v1` (`DELEGATED_ROUTERS` in
  `src/main/ipfs/freedom-ipfsd-node.js`), with a light DHT lookup as the
  fallback; through Tor ("Route IPFS through Tor"), delegated routing only.
  Both services see the CIDs and IPNS names the user loads. Before #700 only
  the node's built-in default (delegated-ipfs.dev) was asked; when that one
  lookup failed, the DHT fallback found no usable provider and pages failed
  with `502 … no HTTP-capable providers found`. There is no setting or
  environment variable for the list. The node uses the same list for IPNS
  record lookups, and in freedom-ipfs v0.4.6 any endpoint's 404 makes the
  lookup report "not found". cid.contact always answers 404 for IPNS, so when
  delegated-ipfs.dev is unreachable an `/ipns/<key>` load fails as "name not
  found" rather than as a network error. Only the error message is wrong:
  nothing is cached, and a retry works once the network recovers. Tracked in
  https://github.com/solardev-xyz/freedom-ipfs/issues/30.
- IPFS identity status is reported as ephemeral. `freedom-ipfs` does not
  consume or expose a durable vault-derived PeerID for read-only retrieval in
  this release.
- `window.ipfs.getStatus()` reports the node's diagnostics from the service's
  `ipfs.stats` replies: its version and build (with the service's own),
  gateway stats, progress, and the store and budgets.
- The service supervises itself: main restarts a process that crashed or
  hung, with back-off (design 0007, "Crashes, hangs and restarts"), and the
  nodes menu shows "Node restarting" meanwhile.

## Verification

Useful checks:

```sh
npm run ipfsd:download
npm run ipfsd:smoke
npm test
```

`npm run ipfsd:smoke` starts the production `FreedomIpfsdNode` on the binary,
asks its gateway for the empty identity CID `bafkqaaa`, and retrieves an
immutable, widely provided `/ipfs/<cid>` from the live network. The identity
CID needs the network too: freedom-ipfs has no inline path for identity CIDs
yet, so it goes through the delegated routers and a provider
(solardev-xyz/freedom-core#767). Both legs treat the same failures as network
weather and report them as a GitHub Actions warning rather than a failure: a
502 or 504 with no freedom-ipfs error code, and a timeout (the script's own, or
the service's head deadline).

- The identity-CID leg makes one request and decides on the head as soon as it
  arrives, so its timeout is weather only before the head. An uncoded 502/504
  warns whether its body ends or stalls until the deadline; a read error on
  that body fails. Every other head fails at once: any freedom-ipfs error code,
  any status but 200. A 200 fails on its first body byte, or if its empty body
  doesn't end by the deadline.
- The live fetch reads the whole response within its timeout and retries
  network weather within a bounded budget before it warns. It fails on a
  status outside 200–399 (a coded 502/504 included) and on an empty body or
  one without the expected text. A 200–399 that carries an error code passes
  if its body matches. The issue #102 high-fanout check
  (`FREEDOM_IPFSD_SMOKE_ISSUE_102=1`) treats its root page fetch the same way.

Set `FREEDOM_IPFSD_SMOKE_IDENTITY=strict`, `FREEDOM_IPFSD_SMOKE_LIVE=strict`
(or `FREEDOM_IPFSD_SMOKE_ISSUE_102=strict`) to make network failures fail, or
`FREEDOM_IPFSD_SMOKE_LIVE=0` to skip the live fetch. The script header lists
every environment variable.

The backend contract suite (`src/main/ipfs/ipfs-backend.contract.test.js`,
design 0007) drives `ipfsBackend()` and the `ipfs:` handler against the real
binary, serving content built by the test from loopback servers only
(`test/helpers/ipfs-fixture.js`). It, the data directory's gate and the
private instances against the binary are skipped unless `FREEDOM_IPFSD_PATH`
names it:

```sh
FREEDOM_IPFSD_PATH=freedom-ipfsd-bin/linux-x64/freedom-ipfsd npx jest \
  src/main/ipfs/ipfs-backend.contract.test.js \
  src/main/ipfs/ipfsd-gate.integration.test.js \
  src/main/ipfs/freedom-ipfsd-private.integration.test.js
```

`src/main/ipfs/ipfs-protocol.service.test.js` runs the same handler, manager
and node against an in-process service (`test/helpers/fake-ipfsd.js`), with
no binary.
